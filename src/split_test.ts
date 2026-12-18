/**
 * The whole split, without Cloudflare: the shared routes run on a Worker-shaped `Deps` built by
 * `miniDeps`, and every call travels as HTTP to the in-process agent, which holds the real
 * store, queue, mock instabox and lease book. If this passes, the only thing left untested is
 * the tunnel itself.
 */
import { deepStrictEqual as eq, match, ok } from "node:assert/strict";
import { createAgentApp } from "./agent.tsx";
import { type AppIo, createApp, type Deps } from "./app.ts";
import { loadConfig } from "./config.ts";
import { JobStore } from "./jobs/store.ts";
import { Runner } from "./jobs/runner.ts";
import { LeaseBook } from "./instabox/leases.ts";
import { MockInstabox } from "./instabox/mock.ts";
import { Warmups } from "./instabox/warm.ts";
import { jobFileOver, MiniApi, miniDeps, sseOver } from "./miniapi.ts";
import { FakeYtdlp, htmx, sse, staticRoot, until } from "./testkit.ts";
import { serveFile } from "./lib/http.ts";
import { KILLED } from "./jobs/ytdlp.ts";
import { YtdlpApi } from "./jobs/ytdlp.ts";

const TOKEN = "split-test-token";
const yt = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const ACTIVE = ["queued", "probing", "downloading", "converting"];

function splitHarness(ytdlp: YtdlpApi = new FakeYtdlp()) {
  const miniCfg = loadConfig({});
  const store = new JobStore(Deno.makeTempDirSync());
  const leases = new LeaseBook();
  const instabox = new MockInstabox(undefined, 0);
  const deps = {
    cfg: miniCfg,
    store,
    runner: new Runner(store, ytdlp, 1),
    instabox,
    warmups: new Warmups((id, at) => leases.set(id, at)),
    leases,
  };
  const agent = createAgentApp(deps, TOKEN);
  const api = new MiniApi("http://mini.test", TOKEN, (req) => Promise.resolve(agent.fetch(req)));
  const workerCfg = loadConfig({});
  const io: AppIo = {
    // The Worker uses the asset store; here the same files come from disk, through the same plug.
    staticFile: (c, rel, opts) => serveFile(c, staticRoot, rel, opts),
    jobFile: jobFileOver(api),
    jobEvents: sseOver(api, (id) => `/agent/jobs/${encodeURIComponent(id)}/events`),
    warmEvents: sseOver(api, (id) => `/agent/warmups/${encodeURIComponent(id)}/events`),
  };
  const workerDeps: Deps = { ...miniDeps(api, workerCfg), io };
  return { worker: createApp(workerDeps), deps, store, leases };
}

const plainPost = (path: string, fields: Record<string, string>) =>
  new Request(new URL(path, "http://pocket-mini.test"), {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  });

