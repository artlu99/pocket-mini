/**
 * The Cloudflare Worker: the public face. Same routes and views as the mini, but its `Deps` are
 * proxies (`miniapi.ts`) that carry every job and instabox call to the Mac mini's agent, and its
 * static files come from Cloudflare's asset store. Holds no state of its own.
 */
import { type AppIo, createApp, type Deps } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { jobFileOver, MiniApi, miniDeps, sseOver } from "../src/miniapi.ts";

interface Bindings {
  /** The mini agent's URL (its Cloudflare Tunnel hostname, or http://127.0.0.1:3100 in dev). */
  MINI_URL: string;
  MINI_TOKEN: string;
  BASE_PATH?: string;
  YT_EXTRA_HOSTS?: string;
  /** The Worker's Cloudflare Access service identity, when the tunnel demands one. */
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

/** Static files come from the asset store; `opts.cache` keeps the sw.js and manifest uncacheable. */
function assetsIo(env: Bindings): Pick<AppIo, "staticFile"> {
  return {
    staticFile: async (c, rel, opts = {}) => {
      // Only the raw-runtime smoke test runs without an asset store.
      if (!env.ASSETS) return c.text("Not found", 404);
      const res = await env.ASSETS.fetch(new Request(new URL(`/${rel}`, c.req.url)));
      if (!opts.cache) return res;
      const headers = new Headers(res.headers);
      headers.set("Cache-Control", opts.cache);
      return new Response(res.body, { status: res.status, headers });
    },
  };
}

function worker(env: Bindings): ReturnType<typeof createApp> {
  const cfg = loadConfig({ BASE_PATH: env.BASE_PATH ?? "", YT_EXTRA_HOSTS: env.YT_EXTRA_HOSTS ?? "" });
  const accessHeaders: Record<string, string> = {};
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
    accessHeaders["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID;
    accessHeaders["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET;
  }
  // workerd's fetch must be called on the global object; as a method it is an illegal invocation.
  const api = new MiniApi(env.MINI_URL, env.MINI_TOKEN, fetch.bind(globalThis), accessHeaders);
  const deps: Deps = {
    ...miniDeps(api, cfg),
    io: {
      ...assetsIo(env),
      jobFile: jobFileOver(api),
      jobEvents: sseOver(api, (id) => `/agent/jobs/${encodeURIComponent(id)}/events`),
      warmEvents: sseOver(api, (id) => `/agent/warmups/${encodeURIComponent(id)}/events`),
    },
  };
  return createApp(deps);
}

// Built once per isolate: the bindings do not change under a deployment's feet.
let memo: { key: string; app: ReturnType<typeof createApp> } | null = null;
function appFor(env: Bindings): ReturnType<typeof createApp> {
  const key = `${env.MINI_URL}|${env.MINI_TOKEN}|${env.BASE_PATH ?? ""}`;
  if (!memo || memo.key !== key) memo = { key, app: worker(env) };
  return memo.app;
}

export default {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    return await appFor(env).fetch(request);
  },
};
