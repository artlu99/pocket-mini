/**
 * The instabox REST API (https://api.instabox.sh/v1/openapi.json), behind one interface so the
 * real client and the in-process mock (mock.ts) are interchangeable.
 */

/** The machine object as the API returns it, trimmed to what Pocket Mini reads. */
export interface Machine {
  id: string;
  name: string;
  state: string;
  /** Set while instabox queued the pause itself (idle or max-run); absent after a pause by hand. */
  autoSuspendedAt?: string | null;
  cooldownUntil?: string | null;
  cooldownReason?: string | null;
  runStartedAt?: string | null;
  /** -1: unlimited. */
  maxRunMinutes: number;
  /** null: no idle pause. */
  autoSuspendAfterSeconds: number | null;
  runtime: {
    ready: boolean;
    processesPreserved?: boolean;
    hostUnreachable?: boolean;
  };
  lastError?: { code: string; message: string } | null;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface Operation {
  id: string;
  state: "queued" | "running" | "succeeded" | "failed";
  error: { code: string; message: string } | null;
}

export interface SshToken {
  /** `ssh -p <port> <token>@<host>`. Shown once; Pocket Mini never stores it. */
  command: string;
  expiresAt?: string;
  hostKeyFingerprint: string;
}

export class InstaboxError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status = 0,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}

export interface Instabox {
  list(): Promise<Machine[]>;
  get(id: string): Promise<Machine>;
  /** Wake a self-paused box (waits for it, up to 45 s). Records activity on a running one. */
  wake(id: string): Promise<Machine>;
  exec(id: string, cmd: string): Promise<ExecResult>;
  /** Hold a box awake; wakes a self-paused one first. */
  lease(id: string, ttlSeconds: number): Promise<{ expiresAt: string }>;
  releaseLease(id: string): Promise<void>;
  resume(id: string): Promise<Operation>;
  start(id: string): Promise<Operation>;
  waitOperation(op: Operation): Promise<Operation>;
  sshToken(id: string, ttlSeconds: number): Promise<SshToken>;
}

/** Pocket Mini's own name for its lease, so renewing and releasing always hit the same one. */
export const LEASE_ID = "pocket-mini";
export const LEASE_SECONDS = 30 * 60;

/** instabox ids look like `m_…`. Anything else is refused before it can become part of a path. */
export const isMachineId = (id: string): boolean => /^[a-z0-9_]{3,64}$/.test(id);

/** An InstaboxError as JSON, so it can travel to the Worker and be rethrown there. */
export function instaboxErrorBody(e: unknown): {
  status: number;
  body: { error: { code: string; message: string; retryAfterSeconds?: number } };
} {
  if (e instanceof InstaboxError) {
    return {
      status: e.status >= 400 ? e.status : 502,
      body: {
        error: {
          code: e.code,
          message: e.message,
          ...(e.retryAfterSeconds !== undefined ? { retryAfterSeconds: e.retryAfterSeconds } : {}),
        },
      },
    };
  }
  return {
    status: 500,
    body: { error: { code: "internal", message: e instanceof Error ? e.message : String(e) } },
  };
}

/** The other end of `instaboxErrorBody`: rebuild the error from an agent response. */
export function instaboxErrorFromBody(
  body: { error?: { code?: string; message?: string; retryAfterSeconds?: number } } | null,
  status: number,
): InstaboxError {
  return new InstaboxError(
    body?.error?.message ?? `${status}`,
    body?.error?.code ?? "http_error",
    status,
    body?.error?.retryAfterSeconds,
  );
}

const idempotencyKey = () => crypto.randomUUID();

export class HttpInstabox implements Instabox {
  constructor(
    readonly baseUrl: string,
    readonly key: string,
  ) {}

