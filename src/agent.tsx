/**
 * The headless agent (`deno task mini`): the whole app's memory — jobs, mp3s, leases, warm-ups —
 * behind one JSON surface for the Cloudflare Worker, gated by a bearer token. No pages, no
 * static files; those live on the Worker now. The surface mirrors the `Deps` calls the shared
 * routes make, so the Worker's proxies (`miniapi.ts`) can stand in for local objects.
 */
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { streamSSE } from "hono/streaming";
import { type Config, loadConfig } from "./config.ts";
import {
  HttpInstabox,
  type Instabox,
  instaboxErrorBody,
  isMachineId,
  LEASE_SECONDS,
} from "./instabox/client.ts";
import { LeaseBook } from "./instabox/leases.ts";
import { MockInstabox } from "./instabox/mock.ts";
import { Warmups } from "./instabox/warm.ts";
import { startWarmTick } from "./instabox/tick.ts";
import { render } from "./lib/http.ts";
import { JobBody } from "./views/yt.tsx";
import { LogLine as LogLineView } from "./views/ssh.tsx";
import { sendMp3 } from "./routes/yt.tsx";
import { Runner } from "./jobs/runner.ts";
import { ACTIVE, JobStore } from "./jobs/store.ts";
import { Ytdlp } from "./jobs/ytdlp.ts";

export interface AgentDeps {
  cfg: Config;
  store: JobStore;
  runner: Runner;
  instabox: Instabox;
  warmups: Warmups;
  leases: LeaseBook;
}

