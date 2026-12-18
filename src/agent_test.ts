/** The agent's JSON surface: what the Worker's proxies (`miniapi.ts`) call over the tunnel. */
import { deepStrictEqual as eq, match, ok } from "node:assert/strict";
import { type AgentDeps, createAgentApp } from "./agent.tsx";
import { Instabox, InstaboxError } from "./instabox/client.ts";
import { LeaseBook } from "./instabox/leases.ts";
import { MockInstabox } from "./instabox/mock.ts";
import { delegate, FakeYtdlp, sse, until } from "./testkit.ts";
import { loadConfig } from "./config.ts";
import { Runner } from "./jobs/runner.ts";
import { JobStore } from "./jobs/store.ts";
import { Warmups } from "./instabox/warm.ts";
import { id3 } from "./testkit.ts";

const TOKEN = "test-token";
const yt = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const ACTIVE = ["queued", "probing", "downloading", "converting"];

const call = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Request =>
  new Request(new URL(path, "http://mini.test"), {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

function agentHarness(
  ytdlp = new FakeYtdlp(),
  instabox: Instabox = new MockInstabox(undefined, 0),
): { app: ReturnType<typeof createAgentApp>; deps: AgentDeps; store: JobStore; leases: LeaseBook } {
  const store = new JobStore(Deno.makeTempDirSync());
  const leases = new LeaseBook();
  const deps: AgentDeps = {
    cfg: loadConfig({}),
    store,
    runner: new Runner(store, ytdlp, 1),
    instabox,
    warmups: new Warmups((id, at) => leases.set(id, at)),
    leases,
  };
  return { app: createAgentApp(deps, TOKEN), deps, store, leases };
}

Deno.test("agent: nothing answers without the bearer token", async () => {
  const { app } = agentHarness();
  const paths = [
    ["GET", "/agent/jobs"],
    ["POST", "/agent/jobs"],
    ["GET", "/agent/boxes"],
    ["GET", "/agent/leases"],
  ];
  for (const [method, path] of paths) {
    const bare = await app.request(new URL(path, "http://mini.test"), { method });
    eq(bare.status, 401, `${method} ${path} without a token`);
    const wrong = await app.request(call(method, path, undefined, { authorization: "Bearer nope" }));
    eq(wrong.status, 401, `${method} ${path} with the wrong token`);
    await bare.text();
    await wrong.text();
  }
});

Deno.test("agent: create, follow, cancel and download a job", async () => {
  const { app, store } = agentHarness();
  const created = await app.request(call("POST", "/agent/jobs", { url: yt("aaaaaaaaaaa") }));
  eq(created.status, 201);
  const job = await created.json();
  ok(ACTIVE.includes(job.status), `create is also enqueue: it is under way (${job.status})`);
  await until(() => !ACTIVE.includes(store.get(job.id)?.status ?? ""), "the job to finish");

  const list = await (await app.request(call("GET", "/agent/jobs"))).json();
  eq(list.jobs.length, 1);
  eq(list.jobs[0].status, "done");
  eq(list.jobs[0].files[0].name, "Warm Tone.mp3");

  const one = await app.request(call("GET", `/agent/jobs/${job.id}`));
  eq(one.status, 200);
  eq((await one.json()).id, job.id);
  eq((await app.request(call("GET", "/agent/jobs/nope"))).status, 404);

  // The stream the Worker passes through, frames as the page expects them.
  const frames = await sse(await app.request(call("GET", `/agent/jobs/${job.id}/events`)));
  eq(frames.map((f) => f[0]), ["job", "close"]);
  ok(frames[0][1].includes(">Done</span>"));

  // The mp3, by position only, with byte ranges — the Worker forwards these headers untouched.
  const done = store.get(job.id)!;
  const mp3Path = `${store.dir(done)}/${done.files[0].stem}.mp3`;
  const bytes = new Uint8Array([...id3({ TPE1: "x" }), ...Array.from({ length: 50 }, (_, i) => i)]);
  await Deno.writeFile(mp3Path, bytes);
  const mp3 = await app.request(call("GET", `/agent/jobs/${job.id}/mp3/0`));
  eq(mp3.status, 200);
  eq(mp3.headers.get("content-type"), "audio/mpeg");
  ok(mp3.headers.get("content-disposition")!.includes("Warm Tone"));
  eq(new Uint8Array(await mp3.arrayBuffer()), bytes);
  const ranged = await app.request(
    call("GET", `/agent/jobs/${job.id}/mp3/0`, undefined, { range: "bytes=10-14" }),
  );
  eq(ranged.status, 206);
  eq(ranged.headers.get("content-range"), `bytes 10-14/${bytes.length}`);
  eq([...new Uint8Array(await ranged.arrayBuffer())], [...bytes.slice(10, 15)]);
  eq((await app.request(call("GET", `/agent/jobs/${job.id}/mp3/1`))).status, 404);
  eq((await app.request(call("GET", `/agent/jobs/nope/mp3/0`))).status, 404);
  await Deno.remove(mp3Path);

  // Cancel: a hanging download ends cancelled.
  const hanging = new FakeYtdlp();
  const { KILLED } = await import("./jobs/ytdlp.ts");
  hanging.script = (_dir, _url, _pl, _on, signal) =>
    new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(KILLED));
      setTimeout(() => resolve({ code: 0, signal: null, stderr: "" }), 30_000);
    });
  const slow = agentHarness(hanging);
  const slowJob = await (await slow.app.request(call("POST", "/agent/jobs", { url: yt("ccccccccccc") })))
    .json();
  await until(() => hanging.calls.running === 1, "the download to start");
  const cancelled = await slow.app.request(call("POST", `/agent/jobs/${slowJob.id}/cancel`));
  eq(cancelled.status, 200);
  eq((await cancelled.json()).status, "cancelled");
  eq((await slow.app.request(call("POST", "/agent/jobs/nope/cancel"))).status, 404);
});

