/** The warming tick: wakes only boxes that paused themselves, and never fights a hand. */
import { deepStrictEqual as eq, ok } from "node:assert/strict";
import { defaultMockMachines, MockInstabox } from "./mock.ts";
import { Warmups } from "./warm.ts";
import { startWarmTick, warmTick } from "./tick.ts";
import { until } from "../testkit.ts";

const harness = () => {
  const instabox = new MockInstabox(undefined, 0);
  const warmups = new Warmups(() => {});
  return { instabox, warmups };
};

Deno.test("tick: a self-paused box is woken; a hand-paused, stopped, cooling or running one is not", async () => {
  const { instabox, warmups } = harness();
  await warmTick(instabox, warmups, { boxes: ["m_build", "m_scratch", "m_archive", "m_render", "m_dev"] });

  await until(async () => (await warmups.get("m_build"))?.done === true, "the self-paused box to wake");
  eq((await instabox.get("m_build")).state, "running", "m_build woke");
  ok((await warmups.get("m_build"))!.lines.some((l) => l.text.startsWith("Awake in")));

  eq(await warmups.get("m_scratch"), undefined, "paused by hand: left alone");
  eq((await instabox.get("m_scratch")).state, "suspended");
  eq(await warmups.get("m_archive"), undefined, "stopped: left alone");
  eq(await warmups.get("m_render"), undefined, "cooling down: left alone");
  eq(await warmups.get("m_dev"), undefined, "already running: left alone");

  // An unknown box id in the config is skipped, not a crash.
  await warmTick(instabox, warmups, { boxes: ["m_ghost"] });
});

Deno.test("tick: a wake under way is not started twice", async () => {
  const { instabox, warmups } = harness();
  const first = warmups.start(instabox, "m_build");
  await warmTick(instabox, warmups, { boxes: ["m_build"] });
  eq(await warmups.get("m_build"), first, "the running warm-up was joined, not restarted");
  await first.finished;
});

Deno.test("tick: zero minutes means off, and a real schedule runs", async () => {
  const { instabox, warmups } = harness();
  eq(startWarmTick(instabox, warmups, { minutes: 0, boxes: ["m_build"] })(), undefined, "off: a no-op stop");
  eq(startWarmTick(instabox, warmups, { minutes: 5, boxes: [] })(), undefined, "no boxes: off too");

  // A schedule fires once immediately; give it a moment and the box is up.
  const stop = startWarmTick(instabox, warmups, { minutes: 5, boxes: ["m_build"] });
  await until(
    async () => (await warmups.get("m_build"))?.done === true,
    "the immediate pass to wake the box",
  );
  eq((await instabox.get("m_build")).state, "running");
  stop();
});

Deno.test("tick: the notes say what happened", async () => {
  const { instabox, warmups } = harness();
  const notes: string[] = [];
  await warmTick(instabox, warmups, { boxes: ["m_dev", "m_build"], note: (t) => notes.push(t) });
  ok(notes.some((t) => t.includes("already running")), notes.join(" | "));
  ok(notes.some((t) => t.includes("paused itself")), "and what it woke");
  void defaultMockMachines;
});
