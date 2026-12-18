import { deepStrictEqual as eq, match, ok } from "node:assert/strict";
import { init } from "./index.tsx";
import { InstaboxError } from "./instabox/client.ts";
import { delegate, FakeYtdlp, htmx, id3, post, sse, testApp, until } from "./testkit.ts";
import { KILLED, YtdlpError } from "./jobs/ytdlp.ts";

const yt = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const ACTIVE = ["queued", "probing", "downloading", "converting"];

/** An htmx-less form POST, the way a script or a curl would send it. */
const plainPost = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(new URL(path, "http://pocket-mini.test"), {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
  });

async function ended(
  deps: {
    store: { get(id: string): { status: string } | undefined | Promise<{ status: string } | undefined> };
  },
  id: string,
): Promise<void> {
  await until(async () => {
    const job = await deps.store.get(id);
    return job !== undefined && !ACTIVE.includes(job.status);
  }, `job ${id} to end`);
}
const jobId = (res: Response) =>
  new URL(res.headers.get("HX-Push-Url")!, "http://pocket-mini.test").searchParams.get("job")!;

Deno.test("pages: the launcher, MP3 and SSH render with the PWA shell", async () => {
  const { app, deps } = testApp();
  for (const path of ["/", "/yt", "/ssh"]) {
    const res = await app.request(path);
    eq(res.status, 200, path);
    match(res.headers.get("content-type")!, /text\/html/);
    eq(res.headers.get("cache-control"), "no-store", "a page is never kept by a cache");
    eq(res.headers.get("x-content-type-options"), "nosniff");
    eq(res.headers.get("x-frame-options"), "DENY");
    const html = await res.text();
    match(html, /<html lang="en">/);
    ok(!html.includes("data-theme"), "the scheme follows the system; the page does not pin one");
    match(html, /name="color-scheme" content="light dark"/);
    match(html, /name="theme-color" content="#f4f4f5" media="\(prefers-color-scheme: light\)"/);
    match(html, /name="theme-color" content="#111113" media="\(prefers-color-scheme: dark\)"/);
    match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
    match(html, /name="apple-mobile-web-app-capable" content="yes"/);
    match(html, /rel="manifest" href="\/manifest\.webmanifest"/);
    match(html, /rel="apple-touch-icon" href="\/static\/icons\/apple-touch-icon\.png"/);
    match(html, /rel="stylesheet" href="\/static\/app\.css"/);
    match(html, /src="\/static\/htmx\.min\.js"/);
    match(html, /src="\/static\/sse\.min\.js"/);
    match(html, /serviceWorker\.register\("\/sw\.js"\)/);
  }
  ok((await (await app.request("/")).text()).includes("YouTube → MP3"));
  ok((await (await app.request("/yt")).text()).includes("Nothing here yet"), "no downloads yet");

  const ssh = await (await app.request("/ssh")).text();
  for (const name of ["dev", "build", "scratch", "archive", "render"]) ok(ssh.includes(name), name);
  for (const badge of ["Running", "Paused · idle", "Stopped", "Cooling down"]) ok(ssh.includes(badge), badge);
  ok(ssh.includes(">Paused</span>"), "paused by hand has no reason after it");
  match(ssh, /Cooling down until \d\d:\d\d \(9m\)/);
  match(ssh, /May pause after ~30m quiet/);
  match(ssh, /Run cap: \d+h \d+m left/);
  match(ssh, /<button[^>]*hx-post="\/api\/ssh\/boxes\/m_build\/warm"[^>]*>Wake</);
  match(
    ssh,
    /<button[^>]*hx-post="\/api\/ssh\/boxes\/m_render\/warm"[^>]*disabled[^>]*>Wake</,
    "no waking a cooling box",
  );
  match(ssh, /<button[^>]*hx-post="\/api\/ssh\/boxes\/m_scratch\/warm"[^>]*>Wake</);
  match(ssh, /<button[^>]*hx-post="\/api\/ssh\/boxes\/m_archive\/start"[^>]*>Start</);
  match(ssh, /<button[^>]*hx-post="\/api\/ssh\/boxes\/m_dev\/lease"[^>]*>Stay awake</);
  ok(!ssh.includes("/m_dev/warm"), "a running box gets Stay awake, not Wake");
  ok(
    !ssh.includes(">Resume<") && !ssh.includes(">Sleep<") && !ssh.includes(">Release<"),
    "no pause, resume or release",
  );
  match(ssh, /<button[^>]*hx-post="\/api\/ssh\/boxes\/m_dev\/ssh-token"[^>]*>SSH command</);
  ok(
    !ssh.includes("/m_archive/warm"),
    "a stopped box gets Start, not Wake",
  );
  match(ssh, /setInterval\(\(\)=>\{if\(!document\.hidden\)htmx\.trigger/);
  match(ssh, /<div id="boxes" hx-get="\/ssh\/boxes" hx-trigger="refresh" hx-swap="innerHTML">/);

  eq((await app.request("/nope")).status, 404);
  eq((await app.request("/api/yt/jobs/nope/cancel", { method: "POST", headers: htmx })).status, 404);

  // Names and titles are text, never markup.
  deps.instabox.get("m_dev");
  (deps.instabox as unknown as { set(id: string, patch: unknown): void }).set("m_dev", {
    name: "<script>alert(1)</script>",
  });
  const xss = await (await app.request("/ssh")).text();
  ok(xss.includes("&lt;script&gt;alert(1)&lt;/script&gt;"), "escaped");
  ok(!xss.includes("<script>alert(1)"), "not executable");
});

Deno.test("static: the shell's files, and nothing outside static/", async () => {
  const { app } = testApp();
  const css = await app.request("/static/app.css");
  eq(css.status, 200);
  match(css.headers.get("content-type")!, /text\/css/);
  ok((await css.text()).includes(".btn"));
  for (
    const path of [
      "/sw.js",
      "/manifest.webmanifest",
      "/static/htmx.min.js",
      "/static/sse.min.js",
      "/static/icons/icon-192.png",
    ]
  ) {
    const res = await app.request(path);
    eq(res.status, 200, path);
    await res.arrayBuffer();
  }
  eq((await app.request("/manifest.webmanifest")).headers.get("content-type"), "application/manifest+json");
  match(await (await app.request("/manifest.webmanifest")).text(), /"share_target"/);
  match(await (await app.request("/sw.js")).text(), /self\.addEventListener\("fetch"/);

  for (
    const path of [
      "/deno.json",
      "/src/app.ts",
      "/static/",
      "/static/../deno.json",
      "/static/..%2Fdeno.json",
      "/static/%2e%2e/deno.json",
      "/static/icons/../../deno.json",
      "/static/..%5Cdeno.json",
      "/static/nope.css",
    ]
  ) {
    const res = await app.request(path);
    eq(res.status, 404, path);
    ok(!(await res.text()).includes('"tasks"'), `${path} must not read a file`);
  }

  const head = await app.request("/static/htmx.min.js", { method: "HEAD" });
  eq(head.status, 200);
  eq(await head.text(), "");
  ok(head.headers.get("content-length"));
  const full = await app.request("/static/htmx.min.js");
  const since = full.headers.get("last-modified")!;
  await full.text();
  eq((await app.request("/static/htmx.min.js", { headers: { "if-modified-since": since } })).status, 304);

  const range = await app.request("/static/app.css", { headers: { range: "bytes=0-9" } });
  eq(range.status, 206);
  eq(
    range.headers.get("content-range"),
    `bytes 0-9/${(await app.request("/static/app.css", { method: "HEAD" })).headers.get("content-length")}`,
  );
  eq((await range.arrayBuffer()).byteLength, 10);
});

Deno.test("guard: a request another site made the browser send is refused", async () => {
  const hanging = new FakeYtdlp();
  hanging.script = (_dir, _url, _pl, _on, signal) =>
    new Promise((resolve) => signal?.addEventListener("abort", () => resolve(KILLED)));
  const { app, deps, store } = testApp({ ytdlp: hanging });
  const cross = { "sec-fetch-site": "cross-site" };
  const cases: [string, RequestInit][] = [
    ["/api/yt/jobs", {
      method: "POST",
      body: new URLSearchParams({ url: yt("aaaaaaaaaaa") }),
      headers: { "content-type": "application/x-www-form-urlencoded", ...cross },
    }],
    ["/api/yt/jobs/abc/cancel", { method: "POST", headers: cross }],
    ["/api/yt/jobs/abc/events", { headers: cross }],
    ["/api/ssh/boxes/m_build/warm", { method: "POST", headers: cross }],
    ["/api/ssh/boxes/m_archive/start", { method: "POST", headers: cross }],
    ["/api/ssh/boxes/m_dev/lease", { method: "POST", headers: cross }],
    ["/api/ssh/boxes/m_dev/ssh-token", { method: "POST", headers: cross }],
  ];
  for (const [path, init] of cases) {
    const res = await app.request(path, init);
    eq(res.status, 403, `${init.method} ${path}`);
    await res.text();
  }
  eq(store.all().length, 0, "no download was started");
  eq(deps.leases.active("m_dev"), undefined, "nothing was woken or held");
  eq(
    (await (deps.instabox as unknown as { get(id: string): Promise<{ state: string }> }).get("m_build"))
      .state,
    "suspended",
  );

  // Our own pages (same-origin), a typed URL or a share (none), and a same-site page: allowed.
  let expected = 201; // the first starts the job; the rest join it
  for (const site of ["same-origin", "none", "same-site", undefined]) {
    const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
    if (site) headers["sec-fetch-site"] = site;
    const res = await app.request("/api/yt/jobs", {
      method: "POST",
      body: new URLSearchParams({ url: yt("aaaaaaaaaaa") }),
      headers,
    });
    eq(res.status, expected, String(site));
    expected = 200;
    await res.text();
  }
  eq(store.all().length, 1, "all four were the same link, so one job");
  const page = await app.request("/yt", { headers: cross });
  eq(page.status, 200, "reading a page is harmless");
});

Deno.test("jobs: htmx gets the live region and an address to push; anything else gets JSON", async () => {
  const { app, deps, store } = testApp();
  const res = await app.request(
    "/api/yt/jobs",
    post("/api/yt/jobs", { url: "https://youtu.be/dQw4w9WgXcQ", playlist: "1" }),
  );
  eq(res.status, 201);
  eq(res.headers.get("HX-Push-Url"), `/yt?job=${jobId(res)}`);
  const html = await res.text();
  ok(
    html.startsWith(`<div id="job" sse-connect="/api/yt/jobs/${jobId(res)}/events" sse-close="close">`),
    html.slice(0, 90),
  );
  ok(html.includes('sse-swap="job"'));
  ok(!html.includes(">Done</span>"), "still under way when the first fragment is drawn");
  match(html, /badge-(ghost|info|warning)">(Queued|Looking up|Downloading|Converting to mp3)<\/span>/);
  match(html, /hx-post="\/api\/yt\/jobs\/[0-9a-f]{12}\/cancel"[^>]*>\s*<button[^>]*>Cancel</);
  await ended(deps, jobId(res));
  eq((await store.get(jobId(res)))!.playlist, true);

  // The same link while it runs is the same job, never a second download.
  const slow = new FakeYtdlp();
  slow.script = (_dir, _url, _playlist, _onProgress, signal) =>
    new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(KILLED));
      setTimeout(() => resolve({ code: 0, signal: null, stderr: "" }), 30_000);
    });
  const { app: app2, deps: deps2 } = testApp({ ytdlp: slow, dataDir: deps.cfg.dataDir });
  const first = await app2.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("ccccccccccc") }));
  eq(first.status, 201);
  await until(() => slow.calls.running === 1, "the download to start");
  const second = await app2.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("ccccccccccc") }));
  eq(second.status, 200, "joined, not created");
  eq(jobId(second), jobId(first));
  eq(slow.calls.download, 1);
  await (await app2.request(`/api/yt/jobs/${jobId(first)}/cancel`, { method: "POST", headers: htmx })).text();
  await ended(deps2, jobId(first));
  const third = await app2.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("ccccccccccc") }));
  eq(third.status, 201, "once it is no longer running, the link starts a new job");
  await (await app2.request(`/api/yt/jobs/${jobId(third)}/cancel`, { method: "POST", headers: htmx })).text();
  await ended(deps2, jobId(third));

  const json = await app.request("/api/yt/jobs", plainPost("/api/yt/jobs", { url: yt("bbbbbbbbbbb") }));
  eq(json.status, 201);
  eq(json.headers.get("HX-Push-Url"), null);
  eq(Object.keys(await json.json()).sort(), ["id", "status"]);
  await ended(
    deps,
    (store.active(yt("bbbbbbbbbbb")) ?? store.all().find((j) => j.url === yt("bbbbbbbbbbb")))!.id,
  );

  const why = "That is not a YouTube link, or an 11-character video id.";
  for (
    const url of [
      "https://example.com/x",
      "file:///etc/passwd",
      "--exec=touch /tmp/x",
      "http://169.254.169.254/",
      "",
    ]
  ) {
    const bad = await app.request("/api/yt/jobs", plainPost("/api/yt/jobs", { url }));
    eq(bad.status, 400, JSON.stringify(url));
    eq((await bad.json()).error, why);
    const asFragment = await app.request("/api/yt/jobs", post("/api/yt/jobs", { url }));
    eq(asFragment.status, 200, "htmx swaps the region either way");
    const text = await asFragment.text();
    ok(text.includes('<div id="job">') && text.includes(why), JSON.stringify(url));
    ok(asFragment.headers.get("HX-Push-Url") === null, "and the address does not move");
  }
  eq(store.all().length, 2, "nothing was started for any of them");

  // A tenth of the waiting limit is plenty here; the limit itself is the store's.
  const { MAX_WAITING } = await import("./jobs/store.ts");
  const blocker = new FakeYtdlp();
  blocker.script = (_dir, _url, _pl, _on, signal) =>
    new Promise((resolve) => signal?.addEventListener("abort", () => resolve(KILLED)));
  const { app: app3, deps: deps3 } = testApp({ ytdlp: blocker, dataDir: Deno.makeTempDirSync() });
  await app3.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("ddddddddddd") }));
  await until(() => blocker.calls.running === 1, "the blocker to start");
  const ids = new Set<string>();
  for (let i = 0; i < MAX_WAITING; i++) {
    ids.add(
      jobId(
        await app3.request(
          "/api/yt/jobs",
          post("/api/yt/jobs", { url: yt(`zzzzzzzzz${String(i).padStart(2, "0")}`) }),
        ),
      ),
    );
  }
  eq(ids.size, MAX_WAITING);
  const full = await app3.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("yyyyyyyyyyy") }));
  eq(full.status, 200);
  ok((await full.text()).includes("Too many downloads are already waiting"));
  await (await app3.request(`/api/yt/jobs/${[...ids][0]}/cancel`, { method: "POST", headers: htmx })).text();
  const freed = await app3.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("yyyyyyyyyyy") }));
  eq(freed.status, 201, "a place freed up");
  await (await app3.request(`/api/yt/jobs/${jobId(freed)}/cancel`, { method: "POST", headers: htmx })).text();
  void deps3;
});

