import { deepStrictEqual as eq } from "node:assert/strict";
import { Runner } from "./runner.ts";
import { ACTIVE, type Job, JobStore } from "./store.ts";
import { FakeYtdlp, until } from "../testkit.ts";
import { KILLED, YtdlpError } from "./ytdlp.ts";

const yt = (id: string) => `https://www.youtube.com/watch?v=${id}`;
const MB = 1024 * 1024;

function fresh(concurrency = 1) {
  const dataDir = Deno.makeTempDirSync();
  const store = new JobStore(dataDir);
  const ytdlp = new FakeYtdlp();
  return { dataDir, store, ytdlp, runner: new Runner(store, ytdlp, concurrency) };
}
const dirNames = (dataDir: string, id: string) => {
  try {
    return [...Deno.readDirSync(`${dataDir}/jobs/${id}`)].map((e) => e.name).sort();
  } catch {
    return []; // the whole directory is gone
  }
};

Deno.test("store: a job is on disk as soon as it exists, and comes back after a restart", async () => {
  const { store, dataDir } = await fresh();
  const job = await store.create(yt("aaaaaaaaaaa"), true);
  const meta = await Deno.readTextFile(`${dataDir}/jobs/${job.id}/meta.json`);
  eq(JSON.parse(meta).id, job.id);

  store.update(job.id, { title: "Warm Tone", playlist: false, status: "done" });
  await store.settled();
  eq(JSON.parse(await Deno.readTextFile(`${dataDir}/jobs/${job.id}/meta.json`)).title, "Warm Tone");

  const again = new JobStore(dataDir);
  await again.load();
  eq(again.get(job.id), { ...job, status: "done", updatedAt: again.get(job.id)!.updatedAt });
});

Deno.test("store: a job that was running when the process died is interrupted, and its partial files are gone", async () => {
  const { store, dataDir } = await fresh();
  const job = await store.create(yt("aaaaaaaaaaa"), false);
  store.update(job.id, { status: "downloading", progress: { percent: 40 } });
  await store.settled();
  await Deno.writeTextFile(`${store.dir(job)}/aaaaaaaaaaa.webm.part`, "half");
  await Deno.writeTextFile(`${store.dir(job)}/aaaaaaaaaaa.mp3`, "incomplete");
  await Deno.remove(`${store.dir(job)}/meta.json.tmp`).catch(() => {});

  const again = new JobStore(dataDir);
  await again.load();
  await again.settled();
  const revived = again.get(job.id)!;
  eq(revived.status, "interrupted");
  eq(/Interrupted/.test(revived.error!), true);
  eq(revived.progress, undefined);
  eq(await dirNames(dataDir, job.id), ["meta.json"]);
});

Deno.test("store: the same link is one job while that job is still running", async () => {
  const { store } = await fresh();
  eq(store.active(yt("aaaaaaaaaaa")), undefined);
  const job = await store.create(yt("aaaaaaaaaaa"), false);
  eq(store.active(yt("aaaaaaaaaaa"))?.id, job.id);
  for (const status of ["done", "error", "cancelled", "interrupted"] as const) {
    store.update(job.id, { status });
    eq(store.active(yt("aaaaaaaaaaa")), undefined, `not after ${status}`);
    store.update(job.id, { status: "queued" });
  }
});

Deno.test("store: retention drops finished jobs past their age, then the oldest until the mp3s fit", async () => {
  const { store, dataDir } = await fresh();
  // `ageMs` backdates a job, so it counts as that old without waiting.
  const job = async (id: string, status: "done" | "error" | "downloading", size: number, ageMs = 0) => {
    const j = await store.create(yt(id), false);
    store.update(j.id, {
      status,
      createdAt: new Date(Date.now() - ageMs).toISOString(),
      files: size ? [{ stem: id, name: `${id}.mp3`, size }] : [],
    });
    return j;
  };
  const twoHours = 2 * 3600_000;
  const a = await job("a1aaaaaaaaa", "done", 3 * MB, twoHours);
  const b = await job("b2bbbbbbbbb", "done", 2 * MB, 2000);
  const c = await job("c3ccccccccc", "done", 1 * MB, 1000);
  const failed = await job("d4ddddddddd", "error", 0, twoHours);
  const running = await job("e5eeeeeeeee", "downloading", 0, twoHours);

  eq((await store.cleanup(1, 100)).sort(), [a.id, failed.id].sort(), "past their age, whatever their size");
  eq(await dirNames(dataDir, a.id), [], "and their directory is gone");
  eq([...store.all().map((j) => j.id)].sort(), [b.id, c.id, running.id].sort());

  eq(await store.cleanup(100, 3), [], "exactly at budget is fine");
  eq(await store.cleanup(100, 2), [b.id], "over budget: the oldest finished one goes, until it fits");
  eq(await store.cleanup(100, 1), [], "what is left fits");
  eq(await store.cleanup(100, 0), [c.id], "a zero budget still removes what is left");
});

