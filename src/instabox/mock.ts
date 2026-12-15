// deno-lint-ignore-file require-await -- the fake keeps the real client's async signatures
/**
 * An in-process instabox, for `INSTABOX_MOCK=1`: every state a free-plan box can be in, and the
 * refusals the real API gives. Timings are simulated; pass `speed: 0` for instant transitions.
 *
 * Shortcuts: no idle timer (the boxes stay where they are put) and no max-run cap.
 */
import type { ExecResult, Instabox, Machine, Operation, SshToken } from "./client.ts";
import { InstaboxError } from "./client.ts";

const iso = (ms: number) => new Date(ms).toISOString();
const MIN = 60_000;

export function mockMachine(
  id: string,
  name: string,
  patch: Partial<Machine> = {},
): Machine {
  const now = Date.now();
  return {
    id,
    name,
    state: "running",
    maxRunMinutes: 120,
    autoSuspendAfterSeconds: 30 * 60,
    runStartedAt: iso(now - 48 * MIN),
    runtime: { ready: true, processesPreserved: true },
    ...patch,
  };
}

/** The default cast: one box per state the page can show. */
export function defaultMockMachines(now = Date.now()): Machine[] {
  return [
    mockMachine("m_dev", "dev"),
    mockMachine("m_build", "build", {
      state: "suspended",
      autoSuspendedAt: iso(now - 20 * MIN),
      runStartedAt: null,
      maxRunMinutes: 480,
      runtime: { ready: false, processesPreserved: true },
    }),
    mockMachine("m_scratch", "scratch", {
      state: "suspended",
      runStartedAt: null,
      maxRunMinutes: 480,
      runtime: { ready: false, processesPreserved: true },
    }),
    mockMachine("m_archive", "archive", {
      state: "stopped",
      runStartedAt: null,
      maxRunMinutes: 480,
      runtime: { ready: false, processesPreserved: false },
    }),
    mockMachine("m_render", "render", {
      state: "suspended",
      autoSuspendedAt: iso(now - 2 * MIN),
      cooldownUntil: iso(now + 9 * MIN),
      runStartedAt: null,
      maxRunMinutes: 480,
      runtime: { ready: false, processesPreserved: true },
    }),
  ];
}

export class MockInstabox implements Instabox {
  #machines: Map<string, Machine>;
  #leases = new Map<string, number>();
  #ops = new Map<string, { op: Operation; done: Promise<void> }>();
  #speed: number;

  constructor(machines: Machine[] = defaultMockMachines(), speed = 1) {
    this.#machines = new Map(machines.map((m) => [m.id, structuredClone(m)]));
    this.#speed = speed;
  }