Deno.test("jobs: a finished file shows the tags read back from its own mp3", async () => {
  const fake = new FakeYtdlp();
  fake.script = async (dir, url, playlist, onProgress) => {
    const res = await new FakeYtdlp().script(dir, url, playlist, onProgress);
    const path = `${dir}/aaaaaaaaaaa.mp3`;
    await Deno.writeFile(
      path,
      new Uint8Array([...id3({ TPE1: "Lab Singers", TYER: "2024" }), ...(await Deno.readFile(path))]),
    );
    return res;
  };
  const { app, deps, store } = testApp({ ytdlp: fake });
  const id = jobId(await app.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("aaaaaaaaaaa") })));
  await ended(deps, id);
  eq((await store.get(id))!.files[0].tags, "Lab Singers · 2024");
  ok((await (await app.request(`/yt?job=${id}`)).text()).includes("Tagged: Lab Singers · 2024"));
  // Kept with the job, so it is still on the page after a restart.
  const onDisk = JSON.parse(await Deno.readTextFile(`${deps.cfg.dataDir}/jobs/${id}/meta.json`));
  eq(onDisk.files[0].tags, "Lab Singers · 2024");
});

Deno.test("jobs: progress streams as job events and ends with close", async () => {
  const fake = new FakeYtdlp();
  fake.script = async (dir, _url, _playlist, onProgress) => {
    onProgress({ kind: "download", file: "aaaaaaaaaaa", percent: 25, speed: "1.00MiB/s", eta: "00:03" });
    await new Promise((r) => setTimeout(r, 400));
    onProgress({ kind: "download", file: "aaaaaaaaaaa", percent: 75, speed: "2.00MiB/s", eta: "00:01" });
    await new Promise((r) => setTimeout(r, 400));
    onProgress({ kind: "postprocess" });
    await new Promise((r) => setTimeout(r, 400));
    await Deno.writeTextFile(`${dir}/aaaaaaaaaaa.mp3`, "x".repeat(1234));
    return { code: 0, signal: null, stderr: "" };
  };
  const { app, deps } = testApp({ ytdlp: fake });
  const id = jobId(await app.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("aaaaaaaaaaa") })));
  await until(async () => (await deps.store.get(id))?.status === "downloading", "the download to start");

  const frames = await sse(await app.request(`/api/yt/jobs/${id}/events`));
  eq(frames[0][0], "job");
  ok(frames.length <= 8, `at most four a second, got ${frames.length} frames`);
  const joined = frames.map((f) => f[1]).join("\n");
  ok(joined.includes('value="25"') && joined.includes('value="75"'), "the bar moved");
  ok(
    joined.includes("25% · 1.00MiB/s · left 00:03") && joined.includes("75% · 2.00MiB/s · left 00:01"),
    joined.slice(0, 400),
  );
  ok(!joined.includes("file 1 of"), "one file: no counting");
  ok(joined.includes("Converting to mp3"));
  eq(frames.at(-1)![0], "close");
  const final = frames.at(-2)![1];
  ok(final.includes(">Done</span>"));
  ok(final.includes(`<audio controls="" preload="none" src="/yt/files/${id}/0" class="w-full"></audio>`));
  ok(final.includes(`href="/yt/files/${id}/0?dl=1" download="Warm Tone.mp3"`));
  ok(final.includes(">Save · 1 KB</a>"));
  ok(final.includes(`hx-get="/yt/recent" hx-trigger="load" hx-target="#recent"`), "the list below refreshes");
  ok(!final.includes("Cancel"), "nothing left to cancel");

  // A finished job: one event, then close. An unknown one: nothing.
  eq((await sse(await app.request(`/api/yt/jobs/${id}/events`))).map((f) => f[0]), ["job", "close"]);
  eq((await sse(await app.request("/api/yt/jobs/nope/events"))).length, 0);
  const page = await (await app.request(`/yt?job=${id}`)).text();
  ok(page.includes('<div id="job"><div'), "shown without opening a stream");
  ok(!page.includes("sse-connect"));
  ok(
    page.includes(`<a class="block truncate text-sm font-medium" href="/yt?job=${id}">Warm Tone</a>`),
    "and listed under recent",
  );

  // A playlist counts its files.
  const list = new FakeYtdlp();
  list.probeResult = () => ({
    title: "Two",
    entries: [{ id: "aaaaaaaaaaa", title: "A" }, { id: "bbbbbbbbbbb", title: "B" }],
  });
  list.script = async (dir, _url, playlist, onProgress) => {
    for (const [n, id] of ["aaaaaaaaaaa", "bbbbbbbbbbb"].entries()) {
      onProgress({ kind: "download", file: `00${n + 1} - ${id}`, percent: 10 });
      await Deno.writeTextFile(`${dir}/${playlist ? `00${n + 1} - ` : ""}${id}.mp3`, "x");
    }
    return { code: 0, signal: null, stderr: "" };
  };
  const { app: app2 } = testApp({ ytdlp: list });
  const pl = jobId(
    await app2.request(
      "/api/yt/jobs",
      post("/api/yt/jobs", { url: yt("aaaaaaaaaaa") + "&list=PL1", playlist: "1" }),
    ),
  );
  const plFrames = await sse(await app2.request(`/api/yt/jobs/${pl}/events`));
  ok(plFrames.map((f) => f[1]).join("\n").match(/file \d of 2/) !== null, "file k of n");
  ok(plFrames.at(-2)![1].includes("2 files"));
});