Deno.test("runner: queued, probing, downloading, converting, done, with a file named by its title", async () => {
  const { store, runner, ytdlp } = await fresh();
  const job = await store.create(yt("dQw4w9WgXcQ"), false);
  const statuses: string[] = [];
  const ticks: (number | undefined)[] = [];
  store.watch(job.id, () => {
    const j = store.get(job.id)!;
    statuses.push(j.status);
    ticks.push(j.progress?.percent);
  });
  runner.enqueue(job);
  await until(() => store.get(job.id)!.status === "done", "the job to finish");

  const done = store.get(job.id)!;
  eq(done.files, [{ stem: "dQw4w9WgXcQ", name: "Warm Tone.mp3", size: 1234 }]);
  eq(done.title, "Warm Tone");
  eq(done.thumbnail, "https://i.ytimg.com/vi/x/hq.jpg");
  eq(done.progress, undefined);
  eq(statuses[0], "queued");
  eq(statuses.at(-1), "done");
  for (const s of ["probing", "downloading", "converting"]) {
    eq(statuses.includes(s), true, `passed through ${s}`);
  }
  eq(ticks.includes(50), true, "the progress tick reached the job");
  eq(ytdlp.calls, { probe: 1, download: 1, running: 0, mostRunning: 1 });
});

Deno.test("runner: a tag that cannot be read costs nothing: the download is still done", async () => {
  const { store, runner, ytdlp } = await fresh();
  // Unreadable to everyone but root, for whom this passes without proving anything.
  const plain = ytdlp.script;
  ytdlp.script = async (dir, url, playlist, onProgress) => {
    const res = await plain(dir, url, playlist, onProgress);
    await Deno.chmod(`${dir}/dQw4w9WgXcQ.mp3`, 0o000);
    return res;
  };
  const job = await store.create(yt("dQw4w9WgXcQ"), false);
  runner.enqueue(job);
  await until(() => !ACTIVE.includes(store.get(job.id)!.status), "the job to end");

  const done = store.get(job.id)!;
  eq([done.status, done.error], ["done", undefined], "an error here would have deleted the mp3");
  eq(
    done.files,
    [{ stem: "dQw4w9WgXcQ", name: "Warm Tone.mp3", size: 1234 }],
    "the file is kept, without tags",
  );
});

Deno.test("runner: a playlist gets numbered files named by title, and a failed entry does not fail the job", async () => {
  const { store, runner, ytdlp } = await fresh();
  ytdlp.probeResult = () => ({
    title: "Two tones",
    entries: [{ id: "aaaaaaaaaaa", title: "A: one/two" }, { id: "bbbbbbbbbbb", title: "B" }],
  });
  ytdlp.script = async (dir, _url, playlist, onProgress) => {
    for (const [n, id] of ["aaaaaaaaaaa", "bbbbbbbbbbb"].entries()) {
      onProgress({ kind: "download", file: `00${n + 1} - ${id}`, percent: 10 });
      onProgress({ kind: "postprocess" });
      await Deno.writeTextFile(`${dir}/${playlist ? `00${n + 1} - ` : ""}${id}.mp3`, "y".repeat(2000));
    }
    return { code: 1, signal: null, stderr: "ERROR: [youtube] ccccccccccc: Video unavailable\n" };
  };
  const job = await store.create(yt("aaaaaaaaaaa") + "&list=PL1", true);
  const counters: string[] = [];
  store.watch(job.id, () => {
    const p = store.get(job.id)!.progress;
    if (p?.file) counters.push(`${p.file} of ${store.get(job.id)!.total}`);
  });
  runner.enqueue(job);
  await until(() => store.get(job.id)!.status === "done", "the playlist to finish");

  const done = store.get(job.id)!;
  eq(done.files.map((f) => f.name), ["001 - A one two.mp3", "002 - B.mp3"]);
  eq(done.total, 2);
  eq(counters.includes("1 of 2") && counters.includes("2 of 2"), true, "file k of n while it runs");
  eq(done.detail, "[youtube] ccccccccccc: Video unavailable", "what was skipped is kept");
  eq(ytdlp.calls.download, 1, "one yt-dlp process for the whole playlist");
});

