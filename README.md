# Pocket Mini

Your machine, from your phone, through Cloudflare. Two tools: **YouTube → MP3** (`/yt`) and
**SSH warm-up** for an instabox box (`/ssh`).
This file is both the design summary and the manual. Not affiliated with InstaBox.

The app is split in two, both from one codebase:

- **The Worker** (Cloudflare): the pages, the fragments, the static files — the public face,
  stateless. Everything it does not know it asks the mini.
- **The agent** (the Mac mini, `deno task mini`): the yt-dlp pipeline, the queue, the mp3s, the
  instabox client, the lease book — all state, behind a bearer token, reached through a
  Cloudflare Tunnel. It serves no pages.

`deno task dev` still runs the whole app as one process for working on views; the split is
exercised end to end in `src/split_test.ts`.

- Runtime: Deno 2.9 or later. No build step for the app, no Node anywhere.
- Dependencies: `hono`. Tailwind 4 and daisyUI 5 build the one stylesheet (`deno task css`), and the result is committed.
- Outside tools: `yt-dlp` and `ffmpeg`.
- Deployment: the `cf` CLI (builds the Worker with `deno task worker`, deploys with `cf deploy --prebuilt`).

## The two tools

**YouTube → MP3.** Paste a link (or a bare video id), optionally switch on *whole playlist*, and
Download. The card shows the title, a thumbnail, a progress bar with speed and time left, and
Cancel while it runs. When it is done, each file is an inline player with a Save link, named after
its video, with its tags on the row. Files stay on the server and are listed under the page, so one can be fetched again
without downloading again. A link can also arrive through the clipboard icon in the field, through `/yt?url=…`
(an iOS Shortcut that opens `…/yt?url=<Shortcut Input>`), or on Android through the share sheet.

