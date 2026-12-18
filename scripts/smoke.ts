/**
 * Real-runtime smoke test: the built Worker bundle under workerd (`wrangler dev`) against a live
 * agent with the mock instabox and a finished job seeded on disk. No yt-dlp and no YouTube — the
 * download path is covered by `src/split_test.ts`; this one asks what only the real runtime can
 * answer: does the bundle boot, do the assets come from the store, do the streams stream, do the
 * byte ranges cross, does FormData parse.
 *
 *   deno task smoke
 */
const AGENT_PORT = 3100;
const WORKER_PORT = 8788;
const TOKEN = "smoke-token";
const dataDir = ".smoke-data";
const base = `http://127.0.0.1:${WORKER_PORT}`;
const yt = (id: string) => `https://www.youtube.com/watch?v=${id}`;

// A finished job with one mp3, on the agent's disk before the agent boots.
const jobId = "smoketest01";
await Deno.remove(dataDir, { recursive: true }).catch(() => {});
await Deno.mkdir(`${dataDir}/jobs/${jobId}`, { recursive: true });
const mp3 = Uint8Array.from({ length: 200 }, (_, i) => i);
await Deno.writeFile(`${dataDir}/jobs/${jobId}/aAAAAAAAAAA.mp3`, mp3);
const now = new Date().toISOString();
await Deno.writeTextFile(
  `${dataDir}/jobs/${jobId}/meta.json`,
  JSON.stringify({
    id: jobId,
    url: yt("aAAAAAAAAAA"),
    playlist: false,
    status: "done",
    title: "Smoke Tone",
    createdAt: now,
    updatedAt: now,
    files: [{ stem: "aAAAAAAAAAA", name: "Smoke Tone.mp3", size: mp3.length }],
  }),
);

// 1. Build the Worker with MINI_URL pointed at the local agent.
const build = new Deno.Command(Deno.execPath(), {
  args: ["task", "worker"],
  env: { ...Deno.env.toObject(), MINI_URL: `http://127.0.0.1:${AGENT_PORT}` },
  stdout: "inherit",
  stderr: "inherit",
}).spawn();
if (!(await build.status).success) throw new Error("the worker build failed");

// 2. The agent, mock instabox, token auth on.
await Deno.writeTextFile("worker/.dev.vars", `MINI_TOKEN=${TOKEN}\n`);
const agent = new Deno.Command(Deno.execPath(), {
  args: [
    "run",
    "--allow-env",
    "--allow-read=.",
    "--allow-write=.",
    "--allow-net=api.instabox.sh,127.0.0.1",
    "src/agent.tsx",
  ],
  env: {
    ...Deno.env.toObject(),
    INSTABOX_MOCK: "1",
    MINI_TOKEN: TOKEN,
    PORT: String(AGENT_PORT),
    DATA_DIR: dataDir,
  },
  stdout: "inherit",
  stderr: "inherit",
}).spawn();

// 3. workerd, via wrangler, serving the built bundle and its assets.
const wrangler = new Deno.Command("npx", {
  args: [
    "-y",
    "wrangler@latest",
    "dev",
    "--config",
    "worker/wrangler.dev.jsonc",
    "--port",
    String(WORKER_PORT),
  ],
  env: { ...Deno.env.toObject(), CI: "true", WRANGLER_SEND_METRICS: "false" },
  stdout: "inherit",
  stderr: "inherit",
}).spawn();