Deno.test("runner: a refusal keeps its reason, and no partial file is left behind", async () => {
  const { store, runner, ytdlp, dataDir } = await fresh();
  const job = await store.create(yt("aaaaaaaaaaa"), false);
  ytdlp.probe = () =>
    Promise.reject(
      new YtdlpError("Private or members-only: YouTube will not serve it.", "[youtube] a: Private video"),
    );
  runner.enqueue(job);
  await until(() => store.get(job.id)!.status === "error", "the job to fail");
  eq(store.get(job.id)!.error, "Private or members-only: YouTube will not serve it.");
  eq(store.get(job.id)!.detail, "[youtube] a: Private video");
  eq(await dirNames(dataDir, job.id), ["meta.json"]);

  // Failing during the download, after partial files appeared.
  const second = await store.create(yt("bbbbbbbbbbb"), false);
  ytdlp.probe = () => Promise.resolve({ entries: [{ id: "bbbbbbbbbbb" }] });
  ytdlp.script = async (dir) => {
    await Deno.writeTextFile(`${dir}/bbbbbbbbbbb.webm.part`, "half");
    await Deno.writeTextFile(`${dir}/cover.webp`, "x");
    return {
      code: 1,
      signal: null,
      stderr: "ERROR: unable to download video data: HTTP Error 403: Forbidden",
    };
  };
  runner.enqueue(second);
  await until(() => store.get(second.id)!.status === "error", "the second job to fail");
  eq(store.get(second.id)!.error, "Network trouble between the server and YouTube. Try again.");
  eq(await dirNames(dataDir, second.id), ["meta.json"], "partials removed");

  // yt-dlp not installed at all.
  const third = await store.create(yt("ccccccccccc"), false);
  ytdlp.probe = () => Promise.reject(new Deno.errors.NotFound("spawn failed"));
  runner.enqueue(third);
  await until(() => store.get(third.id)!.status === "error", "the third job to fail");
  eq(store.get(third.id)!.error, "yt-dlp is not installed (looked for `fake-ytdlp`).");
});

Deno.test("runner: cancel while waiting, and while it runs", async () => {
  const { store, runner, ytdlp, dataDir } = await fresh();
  // The first job hangs, so the second stays queued.
  ytdlp.script = (_dir, _url, _pl, _on, signal) =>
    new Promise((resolve) => {
      signal?.addEventListener("abort", () => resolve(KILLED));
      setTimeout(() => resolve({ code: 0, signal: null, stderr: "" }), 30_000);
    });
  const first = await store.create(yt("aaaaaaaaaaa"), false);
  runner.enqueue(first);
  await until(() => ytdlp.calls.running === 1, "the first to start");
  const queued = await store.create(yt("bbbbbbbbbbb"), false);
  runner.enqueue(queued);
  eq((await runner.cancel(queued.id))?.status, "cancelled", "cancelled before it started");
  eq(store.get(queued.id)!.files, []);

  await Deno.writeTextFile(`${store.dir(first)}/aaaaaaaaaaa.webm.part`, "half");
  eq(
    (await runner.cancel(first.id))?.status,
    "cancelled",
    "cancelled while running: resolves once it stopped",
  );
  eq(ytdlp.calls.running, 0);
  eq(await dirNames(dataDir, first.id), ["meta.json"], "its partial file went with it");

  eq(await runner.cancel(first.id), store.get(first.id), "cancelling a finished job changes nothing");
  eq(await runner.cancel("nope"), undefined);

  // And the queue carries on afterwards.
  ytdlp.script = new FakeYtdlp().script;
  const next = await store.create(yt("ccccccccccc"), false);
  runner.enqueue(next);
  await until(() => store.get(next.id)?.status === "done", "the next job to run");
});

Deno.test("runner: no more yt-dlp processes at once than allowed", async () => {
  for (const [concurrency, expected] of [[1, 1], [2, 2], [3, 3]] as const) {
    const { store, runner, ytdlp } = await fresh(concurrency);
    ytdlp.script = async (dir, url, _pl, onProgress) => {
      await new Promise((r) => setTimeout(r, 30));
      return new FakeYtdlp().script(dir, url, false, onProgress);
    };
    const jobs: Job[] = [];
    for (const id of ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd"]) {
      const j = await store.create(yt(id), false);
      runner.enqueue(j);
      jobs.push(j);
    }
    await until(
      () => jobs.every((j) => store.get(j.id)?.status === "done"),
      `all four to finish (${concurrency})`,
    );
    eq(ytdlp.calls.mostRunning, expected);
    eq(ytdlp.calls.download, 4);
  }
});

Deno.test("runner: an ongoing live stream is refused, never downloaded", async () => {
  const { store, runner, ytdlp } = fresh();
  ytdlp.probeResult = () => ({ title: "Lo-fi all day", live: true, entries: [{ id: "jfKfPfyJRdk" }] });
  const job = await store.create(yt("jfKfPfyJRdk"), false);
  runner.enqueue(job);
  await until(() => store.get(job.id)?.status === "error", "the job to fail");
  eq(store.get(job.id)!.error, "Live, or not premiered yet: try again once it has ended.");
  eq(ytdlp.calls.download, 0, "nothing was downloaded");
});
