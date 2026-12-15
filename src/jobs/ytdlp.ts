/**
 * yt-dlp: the URL gate, the two commands we run, and what their output means.
 * Shapes verified against yt-dlp 2026.12.12 on locally generated media.
 */

const YOUTUBE_HOSTS = ["youtube.com", "youtu.be", "youtube-nocookie.com"];
/** The cover art's download emits progress lines too; they carry an image file name. */
const IMAGE = /\.(jpe?g|png|webp|bmp)$/i;

export class YtdlpError extends Error {
  constructor(message: string, readonly detail?: string) {
    super(message);
  }
}

/**
 * Accept http(s) YouTube links and a bare 11-character video id. Everything else is refused
 * here, before yt-dlp sees it: other schemes, other hosts (so nothing on the tailnet or a
 * metadata address), and anything shaped like an option.
 */
export function parseYtUrl(
  input: string,
  extraHosts: string[] = [],
): string | null {
  const s = input.trim();
  if (/^[\w-]{11}$/.test(s)) return `https://www.youtube.com/watch?v=${s}`;
  // Some apps share "youtu.be/x" without its scheme. Only a bare host/path gets one; anything with
  // a colon before its first slash is left alone, so no input can smuggle in a scheme of its own.
  const withScheme = /^[^:/]+\//.test(s) ? `https://${s}` : s;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, "");
  return YOUTUBE_HOSTS.includes(host) || extraHosts.includes(host) ? u.href : null;
}

export interface ProbeInfo {
  title?: string;
  /** An ongoing live stream never ends: the job refuses it before downloading. */
  live?: boolean;
  thumbnail?: string;
  entries: { id: string; title?: string }[];
}

export interface Progress {
  kind: "download" | "postprocess";
  /** The file being downloaded, as a stem: `<id>`, or `<index> - <id>` in a playlist. */
  file?: string;
  percent?: number;
  speed?: string;
  eta?: string;
}

export interface YtdlpOptions {
  bin: string;
  quality: string;
  ffmpegLocation?: string;
  /** Test hook: yt-dlp refuses `file://` without `--enable-file-urls`, and local test media needs it. */
  extraArgs?: string[];
}

export function downloadArgs(
  dir: string,
  playlist: boolean,
  quality: string,
): string[] {
  return [
    "--newline",
    "--restrict-filenames",
    "--progress-delta",
    "0.5",
    // The `download:` / `postprocess:` prefixes pick a template and are not printed, so each line starts with its marker.
    "--progress-template",
    "download:dl|%(info.filename)s|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s",
    "--progress-template",
    "postprocess:pp|%(progress._percent_str)s",
    "-x",
    "--audio-format",
    "mp3",
    "--audio-quality",
    quality,
    "--embed-metadata",
    "--embed-thumbnail",
    ...(playlist ? ["--yes-playlist", "--ignore-errors"] : ["--no-playlist"]),
    "-o",
    `${dir}/${playlist ? "%(playlist_index)03d - " : ""}%(id)s.%(ext)s`,
  ];
}

/** The URL is its own argument after `--`, so it can never be read as an option. */
export function withUrl(args: string[], url: string): string[] {
  return [...args, "--", url];
}

/** One stdout line of a download. `null` for anything that is not a progress line, or is the cover art's. */
export function parseProgress(line: string): Progress | null {
  if (line.startsWith("pp|")) {
    return { kind: "postprocess", percent: percent(line.slice(3)) };
  }
  if (!line.startsWith("dl|")) return null;
  const parts = line.split("|");
  if (parts.length < 5) return null;
  const eta = parts.pop()!, speed = parts.pop()!, raw = parts.pop()!;
  const file = parts.slice(1).join("|"); // a path may itself contain "|"
  if (IMAGE.test(file)) return null;
  return {
    kind: "download",
    file: stem(file),
    percent: percent(raw),
    speed: text(speed),
    eta: text(eta),
  };
}