/** Same secret, byte-for-byte, in an amount of time that does not depend on where it differed. */
function tokenOk(given: string, expected: string): boolean {
  const enc = new TextEncoder().encode.bind(new TextEncoder());
  const a = enc(given);
  const b = enc(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** Everything under /agent answers to the shared `MINI_TOKEN`; an empty one denies everything. */
export const bearer = (expected: string): MiddlewareHandler => async (c, next) => {
  const given = (c.req.header("authorization") ?? "").replace(/^Bearer /, "");
  if (!expected || !tokenOk(given, expected)) {
    return c.text("Unauthorized", 401);
  }
  await next();
};

/** The job's own mp3 by its position in `job.files` — never a path. */
function agentMp3(deps: AgentDeps) {
  return (c: Context) => {
    const key = c.req.param("n") ?? "";
    const id = c.req.param("id") ?? "";
    const job = /^(0|[1-9]\d{0,2})$/.test(key) ? deps.store.get(id) : undefined;
    const file = job?.files[Number(key)];
    if (!job || !file) return c.text("Not found", 404);
    return sendMp3(
      c as Parameters<typeof sendMp3>[0],
      `${deps.store.dir(job)}/${file.stem}.mp3`,
      file.name,
      c.req.query("dl") !== undefined,
    );
  };
}

export function agentApi(deps: AgentDeps): Hono {
  const json = (c: Context, data: unknown, status = 200) =>
    c.json(data, status as 200, { "Cache-Control": "no-store" });
  const body = async (c: Context): Promise<Record<string, unknown>> =>
    await c.req.json<Record<string, unknown>>().catch(() => ({}));
  // An instabox failure keeps its code and retry hint, so the Worker can word it for a person.
  const boxed = (c: Context, e: unknown) => {
    const { status, body: b } = instaboxErrorBody(e);
    return c.json(b, status as 502, { "Cache-Control": "no-store" });
  };
  const notFound = (c: Context) => c.text("Not found", 404);

  const agent = new Hono();
  agent.get("/jobs", (c) => json(c, { jobs: deps.store.all() }));
  // Create is also enqueue: the Worker's `runner.enqueue` is a no-op, so this is the one moment a
  // job enters the queue and nothing can leave it created but never started.
  agent.post("/jobs", async (c) => {
    const b = await body(c);
    const job = await deps.store.create(String(b.url ?? ""), b.playlist === true);
    deps.runner.enqueue(job);
    return json(c, job, 201);
  });
  agent.get("/jobs/:id", (c) => {
    const job = deps.store.get(c.req.param("id"));
    return job ? json(c, job) : notFound(c);
  });
  agent.post("/jobs/:id/cancel", async (c) => {
    const job = await deps.runner.cancel(c.req.param("id"));
    return job ? json(c, job) : notFound(c);
  });
  agent.get("/jobs/:id/mp3/:n", agentMp3(deps));
  // Rendered here and passed through by the Worker: one tunnel connection per stream, not a poll.
  agent.get("/jobs/:id/events", (c) => {
    const id = c.req.param("id");
    return streamSSE(c, async (stream) => {
      let sent = "";
      let open = true;
      stream.onAbort(() => {
        open = false;
      });
      while (open) {
        const job = deps.store.get(id);
        if (!job) return;
        if (job.updatedAt !== sent) {
          sent = job.updatedAt;
          await stream.writeSSE({
            event: "job",
            data: await render(<JobBody base={deps.cfg.basePath} job={job} />),
          });
          if (!ACTIVE.includes(job.status)) {
            return await stream.writeSSE({ event: "close", data: "" });
          }
        }
        await stream.sleep(250);
      }
    });
  });
  agent.get("/warmups/:id/events", async (c) => {
    const id = c.req.param("id");
    if (!await deps.warmups.get(id)) return new Response(null, { status: 204 });
    return streamSSE(c, async (stream) => {
      let shown = 0;
      let open = true;
      stream.onAbort(() => {
        open = false;
      });
      while (open) {
        const session = await deps.warmups.get(id);
        if (!session) return;
        while (shown < session.lines.length) {
          await stream.writeSSE({
            event: "log",
            data: await render(<LogLineView {...session.lines[shown++]} />),
          });
        }
        if (session.done) {
          await stream.writeSSE({ event: "refresh", data: "" });
          return await stream.writeSSE({ event: "close", data: "" });
        }
        await stream.sleep(150);
      }
    });
  });

  agent.get("/boxes", async (c) => {
    try {
      return json(c, { machines: await deps.instabox.list() });
    } catch (e) {
      return boxed(c, e);
    }
  });
  agent.get("/boxes/:id", async (c) => {
    const id = c.req.param("id");
    if (!isMachineId(id)) return notFound(c);
    try {
      return json(c, await deps.instabox.get(id));
    } catch (e) {
      return boxed(c, e);
    }
  });
  // Fire-and-forget for the caller: the steps land in the session, read via /agent/warmups/:id.
  agent.post("/boxes/:id/warm", async (c) => {
    const id = c.req.param("id");
    if (!isMachineId(id)) return notFound(c);
    const b = await body(c);
    deps.warmups.start(deps.instabox, id, { revive: b.revive != null, leaseSeconds: LEASE_SECONDS });
    return c.body(null, 204);
  });
  agent.get("/warmups/:id", async (c) => {
    const s = await deps.warmups.get(c.req.param("id"));
    return s ? json(c, { lines: s.lines, done: s.done }) : notFound(c);
  });
  agent.post("/instabox/lease/:id", async (c) => {
    const id = c.req.param("id");
    if (!isMachineId(id)) return notFound(c);
    try {
      const b = await body(c);
      return json(c, await deps.instabox.lease(id, Number(b.ttlSeconds) || LEASE_SECONDS));
    } catch (e) {
      return boxed(c, e);
    }
  });
  agent.post("/instabox/ssh-token/:id", async (c) => {
    const id = c.req.param("id");
    if (!isMachineId(id)) return notFound(c);
    try {
      const b = await body(c);
      return json(c, await deps.instabox.sshToken(id, Number(b.ttlSeconds) || 24 * 3600));
    } catch (e) {
      return boxed(c, e);
    }
  });
  agent.get("/leases", (c) => json(c, { held: deps.leases.entries() }));
  agent.post("/leases/:id", async (c) => {
    const b = await body(c);
    if (typeof b.until === "string") deps.leases.set(c.req.param("id"), b.until);
    return c.body(null, 204);
  });
  return agent;
}

/** The agent app: bearer-gated `/agent/*` plus the security headers every answer carries. */
export function createAgentApp(deps: AgentDeps, token: string): Hono {
  const app = new Hono().basePath(deps.cfg.basePath);
  app.use("/agent/*", bearer(token));
  app.use("/agent/*", async (c, next) => {
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Cache-Control", "no-store");
  });
  app.route("/agent", agentApi(deps));
  app.notFound((c) => c.text("Not found", 404));
  app.onError((e, c) => {
    console.error("pocket-mini agent:", e);
    return c.text("Something went wrong on the agent.", 500);
  });
  return app;
}

/** Build the agent's own local deps the way index.tsx builds the full app's. */
export function agentDeps(
  cfg: Config,
  instabox: Instabox = cfg.instaboxMock
    ? new MockInstabox()
    : new HttpInstabox(cfg.instaboxApiUrl, cfg.instaboxApiKey),
): AgentDeps & { sweep: () => Promise<string[]> } {
  const store = new JobStore(cfg.dataDir);
  const leases = new LeaseBook(`${cfg.dataDir}/leases.json`);
  const warmups = new Warmups((id, until) => leases.set(id, until));
  const runner = new Runner(
    store,
    new Ytdlp({ bin: cfg.ytdlp, quality: cfg.mp3Quality, ffmpegLocation: cfg.ffmpegLocation }),
    cfg.ytdlpConcurrency,
  );
  return {
    cfg,
    store,
    runner,
    instabox,
    warmups,
    leases,
    async sweep() {
      return await store.cleanup(cfg.jobTtlHours, cfg.maxDiskMb);
    },
  };
}

if (import.meta.main) {
  const cfg = loadConfig();
  if (!cfg.miniToken) {
    throw new Error(
      "MINI_TOKEN is not set: the agent refuses to run without one. Generate one with `openssl rand -hex 32`.",
    );
  }
  const deps = agentDeps(cfg);
  await Deno.mkdir(deps.store.root, { recursive: true });
  await deps.store.load();
  await deps.leases.load();
  await deps.sweep();
  setInterval(() => void deps.sweep(), 3600_000);
  startWarmTick(deps.instabox, deps.warmups, {
    minutes: cfg.warmTickMinutes,
    boxes: cfg.warmBoxes,
    note: (t) => console.log("pocket-mini agent:", t),
  });
  Deno.serve({ hostname: cfg.host, port: cfg.port }, createAgentApp(deps, cfg.miniToken).fetch);
  console.log(
    `pocket-mini agent: http://${cfg.host}:${cfg.port}${cfg.basePath || ""}/agent  (instabox: ${
      cfg.instaboxMock ? "mock" : "live"
    }, warming: ${
      cfg.warmTickMinutes > 0 && cfg.warmBoxes.length
        ? `${cfg.warmBoxes.join(", ")} every ${cfg.warmTickMinutes} min`
        : "off"
    })`,
  );
}
