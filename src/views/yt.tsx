import type { Job, JobStatus } from "../jobs/store.ts";
import { ACTIVE } from "../jobs/store.ts";
import { Layout } from "./layout.tsx";
import { ago, cx, fmtSize, IconClipboard, Notice, PageHeading } from "./ui.tsx";

const LABEL: Record<JobStatus, string> = {
  queued: "Queued",
  probing: "Looking up",
  downloading: "Downloading",
  converting: "Converting to mp3",
  done: "Done",
  error: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
};

const BADGE: Record<JobStatus, string> = {
  queued: "badge-ghost",
  probing: "badge-info",
  downloading: "badge-info",
  converting: "badge-warning",
  done: "badge-success",
  error: "badge-error",
  cancelled: "badge-ghost",
  interrupted: "badge-warning",
};

/** The page. `prefill` comes from `?url=` (the iOS Shortcut); `job` from `?job=`. */
export function YtPage({
  base,
  prefill,
  job,
  error,
  recent,
}: {
  base: string;
  prefill: string;
  job?: Job;
  error?: string;
  recent: Job[];
}) {
  return (
    <Layout base={base} title="YouTube → MP3 · Pocket Mini" tab="yt">
      <PageHeading title="YouTube → MP3" />
      {error && Notice(error)}
      <form
        id="yt-form"
        class="card mb-4 flex flex-col gap-3 bg-base-100 p-4"
        hx-post={`${base}/api/yt/jobs`}
        hx-target="#job"
        hx-swap="outerHTML"
        hx-trigger={prefill ? "load, submit" : "submit"}
      >
        <div class="relative">
          <input
            class="input yt-link w-full min-w-0"
            type="text"
            inputmode="url"
            name="url"
            required
            placeholder="YouTube link"
            value={prefill}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            aria-label="YouTube link"
          />
          <button
            type="button"
            class="field-icon"
            aria-label="Paste from clipboard"
            hx-on:click="navigator.clipboard.readText().then(t=>{const i=this.parentElement.querySelector('input');if(t.trim())i.value=t.trim()}).catch(()=>{})"
          >
            <IconClipboard />
          </button>
        </div>
        <div class="flex items-center justify-between">
          <label class="label cursor-pointer gap-3 p-0">
            <span>Whole playlist</span>
            <input
              type="checkbox"
              name="playlist"
              value="1"
              class="toggle toggle-primary toggle-sm"
            />
          </label>
          <button class="btn btn-primary" type="submit">Download</button>
        </div>
        <p class="text-xs opacity-60">
          Each mp3 is tagged from YouTube (title, artist, year, genre) and carries its cover art.
        </p>
      </form>

      {job ? <JobBox base={base} job={job} /> : <div id="job"></div>}

      <h2 class="mb-3 mt-8 text-xs font-semibold uppercase tracking-widest text-base-content/50">
        Recent downloads
      </h2>
      <Recent base={base} jobs={recent} />
    </Layout>
  );
}

/** The live region. While the job runs it listens to its event stream, which ends with a `close` event. */
export function JobBox({ base, job }: { base: string; job: Job }) {
  if (!ACTIVE.includes(job.status)) {
    return <div id="job">{JobBody({ base, job })}</div>;
  }
  return (
    <div
      id="job"
      sse-connect={`${base}/api/yt/jobs/${job.id}/events`}
      sse-close="close"
    >
      <div sse-swap="job">{JobBody({ base, job })}</div>
    </div>
  );
}