  /** Test hook: put a box into a state directly. */
  set(id: string, patch: Partial<Machine>): void {
    Object.assign(this.#machine(id), patch);
  }

  async list(): Promise<Machine[]> {
    return [...this.#machines.values()].map((m) => structuredClone(m));
  }
  async get(id: string): Promise<Machine> {
    return structuredClone(this.#machine(id));
  }

  async wake(id: string): Promise<Machine> {
    const m = this.#machine(id);
    this.#refuseCooldown(m);
    if (m.state === "suspended" && !m.autoSuspendedAt) {
      throw new InstaboxError(
        `${m.name} was paused by hand; resume it instead.`,
        "operation_conflict",
        409,
      );
    }
    if (m.state !== "running") {
      await this.#wait(2000);
      this.#running(m);
    }
    return structuredClone(m);
  }

  async exec(id: string, cmd: string): Promise<ExecResult> {
    const m = this.#machine(id);
    this.#refuseCooldown(m);
    if (m.state === "suspended" && m.autoSuspendedAt) await this.wake(id);
    else if (m.state !== "running") {
      throw new InstaboxError(
        `${m.name} is not running.`,
        "machine_not_running",
        409,
      );
    }
    await this.#wait(400);
    const out = /^echo\s+(\S+)$/.exec(cmd.trim());
    return {
      exitCode: 0,
      stdout: `${out ? out[1] : "ok"}\n`,
      stderr: "",
      timedOut: false,
    };
  }

  async lease(id: string, ttlSeconds: number): Promise<{ expiresAt: string }> {
    const m = this.#machine(id);
    this.#refuseCooldown(m);
    if (m.state === "suspended" && m.autoSuspendedAt) await this.wake(id);
    else if (m.state !== "running") {
      throw new InstaboxError(
        `${m.name} is not running.`,
        "machine_not_running",
        409,
      );
    }
    const expiresAt = iso(Date.now() + ttlSeconds * 1000);
    this.#leases.set(id, Date.now() + ttlSeconds * 1000);
    return { expiresAt };
  }

  async releaseLease(id: string): Promise<void> {
    this.#machine(id);
    this.#leases.delete(id);
  }

  async resume(id: string): Promise<Operation> {
    const m = this.#machine(id);
    this.#refuseCooldown(m);
    if (m.state !== "suspended") {
      throw new InstaboxError(
        `${m.name} is not paused.`,
        "operation_conflict",
        409,
      );
    }
    return this.#operation(m, 1500);
  }

  async start(id: string): Promise<Operation> {
    const m = this.#machine(id);
    this.#refuseCooldown(m);
    if (m.state !== "stopped") {
      throw new InstaboxError(
        `${m.name} is not stopped.`,
        "operation_conflict",
        409,
      );
    }
    return this.#operation(m, 3000);
  }

  async waitOperation(op: Operation): Promise<Operation> {
    const entry = this.#ops.get(op.id);
    if (!entry) return op;
    await entry.done;
    return structuredClone(entry.op);
  }

  async sshToken(id: string, ttlSeconds: number): Promise<SshToken> {
    const m = this.#machine(id);
    if (m.state === "deleting") {
      throw new InstaboxError(
        `${m.name} is being deleted.`,
        "operation_conflict",
        409,
      );
    }
    return {
      command: `ssh -p 22 ibssh_${"abcdefghijklmnopqrstuvwxyz"}@ssh.instabox.sh`,
      expiresAt: iso(Date.now() + ttlSeconds * 1000),
      hostKeyFingerprint: "SHA256:mockmockmockmockmockmockmockmockmockmockmo",
    };
  }

  #machine(id: string): Machine {
    const m = this.#machines.get(id);
    if (!m) {
      throw new InstaboxError(`No such machine: ${id}.`, "not_found", 404);
    }
    return m;
  }

  #refuseCooldown(m: Machine): void {
    const left = Date.parse(m.cooldownUntil ?? "") - Date.now();
    if (left > 0) {
      throw new InstaboxError(
        `${m.name} is cooling down.`,
        "machine_cooldown",
        409,
        Math.ceil(left / 1000),
      );
    }
  }

  #running(m: Machine): void {
    Object.assign(m, {
      state: "running",
      autoSuspendedAt: null,
      runStartedAt: m.runStartedAt ?? iso(Date.now()),
      maxRunMinutes: 120,
      runtime: { ready: true, processesPreserved: true },
    });
  }

  /** Like the real long-poll: answers once the operation has ended. */
  #operation(m: Machine, ms: number): Operation {
    const op: Operation = {
      id: crypto.randomUUID(),
      state: "queued",
      error: null,
    };
    const entry = { op, done: Promise.resolve() };
    entry.done = new Promise<void>((resolve) => {
      setTimeout(() => {
        op.state = "running";
        this.#wait(ms).then(() => {
          this.#running(m);
          op.state = "succeeded";
          resolve();
        });
      }, 0);
    });
    this.#ops.set(op.id, entry);
    return structuredClone(op);
  }

  async #wait(ms: number): Promise<void> {
    await new Promise((r) => setTimeout(r, ms * this.#speed));
  }
}
