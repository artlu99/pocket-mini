import { Hono } from "hono";
import type { Context } from "hono";
import type { Config } from "./config.ts";
import type { Instabox } from "./instabox/client.ts";
import type { WarmOptions, WarmSession } from "./instabox/warm.ts";
import type { Job } from "./jobs/store.ts";
import { safeRel, sameSiteOnly, serveFile } from "./lib/http.ts";
import { home } from "./routes/home.tsx";
import { ssh, sshApi } from "./routes/ssh.tsx";
import { yt, ytApi } from "./routes/yt.tsx";

/** A value or a promise of it: local objects answer at once, the Worker's proxies over the wire. */
type Awaitable<T> = T | Promise<T>;

/** Everything a route needs, built once in index.tsx (or in a test) and handed to it. */
export interface Deps {
  cfg: Config;
  store: {
    get(id: string): Awaitable<Job | undefined>;
    all(): Awaitable<Job[]>;
    done(): Awaitable<Job[]>;
    /** A job for the same URL that has not finished yet. */
    active(url: string): Awaitable<Job | undefined>;
    create(url: string, playlist: boolean): Awaitable<Job>;
    /** The job's directory on the mini's disk; only the local disk path ever uses it. */
    dir(job: Job): string;
  };
  runner: {
    /** Queue a created job. The mini's agent endpoint enqueues on create; the Worker does not. */
    enqueue(job: Job): void;
    cancel(id: string): Promise<Job | undefined>;
  };
  instabox: Instabox;
  warmups: {
    start(api: Instabox, id: string, opts?: WarmOptions): Awaitable<WarmSession>;
    get(id: string): Awaitable<WarmSession | undefined>;
  };
  leases: {
    /** Served from a snapshot on the Worker, from the book on the mini: sync by design. */
    active(id: string): string | undefined;
    set(id: string, expiresAt: string): void;
  };
  /** The directory holding app.css, htmx, the icons, sw.js and the manifest. */
  staticRoot: string;
  /** How this app reaches the shell's files and a job's mp3s. Default: the local disk. The
   * Cloudflare Worker plugs in a pass-through to the assets store and the mini's agent instead. */
  io?: AppIo;
}

/** The three things a server-less deployment cannot do locally: serve a static file, serve an
 * mp3, and stream progress from local memory. */
export interface AppIo {
  /** A file of the shell by its relative path (`safeRel`-checked already), `opts.cache` set on disk serving. */
  staticFile(c: Context, rel: string, opts?: { cache?: string }): Response | Promise<Response>;
  /** `/yt/files/:job/:n` — validate nothing here; the other end owns the job's files. */
  jobFile(c: Context): Response | Promise<Response>;
  /** `/api/yt/jobs/:id/events` — the stream is produced on the mini and passed through. Optional:
   * without it the shared endpoint renders locally, which is right wherever the queue lives. */
  jobEvents?(c: Context): Response | Promise<Response>;
  /** `/api/ssh/boxes/:id/events` — same pass-through, for a wake's steps. */
  warmEvents?(c: Context): Response | Promise<Response>;
}

export type AppEnv = { Variables: Deps };

export function createApp(deps: Deps): Hono<AppEnv> {
  const app = new Hono<AppEnv>().basePath(deps.cfg.basePath);
  app.use("*", async (c, next) => {
    for (const key of Object.keys(deps) as (keyof Deps)[]) {
      c.set(key, deps[key]);
    }
    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
    // Pages and fragments change with every request; a media file is fetched by position, not by name.
    if (c.res.headers.get("Cache-Control") === null) {
      c.res.headers.set("Cache-Control", "no-store");
    }
  });
  // Every route that can wake a box or start a download lives under /api/, behind this.
  app.use("/api/*", sameSiteOnly);

  // Hono 5's `*` matches the rest of a path but does not capture it: take it from the path itself.
  const staticPrefix = `${deps.cfg.basePath}/static/`;
  app.get("/static/*", (c) => {
    const rel = c.req.path.startsWith(staticPrefix) ? c.req.path.slice(staticPrefix.length) : "";
    let decoded = "\u0000"; // malformed escapes are refused like anything else that is not a name
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      // keep the refusal
    }
    if (safeRel(decoded) === null) return c.text("Not found", 404);
    return deps.io ? deps.io.staticFile(c, decoded) : serveFile(c, deps.staticRoot, decoded);
  });
  app.get(
    "/sw.js",
    (c) =>
      deps.io
        ? deps.io.staticFile(c, "sw.js", { cache: "no-cache" })
        : serveFile(c, deps.staticRoot, "sw.js", { cache: "no-cache" }),
  );
  app.get(
    "/manifest.webmanifest",
    (c) =>
      deps.io
        ? deps.io.staticFile(c, "manifest.webmanifest", { cache: "no-cache" })
        : serveFile(c, deps.staticRoot, "manifest.webmanifest", { cache: "no-cache" }),
  );

  const api = new Hono<AppEnv>().route("/", ytApi).route("/", sshApi);
  app.route("/", home).route("/yt", yt).route("/ssh", ssh).route("/api", api);
  app.notFound((c) => c.text("Not found", 404));
  app.onError((e, c) => {
    console.error("pocket-mini:", e);
    return c.text("Something went wrong on the server.", 500);
  });
  return app;
}