/** What each `job` event carries (and what the page shows before the first one). */
export function JobBody({ base, job }: { base: string; job: Job }) {
  const active = ACTIVE.includes(job.status);
  const name = job.title || job.url;
  return (
    <div class="card flex flex-col gap-3 bg-base-100 p-4">
      <div class="flex items-start gap-3">
        {job.thumbnail && (
          <img
            src={job.thumbnail}
            alt=""
            class="size-16 shrink-0 rounded-2xl object-cover ring-1 ring-base-content/15"
            referrerpolicy="no-referrer"
          />
        )}
        <div class="min-w-0 flex-1">
          <div class="break-words text-sm font-semibold leading-snug">
            {name}
          </div>
          <div class="mt-1 flex flex-wrap items-center gap-2">
            <span class={cx("badge badge-sm", BADGE[job.status])}>
              {LABEL[job.status]}
            </span>
            {job.files.length > 0 && (
              <span class="text-xs opacity-60">
                {job.files.length} file{job.files.length > 1 ? "s" : ""}
              </span>
            )}
          </div>
        </div>
        {active && (
          <form
            hx-post={`${base}/api/yt/jobs/${job.id}/cancel`}
            hx-target="#job"
            hx-swap="outerHTML"
          >
            <button class="btn btn-ghost btn-xs" type="submit">Cancel</button>
          </form>
        )}
      </div>

      {active && (
        <div class="flex flex-col gap-1">
          <progress
            class="progress progress-primary"
            value={Math.round(job.progress?.percent ?? 0)}
            max="100"
          />
          <div class="text-xs opacity-70">
            {[
              job.progress?.percent !== undefined &&
              `${Math.floor(job.progress.percent)}%`,
              job.progress?.speed,
              job.progress?.eta && `left ${job.progress.eta}`,
              job.progress?.file && `file ${job.progress.file} of ${job.total}`,
            ]
              .filter(Boolean)
              .join(" · ") || "Starting…"}
          </div>
        </div>
      )}

      {job.files.length > 0 && (
        <div class="flex flex-col gap-2">
          {job.files.map((f, n, i) => (
            <div
              key={i}
              class="flex flex-col gap-2 rounded-2xl border border-base-content/10 bg-base-200/80 p-3"
            >
              <div class="break-words text-sm font-medium">
                {f.name.replace(/^\d{3} - /, "").replace(/\.mp3$/, "")}
              </div>
              {f.tags && <div class="break-words text-xs opacity-60">Tagged: {f.tags}</div>}
              <audio
                controls
                preload="none"
                src={`${base}/yt/files/${job.id}/${n}`}
                class="w-full"
              />
              <a
                class="btn btn-outline btn-sm"
                href={`${base}/yt/files/${job.id}/${n}?dl=1`}
                download={f.name}
              >
                Save · {fmtSize(f.size)}
              </a>
            </div>
          ))}
        </div>
      )}

      {job.status === "done" && job.detail && (
        <p class="text-xs opacity-60">
          Some entries were skipped: {job.detail}
        </p>
      )}

      {(job.error || job.status === "interrupted") && (
        <div
          role="alert"
          class="alert alert-error alert-soft flex-col items-start gap-1 text-sm"
        >
          <span>{job.error ?? "This download did not finish."}</span>
          {job.detail && <span class="text-xs opacity-70 break-words">{job.detail}</span>}
          <form
            hx-post={`${base}/api/yt/jobs`}
            hx-target="#job"
            hx-swap="outerHTML"
          >
            <input type="hidden" name="url" value={job.url} />
            {job.playlist && <input type="hidden" name="playlist" value="1" />}
            <button class="btn btn-sm btn-outline" type="submit">
              Try again
            </button>
          </form>
        </div>
      )}

      {job.status === "done" && (
        <div
          hx-get={`${base}/yt/recent`}
          hx-trigger="load"
          hx-target="#recent"
          hx-swap="innerHTML"
        >
        </div>
      )}
    </div>
  );
}

/** Files kept on the server, so one can be fetched again without downloading again. */
export function Recent({ base, jobs }: { base: string; jobs: Job[] }) {
  return (
    <div id="recent">
      {jobs.length === 0
        ? (
          <p class="rounded-box border border-dashed border-base-content/15 bg-base-100/40 px-4 py-8 text-center text-sm leading-relaxed text-base-content/70">
            Nothing here yet. Files stay for two days.
          </p>
        )
        : (
          <ul class="list card overflow-hidden">
            {jobs.map((j) => {
              const size = j.files.reduce((n, f) => n + f.size, 0);
              return (
                <li key={j.id} class="list-row items-center gap-3 py-2">
                  {j.thumbnail && (
                    <img
                      src={j.thumbnail}
                      alt=""
                      class="size-12 shrink-0 rounded-xl object-cover ring-1 ring-base-content/10"
                      referrerpolicy="no-referrer"
                    />
                  )}
                  <div class="min-w-0 flex-1">
                    <a
                      class="block truncate text-sm font-medium"
                      href={`${base}/yt?job=${j.id}`}
                    >
                      {j.title || j.url}
                    </a>
                    <div class="text-xs opacity-60">
                      {j.files.length} file{j.files.length > 1 ? "s" : ""} · {fmtSize(size)} ·{" "}
                      {ago(j.createdAt)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
    </div>
  );
}
