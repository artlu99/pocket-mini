import { deepStrictEqual as eq, rejects } from "node:assert/strict";
import { type Instabox, InstaboxError } from "./client.ts";
import { LeaseBook } from "./leases.ts";
import { MockInstabox } from "./mock.ts";
import { delegate } from "../testkit.ts";
import { describeError, type Level, warmUp, Warmups } from "./warm.ts";

type Line = { text: string; level: Level };

const api = () => new MockInstabox(undefined, 0);
const texts = (lines: Line[]) => lines.map((l) => l.text);

async function warm(instabox: Instabox, id: string, opts: Parameters<typeof warmUp>[3] = {}) {
  const lines: Line[] = [];
  const leases: string[] = [];
  await warmUp(instabox, id, (text, level = "info") => void lines.push({ text, level }), {
    onLease: (at) => void leases.push(at),
    ...opts,
  });
  return { lines, texts: texts(lines), last: lines.at(-1)!, leases };
}

Deno.test("mock: it refuses what the real API refuses", async () => {
  const m = api();
  await rejects(
    () => m.exec("m_scratch", "echo warm"),
    (e: InstaboxError) => e.code === "machine_not_running" && e.status === 409,
  );
  await rejects(() => m.lease("m_archive", 1800), (e: InstaboxError) => e.code === "machine_not_running");
  await rejects(
    () => m.resume("m_dev"),
    (e: InstaboxError) => e.code === "operation_conflict",
    "a running box cannot be resumed",
  );
  await rejects(
    () => m.start("m_build"),
    (e: InstaboxError) => e.code === "operation_conflict",
    "a paused box cannot be started",
  );
  await rejects(
    () => m.wake("m_scratch"),
    (e: InstaboxError) => e.code === "operation_conflict",
    "wake does not undo a pause by hand",
  );
  await rejects(
    () => m.wake("m_render"),
    (e: InstaboxError) =>
      e.code === "machine_cooldown" && e.retryAfterSeconds! > 8 * 60 && e.retryAfterSeconds! <= 9 * 60,
    "cooling down, with the seconds to wait",
  );
  await rejects(() => m.get("m_nope"), (e: InstaboxError) => e.code === "not_found");
});

Deno.test("mock: wake, exec and a lease each bring an idle-paused box back", async () => {
  const m = api();
  eq((await m.wake("m_build")).state, "running");
  const paused = { state: "suspended", autoSuspendedAt: new Date().toISOString(), runtime: { ready: false } };
  m.set("m_build", paused);
  eq((await m.exec("m_build", "echo warm")).stdout, "warm\n");
  eq((await m.get("m_build")).state, "running");
  eq((await m.get("m_build")).autoSuspendedAt, null, "it paused itself no longer");
  m.set("m_build", paused);
  await m.lease("m_build", 60);
  eq((await m.get("m_build")).state, "running");

  const token = await m.sshToken("m_archive", 86400);
  eq(/^ssh -p 22 ibssh_[a-z]{26}@ssh\.instabox\.sh$/.test(token.command), true, token.command);
  eq(Date.parse(token.expiresAt!) - Date.now() > 86_000_000, true, "a day");
});

Deno.test("warm: a box that is already running is pinged and held, never woken", async () => {
  const m = api();
  const { texts, lines, leases } = await warm(m, "m_dev");
  eq(texts[0], "Already running.");
  eq(texts[1], "Pinging the exec path…");
  eq(/Answered "warm" in \d+ ms\. That is the proof ssh needs\./.test(texts[2]), true, texts[2]);
  eq(texts[3], "Holding it awake for 30 min…");
  eq(/Held awake until \d\d:\d\d\. ssh in now\./.test(texts[4]), true, texts[4]);
  eq(lines.map((l) => l.level), ["info", "info", "ok", "info", "ok"]);
  eq(leases.length, 1);
  const ms = Date.parse(leases[0]) - Date.now();
  eq(ms > 29 * 60_000 && ms <= 30 * 60_000, true, "the default lease is thirty minutes");
});