  list(): Promise<Machine[]> {
    return this.#json<{ machines: Machine[] }>("/v1/machines").then((r) => r!.machines);
  }
  get(id: string): Promise<Machine> {
    return this.#json(`/v1/machines/${encodeURIComponent(id)}`) as Promise<
      Machine
    >;
  }
  wake(id: string): Promise<Machine> {
    return this.#json(`/v1/machines/${encodeURIComponent(id)}/wake`, {
      method: "POST",
      timeoutMs: 60_000,
    }) as Promise<Machine>;
  }
  async exec(id: string, cmd: string): Promise<ExecResult> {
    const r = await this.#json<ExecResult>(
      `/v1/machines/${encodeURIComponent(id)}/exec`,
      {
        method: "POST",
        body: { cmd, noHistory: true },
        timeoutMs: 60_000,
      },
    );
    return {
      exitCode: r!.exitCode,
      stdout: r!.stdout,
      stderr: r!.stderr,
      timedOut: r!.timedOut,
    };
  }
  async lease(id: string, ttlSeconds: number): Promise<{ expiresAt: string }> {
    const r = await this.#json<{ expiresAt: string }>(
      `/v1/machines/${encodeURIComponent(id)}/activity-leases/${LEASE_ID}`,
      {
        method: "PUT",
        body: { ttlSeconds },
        timeoutMs: 60_000,
      },
    );
    return { expiresAt: r!.expiresAt };
  }
  async releaseLease(id: string): Promise<void> {
    await this.#json(
      `/v1/machines/${encodeURIComponent(id)}/activity-leases/${LEASE_ID}`,
      { method: "DELETE" },
    );
  }
  resume(id: string): Promise<Operation> {
    return this.#mutate(`/v1/machines/${encodeURIComponent(id)}/resume`);
  }
  start(id: string): Promise<Operation> {
    return this.#mutate(`/v1/machines/${encodeURIComponent(id)}/start`);
  }
  /** Long-polls the operation (the API waits up to 25 s per call) until it ends. */
  async waitOperation(op: Operation): Promise<Operation> {
    const deadline = Date.now() + 180_000;
    let current = op;
    while (current.state === "queued" || current.state === "running") {
      if (Date.now() > deadline) {
        throw new InstaboxError("Still starting after 3 minutes.", "timeout");
      }
      current = (await this.#json<Operation>(
        `/v1/operations/${encodeURIComponent(op.id)}?wait=25s`,
        { timeoutMs: 40_000 },
      ))!;
    }
    if (current.state === "failed" && current.error) {
      throw new InstaboxError(current.error.message, current.error.code);
    }
    return current;
  }
  async sshToken(id: string, ttlSeconds: number): Promise<SshToken> {
    const r = await this.#json<SshToken>(
      `/v1/machines/${encodeURIComponent(id)}/ssh-tokens`,
      {
        method: "POST",
        body: { ttlSeconds, name: "pocket-mini" },
      },
    );
    return {
      command: r!.command,
      expiresAt: r!.expiresAt,
      hostKeyFingerprint: r!.hostKeyFingerprint,
    };
  }

  /** resume and start need an Idempotency-Key; they answer 202 with an operation to poll. */
  #mutate(path: string): Promise<Operation> {
    return this.#json<Operation>(path, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey() },
    }) as Promise<Operation>;
  }

  /** One call. Non-2xx answers become InstaboxError with the API's `error.code`. */
  async #json<T>(
    path: string,
    init: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
    } = {},
  ): Promise<T | null> {
    let res: Response;
    try {
      res = await fetch(this.baseUrl + path, {
        method: init.method ?? "GET",
        headers: {
          Authorization: `Bearer ${this.key}`,
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...init.headers,
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(init.timeoutMs ?? 20_000),
      });
    } catch (e) {
      // NotCapable (the process may only reach api.instabox.sh), a timeout, or no network.
      throw new InstaboxError(
        `instabox could not be reached (${e instanceof Error ? e.message : e}).`,
        "network",
      );
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let data: {
      error?: { code?: string; message?: string; retryAfterSeconds?: number };
    } | null = null;
    try {
      data = JSON.parse(text);
    } catch {
      // not JSON: fall through to the error path with the status text
    }
    if (!res.ok) {
      const retry = Number(
        data?.error?.retryAfterSeconds ?? res.headers.get("Retry-After"),
      ) || undefined;
      throw new InstaboxError(
        data?.error?.message ?? `${res.status} ${res.statusText}`.trim(),
        data?.error?.code ?? "http_error",
        res.status,
        retry,
      );
    }
    return data as T;
  }
}
