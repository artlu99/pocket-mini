import { mp3Tags } from "./id3.ts";
import { ACTIVE, type Job, type JobFile, type JobStore } from "./store.ts";
import { explain, fileName, mp3s, splitStem, type YtdlpApi, YtdlpError } from "./ytdlp.ts";

/** Runs queued jobs, at most `concurrency` yt-dlp processes at a time. */
export class Runner {
  #running = new Map<string, AbortController & { done: Promise<Job> }>();

  constructor(
    readonly store: JobStore,
    readonly ytdlp: YtdlpApi,
    readonly concurrency: number,
  ) {}

  /** Queue a job (dedupe and the waiting limit are the caller's business). */
  enqueue(job: Job): void {
    this.store.update(job.id, { status: "queued" });
    this.#pump();
  }

  /** Cancel a queued or running job. Resolves once its status is final. */
  async cancel(id: string): Promise<Job | undefined> {
    const job = this.store.get(id);
    if (!job || !ACTIVE.includes(job.status)) return job;
    const running = this.#running.get(id);
    if (running) {
      running.abort();
      return await running.done;
    }
    return this.store.update(id, {
      status: "cancelled",
      error: "Cancelled before it started.",
    });
  }

  #pump(): void {
    while (this.#running.size < this.concurrency) {
      const next = this.store.nextQueued();
      if (!next) return;
      const ctl = new AbortController() as AbortController & {
        done: Promise<Job>;
      };
      ctl.done = this.#run(next, ctl);
      this.#running.set(next.id, ctl);
    }
  }

  /** Never rejects: whatever happens, the job ends in a final status. */
  async #run(
    job: Job,
    ctl: AbortController & { done: Promise<Job> },
  ): Promise<Job> {
    const { store } = this;
    const dir = store.dir(job);
    const set = (patch: Partial<Job>, persist = true) => store.update(job.id, patch, persist);
    let final: Partial<Job>;
    try {
      set({ status: "probing" });
      const info = await this.ytdlp.probe(job.url, job.playlist, ctl.signal);
      if (info.live) throw new YtdlpError("Live, or not premiered yet: try again once it has ended.");
      set({
        title: info.title,
        thumbnail: info.thumbnail,
        total: info.entries.length > 1 ? info.entries.length : undefined,
      });
      set({ status: "downloading" });
      const order: string[] = [];
      const res = await this.ytdlp.download(dir, job.url, job.playlist, (p) => {
        if (p.kind === "postprocess") {
          if (store.get(job.id)?.status === "downloading") {
            set({ status: "converting", progress: undefined });
          }
          return;
        }
        const key = p.file ?? "";
        if (!order.includes(key)) order.push(key);
        const total = store.get(job.id)?.total ?? order.length;
        set(
          {
            progress: {
              percent: p.percent ?? 0,
              speed: p.speed,
              eta: p.eta,
              file: total > 1 ? order.length : undefined,
            },
          },
          false,
        );
      }, ctl.signal);
      // shortcut: titles are matched by the exact id, which is all YouTube needs; a host whose id
      // yt-dlp restricts (`--restrict-filenames`) gets files named by that id. Upgrade if YT_EXTRA_HOSTS matters.
      const titles = new Map(info.entries.map((e) => [e.id, e.title]));
      const files: JobFile[] = (await mp3s(dir)).map(({ stem, size }) => {
        const { index, id } = splitStem(stem);
        return { stem, name: fileName(index, titles.get(id)), size };
      });
      for (const f of files) {
        // For the page only: a tag that cannot be read must not cost anyone a finished download.
        const tags = await mp3Tags(`${dir}/${f.stem}.mp3`).catch((e: unknown) => {
          console.error(`pocket-mini: could not read the tags of ${f.name}:`, e);
          return undefined;
        });
        if (tags) f.tags = tags;
      }
      // In playlist mode a failed entry makes yt-dlp exit non-zero after the others succeeded.
      if (!files.length) {
        // Stopped by a signal is not a failure with a reason; anything else that exited non-zero is.
        throw res.signal
          ? new Error("yt-dlp was stopped.")
          : res.code
          ? explain(res.stderr)
          : new Error("yt-dlp produced no mp3.");
      }
      const skipped = !res.signal && res.code ? explain(res.stderr).detail : undefined;
      final = { status: "done", files, progress: undefined, detail: skipped };
    } catch (e) {
      await store.removeFiles(store.get(job.id)!).catch((e: unknown) =>
        console.error(`pocket-mini: could not clean up job ${job.id}:`, e)
      );
      if (ctl.signal.aborted) final = { status: "cancelled", error: "Cancelled.", progress: undefined };
      else {
        const message = e instanceof Deno.errors.NotFound
          ? `yt-dlp is not installed (looked for \`${this.ytdlp.opts.bin}\`).`
          : (e as Error).message;
        const detail = (e as { detail?: string }).detail;
        console.error(`pocket-mini: job ${job.id} failed:`, detail ?? message);
        final = { status: "error", error: message, detail, progress: undefined };
      }
    }
    set(final);
    // The outcome is on disk before anyone hears of it: a crash right here must not leave it "running".
    await store.settled();
    this.#running.delete(job.id);
    this.#pump();
    return store.get(job.id)!;
  }
}
