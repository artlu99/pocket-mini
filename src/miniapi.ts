/**
 * `Deps` over HTTP: the Cloudflare Worker's stand-ins for the mini's local objects. Every call
 * here is one request to the agent (`agent.ts`), which holds the real store, queue, instabox
 * client and lease book. Built once in `worker/index.tsx`; tests drive it against the agent
 * in-process, which is the whole split exercised without Cloudflare.
 */
import type { AppIo, Deps } from "./app.ts";
import type { Config } from "./config.ts";
import { InstaboxError, instaboxErrorFromBody, type Machine, type SshToken } from "./instabox/client.ts";
import { ACTIVE, type Job } from "./jobs/store.ts";
import type { LogLine, WarmSession } from "./instabox/warm.ts";

/** One authenticated request to the agent. `fetchImpl` is injected so tests can use an in-process app. */
export class MiniApi {
  constructor(
    readonly base: string,
    readonly token: string,
    readonly fetchImpl: (input: Request, init?: RequestInit) => Promise<Response>,
    /** Sent on every call when Cloudflare Access guards the tunnel: the Worker's service identity. */
    readonly accessHeaders: Record<string, string> = {},
  ) {}

  request(path: string, init: RequestInit = {}): Request {
    const url = new URL(path, this.base);
    return new Request(url, {
      ...init,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...this.accessHeaders,
        ...init.headers,
      },
    });
  }

  async send(path: string, init?: RequestInit): Promise<Response> {
    return await this.fetchImpl(this.request(path, init));
  }

  /** JSON, or a thrown InstaboxError rebuilt from the agent's error envelope. */
  async boxed<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await this.send(path, init);
    const text = await res.text();
    const data: unknown = text ? JSON.parse(text) : null;
    if (!res.ok) {
      throw instaboxErrorFromBody(
        data as { error?: { code?: string; message?: string; retryAfterSeconds?: number } } | null,
        res.status,
      );
    }
    return data as T;
  }
}

const noSession = (): WarmSession => ({ lines: [], done: false, finished: Promise.resolve() });

/**
 * The Worker's `Deps`. The leases cache is the one impurity: `LeaseBook.active` is synchronous on
 * the mini, so its answer is served from a snapshot refreshed at most once a second (and always
 * right after a box list, which every page render fetches first). A badge can therefore lag one
 * render behind; the page re-renders every 15 seconds.
 */
