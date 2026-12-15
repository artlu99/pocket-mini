import { raw } from "hono/html";
import type { Machine, SshToken } from "../instabox/client.ts";
import { Layout } from "./layout.tsx";
import { clock, cx, dismiss, duration, Notice, PageHeading, runCapLeft } from "./ui.tsx";

/** What the page polls while it is visible. */
export const POLL_MS = 15_000;

export function SshPage({
  base,
  boxes,
  held,
  error,
}: {
  base: string;
  boxes: Machine[];
  /** machine id → when our lease ends */
  held: Record<string, string>;
  error?: string;
}) {
  return (
    <Layout base={base} title="SSH warm-up · Pocket Mini" tab="ssh">
      <PageHeading title="SSH warm-up" />
      <div id="notice">{error && Notice(error)}</div>
      <div id="action"></div>
      <div
        id="boxes"
        hx-get={`${base}/ssh/boxes`}
        hx-trigger="refresh"
        hx-swap="innerHTML"
      >
        <BoxList base={base} boxes={boxes} held={held} />
      </div>
      <script>
        {raw(
          `setInterval(()=>{if(!document.hidden)htmx.trigger(document.getElementById("boxes"),"refresh")},${POLL_MS});`,
        )}
      </script>
    </Layout>
  );
}

export function BoxList(
  { base, boxes, held }: {
    base: string;
    boxes: Machine[];
    held: Record<string, string>;
  },
) {
  if (boxes.length === 0) {
    return <p class="text-sm opacity-60">No boxes on this account.</p>;
  }
  return (
    <div class="flex flex-col gap-3">
      {boxes.map((m) => <BoxCard key={m.id} base={base} m={m} held={held[m.id]} />)}
    </div>
  );
}

function badge(m: Machine, cooling: boolean): { text: string; cls: string; dot: string } {
  if (m.runtime?.hostUnreachable) {
    return { text: "Unreachable", cls: "badge-error", dot: "bg-error" };
  }
  if (cooling) return { text: "Cooling down", cls: "badge-error", dot: "bg-error" };
  switch (m.state) {
    case "running":
      return { text: "Running", cls: "badge-success", dot: "bg-success" };
    case "starting":
    case "resuming":
    case "creating":
      return { text: "Starting", cls: "badge-info", dot: "bg-info" };
    case "suspending":
      return { text: "Pausing", cls: "badge-warning", dot: "bg-warning" };
    case "stopping":
      return { text: "Stopping", cls: "badge-warning", dot: "bg-warning" };
    case "suspended":
      return m.autoSuspendedAt
        ? { text: "Paused · idle", cls: "badge-warning", dot: "bg-warning" }
        : { text: "Paused", cls: "badge-neutral", dot: "bg-base-content/40" };
    case "stopped":
      return { text: "Stopped", cls: "badge-neutral", dot: "bg-base-content/40" };
    default:
      return { text: m.state, cls: "badge-error", dot: "bg-error" };
  }
}