Deno.test("warm: a box that paused itself is woken first, and the wait is reported", async () => {
  const m = api();
  const { texts } = await warm(m, "m_build");
  eq(texts[0], "Waking (it paused itself)…");
  eq(/^Awake in [\d.]+ s\.$/.test(texts[1]), true, texts[1]);
  eq((await m.get("m_build")).state, "running");
  eq(texts.at(-1)!.endsWith("ssh in now."), true);
});

Deno.test("warm: a box paused or stopped by hand is left alone, unless asked to bring it back", async () => {
  const m = api();
  const paused = await warm(m, "m_scratch");
  eq(paused.texts, ["Paused by hand. Use Resume to bring it back."]);
  eq(paused.last.level, "warn");
  eq(paused.leases, []);
  eq((await m.get("m_scratch")).state, "suspended", "nothing was done to it");

  const stopped = await warm(m, "m_archive");
  eq(stopped.texts, ["Stopped by hand. Use Start to boot it."]);
  eq((await m.get("m_archive")).state, "stopped");

  const resumed = await warm(m, "m_scratch", { revive: true });
  eq(resumed.texts[0], "Resuming (it was paused by hand)…");
  eq(/^Resumed in [\d.]+ s\.$/.test(resumed.texts[1]), true, resumed.texts[1]);
  eq((await m.get("m_scratch")).state, "running");
  eq(resumed.leases.length, 1, "and then held awake like any other");

  const started = await warm(m, "m_archive", { revive: true });
  eq(started.texts[0], "Starting (it was stopped)…");
  eq(/^Started in [\d.]+ s\.$/.test(started.texts[1]), true, started.texts[1]);
  eq((await m.get("m_archive")).state, "running");

  // Asked to start a box that is only paused: it is resumed instead, which is what brings it back.
  m.set("m_dev", { state: "suspended", runtime: { ready: false } });
  const wrongVerb = await warm(m, "m_dev", { revive: true });
  eq(wrongVerb.texts[0], "Resuming (it was paused by hand)…");
});

Deno.test("warm: a cooling-down box is refused before anything is tried", async () => {
  const m = api();
  const { texts, lines, leases } = await warm(m, "m_render");
  eq(texts.length, 1);
  eq(
    /Cooling down until \d\d:\d\d \(9 min\)\. Nothing can wake it before then\./.test(texts[0]),
    true,
    texts[0],
  );
  eq(lines[0].level, "warn");
  eq(leases, []);
  eq((await m.get("m_render")).state, "suspended");
});

Deno.test("warm: a refusal along the way ends the log in plain words", async () => {
  const m = api();
  const warmups = new Warmups();
  const failing = delegate(m, {
    exec: () => Promise.reject(new InstaboxError("machine is busy", "operation_conflict", 409)),
  });
  const session = warmups.start(failing, "m_dev");
  await session.finished;
  eq(session.done, true);
  eq(texts(session.lines).slice(0, 2), ["Already running.", "Pinging the exec path…"]);
  eq(session.lines.at(-1), {
    text: "Another operation is still running on this box. Try again in a few seconds.",
    level: "bad",
  });
  // The same for anything that is not an InstaboxError at all.
  const broken = delegate(m, {
    exec: () =>
      Promise.resolve({
        exitCode: 127,
        stdout: "",
        stderr: "bash: echo: command not found",
        timedOut: false,
      }),
  });
  eq(warmups.start(broken, "m_dev").lines, [], "nothing is logged before the warm-up starts running");
  const second = warmups.start(broken, "m_dev");
  await second.finished;
  eq(second.lines.at(-1), {
    text: "The box answered with exit code 127: bash: echo: command not found",
    level: "bad",
  });
  const exploding = delegate(m, { get: () => Promise.reject(new TypeError("fetch failed")) });
  const third = warmups.start(exploding, "m_dev");
  await third.finished;
  eq(third.lines.at(-1), { text: "Unexpected problem: fetch failed", level: "bad" });
});

