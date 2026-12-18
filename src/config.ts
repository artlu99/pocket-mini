/** All configuration is by environment. Every variable has a default; `.env.example` lists them. */
export interface Config {
  port: number;
  host: string;
  /** Mount prefix such as "/tt", or "" for the root. No trailing slash. */
  basePath: string;
  dataDir: string;
  instaboxApiKey: string;
  instaboxApiUrl: string;
  instaboxMock: boolean;
  /** yt-dlp binary: a bare name (found on PATH) or an absolute path for launchd. */
  ytdlp: string;
  /** ffmpeg binary or its directory, when it is not on PATH. */
  ffmpegLocation?: string;
  mp3Quality: string;
  ytExtraHosts: string[];
  jobTtlHours: number;
  maxDiskMb: number;
  ytdlpConcurrency: number;
  /** Shared secret for the headless agent (`deno task mini`); the Worker authenticates with it. */
  miniToken: string;
  /** Minutes between warming checks; 0 (the default) disables the warming tick. */
  warmTickMinutes: number;
  /** Boxes the warming tick keeps awake. Empty: nothing is warmed. */
  warmBoxes: string[];
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = Deno.env.toObject()): Config {
  const num = (key: string, fallback: number): number => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  let base = (env.BASE_PATH ?? "").replace(/\/+$/, "");
  if (base && !base.startsWith("/")) base = `/${base}`;
  return {
    port: num("PORT", 3000),
    host: env.HOST ?? "127.0.0.1",
    basePath: base,
    dataDir: env.DATA_DIR ?? "data",
    instaboxApiKey: env.INSTABOX_API_KEY ?? "",
    instaboxApiUrl: (env.INSTABOX_API_URL ?? "https://api.instabox.sh").replace(
      /\/+$/,
      "",
    ),
    instaboxMock: ["1", "true", "yes"].includes(
      (env.INSTABOX_MOCK ?? "").toLowerCase(),
    ),
    ytdlp: env.YTDLP?.trim() || "yt-dlp",
    ffmpegLocation: env.FFMPEG_PATH?.trim() || undefined,
    mp3Quality: env.MP3_QUALITY?.trim() || "128K",
    ytExtraHosts: (env.YT_EXTRA_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
    jobTtlHours: num("JOB_TTL_HOURS", 48),
    maxDiskMb: num("MAX_DISK_MB", 2048),
    ytdlpConcurrency: Math.max(1, num("YTDLP_CONCURRENCY", 1)),
    miniToken: env.MINI_TOKEN ?? "",
    warmTickMinutes: num("WARM_TICK_MINUTES", 0),
    warmBoxes: (env.WARM_BOXES ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  };
}