Deno.test("jobs: cancel from the page, and a failure shows its reason with a way back", async () => {
  const fake = new FakeYtdlp();
  fake.script = (_dir, _url, _pl, _on, signal) =>
    new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(KILLED));
      setTimeout(() => resolve({ code: 0, signal: null, stderr: "" }), 30_000);
    });
  const { app, store } = testApp({ ytdlp: fake });
  const id = jobId(await app.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("aaaaaaaaaaa") })));
  await until(() => fake.calls.running === 1, "the download to start");
  const res = await app.request(`/api/yt/jobs/${id}/cancel`, { method: "POST", headers: htmx });
  eq(res.status, 200);
  const html = await res.text();
  ok(html.startsWith('<div id="job">') && !html.includes("sse-connect"), "a finished region: no stream");
  ok(html.includes("Cancelled") && html.includes("Try again"));
  ok(html.includes(`name="url" value="${yt("aaaaaaaaaaa")}"`), "the form carries the same link");
  eq((await store.get(id))!.status, "cancelled");

  // Try again is the same form as the first time.
  const retryId = jobId(await app.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("aaaaaaaaaaa") })));
  eq(retryId === id, false, "a new job");
  await until(() => fake.calls.running === 1, "the retry to start");
  await (await app.request(`/api/yt/jobs/${retryId}/cancel`, { method: "POST", headers: htmx })).text();

  fake.probe = () =>
    Promise.reject(
      new YtdlpError(
        "Private or members-only: YouTube will not serve it.",
        "[youtube] a: Private video",
      ),
    );
  const failedId = jobId(await app.request("/api/yt/jobs", post("/api/yt/jobs", { url: yt("bbbbbbbbbbb") })));
  const failed = await sse(await app.request(`/api/yt/jobs/${failedId}/events`));
  const last = failed.at(-2)![1];
  ok(last.includes('role="alert"') && last.includes("Private or members-only: YouTube will not serve it."));
  ok(last.includes("[youtube] a: Private video"), "the raw reason is kept too");
  ok(last.includes(">Failed</span>"));
});