/** `NA`, `Unknown B/s`, `N/A` and the like mean "not known yet". */
function text(s: string): string | undefined {
  const t = s.trim();
  return t && !/unknown|^n\/?a$/i.test(t) ? t : undefined;
}

function percent(s: string): number | undefined {
  const n = parseFloat(s);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : undefined;
}

function stem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]*$/, "");
  // One video arrives as several format files (`<id>.f137.mp4`, `<id>.f140.m4a`): it is still one file.
  return base.replace(/\.f\d+$/, "");
}

const ERRORS: [RegExp, string][] = [
  [
    /not a bot/i,
    "YouTube is asking this server to prove it is not a bot. Run `brew upgrade yt-dlp`, or try again later.",
  ],
  [
    /confirm your age|age.?restricted/i,
    "Age-restricted: YouTube will not serve it without a signed-in account.",
  ],
  [
    /private|\bmembers\b/i,
    "Private or members-only: YouTube will not serve it.",
  ],
  [
    /unavailable|does not exist|been removed|removed by the uploader|no longer (exists|available)|terminated/i,
    "Unavailable: it was removed, or never existed.",
  ],
  [
    /live|premiere/i,
    "Live, or not premiered yet: try again once it has ended.",
  ],
  [
    /ffmpeg|ffprobe/i,
    "ffmpeg is missing on the server (`brew install ffmpeg`).",
  ],
  [
    /no (video|audio|matching)|requested format is not available/i,
    "Nothing downloadable was offered (no formats).",
  ],
  [
    /unable to download|network|unreachable|connection|timed out|getaddrinfo|name or service|ssl|tls|temporarily|http error 4\d\d|http error 5\d\d/i,
    "Network trouble between the server and YouTube. Try again.",
  ],
];

/** Turn yt-dlp's stderr into something a person can act on, keeping the first raw error as `detail`. */
export function explain(stderr: string): YtdlpError {
  const errors = stderr.split("\n").filter((l) => /^\s*ERROR:/.test(l)).map((
    l,
  ) => l.trim().replace(/^ERROR:\s*/, ""));
  const detail = (errors[0] ?? stderr.trim()).slice(0, 300);
  const message = ERRORS.find(([re]) => errors.some((e) => re.test(e)))?.[1] ??
    "yt-dlp could not download this.";
  return new YtdlpError(message, detail || undefined);
}

/** `<id>` or `<index> - <id>`; `NA - <id>` is what yt-dlp writes when there is no playlist after all. */
export function splitStem(stem: string): { index?: number; id: string } {
  const m = /^(?:(\d+|NA) - )(.+)$/.exec(stem);
  return {
    index: m && /^\d+$/.test(m[1]) ? Number(m[1]) : undefined,
    id: m ? m[2] : stem,
  };
}

/** The name the phone sees: the video title, sanitised, with the playlist position in front. */
export function fileName(
  index: number | undefined,
  title: string | undefined,
): string {
  const safe = [
    ...(title ?? "")
      // Each forbidden character becomes a space, so "Song: Official Video" keeps its word breaks.
      // deno-lint-ignore no-control-regex -- and control characters have no place in a file name
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      // No leading dot (a hidden file on Unix) and no trailing dot or space.
      .replace(/^[. ]+|[. ]+$/g, ""),
  ]
    .slice(0, 120)
    .join("")
    .trim();
  const name = safe || "untitled";
  return index === undefined ? `${name}.mp3` : `${String(index).padStart(3, "0")} - ${name}.mp3`;
}

/** The finished mp3s of a job directory, in playlist order. */
export async function mp3s(dir: string): Promise<{ stem: string; size: number }[]> {
  const out: { stem: string; size: number }[] = [];
  for await (const e of Deno.readDir(dir)) {
    if (!e.isFile || !e.name.endsWith(".mp3")) continue;
    out.push({ stem: e.name.slice(0, -4), size: (await Deno.stat(`${dir}/${e.name}`)).size });
  }
  return out.sort((a, b) => a.stem.localeCompare(b.stem));
}

