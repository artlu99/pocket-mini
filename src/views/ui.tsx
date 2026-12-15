/** Small pieces every page uses. Class names are spelled out in full so Tailwind's scanner sees them. */

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

export function fmtSize(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export { clock } from "../lib/clock.ts";

/** "1h 12m", "12m", "40s" for a duration in milliseconds. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m` : `${s}s`;
}

/** How long is left on a free-plan run cap, while the box is running under one. */
export function runCapLeft(
  m: { runStartedAt?: string | null; maxRunMinutes: number },
  now = Date.now(),
): number | undefined {
  if (!(m.maxRunMinutes > 0) || !m.runStartedAt) return undefined;
  return Math.max(
    0,
    Date.parse(m.runStartedAt) + m.maxRunMinutes * 60_000 - now,
  );
}

const stroke = {
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.8",
  "stroke-linecap": "round",
  "stroke-linejoin": "round",
} as const;

export function IconHome() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      class="size-6"
      {...stroke}
    >
      <path d="M4 11.5 12 4l8 7.5" />
      <path d="M6 10v9h12v-9" />
    </svg>
  );
}

export function IconMusic() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      class="size-6"
      {...stroke}
    >
      <path d="M9 18V6l10-2v12" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="16.5" cy="16" r="2.5" />
    </svg>
  );
}

export function IconTerminal() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      class="size-6"
      {...stroke}
    >
      <rect x="3" y="4.5" width="18" height="15" rx="2.5" />
      <path d="m7 9.5 3 2.5-3 2.5" />
      <path d="M12.5 15H17" />
    </svg>
  );
}

export function IconClipboard() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      class="size-5"
      aria-hidden="true"
      {...stroke}
    >
      <rect x="6.5" y="5.5" width="11" height="14" rx="2" />
      <rect x="9" y="3.5" width="6" height="3.2" rx="1" />
    </svg>
  );
}

export function IconChevron() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      class="size-5 shrink-0 opacity-40"
      {...stroke}
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  );
}

/** The title on an inner page. */
export function PageHeading({ title }: { title: string }) {
  return (
    <header class="mb-5">
      <h1 class="text-2xl font-bold tracking-tight">{title}</h1>
    </header>
  );
}

/** A dismissal for the action panel: swap in nothing, so htmx closes the SSE stream properly. */
export const dismiss = `htmx.swap('#action','',{swapStyle:'innerHTML'})`;

/** A refusal, in words. */
export function Notice(text: string) {
  return (
    <div role="alert" class="alert alert-error alert-soft mb-3 text-sm">
      <span>{text}</span>
    </div>
  );
}
