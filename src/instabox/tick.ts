/**
 * The warming tick: on a timer, bring back boxes that paused *themselves*, so they are warm
 * without anyone tapping. Deliberately narrower than a tap: a box paused or stopped by hand, or
 * one cooling down, is left alone — the tick never fights the person who used the box last.
 */
import type { Instabox } from "./client.ts";
import type { Warmups } from "./warm.ts";

export interface TickOptions {
  /** Which boxes to keep warm (instabox ids). Empty: nothing happens. */
  boxes: string[];
  /** Called with one line per box per tick, for the log. */
  note?: (text: string) => void;
}

/** One pass over the configured boxes. Fire-and-forget per box: a slow wake never blocks the next. */
export async function warmTick(
  api: Instabox,
  warmups: Warmups,
  opts: TickOptions,
): Promise<void> {
  await Promise.allSettled(opts.boxes.map((id) => consider(api, warmups, id, opts)));
}

async function consider(
  api: Instabox,
  warmups: Warmups,
  id: string,
  opts: TickOptions,
): Promise<void> {
  const running = await warmups.get(id);
  if (running && !running.done) return; // a wake is already under way
  const m = await api.get(id).catch(() => null);
  if (!m) return;
  const cooling = m.cooldownUntil && Date.parse(m.cooldownUntil) > Date.now();
  if (cooling) return;
  // Only a self-paused box: not one paused by hand, not a stopped one, not one already up.
  if (m.state !== "suspended" || !m.autoSuspendedAt) {
    opts.note?.(`${m.name}: ${m.state === "running" ? "already running" : "left alone"}; not tickled.`);
    return;
  }
  opts.note?.(`${m.name}: paused itself — waking it.`);
  warmups.start(api, id, {});
}

/**
 * Run `warmTick` every `minutes` until the returned stop function is called. Zero or negative
 * minutes (the default in config) means the tick is off and nothing is scheduled.
 */
export function startWarmTick(
  api: Instabox,
  warmups: Warmups,
  opts: TickOptions & { minutes: number },
): () => void {
  if (opts.minutes <= 0 || opts.boxes.length === 0) return () => {};
  const timer = setInterval(
    () => void warmTick(api, warmups, opts).catch(() => {}),
    opts.minutes * 60_000,
  );
  opts.note?.(`warming ${opts.boxes.join(", ")} every ${opts.minutes} min`);
  void warmTick(api, warmups, opts).catch(() => {}); // one pass at once: the point is a warm box now
  return () => clearInterval(timer);
}