/** What the runner needs: the real yt-dlp, or a fake in a test. */
/** How a run of yt-dlp ended. A process killed by a signal has `signal` set (Deno reports 128+N as the code). */
export interface Exit {
  code: number | null;
  signal: string | null;
  stderr: string;
}

/** What an aborted run looks like, as Deno reports a SIGTERM'd child. */
export const KILLED: Exit = { code: 143, signal: "SIGTERM", stderr: "" };

export interface YtdlpApi {
  readonly opts: YtdlpOptions;
  probe(url: string, playlist: boolean, signal?: AbortSignal): Promise<ProbeInfo>;
  download(
    dir: string,
    url: string,
    playlist: boolean,
    onProgress: (p: Progress) => void,
    signal?: AbortSignal,
  ): Promise<Exit>;
}

export class Ytdlp implements YtdlpApi {
  constructor(readonly opts: YtdlpOptions) {}

  /** Titles for the card and the file names. `--flat-playlist` lists a playlist without extracting each video. */
  async probe(
    url: string,
    playlist: boolean,
    signal?: AbortSignal,
  ): Promise<ProbeInfo> {
    const lines: string[] = [];
    const { code, stderr } = await this.#spawn(
      ["-J", playlist ? "--flat-playlist" : "--no-playlist"],
      url,
      (l) => lines.push(l),
      signal,
    );
    if (code !== 0) throw explain(stderr);
    const out = lines.join("\n");
    let info: {
      id?: unknown;
      title?: string;
      thumbnail?: string;
      thumbnails?: { url?: string }[];
      is_live?: unknown;
      live_status?: unknown;
      entries?: { id?: unknown; title?: unknown }[] | null;
    };
    try {
      info = JSON.parse(out.slice(out.indexOf("{")));
    } catch {
      throw new YtdlpError(
        "yt-dlp did not describe this link.",
        out.slice(0, 300) || undefined,
      );
    }
    const entries = Array.isArray(info.entries) ? info.entries.filter(Boolean) : [info];
    return {
      live: info.is_live === true || info.live_status === "is_live",
      title: info.title,
      thumbnail: info.thumbnail ?? info.thumbnails?.at(-1)?.url,
      entries: entries.map((e) => ({
        id: String(e.id ?? ""),
        title: typeof e.title === "string" ? e.title : undefined,
      })),
    };
  }

  /** Resolves once yt-dlp exits, or is aborted and killed. */
  download(
    dir: string,
    url: string,
    playlist: boolean,
    onProgress: (p: Progress) => void,
    signal?: AbortSignal,
  ): Promise<Exit> {
    return this.#spawn(
      downloadArgs(dir, playlist, this.opts.quality),
      url,
      (line) => {
        const p = parseProgress(line);
        if (p) onProgress(p);
      },
      signal,
    );
  }

  async #spawn(
    args: string[],
    url: string,
    onLine: (line: string) => void,
    signal?: AbortSignal,
  ): Promise<Exit> {
    const dirOf = (
      p: string,
    ) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
    // launchd gives yt-dlp no PATH. Point it at our own deno (yt-dlp's JavaScript runtime) and at yt-dlp's own directory.
    const path = [
      dirOf(Deno.execPath()),
      dirOf(this.opts.bin),
      Deno.env.get("PATH") ?? "",
    ].filter(Boolean).join(":");
    const common = [
      "--no-warnings",
      ...(this.opts.ffmpegLocation ? ["--ffmpeg-location", this.opts.ffmpegLocation] : []),
    ];
    const child = new Deno.Command(this.opts.bin, {
      args: withUrl([...args, ...common, ...(this.opts.extraArgs ?? [])], url),
      stdout: "piped",
      stderr: "piped",
      env: { PATH: path },
      signal,
    }).spawn();
    const stderr = new Response(child.stderr).text();
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of child.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) onLine(line);
      }
    }
    buf += decoder.decode();
    if (buf.trim()) onLine(buf);
    const { code, signal: killedBy } = await child.status;
    return { code, signal: killedBy, stderr: await stderr };
  }
}
