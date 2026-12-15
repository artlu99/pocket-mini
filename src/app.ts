import { Hono } from "hono";
import type { Config } from "./config.ts";
import type { Instabox } from "./instabox/client.ts";
import type { LeaseBook } from "./instabox/leases.ts";
import type { Warmups } from "./instabox/warm.ts";
import type { Runner } from "./jobs/runner.ts";
import type { JobStore } from "./jobs/store.ts";
import { sameSiteOnly, serveFile } from "./lib/http.ts";
import { home } from "./routes/home.tsx";
import { ssh, sshApi } from "./routes/ssh.tsx";
import { yt, ytApi } from "./routes/yt.tsx";

/** Everything a route needs, built once in index.tsx (or in a test) and handed to it. */
export interface Deps {
  cfg: Config;
  store: JobStore;
  runner: Runner;
  instabox: Instabox;
  warmups: Warmups;
  leases: LeaseBook;
  /** The directory holding app.css, htmx, the icons, sw.js and the manifest. */
  staticRoot: string;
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
    return serveFile(c, deps.staticRoot, decoded);
  });
  app.get(
    "/sw.js",
    (c) => serveFile(c, deps.staticRoot, "sw.js", { cache: "no-cache" }),
  );
  app.get(
    "/manifest.webmanifest",
    (c) =>
      serveFile(c, deps.staticRoot, "manifest.webmanifest", {
        cache: "no-cache",
      }),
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
