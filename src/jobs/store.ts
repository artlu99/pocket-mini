/**
 * Job metadata and mp3s on disk: `<dataDir>/jobs/<id>/meta.json` and `*.mp3` beside it.
 * Everything is kept in memory and written through, so a restart loses only what was running.
 */
export type JobStatus =
  | "queued"
  | "probing"
  | "downloading"
  | "converting"
  | "done"
  | "error"
  | "cancelled"
  | "interrupted";

export const ACTIVE: readonly JobStatus[] = [
  "queued",
  "probing",
  "downloading",
  "converting",
];

/** One finished mp3. `name` is what the phone sees; `stem` is the file on disk (`<id>`, or `<index> - <id>` in a playlist). */
export interface JobFile {
  stem: string;
  name: string;
  size: number;
  /** Artist, album, year, genre and the cover, read back from the mp3's ID3 tag; one line for the page. */
  tags?: string;
}

export interface JobProgress {
  percent: number;
  speed?: string;
  eta?: string;
  /** 1-based position of the file being downloaded. */
  file?: number;
}

export interface Job {
  id: string;
  url: string;
  playlist: boolean;
  status: JobStatus;
  createdAt: string;
  /** Bumped on every change; progress events compare it to know what to push. */
  updatedAt: string;
  title?: string;
  thumbnail?: string;
  /** Entries found by the probe, once known. */
  total?: number;
  progress?: JobProgress;
  files: JobFile[];
  /** Readable reason for error, cancelled and interrupted. */
  error?: string;
  /** The raw yt-dlp (or other) message behind `error`, for debugging. */
  detail?: string;
}

export const MAX_WAITING = 20;

export class JobStore {
  readonly root: string;
  #jobs = new Map<string, Job>();
  #listeners = new Map<string, Set<() => void>>();

  constructor(readonly dataDir: string) {
    this.root = `${dataDir}/jobs`;
  }

  dir(job: Job): string {
    return `${this.root}/${job.id}`;
  }

  get(id: string): Job | undefined {
    return this.#jobs.get(id);
  }

  /** Newest first. */
  all(): Job[] {
    return [...this.#jobs.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  done(): Job[] {
    return this.all().filter((j) => j.status === "done" && j.files.length > 0);
  }

  /** A job for the same URL that has not finished yet. */
  active(url: string): Job | undefined {
    return this.all().find((j) => j.url === url && ACTIVE.includes(j.status));
  }

  nextQueued(): Job | undefined {
    return this.all().reverse().find((j) => j.status === "queued");
  }

  /** Load what is on disk. A job that was running when the process died is marked interrupted, and its partial files go. */
  async load(): Promise<void> {
    this.#jobs.clear();
    for await (const entry of Deno.readDir(this.root)) {
      if (!entry.isDirectory) continue;
      try {
        const job = JSON.parse(
          await Deno.readTextFile(`${this.root}/${entry.name}/meta.json`),
        ) as Job;
        if (job.id !== entry.name || !job.url || !job.status) {
          throw new Error("bad meta.json");
        }
        this.#jobs.set(job.id, job);
        if (ACTIVE.includes(job.status)) {
          this.update(job.id, {
            status: "interrupted",
            error: "Interrupted: the server restarted before this download finished.",
            progress: undefined,
          });
          await this.removeFiles(job);
        }
      } catch (e) {
        console.error(
          `pocket-mini: skipping job ${entry.name}:`,
          e instanceof Error ? e.message : e,
        );
      }
    }
  }

  async create(url: string, playlist: boolean): Promise<Job> {
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    // Strictly increasing: two jobs made in the same millisecond still queue and expire in order.
    const newest = this.all()[0]?.createdAt ?? "";
    const now = new Date().toISOString();
    const createdAt = now > newest ? now : new Date(Date.parse(newest) + 1).toISOString();
    const job: Job = {
      id,
      url,
      playlist,
      status: "queued",
      createdAt,
      updatedAt: now,
      files: [],
    };
    await Deno.mkdir(this.dir(job), { recursive: true });
    this.#jobs.set(id, job);
    await this.save(job);
    return job;
  }

  /** Merge `patch` into a job and tell its listeners. Pass `persist = false` for progress ticks. */
  update(id: string, patch: Partial<Job>, persist = true): Job {
    const job = this.#jobs.get(id);
    if (!job) throw new Error(`no such job: ${id}`);
    Object.assign(job, patch, { updatedAt: new Date().toISOString() });
    if (persist) {
      this.save(job).catch((e) => console.error("pocket-mini: cannot save job:", e));
    }
    for (const fn of this.#listeners.get(id) ?? []) fn();
    return job;
  }

  /** `fn` runs on every change to the job. Returns the unsubscribe function. */
  watch(id: string, fn: () => void): () => void {
    const set = this.#listeners.get(id) ?? new Set();
    set.add(fn);
    this.#listeners.set(id, set);
    return () => set.delete(fn);
  }

  /** Delete every download of a job, keeping `meta.json`. */
  async removeFiles(job: Job): Promise<void> {
    const dir = this.dir(job);
    const names: string[] = [];
    try {
      // Collect first, delete after: removing entries during a listing can make it skip some.
      for await (const e of Deno.readDir(dir)) names.push(e.name);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
    for (const name of names) {
      // Not meta.json.tmp either: that is a save in flight, which may be renamed away under us.
      if (name.startsWith("meta.json")) continue;
      await Deno.remove(`${dir}/${name}`, { recursive: true }).catch((e) => {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      });
    }
    if (job.files.length) this.update(job.id, { files: [] });
  }

  /** Retention: finished jobs past their age, then the oldest finished ones until the mp3s fit the budget. */
  async cleanup(ttlHours: number, maxDiskMb: number): Promise<string[]> {
    const finished = this.all().filter((j) => !ACTIVE.includes(j.status));
    const expired = new Set(
      finished.filter((j) => Date.now() - Date.parse(j.createdAt) > ttlHours * 3600_000),
    );
    let total = finished.reduce(
      (n, j) => n + j.files.reduce((m, f) => m + f.size, 0),
      0,
    );
    const budget = maxDiskMb * 1024 * 1024;
    for (const j of [...finished].reverse()) {
      if (expired.has(j)) {
        total -= j.files.reduce((m, f) => m + f.size, 0);
        continue;
      }
      if (total <= budget) break;
      total -= j.files.reduce((m, f) => m + f.size, 0);
      expired.add(j);
    }
    for (const j of expired) {
      await Deno.remove(this.dir(j), { recursive: true }).catch(() => {});
      this.#jobs.delete(j.id);
    }
    return [...expired].map((j) => j.id);
  }

  /** Resolves once every save started so far is on disk. */
  settled(): Promise<unknown> {
    return this.#writes;
  }

  /** Writes go one after another: progress ticks and phase changes can land in the same millisecond. */
  #writes: Promise<unknown> = Promise.resolve();

  private save(job: Job): Promise<void> {
    const path = `${this.dir(job)}/meta.json`;
    const data = JSON.stringify(job);
    this.#writes = this.#writes
      .catch(() => {})
      .then(() => Deno.writeTextFile(`${path}.tmp`, data))
      .then(() => Deno.rename(`${path}.tmp`, path));
    return this.#writes as Promise<void>;
  }
}