export function miniDeps(api: MiniApi, cfg: Config): Deps {
  const json = async <T>(path: string, init?: RequestInit): Promise<{ status: number; data: T }> => {
    const res = await api.send(path, init);
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) as T : null as T };
  };
  const post = (payload?: unknown): RequestInit => ({
    method: "POST",
    ...(payload !== undefined && payload !== null && Object.keys(payload).length > 0
      ? { body: JSON.stringify(payload), headers: { "content-type": "application/json" } }
      : {}),
  });

  const leasesCache: { held: Record<string, string>; at: number; busy: Promise<void> | null } = {
    held: {},
    at: 0,
    busy: null,
  };
  const refreshLeases = (): Promise<void> => {
    if (leasesCache.busy) return leasesCache.busy;
    leasesCache.busy = json<{ held: Record<string, string> }>("/agent/leases")
      .then(({ data }) => {
        leasesCache.held = data?.held ?? {};
        leasesCache.at = Date.now();
      })
      .catch(() => {})
      .finally(() => leasesCache.busy = null);
    return leasesCache.busy;
  };

  const jobs = async (): Promise<Job[]> => (await json<{ jobs: Job[] }>("/agent/jobs")).data?.jobs ?? [];
  const job = async (id: string): Promise<Job | undefined> => {
    const { status, data } = await json<Job>(`/agent/jobs/${encodeURIComponent(id)}`);
    return status === 200 ? data : undefined;
  };
  const instaboxOnly = (): never => {
    throw new InstaboxError("This call only runs on the mini.", "internal");
  };

  const deps: Deps = {
    cfg,
    staticRoot: "",
    store: {
      all: jobs,
      done: async () => (await jobs()).filter((j) => j.status === "done" && j.files.length > 0),
      get: (id) => job(id),
      active: async (url) => (await jobs()).find((j) => j.url === url && ACTIVE.includes(j.status)),
      create: async (url, playlist) => (await json<Job>("/agent/jobs", post({ url, playlist }))).data,
      dir: () => "", // never used: the Worker serves mp3s through `io.jobFile`
    },
    runner: {
      // The agent's create endpoint enqueues; there is nothing left to do here.
      enqueue: () => {},
      cancel: async (id) => {
        const { status, data } = await json<Job>(`/agent/jobs/${encodeURIComponent(id)}/cancel`, post());
        return status === 200 ? data : undefined;
      },
    },
    instabox: {
      list: async () => {
        const machines = await api.boxed<{ machines: Machine[] }>("/agent/boxes").then((r) => r.machines);
        void refreshLeases(); // the badge data travels with the next read, never behind it
        return machines;
      },
      get: async (id) => await api.boxed<Machine>(`/agent/boxes/${encodeURIComponent(id)}`),
      wake: instaboxOnly,
      exec: instaboxOnly,
      lease: async (id, ttlSeconds) =>
        await api.boxed<{ expiresAt: string }>(
          `/agent/instabox/lease/${encodeURIComponent(id)}`,
          post({ ttlSeconds }),
        ),
      releaseLease: instaboxOnly,
      resume: instaboxOnly,
      start: instaboxOnly,
      waitOperation: instaboxOnly,
      sshToken: async (id, ttlSeconds) =>
        await api.boxed<SshToken>(
          `/agent/instabox/ssh-token/${encodeURIComponent(id)}`,
          post({ ttlSeconds }),
        ),
    },
    leases: {
      active: (id) => {
        if (Date.now() - leasesCache.at > 1000) void refreshLeases();
        return leasesCache.held[id];
      },
      set: (id, expiresAt) => {
        leasesCache.held[id] = expiresAt;
        leasesCache.at = Date.now();
        void api.send(`/agent/leases/${encodeURIComponent(id)}`, post({ until: expiresAt }));
      },
    },
    warmups: {
      start: async (_api, id, opts) => {
        await api.send(`/agent/boxes/${encodeURIComponent(id)}/warm`, post({ revive: opts?.revive }));
        return noSession();
      },
      get: async (id) => {
        const { status, data } = await json<{ lines: LogLine[]; done: boolean }>(
          `/agent/warmups/${encodeURIComponent(id)}`,
        );
        return status === 200 && data ? { ...data, finished: Promise.resolve() } : undefined;
      },
    },
  };
  return deps;
}

/** `io.jobEvents` / `io.warmEvents` for the Worker: the agent renders the frames; this carries the
 * stream. One subrequest per stream, however long the job runs. */
export function sseOver(
  api: MiniApi,
  path: (id: string) => string,
): NonNullable<AppIo["jobEvents"]> {
  return async (c) => {
    const res = await api.send(path(c.req.param("id")!));
    return new Response(res.body, {
      status: res.status,
      headers: {
        "content-type": res.headers.get("content-type") ?? "text/event-stream",
        "cache-control": "no-store",
      },
    });
  };
}
/** `io.jobFile` for the Worker: the mini owns validation, ranges and names; this just carries bytes. */
export function jobFileOver(api: MiniApi): AppIo["jobFile"] {
  return async (c) => {
    const target = new URL(
      `/agent/jobs/${encodeURIComponent(c.req.param("job")!)}/mp3/${encodeURIComponent(c.req.param("n")!)}` +
        (c.req.query("dl") !== undefined ? "?dl=1" : ""),
      api.base,
    );
    const res = await api.fetchImpl(
      new Request(target, {
        method: c.req.method,
        headers: {
          authorization: `Bearer ${api.token}`,
          ...api.accessHeaders,
          ...(c.req.header("range") ? { range: c.req.header("range")! } : {}),
        },
        body: undefined,
      }),
    );
    return new Response(res.body, res);
  };
}