Deno.test("describeError: words for every refusal the API has", () => {
  const why = (code: string, extra: { retryAfterSeconds?: number; message?: string } = {}) =>
    describeError(new InstaboxError(extra.message ?? "api text", code, 409, extra.retryAfterSeconds));
  eq(
    why("machine_cooldown", { retryAfterSeconds: 301 }),
    "Cooling down (6 min). Nothing can wake it before then.",
  );
  eq(why("machine_not_running"), "The box is not running. Warm it up first.");
  eq(
    why("missing_scope"),
    "The API key lacks a scope this needs. Make it with machines:read and machines:write.",
  );
  for (const code of ["missing_key", "invalid_key", "expired_key", "revoked_key", "unauthenticated"]) {
    eq(why(code), "The instabox API key is missing, invalid or expired.", code);
  }
  eq(
    why("operation_conflict"),
    "Another operation is still running on this box. Try again in a few seconds.",
  );
  eq(why("rate_limited", { retryAfterSeconds: 30 }), "Too many starts just now (1 min). Try again then.");
  eq(why("host_unavailable"), "instabox cannot reach this box's host right now. Try again later.");
  eq(why("no_capacity"), "No host has room for this box right now. Try again later.");
  eq(why("quota_exceeded"), "The plan's limit was reached (its hours, or its number of boxes).");
  eq(why("max_run_disabled"), "The box's maximum runtime is 0. Change it before waking the box.");
  eq(
    why("network", { message: "instabox could not be reached (NotCapable)." }),
    "instabox could not be reached (NotCapable). Check the mini's own network.",
  );
  eq(
    why("something_new", { message: "From the API itself." }),
    "From the API itself.",
    "an unknown code keeps the API's text",
  );
  eq(describeError(new Error("boom")), "Unexpected problem: boom");
  eq(describeError("nope"), "Unexpected problem: nope");
});

Deno.test("Warmups: one warm-up per box, replayed from the start for whoever joins", async () => {
  const held: [string, string][] = [];
  const warmups = new Warmups((id, at) => void held.push([id, at]));
  const m = new MockInstabox(undefined, 0.1);
  const s = warmups.start(m, "m_build");
  eq(warmups.start(m, "m_build"), s, "a second tap joins the running warm-up");
  eq(s.done, false);
  await s.finished;
  eq(s.done, true);
  eq(warmups.get("m_build"), s);
  eq(texts(s.lines).at(-1)!.endsWith("ssh in now."), true);
  eq(held.length, 1);
  eq(held[0][0], "m_build");
  const again = warmups.start(m, "m_build");
  eq(again !== s, true, "once finished, a new warm-up can start");
  await again.finished;

  // A session records its own failure too, and nothing is left dangling.
  const cooling = warmups.start(m, "m_render");
  await cooling.finished;
  eq(texts(cooling.lines), [
    "Cooling down until " + texts(cooling.lines)[0].slice("Cooling down until ".length),
  ]);
  eq(cooling.lines[0].level, "warn");
});

Deno.test("LeaseBook: what is held and until when, surviving a restart", async () => {
  const path = `${Deno.makeTempDirSync()}/leases.json`;
  const book = new LeaseBook(path);
  eq(book.active("m_dev"), undefined);
  book.set("m_dev", new Date(Date.now() + 60_000).toISOString());
  book.set("m_gone", new Date(Date.now() - 1000).toISOString());
  eq(typeof book.active("m_dev"), "string");
  eq(book.active("m_gone"), undefined, "one that ran out is not active");

  const afterRestart = new LeaseBook(path);
  await afterRestart.load();
  eq(typeof afterRestart.active("m_dev"), "string", "still held after a restart: the lease outlives us");
  eq(afterRestart.active("m_gone"), undefined, "and an expired one is not remembered");

  book.clear("m_dev");
  eq(book.active("m_dev"), undefined);
  const again = new LeaseBook(path);
  await again.load();
  eq(again.active("m_dev"), undefined, "released stays released");

  await Deno.writeTextFile(path, "not json at all");
  const scratched = new LeaseBook(path);
  await scratched.load();
  eq(scratched.active("m_dev"), undefined, "an unreadable book is an empty one");
});
