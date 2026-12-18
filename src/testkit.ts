/** Pieces every test file needs. Not a test file itself. */
import { createApp, type Deps } from "./app.ts";
import { type Config, loadConfig } from "./config.ts";
import type { Instabox } from "./instabox/client.ts";
import { LeaseBook } from "./instabox/leases.ts";
import { MockInstabox } from "./instabox/mock.ts";
import { Warmups } from "./instabox/warm.ts";
import { Runner } from "./jobs/runner.ts";
import { JobStore } from "./jobs/store.ts";
import { type Exit, type ProbeInfo, type Progress, YtdlpApi } from "./jobs/ytdlp.ts";

/** The same instabox with some calls replaced. (A class with private fields cannot be spread.) */
export function delegate(m: Instabox, patch: Partial<Instabox>): Instabox {
  return {
    list: () => m.list(),
    get: (id) => m.get(id),
    wake: (id) => m.wake(id),
    exec: (id, cmd) => m.exec(id, cmd),
    lease: (id, secs) => m.lease(id, secs),
    releaseLease: (id) => m.releaseLease(id),
    resume: (id) => m.resume(id),
    start: (id) => m.start(id),
    waitOperation: (op) => m.waitOperation(op),
    sshToken: (id, secs) => m.sshToken(id, secs),
    ...patch,
  };
}

/** Poll until `cond` holds; fail after `ms`. */
export async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!await cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const staticRoot = new URL("../static/", import.meta.url).pathname;

/** A yt-dlp that writes a small "mp3" and reports progress, with no binary involved. */
export class FakeYtdlp implements YtdlpApi {
  readonly opts = { bin: "fake-ytdlp", quality: "128K" };
  calls = { probe: 0, download: 0, running: 0, mostRunning: 0 };
  /** Override to make a download hang, fail or write something else. */
  script: (
    dir: string,
    url: string,
    playlist: boolean,
    onProgress: (p: Progress) => void,
    signal?: AbortSignal,
  ) => Promise<Exit> = async (dir, _url, playlist, onProgress) => {
    const id = this.#id(_url);
    onProgress({ kind: "download", file: id, percent: 50, speed: "1.00MiB/s", eta: "00:03" });
    onProgress({ kind: "postprocess" });
    await Deno.writeTextFile(`${dir}/${playlist ? "001 - " : ""}${id}.mp3`, "x".repeat(1234));
    return { code: 0, signal: null, stderr: "" };
  };
  probeResult: (url: string, playlist: boolean) => ProbeInfo = (url) => ({
    title: "Warm Tone",
    thumbnail: "https://i.ytimg.com/vi/x/hq.jpg",
    entries: [{ id: this.#id(url), title: "Warm Tone" }],
  });

  probe(url: string, playlist: boolean): Promise<ProbeInfo> {
    this.calls.probe++;
    return Promise.resolve(this.probeResult(url, playlist));
  }
  download(
    dir: string,
    url: string,
    playlist: boolean,
    onProgress: (p: Progress) => void,
    signal?: AbortSignal,
  ): Promise<Exit> {
    this.calls.download++;
    this.calls.running++;
    this.calls.mostRunning = Math.max(this.calls.mostRunning, this.calls.running);
    return this.script(dir, url, playlist, onProgress, signal).finally(() => this.calls.running--);
  }
  #id(url: string): string {
    return new URL(url).searchParams.get("v") ?? "video";
  }
}

/** An ID3v2.3 tag as ffmpeg writes one for short Latin-1 text, for an "mp3" a test makes itself. */
export function id3(text: Record<string, string>): Uint8Array {
  const frames = Object.entries(text).flatMap(([id, s]) => {
    const body = [0, ...[...s].map((c) => c.charCodeAt(0)), 0];
    return [...[...id].map((c) => c.charCodeAt(0)), 0, 0, 0, body.length, 0, 0, ...body];
  });
  const body = [...frames, 0, 0, 0];
  return new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, body.length, ...body]);
}

/** The whole app, wired the way index.tsx wires it, with an instant mock instabox and a fake yt-dlp. */
export function testApp(
  opts: {
    cfg?: Partial<Config>;
    instabox?: Instabox;
    ytdlp?: YtdlpApi;
    concurrency?: number;
    dataDir?: string;
  } = {},
): { app: ReturnType<typeof createApp>; deps: Deps; store: JobStore; dataDir: string } {
  const dataDir = opts.dataDir ?? Deno.makeTempDirSync();
  const cfg: Config = { ...loadConfig({}), ...opts.cfg, dataDir };
  const store = new JobStore(dataDir);
  const leases = new LeaseBook();
  const deps: Deps = {
    cfg,
    store,
    runner: new Runner(store, opts.ytdlp ?? new FakeYtdlp(), opts.concurrency ?? 1),
    instabox: opts.instabox ?? new MockInstabox(undefined, 0),
    warmups: new Warmups((id, at) => leases.set(id, at)),
    leases,
    staticRoot,
  };
  return { app: createApp(deps), deps, store, dataDir };
}

const htmxHeaders = { "hx-request": "true", "sec-fetch-site": "same-origin" };

/** A POST from one of our own pages, the way htmx sends it. */
export function post(
  path: string,
  fields: Record<string, string> = {},
  extra: Record<string, string> = {},
): Request {
  return new Request(new URL(path, "http://pocket-mini.test"), {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "content-type": "application/x-www-form-urlencoded", ...htmxHeaders, ...extra },
  });
}
export const htmx = htmxHeaders;

/** Read an event stream to its end and split it into `[event, data]` frames. */
export async function sse(res: Response): Promise<[string, string][]> {
  const text = await res.text();
  return text.split("\n\n").filter(Boolean).map((frame) => {
    const event = /^event: (.*)$/m.exec(frame)?.[1] ?? "message";
    const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart())
      .join("\n");
    return [event, data];
  });
}
