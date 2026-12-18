import { type Instabox, InstaboxError, LEASE_SECONDS } from "./client.ts";
import { clock } from "../lib/clock.ts";

export type Level = "info" | "ok" | "warn" | "bad";
export interface LogLine {
  text: string;
  level: Level;
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** What a refusal means for the person holding the phone. */
export function describeError(e: unknown): string {
  if (!(e instanceof InstaboxError)) {
    return `Unexpected problem: ${e instanceof Error ? e.message : String(e)}`;
  }
  const wait = e.retryAfterSeconds ? ` (${Math.ceil(e.retryAfterSeconds / 60)} min)` : "";
  switch (e.code) {
    case "machine_cooldown":
      return `Cooling down${wait}. Nothing can wake it before then.`;
    case "machine_not_running":
      return "The box is not running. Wake it first.";
    case "missing_scope":
      return "The API key lacks a scope this needs. Make it with machines:read and machines:write.";
    case "missing_key":
    case "invalid_key":
    case "expired_key":
    case "revoked_key":
    case "unauthenticated":
      return "The instabox API key is missing, invalid or expired.";
    case "operation_conflict":
      return "Another operation is still running on this box. Try again in a few seconds.";
    case "rate_limited":
      return `Too many starts just now${wait}. Try again then.`;
    case "host_unavailable":
      return "instabox cannot reach this box's host right now. Try again later.";
    case "no_capacity":
      return "No host has room for this box right now. Try again later.";
    case "quota_exceeded":
    case "credit_exhausted":
      return "The plan's limit was reached (its hours, or its number of boxes).";
    case "max_run_disabled":
      return "The box's maximum runtime is 0. Change it before waking the box.";
    case "network":
      return `${e.message} Check the mini's own network.`;
    case "timeout":
      return e.message;
    default:
      return e.message;
  }
}

export interface WarmOptions {
  /** Bring back a box that is paused or stopped by hand, instead of stopping at that step. */
  revive?: boolean;
  leaseSeconds?: number;
  onLease?: (expiresAt: string) => void;
}

/**
 * The warm-up, step by step: cooling down? say so and stop. Paused by hand? resume it. Stopped by
 * hand? say so, or boot it if asked. Paused itself? wake it, and time it. Then an exec ping, which
 * is the proof ssh needs, and a lease so the box is still up when the person gets there.
 * `log` is called as each step ends; a refusal surfaces as an InstaboxError, which the caller
 * words with describeError.
 */
export async function warmUp(
  api: Instabox,
  id: string,
  log: (text: string, level?: Level) => void,
  opts: WarmOptions = {},
): Promise<void> {
  const m = await api.get(id);
  const left = Date.parse(m.cooldownUntil ?? "") - Date.now();
  if (left > 0 && m.cooldownUntil) {
    return log(
      `Cooling down until ${clock(m.cooldownUntil)} (${
        Math.ceil(left / 60_000)
      } min). Nothing can wake it before then.`,
      "warn",
    );
  }
  const pausedByHand = m.state === "suspended" && !m.autoSuspendedAt;
  const stopped = m.state === "stopped";
  if (stopped && !opts.revive) {
    return log("Stopped by hand. Use Start to boot it.", "warn");
  }
  // Chosen by the box's state now, not by the button that was tapped: the card may be a moment old.
  if (pausedByHand || stopped) {
    log(pausedByHand ? "Resuming (it was paused by hand)…" : "Starting (it was stopped)…");
    const t0 = Date.now();
    await api.waitOperation(pausedByHand ? await api.resume(id) : await api.start(id));
    log(`${pausedByHand ? "Resumed" : "Started"} in ${secs(Date.now() - t0)}.`, "ok");
  } else if (m.state === "running" && m.runtime?.ready) {
    log("Already running.");
  } else {
    log("Waking (it paused itself)…");
    const t0 = Date.now();
    const w = await api.wake(id);
    const lost = w.runtime?.processesPreserved === false
      ? "; its programs were not kept, so it booted fresh"
      : "";
    log(`Awake in ${secs(Date.now() - t0)}${lost}.`, "ok");
  }

  log("Pinging the exec path…");
  const t1 = Date.now();
  const r = await api.exec(id, "echo warm");
  if (r.exitCode !== 0 || !r.stdout.includes("warm")) {
    throw new InstaboxError(
      `The box answered with exit code ${r.exitCode}: ${r.stderr.trim().slice(0, 200)}`,
      "exec_failed",
    );
  }
  log(
    `Answered "warm" in ${Date.now() - t1} ms. That is the proof ssh needs.`,
    "ok",
  );

  const leaseSeconds = opts.leaseSeconds ?? LEASE_SECONDS;
  log(`Keeping it up for ${leaseSeconds / 60} min…`);
  const lease = await api.lease(id, leaseSeconds);
  opts.onLease?.(lease.expiresAt);
  log(`Up until ${clock(lease.expiresAt)}. ssh in now.`, "ok");
}

export interface WarmSession {
  lines: LogLine[];
  done: boolean;
  /** Resolves once the warm-up has ended, however it ended. */
  finished: Promise<void>;
}

/** One job per box at a time. Whoever connects sees the same lines, from the start. */
export class Warmups {
  #sessions = new Map<string, WarmSession>();

  constructor(private onLease: (machineId: string, expiresAt: string) => void = () => {}) {}

  /** The session for a box, if there is one. Async so the Worker can proxy it. */
  // deno-lint-ignore require-await -- async on purpose: the Worker's stand-in reaches over the wire
  async get(id: string): Promise<WarmSession | undefined> {
    return this.#sessions.get(id);
  }

  /** Start a warm-up, or join the one already running for this box. */
  start(api: Instabox, id: string, opts: WarmOptions = {}): WarmSession {
    return this.#run(id, (log) =>
      warmUp(api, id, log, {
        ...opts,
        onLease: (expiresAt) => this.onLease(id, expiresAt),
      }));
  }

  #run(
    id: string,
    job: (log: (text: string, level?: Level) => void) => Promise<void>,
  ): WarmSession {
    const running = this.#sessions.get(id);
    if (running && !running.done) return running;
    const s: WarmSession = { lines: [], done: false, finished: Promise.resolve() };
    this.#sessions.set(id, s);
    const log = (text: string, level: Level = "info") => s.lines.push({ text, level });
    s.finished = job(log)
      .catch((e) => void s.lines.push({ text: describeError(e), level: "bad" }))
      .finally(() => s.done = true);
    return s;
  }
}