Deno.test("media: audio/mpeg with byte ranges, only for a file the job recorded", async () => {
  const { app, store } = testApp();
  const job = await store.create(yt("aaaaaaaaaaa"), false);
  await Deno.writeFile(
    `${store.dir(job)}/aaaaaaaaaaa.mp3`,
    Uint8Array.from({ length: 100 }, (_, i) => i),
  );
  await Deno.writeTextFile(`${store.dir(job)}/secret.txt`, "not a download");
  store.update(job.id, {
    status: "done",
    files: [{ stem: "aaaaaaaaaaa", name: "Töne — test.mp3", size: 100 }],
  });
  const url = `/yt/files/${job.id}/0`;

  const full = await app.request(url);
  eq(full.status, 200);
  eq(full.headers.get("content-type"), "audio/mpeg");
  eq(full.headers.get("accept-ranges"), "bytes");
  eq(full.headers.get("cache-control"), "no-store");
  eq(
    full.headers.get("content-disposition"),
    "inline; filename=\"T_ne _ test.mp3\"; filename*=UTF-8''T%C3%B6ne%20%E2%80%94%20test.mp3",
  );
  eq([...new Uint8Array(await full.arrayBuffer())].length, 100);

  const range = async (header: string) => {
    const res = await app.request(url, { headers: { range: header } });
    return {
      status: res.status,
      contentRange: res.headers.get("content-range"),
      length: res.headers.get("content-length"),
      body: [...new Uint8Array(await res.arrayBuffer())],
    };
  };
  eq(
    await range("bytes=0-1"),
    { status: 206, contentRange: "bytes 0-1/100", length: "2", body: [0, 1] },
    "what iOS opens with",
  );
  const middle = await range("bytes=10-");
  eq(middle.status, 206);
  eq(middle.contentRange, "bytes 10-99/100");
  eq(middle.length, "90");
  eq(middle.body, Array.from({ length: 90 }, (_, i) => i + 10));
  eq((await range("bytes=-5")).body, [95, 96, 97, 98, 99], "a suffix");
  eq((await range("bytes=40-44")).body, [40, 41, 42, 43, 44], "mid-file");
  eq((await range("bytes=95-200")).contentRange, "bytes 95-99/100", "end past the file is clamped");

  const past = await app.request(url, { headers: { range: "bytes=500-600" } });
  eq(past.status, 416);
  eq(past.headers.get("content-range"), "bytes */100");
  await past.text();

  const head = await app.request(url, { method: "HEAD" });
  eq(head.status, 200);
  eq(head.headers.get("content-length"), "100");
  eq(await head.text(), "");

  const save = await app.request(`${url}?dl=1`);
  ok(save.headers.get("content-disposition")!.startsWith('attachment; filename="T_ne _ test.mp3"'));
  await save.text();

  for (
    const bad of [
      `/yt/files/${job.id}/1`,
      `/yt/files/${job.id}/-1`,
      `/yt/files/${job.id}/x`,
      `/yt/files/${job.id}/..%2Fmeta.json`,
      `/yt/files/nope/0`,
      `/yt/files//0`,
    ]
  ) {
    const res = await app.request(bad);
    eq(res.status, 404, bad);
    await res.text();
  }
});