Each job: the link is checked (http(s), YouTube's own hosts, or a bare id) before yt-dlp sees it
and is passed after `--`. Titles come from `yt-dlp -J`. Then
`yt-dlp -x --audio-format mp3 --audio-quality 128K --embed-metadata --embed-thumbnail`, its
progress lines read as they are printed, and events pushed at most four times a second. The last
two flags are the standard way to tag an mp3: title, artist, album, year and genre go into its ID3
tag (with an ID3v1 copy for old players), and the thumbnail in as the cover. When a job is done,
each file's tag is read back from the mp3 and shown on its row as
`Tagged: artist · album · year · genre · cover art`, so what a music app will display can be
checked before saving. One yt-dlp
at a time (`YTDLP_CONCURRENCY`), at most 20 waiting, and the same link while one is running
returns that job. A live stream never ends, so it is refused rather than downloaded. Failures are
worded for a person (bot check, age-restricted, private, unavailable, live, ffmpeg missing, no
formats, network), with yt-dlp's own line kept underneath.

**SSH warm-up.** A free-plan instabox box pauses itself after 30 idle minutes, keeping memory and
processes, and wakes on use. A run is capped at 120 minutes at first and grows with use to 480. A
max-run pause starts a cooldown (5 to 20 minutes, longer when back to back) during which nothing
wakes the box. A box paused or stopped outside this page does not wake on SSH. Wake brings a
hand-paused one back. Start boots a stopped one.

The page shows one card per box: its state (Running, Starting, Paused · idle, Paused, Stopped,
Cooling down until…), the time left on its run cap, and — when Pocket Mini has pinned it —
**Up until HH:MM**. Without that pin, a running box only says it may pause after ~30m quiet (instabox
does not expose a live idle countdown). The list refreshes every 15 seconds while the page is visible.

- **Wake** (when the box is not already running) streams its steps into the card: cooling down? say so
  and stop. Paused by hand? resume it. Stopped by hand? say so, and point at Start. Paused itself?
  `wake` it (18 seconds, measured), and say how long that took. Then an `exec` ping (`echo warm`),
  which is the proof ssh will work, and a 30-minute stay-awake window so the box is still up when you
  get there. Then "ssh in now."
- **Stay awake** (when running) renews that 30-minute window — a reverse snooze. There is no Release;
  the window just expires.
- **Start** appears only for a box that was stopped. It boots it and then finishes the same steps.
- **SSH command** mints a 24-hour token and shows `ssh -p <port> <token>@<host>` with a Copy button,
  for Termius, Blink or any terminal, next to the server's host-key fingerprint to compare with the
  app's prompt. The token is shown once and never stored.

Every step is a documented instabox endpoint (`wake`, `exec`, an activity lease, `resume`, `start`), and happens only
on a tap: nothing runs on a timer. Wake stops at a cooldown, and on the free plan the stay-awake
window holds off an idle pause without making the run longer.

## Try it anywhere

```sh
deno --version        # 2.9 or later;  yt-dlp --version;  ffmpeg -version
INSTABOX_MOCK=1 deno task dev
# open http://127.0.0.1:3000
```

Mock mode needs no key and no network: an in-process instabox with a box in every state
(running, idle-paused, paused by hand, stopped, cooling down). With a real key, leave
`INSTABOX_MOCK` out and put the key in `.env`:

```sh
cp .env.example .env && chmod 600 .env
instabox keys create --name pocket-mini --scope machines:read --scope machines:write
```

## On the Mac mini

1. Pre-flight: `brew install deno yt-dlp ffmpeg cloudflared` (`deno` explicitly, so `brew autoremove` can
   never take it from yt-dlp), then `command -v deno yt-dlp ffmpeg cloudflared`. Keep yt-dlp fresh with
   `brew autoupdate`, because YouTube breaks old versions. The mini must not sleep
   (`sudo pmset -a sleep 0 disksleep 0`).
2. Put the agent's token in `.env` (`MINI_TOKEN`, generate with `openssl rand -hex 32`) and install
   the agent as a LaunchAgent: `./scripts/install.sh`. It runs the headless agent (`src/agent.tsx`),
   which listens on `127.0.0.1:$PORT` and answers only requests carrying the token. It comes back
   after a crash or a reboot. Stop it with `launchctl bootout gui/$UID/dev.pocket-mini.app`.
3. Give it a public door: `cloudflared tunnel create pocket-mini`, route a hostname such as
   `mini.<your-domain>` to `http://127.0.0.1:$PORT`, and run the tunnel (`cloudflared tunnel run`,
   or `cloudflared service install`). Lock the door with a Cloudflare Access **service-token**
   policy on that hostname, so only the Worker's identity may enter.
4. Publish the front: `deno task worker` builds `.cloudflare/output/v1`, then
   `cf deploy --prebuilt --secrets-file worker.secrets.env` (that file holds `MINI_TOKEN`, and is
   gitignored). Set the Worker's `MINI_URL` first: `MINI_URL=https://mini.<your-domain> deno task worker`.
   `deno task smoke` runs the same built bundle under workerd on this machine, against a live
   agent — a dry run of the whole thing before any of it goes online.
5. Put Cloudflare Access (an email allowlist) in front of the Worker's hostname — that is the login.
6. On the phone: open the Worker's URL, Add to Home Screen. For the iOS Shortcut, make one that
   opens `<worker-url>/yt?url=<Shortcut Input>`.
7. For debugging, the old door still works: `tailscale serve --bg --https=443
   http://127.0.0.1:$PORT` — but that page is the agent now, which has none.

This deployment: `pocket-mini.artlu.xyz` (the Worker, behind Cloudflare Access with a
one-time PIN allowlist) and `m1-mini.artlu.xyz` (the tunnel, behind a service-token
policy). The tunnel is `pocket-mini`; the secrets live in gitignored `worker.secrets.env`
and `MINI-SETUP.md` holds the mini-side steps.

## Commands

| Command | What it does |
| --- | --- |
| `deno task dev` | run with `--watch`, for working on it |
| `deno task start` | run, the way launchd used to |
| `deno task mini` | run the headless agent, the way launchd does now (needs `MINI_TOKEN`) |
| `deno task worker` | build the Cloudflare Worker into `.cloudflare/output/v1` (`MINI_URL` from the environment) |
| `deno task smoke` | run the built Worker under real workerd against a live agent (`scripts/smoke.ts`; needs `npx` for wrangler) |
| `deno task check` | type-check everything |
| `deno task test` | 63 tests. The yt-dlp ones use real yt-dlp and ffmpeg on media they generate, and are skipped without them |
| `deno task css` | rebuild `static/app.css` after changing classes in `src/` |

Deploying the front: `cf deploy --prebuilt --secrets-file worker.secrets.env` (see *On the Mac mini*).

The agent process runs with a permission list, not `-A`: it may connect only to
`api.instabox.sh` and `127.0.0.1`, run only yt-dlp, and touch only its own directory. The
Worker is built with `deno bundle` and holds no secret but its own copy of `MINI_TOKEN`.

## Configuration

All by environment, or in `.env` (values only: no inline comments).

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT`, `HOST` | `3000`, `127.0.0.1` | listen address |
| `BASE_PATH` | empty | mount under a prefix |
| `DATA_DIR` | `data` | job metadata, mp3s, the lease record |
| `INSTABOX_API_KEY` | none | a key with `machines:read` and `machines:write`, nothing else |
| `INSTABOX_API_URL` | `https://api.instabox.sh` | only a test would change it |
| `INSTABOX_MOCK` | off | the in-process instabox |
| `YTDLP`, `FFMPEG_PATH` | `yt-dlp`, none | absolute paths for launchd, which has no `PATH` |
| `MP3_QUALITY` | `128K` | yt-dlp's `--audio-quality` |
| `YT_EXTRA_HOSTS` | none | more video hosts, comma-separated |
| `JOB_TTL_HOURS`, `MAX_DISK_MB` | `48`, `2048` | retention: by age first, then the oldest until it fits |
| `YTDLP_CONCURRENCY` | `1` | yt-dlp processes at once |
| `MINI_TOKEN` | none | the agent's bearer token; required by `deno task mini` |
| `WARM_TICK_MINUTES` | `0` | minutes between warming passes; `0` keeps warming off |
| `WARM_BOXES` | none | boxes the warming tick keeps awake, comma-separated ids |

## Layout

```
src/index.tsx        the one-process app: wiring, boot, the hourly retention sweep
src/agent.tsx        the headless agent: the JSON surface over local state, bearer-gated
src/miniapi.ts       the Worker's stand-ins for local objects: Deps over HTTP
src/app.ts           the Hono app: middleware, static files, mounting; `Deps` and their plugs
src/routes/          home.tsx, yt.tsx, ssh.tsx (pages), and their /api/ halves
src/views/           JSX pages and the fragments htmx swaps in
src/jobs/            store.ts (meta.json on disk), runner.ts (queue), ytdlp.ts (the two commands and what they say), id3.ts (a tag read back)
src/instabox/        client.ts (REST, from the OpenAPI document), mock.ts, warm.ts (the steps), leases.ts, tick.ts (the warming timer)
src/lib/             range.ts (byte ranges), http.ts (static files, fragments, Content-Disposition), clock.ts
src/testkit.ts       the shared harness: testApp(), post(), until(), sse()
src/split_test.ts    the split end to end: Worker-shaped Deps against the in-process agent
worker/index.tsx     the Cloudflare Worker's entry: proxied Deps, the asset store, nothing else
static/              app.css (built), htmx + its SSE extension, sw.js, manifest, icons
css/                 the stylesheet's source and its own deno.json, so Tailwind stays out of the app's dependencies
launchd/, scripts/   the LaunchAgent template, its installer, the Worker build script, the smoke test
worker/              the Worker's entry, its wrangler dev config, and .dev.vars.example
```

## How it stays small and safe

- htmx swaps fragments; progress arrives as server-sent events, at most four a second.
  A stream ends with a `close` event, which makes the htmx extension drop it for good.
- Three doors, each narrower than the one behind it. The Worker is behind Cloudflare Access
  (an email allowlist). The tunnel hostname accepts only the Worker's Access service token.
  The agent accepts only the shared `MINI_TOKEN`. On top of that, every `/api/` route refuses
  `Sec-Fetch-Site: cross-site`, so another site cannot make the phone's browser wake a box or
  start a download.
- The link is checked against the YouTube hosts twice: on the Worker before it travels, and on
  the mini before yt-dlp sees it — one part must never trust the other blindly. It is passed
  after `--`. Only http(s): yt-dlp itself refuses `file://`, and the app never passes the flag
  that allows it.
- A download is served only by its position in the job's own list of files: no request can name a path.
- The instabox key needs `machines:read` and `machines:write`, nothing else, and lives only in
  the mini's `.env` — a compromised Worker never sees it.
- Everything is kept under `DATA_DIR` on the mini: finished jobs for 48 hours, then the oldest
  until the mp3s fit 2 GB. The sweep runs at boot and every hour.
- The mini has no outbound internet of its own that matters: its Deno allow-list reaches only
  `api.instabox.sh` and its own loopback; the door is a Tunnel, which dials out, never `funnel`.

## Test plan

What has to hold before this is done, and where each line stands. ✓ done · ◐ partly · ✗ not yet.

| # | Check | Status |
| --- | --- | --- |
| 1 | Pre-flight on the mini | ✗ |
| 2 | Mock mode: all three pages render; the SSH page warms, resumes, starts, cools down | ✓ over HTTP and in 63 tests; not yet in a browser |
| 3 | Real YouTube: a short video, a long one, a Shorts link, a `youtu.be` link, a playlist, a video inside a playlist, a private one, an age-restricted one, a deleted one; watch speed, progress and file names | ◐ a Shorts link became a tagged 128K mp3 with the cover embedded; the bot check is worded. YouTube then began demanding sign-in from this address, so the other eight did not run |
| 4 | Real instabox key: list; wake while running, while idle-paused, while cooling down; resume a hand-paused box; Stay awake; SSH command pasted into Termius or Blink | ◐ list, wake while running, wake while idle-paused (18.3 s from the tap to awake, 21 s to "ssh in now"), Stay awake, and the SSH command with the real `ssh` client (fingerprint checked, token revoked) are done. Not yet: wake while cooling down, resume, start, and Termius or Blink on a phone |
| 5 | Phone: install on iOS and Android; kill the app and reopen (the recent list is still there); play inline; save a file; the Android share target; the iOS Shortcut | ✗ |
| 6 | `kill -9` the deno process: launchd brings it back and the recent list survives. Reboot the mini: it comes back on its own | ✗ |
| 7 | Leave it for two days: old downloads disappear; the disk stays under budget | ✗ as a wait. The sweep is unit-tested for age and budget |

Known iOS behaviour to look at for line 5: a download from an installed PWA opens in a Safari view
with "Save to Files", and inline `<audio>` plays in place.

## Milestones

| | What | Done when | Status |
| --- | --- | --- | --- |
| M0 | pre-flight on the mini | every row passes | on the mini |
| M1 | app, mock mode, launchd, `tailscale serve` | opens on the phone at the tailnet URL, survives `kill -9` | app and mock done; the installer is written but has not run on macOS |
| M2 | YouTube → MP3 | a real link becomes a playable, saveable mp3 on the phone | done on the server for one real video; the phone is left |
| M3 | instabox key in, SSH warm-up | an idle-paused box is warm with one tap, and the ssh command works | both work against the real API, from this machine; the tap on a phone is left |
| M4 | retention, offline shell, iOS and Android checks | the test plan passes end to end | not started |

## Verified, and not

| Verified | How |
| --- | --- |
| Both tools end to end against the mock, the cross-site guard, byte-range serving, the share target, a `BASE_PATH` mount | 63 tests (`deno task test`) |
| The split, end to end: the shared routes on Worker-shaped `Deps`, every job and instabox call carried to the agent over HTTP, the streams passed through, the mp3s and their byte ranges, the lease badge arriving late but arriving | `src/split_test.ts`, in-process, no Cloudflare needed |
| The built Worker bundle under the real runtime: pages, assets from the store, streams, ranges, the guard — with a live agent beside it | `deno task smoke` (workerd via wrangler dev), all green |
| The yt-dlp pipeline, its progress lines, a failure, a cancel | tests with real yt-dlp 2026.12.12 and ffmpeg on generated media |
| The tags shown on a file | the real yt-dlp and ffmpeg, given a video described the way YouTube describes one: read back with a cover and without |
| Real YouTube, one video | a Shorts link became a tagged 128K mp3, 213 s, with the cover embedded, served with byte ranges |
| YouTube's bot check | the job ends in "YouTube is asking this server to prove it is not a bot…", with the raw line kept |
| The real instabox API | list; the wake of an idle-paused box (18.3 s, instabox logging it as a `wake`, memory and processes kept); a wake on a running box (the exec ping answered in 1.8 s; a 30-minute stay-awake window); Stay awake; a 24-hour SSH token that logged in with the real `ssh` client, was listed and was revoked |
| instabox's request and response shapes | the public OpenAPI document, `https://api.instabox.sh/v1/openapi.json` |

Not verified:

- Cooling down, and resuming or starting a box that is down by hand, against the real API. Both ran
  against the mock only: each needs the box put into that state first (a max-run pause for the first,
  a pause or a stop by hand for the others).
- The rest of the real YouTube list (see the test plan).
- macOS: `scripts/install.sh`, `tailscale serve`, `pmset`.
- Phones: installing, inline audio, Save to Files, the iOS Shortcut, the Android share target.
- The service worker, in a real browser. It is syntax-checked and its references are tested, but never ran.

## Found while building

- **Listening needs `--allow-net`.** `Deno.serve` needs the *listen* address in the allowlist too
  (`127.0.0.1`), or the process cannot bind.
- **Node is not needed at all.** `deno task css` runs the Tailwind CLI under Deno (Tailwind 4.3.5,
  daisyUI 5.8.3).
- **daisyUI 5 renamed things.** The bottom bar is `dock` (not `btm-nav`); `input-bordered` and
  `label-text` no longer exist. `.mockup-code pre` defaults to `width: max-content`, which fights
  wrapping on a phone; override with `width: auto` (see `css/tailwind.css`). Light and dark
  are both set there. The page does not pin `data-theme`, so the scheme follows the system.
  Page motion is the vendored Motion build (`static/motion.js`, motion.dev), not React.
  The three backgrounds in `static/photos/` are Unsplash photos.
- **Hono 5.** `toString` is gone from `hono/jsx` (a node's own `.toString()` renders it); `raw` comes
  from `hono/html`; a `*` route matches but captures nothing; a sub-app must be mounted with its prefix.
- **yt-dlp 2026.12.12.** `--restrict-filenames` is on, which rewrites an id that contains spaces
  (never YouTube's). It finds its JavaScript runtime (`deno`) on `PATH`, which launchd does not have,
  so the app puts its own deno's directory in front of yt-dlp's `PATH`. An ongoing live stream never
  ends, so a job refuses one before downloading.
- **The mp3's tag changes shape with its cover.** With `--embed-thumbnail`, yt-dlp has ffmpeg
  rewrite the file as ID3v2.3 (Latin-1 or UTF-16 text, a `TYER` year). With no thumbnail to embed,
  it stays ID3v2.4 as ffmpeg first wrote it (UTF-8 text, a `TDRC` date). `id3.ts` reads both.
- **instabox.** `resume` and `start` need an `Idempotency-Key` header; `wake`, `exec` and the lease do not.
  Taking a lease wakes an idle-paused box. The machine object does not list its leases, so Pocket Mini keeps
  its own record of the ones it took (`data/leases.json`).
- **Wake and Start finish the job.** A hand-paused box is resumed, a stopped one is booted, and then
  both run the same steps (ping, then the 30-minute stay-awake window). The operation comes from the
  box's state at that moment, not from the button that was tapped.

## The decisions that were open

Every recommended option was taken: htmx + daisyUI rather than Preact; a 30-minute stay-awake window
on Wake; the SSH-command button; 48 h, 2 GB and 128K; a LaunchAgent rather than a LaunchDaemon; the
root of the tailnet name rather than a path; Deno rather than Node; and a clean start rather than
carrying the prototype over.