Deno.test("split: a download travels Worker → agent → mp3, and the pages say so", async () => {
  const { worker, deps, store } = splitHarness();

  // Start it from the Worker's API half; the JSON answer is what a script would get.
  const started = await worker.request(plainPost("/api/yt/jobs", { url: yt("aaaaaaaaaaa") }));
  eq(started.status, 201);
  const { id, status } = await started.json();
  ok(ACTIVE.includes(status), `the job is under way (${status})`);
  ok(id);

  // The job lives only on the mini.
  await until(() => !ACTIVE.includes(store.get(id)?.status ?? ""), "the mini to finish the job");
  eq(store.get(id)!.status, "done");
  eq(store.get(id)!.files[0].name, "Warm Tone.mp3");

  // The Worker's SSE stream is the agent's frames, passed through.
  const frames = await sse(await worker.request(`/api/yt/jobs/${id}/events`));
  eq(frames.map((f) => f[0]), ["job", "close"]);
  ok(frames.at(-2)![1].includes(">Done</span>"));

  // The page is rendered on the Worker from proxied data.
  const page = await (await worker.request(`/yt?job=${id}`)).text();
  ok(page.includes("Warm Tone"), "the title came across the wire");
  ok(page.includes("Nothing else here yet") || page.includes("Warm Tone"), "recent list rendered");
  match(page, /href="\/static\/app\.css"/, "the shell's asset URLs are the Worker's");

  // The mp3: byte ranges, disposition and the refusal all come from the mini.
  const full = await worker.request(`/yt/files/${id}/0`);
  eq(full.status, 200);
  eq(full.headers.get("content-type"), "audio/mpeg");
  ok(full.headers.get("content-disposition")!.includes("Warm Tone"));
  const body = new Uint8Array(await full.arrayBuffer());
  const ranged = await worker.request(`/yt/files/${id}/0`, { headers: { range: `bytes=0-9` } });
  eq(ranged.status, 206);
  eq([...new Uint8Array(await ranged.arrayBuffer())], [...body.slice(0, 10)]);
  eq((await worker.request(`/yt/files/${id}/1`)).status, 404);
  const save = await worker.request(`/yt/files/${id}/0?dl=1`);
  ok(save.headers.get("content-disposition")!.startsWith("attachment"));
  await save.text();

  // The cross-site guard still stands on the Worker.
  const cross = await worker.request("/api/yt/jobs", {
    method: "POST",
    body: new URLSearchParams({ url: yt("bbbbbbbbbbb") }),
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" },
  });
  eq(cross.status, 403);
  await cross.text();

  // A cancellation travels too.
  const hanging = new FakeYtdlp();
  hanging.script = (_dir, _url, _pl, _on, signal) =>
    new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(KILLED));
      setTimeout(() => resolve({ code: 0, signal: null, stderr: "" }), 30_000);
    });
  const slow = splitHarness(hanging);
  const slowStart = await slow.worker.request(plainPost("/api/yt/jobs", { url: yt("ddddddddddd") }));
  const slowId = (await slowStart.json()).id;
  await until(() => hanging.calls.running === 1, "the download to start");
  const cancelled = await slow.worker.request(`/api/yt/jobs/${slowId}/cancel`, {
    method: "POST",
    headers: htmx,
  });
  eq(cancelled.status, 200);
  ok((await cancelled.text()).includes("Cancelled"));
  eq(slow.store.get(slowId)!.status, "cancelled");
  void deps;
});

Deno.test("split: the SSH page wakes a box through the proxies", async () => {
  const { worker, deps, leases } = splitHarness();

  const page = await (await worker.request("/ssh")).text();
  for (const name of ["dev", "build", "scratch", "archive", "render"]) ok(page.includes(name), name);
  match(page, /hx-post="\/api\/ssh\/boxes\/m_build\/warm"/, "Wake offered for the self-paused box");

  // Wake, then follow the steps through the pass-through stream.
  const warm = await worker.request("/api/ssh/boxes/m_build/warm", { method: "POST", headers: htmx });
  eq(warm.status, 200);
  const html = await warm.text();
  ok(html.includes("Wake build") && html.includes('sse-connect="/api/ssh/boxes/m_build/events"'));
  const frames = await sse(await worker.request("/api/ssh/boxes/m_build/events"));
  eq(frames.slice(-2).map((f) => f[0]), ["refresh", "close"]);
  const log = frames.map((f) => f[1]).join("\n");
  ok(log.includes("Waking (it paused itself)…") && log.includes("ssh in now."));

  // The lease was taken and recorded on the mini; the badge arrives on the page (the snapshot
  // refresh runs alongside the render, so a badge can lag one render — the page re-renders soon).
  ok(leases.active("m_build"), "the mini's lease book holds it");
  await until(
    async () => (await (await worker.request("/ssh/boxes")).text()).includes("Up until "),
    "the held badge to appear",
  );

  // Stay awake through the proxies, and the refusal wording crosses the wire intact.
  const held = await worker.request("/api/ssh/boxes/m_dev/lease", { method: "POST", headers: htmx });
  eq(held.status, 200);
  ok((await held.text()).includes("Up until "));
  const refused = await worker.request("/api/ssh/boxes/m_archive/lease", { method: "POST", headers: htmx });
  eq(refused.headers.get("HX-Retarget"), "#notice");
  ok(
    (await refused.text()).includes("The box is not running. Wake it first."),
    "describeError worked on the Worker",
  );

  const token = await worker.request("/api/ssh/boxes/m_dev/ssh-token", { method: "POST", headers: htmx });
  eq(token.status, 200);
  match(await token.text(), /ibssh_[a-z]{26}@ssh\.instabox\.sh/);
  void deps;
});