Deno.test("share: the Android share target and the iOS Shortcut", async () => {
  const { app, store } = testApp();
  const form = new FormData();
  form.set("url", "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  form.set("title", "Shared from the app");
  form.set("text", "look at this");
  const res = await app.request("/yt/share", { method: "POST", body: form });
  eq(res.status, 303, "a redirect, so a refresh does not post again");
  const location = res.headers.get("location")!;
  match(location, /^\/yt\?job=[0-9a-f]{12}$/);
  eq((await store.get(location.slice(-12)))!.url, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  const page = await app.request(location);
  eq(page.status, 200);
  ok((await page.text()).includes("Warm Tone"), "landed on the job");

  const other = new FormData();
  other.set("text", "https://example.com/x");
  const refused = await app.request("/yt/share", { method: "POST", body: other });
  eq(
    refused.headers.get("location"),
    `/yt?err=${encodeURIComponent("That is not a YouTube link, or an 11-character video id.")}`,
  );

  // ?url= fills the form in and submits it by itself, but only for a link we would accept.
  const shortcut = await (await app.request(`/yt?url=${encodeURIComponent("https://youtu.be/_-AbCdEfGhI")}`))
    .text();
  ok(shortcut.includes('hx-trigger="load, submit"'));
  ok(shortcut.includes('value="https://youtu.be/_-AbCdEfGhI"'));
  const stray = await (await app.request("/yt?url=https%3A%2F%2Fexample.com%2Fx")).text();
  ok(stray.includes('hx-trigger="submit"') && !stray.includes("example.com"), "nothing is started for it");
  ok((await (await app.request("/yt?err=Nope")).text()).includes("Nope"));
});

Deno.test("ssh: wake streams its steps, then the list refreshes", async () => {
  const { app, deps } = testApp();
  const res = await app.request("/api/ssh/boxes/m_build/warm", { method: "POST", headers: htmx });
  eq(res.status, 200);
  const html = await res.text();
  ok(html.includes('sse-connect="/api/ssh/boxes/m_build/events" sse-close="close"'));
  ok(html.includes("Wake build"));
  ok(html.includes('sse-swap="log" hx-swap="beforeend"'));
  ok(html.includes('hx-trigger="sse:refresh" hx-target="#boxes"'), "the cards reload when it is over");

  const frames = await sse(await app.request("/api/ssh/boxes/m_build/events"));
  const kinds = frames.map((f) => f[0]);
  eq(kinds[0], "log");
  eq(kinds.slice(-2), ["refresh", "close"]);
  const log = frames.map((f) => f[1]).join("\n");
  for (
    const step of [
      "Waking (it paused itself)…",
      "Awake in ",
      "Pinging the exec path…",
      "Answered &quot;warm&quot; in ",
      "Keeping it up for 30 min…",
      "Up until ",
      "ssh in now.",
    ]
  ) {
    ok(log.includes(step), step);
  }
  ok(
    log.includes('<li class="text-success flex gap-2"><span aria-hidden="true">✓</span>'),
    "a good step is marked",
  );
  eq(typeof deps.leases.active("m_build"), "string", "the lease was remembered");
  eq(
    (await sse(await app.request("/api/ssh/boxes/m_build/events"))).length,
    frames.length,
    "a late joiner sees the same steps",
  );

  eq((await app.request("/api/ssh/boxes/m_nope/events")).status, 204, "nothing to stream");
  const list = await (await app.request("/ssh/boxes")).text();
  ok(list.includes("Up until ") && list.includes(">Stay awake</button>"));
  ok(!list.includes(">Release<"), "no Release after a wake");
  // build is now running (woken); Wake remains for scratch and render (cooling); archive has Start; dev/build have Stay awake.
  ok(
    (list.match(/>Wake</g) ?? []).length === 2,
    "scratch and render still show Wake; build is running so it does not",
  );
  ok(list.includes('hx-post="/api/ssh/boxes/m_build/lease"'));
  eq((list.match(/>Stay awake</g) ?? []).length, 2, "dev and the newly woken build");

  // Wake brings a hand-paused box back, then finishes the same steps.
  match(
    await (await app.request("/api/ssh/boxes/m_scratch/warm", { method: "POST", headers: htmx })).text(),
    /Wake scratch/,
  );
  const resumed = (await sse(await app.request("/api/ssh/boxes/m_scratch/events"))).map((f) => f[1]).join(
    "\n",
  );
  ok(resumed.includes("Resuming (it was paused by hand)…") && resumed.includes("ssh in now."));
  match(
    await (await app.request("/api/ssh/boxes/m_archive/start", { method: "POST", headers: htmx })).text(),
    /Start archive/,
  );
  const started = (await sse(await app.request("/api/ssh/boxes/m_archive/events"))).map((f) => f[1]).join(
    "\n",
  );
  ok(started.includes("Starting (it was stopped)…") && started.includes("Started in "));

  // A cooling-down box: said at once, and nothing is tried.
  await (await app.request("/api/ssh/boxes/m_render/warm", { method: "POST", headers: htmx })).text();
  const cooling = await sse(await app.request("/api/ssh/boxes/m_render/events"));
  eq(cooling.length, 3, "one line, refresh, close");
  match(cooling[0][1], /Cooling down until \d\d:\d\d \(9 min\)\. Nothing can wake it before then\./);
  ok(cooling[0][1].includes("text-warning"));
});

Deno.test("ssh: stay awake and the SSH command", async () => {
  const { app, deps } = testApp();
  const before = await (await app.request("/ssh/boxes")).text();
  eq((before.match(/>Stay awake</g) ?? []).length, 1, "only a running box can stay awake");
  eq(before.includes(">Release</button>"), false);

  const on = await app.request("/api/ssh/boxes/m_dev/lease", { method: "POST", headers: htmx });
  eq(on.status, 200);
  const held = await on.text();
  ok(held.includes("Up until ") && held.includes(">Stay awake</button>"));
  eq((held.match(/>Stay awake</g) ?? []).length, 1, "Stay awake renews; it does not disappear");
  eq(typeof deps.leases.active("m_dev"), "string");
  ok(!held.includes("May pause after"), "the up-until clock replaces the idle hint");

  // A box that is down by hand: refused, and the refusal lands in the notice at the top.
  const refused = await app.request("/api/ssh/boxes/m_archive/lease", { method: "POST", headers: htmx });
  eq(refused.headers.get("HX-Retarget"), "#notice");
  eq(refused.headers.get("HX-Reswap"), "innerHTML");
  ok((await refused.text()).includes("The box is not running. Wake it first."));
  eq(deps.leases.active("m_archive"), undefined);

  const cmd = await app.request("/api/ssh/boxes/m_archive/ssh-token", { method: "POST", headers: htmx });
  eq(cmd.status, 200);
  const text = await cmd.text();
  ok(text.includes("SSH command · archive"));
  match(text, /<code>ssh -p 22 ibssh_[a-z]{26}@ssh\.instabox\.sh<\/code>/);
  ok(text.includes("navigator.clipboard.writeText"));
  ok(text.includes("Works until ") && text.includes("Host key SHA256:"));
  ok(text.includes("shown only this once"));
  // ... and it is: nothing on disk holds it.
  const token = /ibssh_[a-z]{26}/.exec(text)![0];
  for (const entry of Deno.readDirSync(deps.cfg.dataDir)) {
    if (entry.isFile) {
      eq((await Deno.readTextFile(`${deps.cfg.dataDir}/${entry.name}`)).includes(token), false, entry.name);
    }
  }

  for (const id of ["..%2Fv1%2Fmachines", "m_dev%2Flease", "x", "M_DEV", "m_", "m_dev%20"]) {
    const res = await app.request(`/api/ssh/boxes/${id}/warm`, { method: "POST", headers: htmx });
    eq(res.status, 404, id);
    await res.text();
  }
});

Deno.test("ssh: an instabox that cannot be reached says so on the page", async () => {
  const { deps } = testApp();
  const down = delegate(deps.instabox, {
    list: () => Promise.reject(new InstaboxError("nope", "invalid_key", 401)),
  });
  const { app: app2 } = testApp({ instabox: down, dataDir: deps.cfg.dataDir });
  const page = await (await app2.request("/ssh")).text();
  ok(page.includes("The instabox API key is missing, invalid or expired."));
  ok(page.includes("No boxes on this account."));
  const { app: app3 } = testApp({
    instabox: delegate(deps.instabox, { list: () => Promise.reject(new TypeError("fetch failed")) }),
    dataDir: deps.cfg.dataDir,
  });
  ok((await (await app3.request("/ssh")).text()).includes("Unexpected problem: fetch failed"));
});

Deno.test("mount: under a BASE_PATH every URL moves with it", async () => {
  const { app } = testApp({ cfg: { basePath: "/tt" } });
  const page = await (await app.request("/tt/yt")).text();
  ok(page.includes('href="/tt/static/app.css"'));
  ok(page.includes('href="/tt/manifest.webmanifest"'));
  ok(page.includes('hx-post="/tt/api/yt/jobs"'));
  ok(page.includes('register("/tt/sw.js")'));
  ok(page.includes('href="/tt/yt"') && page.includes('href="/tt/ssh"') && page.includes('href="/tt/"'));
  eq((await app.request("/yt")).status, 404);
  eq((await app.request("/tt/static/app.css")).status, 200);
  eq((await app.request("/tt/manifest.webmanifest")).status, 200);
  eq((await app.request("/tt/sw.js")).status, 200);
  const res = await app.request("/tt/api/yt/jobs", post("/tt/api/yt/jobs", { url: yt("aaaaaaaaaaa") }));
  eq(res.status, 201);
  eq(res.headers.get("HX-Push-Url"), `/tt/yt?job=${jobId(res)}`);
  ok((await res.text()).includes(`sse-connect="/tt/api/yt/jobs/${jobId(res)}/events"`));
});

Deno.test("boot: index.tsx wiring loads what is on disk and sweeps at start", async () => {
  const dataDir = Deno.makeTempDirSync();
  const stale = new (await import("./jobs/store.ts")).JobStore(dataDir);
  const interrupted = await stale.create(yt("aaaaaaaaaaa"), false);
  stale.update(interrupted.id, { status: "downloading" });
  const old = await stale.create(yt("bbbbbbbbbbb"), false);
  stale.update(old.id, {
    status: "done",
    createdAt: new Date(Date.now() - 3 * 24 * 3600_000).toISOString(),
    files: [{ stem: "b", name: "b.mp3", size: 10 }],
  });
  await Deno.writeTextFile(`${stale.dir(old)}/b.mp3`, "0123456789");
  await stale.settled();
  await Deno.writeTextFile(`${dataDir}/leases.json`, JSON.stringify({ m_dev: Date.now() + 600_000 }));

  const { app, sweep } = await init(
    { ...(await import("./config.ts")).loadConfig({ INSTABOX_MOCK: "1" }), dataDir, jobTtlHours: 48 },
    new URL("../static/", import.meta.url).pathname,
  );
  const page = await (await app.request("/ssh")).text();
  ok(page.includes("Up until "), "a stay-awake window taken before the restart is still shown");
  const ytPage = await (await app.request("/yt")).text();
  ok(
    (await (await app.request(`/yt?job=${interrupted.id}`)).text()).includes("Interrupted"),
    "a job that was running when the server stopped",
  );
  ok(!ytPage.includes("bbbbbbbbbbb"), "a finished job past its age was swept at boot");
  await sweep();
});
