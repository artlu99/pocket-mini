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
  ASSETS: { fetch(request: Request): Promise<Response> };
}

/** Static files come from the asset store; `opts.cache` keeps the sw.js and manifest uncacheable. */
function assetsIo(env: Bindings): Pick<AppIo, "staticFile"> {
  return {
    staticFile: async (c, rel, opts = {}) => {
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
  const api = new MiniApi(env.MINI_URL, env.MINI_TOKEN, fetch);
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