let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "  ✓" : "  ✗"} ${what}${ok ? "" : ` — ${detail}`}`);
  if (!ok) failed++;
};
const text = async (
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: string; res: Response }> => {
  const res = await fetch(new URL(path, base), init);
  return { status: res.status, body: await res.text(), res };
};

try {
  // wrangler downloads, installs workerd and boots: give it a long leash.
  let up = false;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline && !up) {
    up = await fetch(new URL("/", base)).then((r) => r.ok).catch(() => false);
    if (!up) await new Promise((r) => setTimeout(r, 1000));
  }
  check("workerd is up", up);
  if (!up) throw new Error("wrangler dev never answered");

  const home = await text("/");
  check("home page renders", home.status === 200 && home.body.includes("YouTube → MP3"));

  const css = await fetch(new URL("/static/app.css", base));
  check(
    "app.css comes from the asset store",
    css.status === 200 && (css.headers.get("content-type") ?? "").includes("text/css"),
    `status ${css.status}`,
  );
  await css.text();

  const sw = await text("/sw.js");
  check("sw.js is served", sw.status === 200 && sw.body.includes("addEventListener"));

  // The recent list is server-rendered when it has entries, and refilled by htmx from the fragment.
  const ytPage = await text("/yt");
  check("the yt page lists the seeded download", ytPage.status === 200 && ytPage.body.includes("Smoke Tone"));
  const recent = await text("/yt/recent");
  check(
    "the recent fragment shows it too",
    recent.status === 200 && recent.body.includes("Smoke Tone"),
    recent.body.slice(0, 120),
  );

  // Progress stream: a finished job answers [job, close] through the pass-through.
  const events = await fetch(new URL(`/api/yt/jobs/${jobId}/events`, base));
  const eventText = await events.text();
  check(
    "the job stream passes through",
    events.status === 200 && eventText.includes("event: job") && eventText.includes("event: close"),
  );

  // The mp3, with a byte range and a Save, across the Worker.
  const full = await fetch(new URL(`/yt/files/${jobId}/0`, base));
  const bytes = new Uint8Array(await full.arrayBuffer());
  check(
    "the mp3 streams with its name",
    full.status === 200 && (full.headers.get("content-type") ?? "").includes("audio/mpeg") &&
      [...bytes].length === mp3.length,
  );
  const ranged = await fetch(new URL(`/yt/files/${jobId}/0`, base), { headers: { range: "bytes=0-9" } });
  const rangedBytes = new Uint8Array(await ranged.arrayBuffer());
  check(
    "byte ranges cross the Worker",
    ranged.status === 206 && rangedBytes.length === 10 && rangedBytes[0] === 0 && rangedBytes[9] === 9,
    `status ${ranged.status}`,
  );
  const save = await fetch(new URL(`/yt/files/${jobId}/0?dl=1`, base));
  check(
    "Save arrives as an attachment",
    save.headers.get("content-disposition")?.startsWith("attachment") === true,
  );
  await save.text();

  const sshPage = await text("/ssh");
  check("the ssh page renders the mock's boxes", sshPage.status === 200 && sshPage.body.includes("build"));

  // Wake through workerd: the panel, then the steps stream.
  const warm = await fetch(new URL("/api/ssh/boxes/m_build/warm", base), {
    method: "POST",
    headers: { "hx-request": "true", "sec-fetch-site": "same-origin" },
  });
  const warmText = await warm.text();
  check("wake answers with the live panel", warm.status === 200 && warmText.includes("sse-connect"));

  const steps = await fetch(new URL("/api/ssh/boxes/m_build/events", base));
  const stepsText = await steps.text();
  check(
    "the wake stream passes through",
    steps.status === 200 && stepsText.includes("event: log") && stepsText.includes("event: close"),
  );

  const guard = await fetch(new URL("/api/yt/jobs", base), {
    method: "POST",
    body: new URLSearchParams({ url: yt("bbbbbbbbbbb") }),
    headers: { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "cross-site" },
  });
  check("the cross-site guard still stands", guard.status === 403);
  await guard.text();

  const nope = await text("/nope");
  check("unknown paths are 404", nope.status === 404);

  console.log(failed === 0 ? "\nsmoke: all green\n" : `\nsmoke: ${failed} failed\n`);
  if (failed > 0) throw new Error("smoke failed");
} finally {
  wrangler.kill();
  agent.kill();
  await Deno.remove("worker/.dev.vars").catch(() => {});
}
