import { deepStrictEqual as eq, ok } from "node:assert/strict";
import { mp3Tags } from "./id3.ts";
import { downloadArgs, explain, mp3s, parseProgress, Ytdlp } from "./ytdlp.ts";

/**
 * The real yt-dlp and ffmpeg, on media generated here. YouTube cannot be reached from a test, so
 * this stands in for it: the same argv, the same lines on stdout, the same conversion.
 * yt-dlp refuses file:// URLs unless asked, which is exactly why the app never passes that flag.
 */
const exists = async (bin: string, flag: string): Promise<boolean> => {
  try {
    return (await new Deno.Command(bin, { args: [flag], stdout: "null", stderr: "null" }).output()).success;
  } catch {
    return false;
  }
};
const ready = (await exists("ffmpeg", "-version")) && (await exists("yt-dlp", "--version")) &&
  (await exists("ffprobe", "-version"));
const opts = { ignore: !ready, sanitizeResources: false, sanitizeOps: false };
const local = { bin: "yt-dlp", quality: "128K", extraArgs: ["--enable-file-urls"] };

/** Seconds of a tone under a test pattern, titled. */
async function clip(path: string, seconds: number, title: string): Promise<string> {
  const out = await new Deno.Command("ffmpeg", {
    args: [
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=440:duration=${seconds}`,
      "-f",
      "lavfi",
      "-i",
      `testsrc=size=320x240:rate=15:duration=${seconds}`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "64k",
      "-metadata",
      `title=${title}`,
      path,
    ],
    stdout: "null",
    stderr: "inherit",
  }).output();
  eq(out.success, true, `ffmpeg could not make ${path}`);
  return `file://${path}`;
}

/** One frame of the test pattern, to embed as a cover. */
async function cover(path: string): Promise<string> {
  const out = await new Deno.Command("ffmpeg", {
    args: ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x64", "-frames:v", "1", path],
    stdout: "null",
    stderr: "inherit",
  }).output();
  eq(out.success, true, `ffmpeg could not make ${path}`);
  return `file://${path}`;
}

/** A video as YouTube describes one, for `--load-info-json`: yt-dlp then embeds what it would for the real site. */
async function described(dir: string, thumbnail?: string): Promise<string> {
  const url = await clip(`${dir}/song.mp4`, 2, "Song");
  const info = `${dir}/info.json`;
  await Deno.writeTextFile(
    info,
    JSON.stringify({
      id: "song",
      title: "Song",
      ext: "mp4",
      upload_date: "20240501",
      artist: "Lab Singers",
      album: "Töne — Test Patterns",
      genre: "Easy listening",
      // Long enough for a frame past 127 bytes, where ID3v2.3 and v2.4 sizes stop looking alike.
      description: "An album of test patterns. ".repeat(8),
      thumbnails: thumbnail ? [{ url: thumbnail }] : [],
      formats: [{ url, ext: "mp4", vcodec: "h264", acodec: "aac", format_id: "best", protocol: "file" }],
    }),
  );
  return info;
}

Deno.test("yt-dlp: the tags a music app shows are read back from the mp3", opts, async () => {
  // yt-dlp's own argv, on a description of a video rather than on YouTube itself.
  const run = async (withCover: boolean) => {
    const dir = Deno.makeTempDirSync();
    const info = await described(dir, withCover ? await cover(`${dir}/cover.jpg`) : undefined);
    const res = await new Deno.Command("yt-dlp", {
      args: [...downloadArgs(dir, false, "128K"), "--enable-file-urls", "--load-info-json", info],
      stdout: "null",
      stderr: "piped",
    }).output();
    eq(res.code, 0, new TextDecoder().decode(res.stderr));
    return await mp3Tags(`${dir}/song.mp3`);
  };
  const tags = "Lab Singers · Töne — Test Patterns · 2024 · Easy listening";
  eq(await run(true), `${tags} · cover art`, "with a cover: ID3v2.3, Latin-1 and UTF-16");
  eq(await run(false), tags, "without one: ID3v2.4, UTF-8");
});

Deno.test("yt-dlp: media becomes a tagged 128K mp3, with progress along the way", opts, async () => {
  const dir = Deno.makeTempDirSync();
  const url = await clip(`${dir}/clip.mp4`, 3, "Warm Tone");
  const ytdlp = new Ytdlp(local);

  const info = await ytdlp.probe(url, false);
  eq(info.title, "clip", "for a local file, yt-dlp takes the title from its name");
  eq(info.entries, [{ id: "clip", title: "clip" }]);

  const events: (ReturnType<typeof parseProgress>)[] = [];
  const res = await ytdlp.download(dir, url, false, (p) => void events.push(p));
  eq(res.code, 0, res.stderr);
  // (A file read from disk may jump straight to 100%, so "before the end" is left to a real download.)
  eq(
    events.some((e) => e?.kind === "download" && e.file === "clip"),
    true,
    "download progress, naming the file",
  );
  eq(events.some((e) => e?.kind === "download" && e.percent === 100), true, "download progress at the end");
  eq(events.some((e) => e?.kind === "postprocess"), true, "post-processing");

  const files = await mp3s(dir);
  eq(files.map((f) => f.stem), ["clip"]);
  ok(files[0].size > 10_000, `a real file, not a stub (${files[0].size} bytes)`);
  const bytes = await Deno.readFile(`${dir}/clip.mp3`);
  eq([...bytes.slice(0, 3)], [0x49, 0x44, 0x33], "an ID3 tag opens the file: the metadata went in");

  const probe = await new Deno.Command("ffprobe", {
    args: [
      "-v",
      "error",
      "-show_entries",
      "stream=codec_name,bit_rate:format=duration:format_tags=title",
      "-of",
      "json",
      `${dir}/clip.mp3`,
    ],
    stdout: "piped",
    stderr: "null",
  }).output();
  const meta = JSON.parse(new TextDecoder().decode(probe.stdout));
  eq(meta.streams[0].codec_name, "mp3");
  eq(Math.round(Number(meta.streams[0].bit_rate) / 1000), 128, "128K, as configured");
  ok(Number(meta.format.duration) > 2.8, `the whole tone (${meta.format.duration} s)`);
  eq(meta.format.tags.title, "clip", "the title went into the file");
  eq(
    await mp3Tags(`${dir}/clip.mp3`),
    String(new Date().getFullYear()),
    "a local file has nothing but its date",
  );

  eq([...Deno.readDirSync(dir)].map((e) => e.name).sort(), ["clip.mp3"], "yt-dlp removed the original");
});

Deno.test("yt-dlp: a file that is not media fails, and the reason is kept", opts, async () => {
  const dir = Deno.makeTempDirSync();
  await Deno.writeTextFile(`${dir}/notes.txt`, "just some text");
  const ytdlp = new Ytdlp(local);
  const res = await ytdlp.download(dir, `file://${dir}/notes.txt`, false, () => {});
  eq(res.code !== 0, true);
  const err = explain(res.stderr);
  ok(err.detail && err.detail.length > 0, "the raw line is kept for debugging");
  ok(err.message.length > 0);
  eq(await mp3s(dir), [], "nothing was produced");
});

Deno.test("yt-dlp: cancelling kills the process and leaves no half file", opts, async () => {
  const dir = Deno.makeTempDirSync();
  const url = await clip(`${dir}/long.mp4`, 60, "Long");
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 300);
  const started = Date.now();
  const res = await new Ytdlp(local).download(dir, url, false, () => {}, ctl.signal);
  eq(res.signal, "SIGTERM", "killed, not exited");
  ok(Date.now() - started < 10_000, "it did not run to the end");
  eq(await mp3s(dir), []);
  eq([...Deno.readDirSync(dir)].map((e) => e.name).sort(), ["long.mp4"], "the input is all that is left");
});

Deno.test("yt-dlp: without the flag for it, a file:// URL is refused", opts, async () => {
  const dir = Deno.makeTempDirSync();
  const url = await clip(`${dir}/clip.mp4`, 1, "Clip");
  const res = await new Ytdlp({ bin: "yt-dlp", quality: "128K" }).download(dir, url, false, () => {});
  eq(res.code !== 0, true);
  ok(/file:\/\/ URLs are disabled/.test(res.stderr), res.stderr.slice(0, 200));
});