export function BoxCard(
  { base, m, held }: { base: string; m: Machine; held?: string },
) {
  const cooling = Date.parse(m.cooldownUntil ?? "") > Date.now();
  const pausedByHand = m.state === "suspended" && !m.autoSuspendedAt;
  const stopped = m.state === "stopped";
  const canWake = !pausedByHand && !stopped;
  const b = badge(m, cooling);
  const api = `${base}/api/ssh/boxes/${m.id}`;
  const facts: string[] = [];
  if (cooling && m.cooldownUntil) {
    facts.push(
      `Cooling down until ${clock(m.cooldownUntil)} (${duration(Date.parse(m.cooldownUntil) - Date.now())})`,
    );
  }
  if (held) facts.push(`Held awake until ${clock(held)}`);
  if (m.state === "running") {
    const cap = runCapLeft(m);
    if (cap !== undefined) facts.push(`Run cap: ${duration(cap)} left`);
    if (m.autoSuspendAfterSeconds) {
      facts.push(
        `Pauses after ${Math.round(m.autoSuspendAfterSeconds / 60)}m idle`,
      );
    }
  }
  if (m.lastError && m.state === "error") facts.push(m.lastError.message);

  return (
    <div class="card flex flex-col gap-2 bg-base-100 p-4">
      <div class="flex items-start justify-between gap-3">
        <div class="flex min-w-0 items-center gap-2.5">
          <span class={cx("size-2 shrink-0 rounded-full", b.dot)} aria-hidden="true" />
          <div class="min-w-0">
            <div class="truncate font-semibold tracking-tight">{m.name}</div>
            <div class="font-mono text-xs text-base-content/45">{m.id}</div>
          </div>
        </div>
        <span class={cx("badge badge-sm shrink-0", b.cls)}>{b.text}</span>
      </div>

      {facts.length > 0 && (
        <div class="flex flex-col gap-0.5 pl-4 text-sm leading-relaxed text-base-content/70">
          {facts.map((f, i) => <div key={i}>{f}</div>)}
        </div>
      )}

      <div class="mt-1 flex flex-wrap gap-2">
        {canWake && (
          <button
            type="button"
            class="btn btn-primary btn-sm"
            hx-post={`${api}/warm`}
            hx-target="#action"
            hx-swap="innerHTML"
            disabled={cooling}
          >
            Warm up
          </button>
        )}
        {pausedByHand && (
          <button
            type="button"
            class="btn btn-primary btn-sm"
            hx-post={`${api}/resume`}
            hx-target="#action"
            hx-swap="innerHTML"
          >
            Resume
          </button>
        )}
        {stopped && (
          <button
            type="button"
            class="btn btn-primary btn-sm"
            hx-post={`${api}/start`}
            hx-target="#action"
            hx-swap="innerHTML"
          >
            Start
          </button>
        )}
        {canWake && (
          held
            ? (
              <button
                type="button"
                class="btn btn-soft btn-sm"
                hx-delete={`${api}/lease`}
                hx-target="#boxes"
                hx-swap="innerHTML"
              >
                Release
              </button>
            )
            : (
              <button
                type="button"
                class="btn btn-soft btn-sm"
                hx-post={`${api}/lease`}
                hx-target="#boxes"
                hx-swap="innerHTML"
              >
                Keep awake 30m
              </button>
            )
        )}
        <button
          type="button"
          class="btn btn-soft btn-sm"
          hx-post={`${api}/ssh-token`}
          hx-target="#action"
          hx-swap="innerHTML"
        >
          SSH command
        </button>
      </div>
    </div>
  );
}

/** The response to Warm up, Resume and Start: it opens the box's event stream and shows its steps as they happen. */
export function ActionPanel(
  { base, id, title }: { base: string; id: string; title: string },
) {
  return (
    <div class="mb-3" sse-connect={`${base}/api/ssh/boxes/${id}/events`} sse-close="close">
      <div class="card flex flex-col gap-2 bg-base-100 p-4">
        <div class="flex items-center justify-between gap-2">
          <span class="font-semibold">{title}</span>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            hx-on:click={dismiss}
            aria-label="Dismiss"
          >
            Dismiss
          </button>
        </div>
        <ul
          sse-swap="log"
          hx-swap="beforeend"
          class="flex flex-col gap-1.5 text-sm leading-relaxed"
        >
        </ul>
      </div>
      <div
        hx-get={`${base}/ssh/boxes`}
        hx-trigger="sse:refresh"
        hx-target="#boxes"
        hx-swap="innerHTML"
      >
      </div>
    </div>
  );
}

export function LogLine(
  { text, level }: { text: string; level: "info" | "ok" | "warn" | "bad" },
) {
  return (
    <li
      class={cx(
        level === "ok" && "text-success",
        level === "warn" && "text-warning",
        level === "bad" && "text-error",
        "flex gap-2",
      )}
    >
      <span aria-hidden="true">
        {level === "ok" ? "✓" : level === "warn" ? "!" : level === "bad" ? "✗" : "·"}
      </span>
      <span>{text}</span>
    </li>
  );
}

/** Minted on demand, shown once, never stored. */
export function SshCommand({ name, token }: { name: string; token: SshToken }) {
  return (
    <div class="card mb-3 flex flex-col gap-3 bg-base-100 p-4">
      <div class="flex items-center justify-between gap-2">
        <span class="font-semibold tracking-tight">SSH command · {name}</span>
        <button
          type="button"
          class="btn btn-ghost btn-xs"
          hx-on:click={dismiss}
          aria-label="Dismiss"
        >
          Dismiss
        </button>
      </div>
      <div class="mockup-code bg-neutral text-neutral-content" dir="ltr">
        <pre data-prefix="$"><code>{token.command}</code></pre>
      </div>
      <button
        type="button"
        class="btn btn-primary w-full"
        hx-on:click="navigator.clipboard.writeText(this.parentElement.querySelector('code').textContent).then(()=>{this.textContent='Copied';this.classList.add('btn-success')}).catch(()=>{})"
      >
        Copy
      </button>
      <p class="text-xs leading-relaxed text-base-content/60">
        For Termius, Blink or any terminal. {token.expiresAt && `Works until ${clock(token.expiresAt)}.`}{" "}
        The token is shown only this once.
      </p>
      <p class="break-all rounded-xl bg-base-300 px-3 py-2 font-mono text-xs leading-relaxed text-base-content/80">
        Host key {token.hostKeyFingerprint}
      </p>
    </div>
  );
}