Deno.test("agent: boxes, warm-ups, leases and ssh tokens", async () => {
  const { app, leases, deps } = agentHarness();
  const list = await (await app.request(call("GET", "/agent/boxes"))).json();
  eq(list.machines.length, 5, "the mock's cast");
  eq((await (await app.request(call("GET", "/agent/boxes/m_build"))).json()).name, "build");
  eq((await app.request(call("GET", "/agent/boxes/M_BUILD"))).status, 404);
  eq((await app.request(call("GET", "/agent/boxes/nope"))).status, 404);

  // Wake m_build (self-paused): the session fills, the lease is taken and recorded on the mini.
  eq((await app.request(call("POST", "/agent/boxes/m_build/warm"))).status, 204);
  await until(async () => (await deps.warmups.get("m_build"))?.done === true, "the wake to finish");
  const session = await (await app.request(call("GET", "/agent/warmups/m_build"))).json();
  ok(session.lines.some((l: { text: string }) => l.text.startsWith("Awake in")));
  eq(session.done, true);
  eq((await app.request(call("GET", "/agent/warmups/m_nope"))).status, 404);
  ok(leases.active("m_build"), "the lease book on the mini holds the window");

  // The book, served for the Worker's snapshot.
  const held = await (await app.request(call("GET", "/agent/leases"))).json();
  ok(held.held.m_build);

  // A lease taken through the API route, and an ssh token.
  const lease = await app.request(call("POST", "/agent/instabox/lease/m_dev", { ttlSeconds: 60 }));
  eq(lease.status, 200);
  match((await lease.json()).expiresAt, /^\d{4}-\d{2}-\d{2}T/);
  const refused = await app.request(call("POST", "/agent/instabox/lease/m_archive", { ttlSeconds: 60 }));
  eq(refused.status, 409);
  eq((await refused.json()).error.code, "machine_not_running");
  const token = await app.request(call("POST", "/agent/instabox/ssh-token/m_dev", { ttlSeconds: 3600 }));
  eq(token.status, 200);
  ok((await token.json()).command.startsWith("ssh -p 22 ibssh_"));

  // An instabox failure keeps its shape, so describeError works on the far side.
  const down = delegate(deps.instabox, {
    list: () => Promise.reject(new InstaboxError("nope", "invalid_key", 401)),
  });
  const failing = agentHarness(new FakeYtdlp(), down);
  const res = await failing.app.request(call("GET", "/agent/boxes"));
  eq(res.status, 401);
  eq((await res.json()).error, { code: "invalid_key", message: "nope" });
});
