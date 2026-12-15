import { deepStrictEqual as eq } from "node:assert/strict";
import {
  downloadArgs,
  explain,
  fileName,
  parseProgress,
  parseYtUrl,
  splitStem,
  withUrl,
  YtdlpError,
} from "./ytdlp.ts";

Deno.test("parseYtUrl: YouTube links, however the phone hands them over", () => {
  const ok = (input: string, expected: string, why = input) => eq(parseYtUrl(input), expected, why);
  ok("https://www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  ok("  youtu.be/dQw4w9WgXcQ?t=42  ", "https://youtu.be/dQw4w9WgXcQ?t=42");
  ok("http://m.youtube.com/watch?v=dQw4w9WgXcQ", "http://m.youtube.com/watch?v=dQw4w9WgXcQ");
  ok(
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123",
    "https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123",
  );
  ok("https://www.youtube.com/shorts/dQw4w9WgXcQ", "https://www.youtube.com/shorts/dQw4w9WgXcQ");
  ok(
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
  );
  ok("dQw4w9WgXcQ", "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  ok("www.youtube.com/watch?v=dQw4w9WgXcQ", "https://www.youtube.com/watch?v=dQw4w9WgXcQ", "no scheme");
  ok("_-AbCdEfGhI", "https://www.youtube.com/watch?v=_-AbCdEfGhI");
});

Deno.test("parseYtUrl: nothing that could aim yt-dlp elsewhere", () => {
  const no = (input: string, why: string, extraHosts: string[] = []) =>
    eq(parseYtUrl(input, extraHosts), null, why);
  no("file:///etc/passwd", "a local file");
  no("https://example.com/watch?v=dQw4w9WgXcQ", "another host");
  no("http://100.100.100.100/", "a tailnet address");
  no("http://169.254.169.254/latest/meta-data/", "a metadata address");
  no("https://youtube.com.evil.example/watch?v=x", "our name as a prefix of theirs");
  no("https://youtube.com@evil.example/watch?v=x", "our name as userinfo");
  no("https://evil.example/?u=https://youtube.com/watch?v=x", "our name in a parameter");
  no("javascript:alert(1)", "a script");
  no("example.com/watch?v=dQw4w9WgXcQ", "no scheme, and not our host");
  no("youtube.com:443/watch?v=dQw4w9WgXcQ", "a port reads as a scheme, and is refused");
  no("//youtube.com/watch?v=dQw4w9WgXcQ", "protocol-relative");
  no("ftp://youtube.com/x", "another scheme on our host");
  no("--exec=touch /tmp/pwned", "shaped like an option");
  no("-x", "shaped like a short option");
  no("", "empty");
  no("not a url", "not a url");
  no("dQw4w9WgXc", "ten characters is not a video id");
  no("dQw4w9WgXcQx", "twelve neither");
  no("https://player.vimeo.com/video/1", "a subdomain is another host", ["vimeo.com"]);
});

Deno.test("parseYtUrl: other hosts only when opted in", () => {
  eq(parseYtUrl("https://vimeo.com/123456", ["vimeo.com"]), "https://vimeo.com/123456");
  eq(parseYtUrl("https://vimeo.com/123456"), null, "not without YT_EXTRA_HOSTS");
});

Deno.test("withUrl: the URL is one argument, after `--`", () => {
  eq(withUrl(["-x"], "--exec=x --exec=y"), ["-x", "--", "--exec=x --exec=y"]);
  const url = "https://www.youtube.com/watch?v=dQw4w9WgXcQ";
  const args = withUrl(downloadArgs("/tmp/j", false, "128K"), url);
  eq(args.at(-1), url);
  eq(args.at(-2), "--");
  eq(args.filter((a) => a === url).length, 1, "and it appears exactly once");
});

Deno.test("downloadArgs: the spec's pipeline, and only our own strings", () => {
  const one = downloadArgs("/data/jobs/abc", false, "128K");
  eq(one.slice(0, 8), [
    "--newline",
    "--restrict-filenames",
    "--progress-delta",
    "0.5",
    "--progress-template",
    "download:dl|%(info.filename)s|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
    "--progress-template",
    "postprocess:pp|%(progress._percent_str)s",
  ]);
  eq(one.slice(8, 16), [
    "-x",
    "--audio-format",
    "mp3",
    "--audio-quality",
    "128K",
    "--embed-metadata",
    "--embed-thumbnail",
    "--no-playlist",
  ]);
  eq(one.slice(-2), ["-o", "/data/jobs/abc/%(id)s.%(ext)s"]);
  const list = downloadArgs("/data/jobs/abc", true, "128K");
  eq(list.includes("--yes-playlist") && list.includes("--ignore-errors"), true);
  eq(list.includes("--no-playlist"), false);
  eq(list.at(-1), "/data/jobs/abc/%(playlist_index)03d - %(id)s.%(ext)s");
});

Deno.test("parseProgress: the lines yt-dlp prints, as printed", () => {
  const dir = "/data/jobs/abc";
  eq(parseProgress(`dl|${dir}/dQw4w9WgXcQ.webm|  1.2%| Unknown B/s|Unknown`), {
    kind: "download",
    file: "dQw4w9WgXcQ",
    percent: 1.2,
    speed: undefined,
    eta: undefined,
  });
  eq(parseProgress(`dl|${dir}/dQw4w9WgXcQ.webm|100.0%|46.09MiB/s|NA`), {
    kind: "download",
    file: "dQw4w9WgXcQ",
    percent: 100,
    speed: "46.09MiB/s",
    eta: undefined,
  });
  eq(parseProgress(`dl|${dir}/dQw4w9WgXcQ.f137.mp4| 42.5%|  1.20MiB/s|00:03`), {
    kind: "download",
    file: "dQw4w9WgXcQ",
    percent: 42.5,
    speed: "1.20MiB/s",
    eta: "00:03",
  });
  eq(parseProgress("pp|NA"), { kind: "postprocess", percent: undefined });
  eq(parseProgress("pp| 55.0%"), { kind: "postprocess", percent: 55 });
  eq(parseProgress("dl|/a/b/dQw4w9WgXcQ.webp|  3.0%|1MiB/s|00:01"), null, "the cover art's own download");
  eq(parseProgress("dl|/a/b/maxresdefault.jpg|  3.0%|1MiB/s|00:01"), null, "the cover art's own download");
  eq(parseProgress("[download] Destination: out/clip.mp4"), null);
  eq(parseProgress("[Merger] Merging formats into out/clip.mp4"), null);
  eq(parseProgress("dl|only-two|parts"), null, "truncated");
  eq(
    parseProgress(`dl|${dir}/a|b/c.webm| 50.0%|1MiB/s|00:01`),
    { kind: "download", file: "c", percent: 50, speed: "1MiB/s", eta: "00:01" },
    "a path may contain |",
  );
  eq(parseProgress(`dl|/a/dQw4w9WgXcQ.webm|150.0%|1MiB/s|00:01`)?.percent, 100, "clamped");
});

Deno.test("explain: the reasons a person can act on, with the raw line kept", () => {
  const why = (stderr: string) => explain(stderr);
  const bot = why(
    "ERROR: [youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot. This IP address has been flagged.",
  );
  eq(bot instanceof YtdlpError, true);
  eq(
    bot.message,
    "YouTube is asking this server to prove it is not a bot. Run `brew upgrade yt-dlp`, or try again later.",
  );
  eq(
    bot.detail,
    "[youtube] dQw4w9WgXcQ: Sign in to confirm you're not a bot. This IP address has been flagged.",
  );
  const message = (stderr: string) => why(stderr).message;
  eq(
    message(
      "ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users.",
    ),
    "Age-restricted: YouTube will not serve it without a signed-in account.",
  );
  eq(
    message("ERROR: [youtube] x: Private video. Use --cookies"),
    "Private or members-only: YouTube will not serve it.",
  );
  eq(
    message("ERROR: [youtube] x: This video is available to this channel's members"),
    "Private or members-only: YouTube will not serve it.",
  );
  eq(
    message("ERROR: [youtube] x: This video is currently only available for members"),
    "Private or members-only: YouTube will not serve it.",
  );
  eq(message("ERROR: [youtube] x: Video unavailable"), "Unavailable: it was removed, or never existed.");
  eq(
    message("ERROR: [youtube] x: This video has been removed by the uploader"),
    "Unavailable: it was removed, or never existed.",
  );
  eq(
    message("ERROR: [youtube] x:Premieres in 2 days"),
    "Live, or not premiered yet: try again once it has ended.",
  );
  eq(
    message("ERROR: x: ffmpeg not found. Please install or provide the path using --ffmpeg-location"),
    "ffmpeg is missing on the server (`brew install ffmpeg`).",
  );
  eq(
    message("ERROR: [youtube] x: Requested format is not available"),
    "Nothing downloadable was offered (no formats).",
  );
  eq(
    message("ERROR: unable to download video data: HTTP Error 403: Forbidden"),
    "Network trouble between the server and YouTube. Try again.",
  );
  const odd = why("WARNING: something\nERROR: [youtube] x: who knows what this is");
  eq(odd.message, "yt-dlp could not download this.");
  eq(odd.detail, "[youtube] x: who knows what this is", "the first ERROR line, without its prefix");
  eq(why("just a traceback").detail, "just a traceback", "no ERROR line: keep what there is");
});

Deno.test("stems and names", () => {
  eq(splitStem("dQw4w9WgXcQ"), { index: undefined, id: "dQw4w9WgXcQ" });
  eq(splitStem("001 - dQw4w9WgXcQ"), { index: 1, id: "dQw4w9WgXcQ" });
  eq(splitStem("012 - _-aB3"), { index: 12, id: "_-aB3" });
  eq(
    splitStem("NA - dQw4w9WgXcQ"),
    { index: undefined, id: "dQw4w9WgXcQ" },
    "the playlist template on a single video",
  );

  eq(fileName(undefined, "Warm Tone"), "Warm Tone.mp3");
  eq(fileName(1, "Warm Tone"), "001 - Warm Tone.mp3");
  eq(
    fileName(12, 'A/B \\ C: D? E* F "G" <H>|'),
    "012 - A B C D E F G H.mp3",
    "no path separators or other trouble",
  );
  eq(fileName(undefined, "  lots   of   spaces  "), "lots of spaces.mp3");
  eq(fileName(undefined, ""), "untitled.mp3");
  eq(fileName(undefined, undefined), "untitled.mp3");
  eq(fileName(undefined, "...trailing dots... "), "trailing dots.mp3");
  eq([...fileName(undefined, "é".repeat(200))].length, 124, "cut by characters, not bytes");
  eq(fileName(undefined, "Björk — Jóga (live)"), "Björk — Jóga (live).mp3");
});
