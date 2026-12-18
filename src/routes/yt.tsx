import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import { ACTIVE, type Job, MAX_WAITING } from "../jobs/store.ts";
import { parseYtUrl } from "../jobs/ytdlp.ts";
import { contentDisposition, fragment, render } from "../lib/http.ts";
import { fileSlice, parseRange } from "../lib/range.ts";
import type { AppEnv } from "../app.ts";
import { JobBody, JobBox, Recent, YtPage } from "../views/yt.tsx";
import { Notice } from "../views/ui.tsx";

const recent = async (c: Context<AppEnv>) => (await c.var.store.done()).slice(0, 20);

type Outcome = { job: Job; status: 200 | 201 } | { refuse: string };

/** Start a job for a link, or hand back the one already running for it. */
async function startJob(
  c: Context<AppEnv>,
  rawUrl: string,
  playlist: boolean,
): Promise<Outcome> {
  const { cfg, store, runner } = c.var;
  const url = parseYtUrl(rawUrl, cfg.ytExtraHosts);
  if (!url) {
    return {
      refuse: "That is not a YouTube link, or an 11-character video id.",
    };
  }
  const running = await store.active(url);
  if (running) return { job: running, status: 200 };
  if ((await store.all()).filter((j) => j.status === "queued").length >= MAX_WAITING) {
    return {
      refuse: `Too many downloads are already waiting (at most ${MAX_WAITING}).`,
    };
  }
  const job = await store.create(url, playlist);
  runner.enqueue(job);
  return { job, status: 201 };
}

/** The `#job` element, live. The address bar then points at this job. */
function jobFragment(
  c: Context<AppEnv>,
  job: Job,
  status: number,
): Promise<Response> {
  return fragment(<JobBox base={c.var.cfg.basePath} job={job} />, {
    status,
    push: `${c.var.cfg.basePath}/yt?job=${job.id}`,
  });
}

/** audio/mpeg with byte ranges: iOS's player opens every file with `Range: bytes=0-1`. */
export async function sendMp3(
  c: Context<AppEnv>,
  path: string,
  name: string,
  attachment: boolean,
): Promise<Response> {
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(path);
  } catch {
    return c.text("Not found", 404);
  }
  const range = parseRange(c.req.header("range"), stat.size);
  const headers = new Headers({
    "Content-Type": "audio/mpeg",
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Disposition": contentDisposition(
      attachment ? "attachment" : "inline",
      name,
    ),
  });
  if (range === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${stat.size}`);
    return new Response(null, { status: 416, headers });
  }
  const length = range ? range.end - range.start + 1 : stat.size;
  if (range) {
    headers.set(
      "Content-Range",
      `bytes ${range.start}-${range.end}/${stat.size}`,
    );
  }
  headers.set("Content-Length", String(length));
  if (c.req.method === "HEAD") return new Response(null, { headers });
  const body = range ? await fileSlice(path, range.start, length) : (await Deno.open(path)).readable;
  return new Response(body, { status: range ? 206 : 200, headers });
}

export const yt = new Hono<AppEnv>()
  .get("/", async (c) => {
    const { cfg, store } = c.var;
    const url = c.req.query("url") ?? "";
    const job = c.req.query("job") ? await store.get(c.req.query("job")!) : undefined;
    // `?url=` (the iOS Shortcut) submits by itself, but only for a link we would accept.
    const prefill = url && !job && parseYtUrl(url, cfg.ytExtraHosts) ? url : "";
    return c.html(
      render(
        <YtPage
          base={cfg.basePath}
          prefill={prefill}
          job={job}
          error={c.req.query("err")}
          recent={await recent(c)}
        />,
      ),
    );
  })
  .get(
    "/recent",
    async (c) => fragment(<Recent base={c.var.cfg.basePath} jobs={await recent(c)} />),
  )
  // Android's share sheet posts the shared link here as multipart form data.
  .post("/share", async (c) => {
    const form = await c.req.formData().catch(() => null);
    const outcome = await startJob(
      c,
      String(form?.get("url") ?? form?.get("text") ?? ""),
      form?.get("playlist") != null,
    );
    const to = "refuse" in outcome
      ? `${c.var.cfg.basePath}/yt?err=${encodeURIComponent(outcome.refuse)}`
      : `${c.var.cfg.basePath}/yt?job=${outcome.job.id}`;
    return c.redirect(to, 303);
  })
  .get("/files/:job/:n", async (c) => {
    // A server-less deployment streams this from the mini's agent instead of the local disk.
    if (c.var.io?.jobFile) return c.var.io.jobFile(c);
    const key = c.req.param("n");
    // Only a file the job recorded, by its position in that list: nothing here can name a path.
    const job = /^(0|[1-9]\d{0,2})$/.test(key) ? await c.var.store.get(c.req.param("job")) : undefined;
    const file = job?.files[Number(key)];
    if (!job || !file) return c.text("Not found", 404);
    return sendMp3(
      c,
      `${c.var.store.dir(job)}/${file.stem}.mp3`,
      file.name,
      c.req.query("dl") !== undefined,
    );
  });

/** The half behind the cross-site guard: mounted under /api/. */
export const ytApi = new Hono<AppEnv>()
  .post("/yt/jobs", async (c) => {
    const form = await c.req.parseBody();
    const outcome = await startJob(
      c,
      String(form.url ?? ""),
      form.playlist != null,
    );
    if ("refuse" in outcome) {
      // An htmx request gets the refused region back, with the reason in it; anything else gets JSON.
      return c.req.header("hx-request")
        ? await fragment(<div id="job">{Notice(outcome.refuse)}</div>)
        : c.json({ error: outcome.refuse }, 400);
    }
    return c.req.header("hx-request") ? await jobFragment(c, outcome.job, outcome.status) : c.json(
      { id: outcome.job.id, status: outcome.job.status },
      outcome.status,
    );
  })
  .post("/yt/jobs/:id/cancel", async (c) => {
    const job = await c.var.runner.cancel(c.req.param("id"));
    return job ? await fragment(<JobBox base={c.var.cfg.basePath} job={job} />) : c.text("Not found", 404);
  })
  // Progress as `job` events, at most four a second and only when something changed. The last one
  // is followed by `close`, which makes htmx's SSE extension drop the connection for good.
  .get("/yt/jobs/:id/events", (c) => {
    // A server-less deployment passes the mini's stream through instead of polling local state.
    if (c.var.io?.jobEvents) return c.var.io.jobEvents(c);
    const { store, cfg } = c.var;
    const id = c.req.param("id");
    return streamSSE(c, async (stream) => {
      let sent = "";
      let open = true;
      stream.onAbort(() => {
        open = false;
      });
      while (open) {
        const job = await store.get(id);
        if (!job) return;
        if (job.updatedAt !== sent) {
          sent = job.updatedAt;
          await stream.writeSSE({
            event: "job",
            data: render(<JobBody base={cfg.basePath} job={job} />),
          });
          if (!ACTIVE.includes(job.status)) {
            return await stream.writeSSE({ event: "close", data: "" });
          }
        }
        await stream.sleep(250);
      }
    });
  });
