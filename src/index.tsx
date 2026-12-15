import { createApp, type Deps } from "./app.ts";
import { loadConfig } from "./config.ts";
import { HttpInstabox } from "./instabox/client.ts";
import { MockInstabox } from "./instabox/mock.ts";
import { LeaseBook } from "./instabox/leases.ts";
import { Warmups } from "./instabox/warm.ts";
import { Runner } from "./jobs/runner.ts";
import { JobStore } from "./jobs/store.ts";
import { Ytdlp } from "./jobs/ytdlp.ts";

/** Build the app and bring its state back from disk. `staticRoot` is relative to the working directory unless absolute. */
export async function init(
  cfg = loadConfig(),
  staticRoot = "static",
): Promise<{ app: ReturnType<typeof createApp>; sweep: () => Promise<void> }> {
  const store = new JobStore(cfg.dataDir);
  const leases = new LeaseBook(`${cfg.dataDir}/leases.json`);
  const instabox: Deps["instabox"] = cfg.instaboxMock
    ? new MockInstabox()
    : new HttpInstabox(cfg.instaboxApiUrl, cfg.instaboxApiKey);
  const runner = new Runner(
    store,
    new Ytdlp({
      bin: cfg.ytdlp,
      quality: cfg.mp3Quality,
      ffmpegLocation: cfg.ffmpegLocation,
    }),
    cfg.ytdlpConcurrency,
  );
  /** Retention: finished jobs past their age, then the oldest until the mp3s fit the budget. */
  async function sweep(): Promise<void> {
    const gone = await store.cleanup(cfg.jobTtlHours, cfg.maxDiskMb);
    if (gone.length) {
      console.log(
        `pocket-mini: removed ${gone.length} expired download(s): ${gone.join(", ")}`,
      );
    }
  }
  await Deno.mkdir(store.root, { recursive: true });
  await store.load();
  await leases.load();
  await sweep();
  const app = createApp({
    cfg,
    store,
    runner,
    instabox,
    warmups: new Warmups((id, until) => leases.set(id, until)),
    leases,
    staticRoot,
  });
  return { app, sweep };
}

if (import.meta.main) {
  const cfg = loadConfig();
  const { app, sweep } = await init(cfg);
  setInterval(() => void sweep(), 3600_000);
  Deno.serve({ hostname: cfg.host, port: cfg.port }, app.fetch);
  console.log(
    `pocket-mini: http://${cfg.host}:${cfg.port}${cfg.basePath || "/"}  (data: ${cfg.dataDir}, instabox: ${
      cfg.instaboxMock ? "mock" : cfg.instaboxApiKey ? "live" : "live, no key set"
    })`,
  );
}
