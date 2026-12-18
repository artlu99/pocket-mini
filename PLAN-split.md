# Plan: front-end / back-end split — BUILT

The split below is implemented on the `split` branch, in the small form the plan settled on:
**no Cloudflare storage or runtime at all** — the mini keeps every bit of state, and the Worker
is a stateless face. What changed from the first draft: the Durable Object (and the D1/KV
fallbacks) are gone; `src/instabox/*` stayed on the mini; the warming tick is an in-process
interval (`src/instabox/tick.ts`), off by default.

Built: agent (`src/agent.tsx`), proxies (`src/miniapi.ts`), Worker entry
(`worker/index.tsx`), Build Output script (`scripts/build-worker.ts`, validated with
`cf deploy --prebuilt --dry-run`), warming tick, and the end-to-end test (`src/split_test.ts`).
Not built here (needs the real mini and a Cloudflare account): the Tunnel, the Access policies,
and the deploy itself — steps 3–6 of *On the Mac mini* in the README.

Original plan, kept for the reasoning:

## Shape

```
Phone (PWA, htmx — unchanged)
  │ HTTPS, OAuth/Access session
  ▼
Cloudflare Worker ───────────────────────────────────────────── public, the only public surface
  ├─ static assets (app.css, htmx, sw.js, manifest, icons)      ← static/ as-is
  ├─ pages + fragments (hono/jsx SSR, views/ and routes/ move here)
  ├─ auth (Access or in-app OAuth — open question 1)
  ├─ proxy → mini: yt Api half (start, status, cancel, files by index, Range pass-through)
  └─ proxy → mini: ssh Api half (boxes, wake, stay-awake, ssh tokens)
        │ Cloudflare Tunnel (outbound-only from the mini; NOT funnel)
        │ Access service-token policy on the tunnel app
        ▼
      Mac mini agent — headless, token-gated, holds ALL state on disk (as today)
        ├─ src/jobs/* unchanged (runner, ytdlp, store, id3, range, retention)
        ├─ src/instabox/* unchanged (client, warm, leases; key stays here)
        ├─ warming tick: in-process interval beside the hourly sweep,
        │   default off, respects cooldowns, kill-switch env
        └─ Deno allow-list: net = 127.0.0.1 + api.instabox.sh, run = yt-dlp, rw = repo
```

No Durable Object, no D1, no KV, no Cron Trigger. Both `/api` halves already run on the mini,
so the Worker's proxy layer is thin: forward the request, stream the response back. Job queue,
job history, lease book — all on the mini's disk exactly as today.

## What lives where

| Today (one Deno app)          | After                                             |
| ----------------------------- | ------------------------------------------------- |
| `src/routes/yt.tsx` Api half  | mini serves it; Worker proxies                    |
| `src/routes/ssh.tsx` Api half | mini serves it; Worker proxies                    |
| `src/views/`, `src/routes/`   | Worker (hono runs on workerd as it does on Deno)  |
| `src/instabox/` everything    | mini, unchanged — warming tick added              |
| `src/jobs/*`                  | mini, unchanged                                   |
| `static/`, `css/`             | Worker static assets / build unchanged            |
| instabox key                  | mini `.env`, unchanged (stays out of Cloudflare)  |

Shared source, thin runtime-specific entries (`worker/` for wrangler, the Deno entry for the
mini). Logic is tested in Deno as today; the Worker glue is a proxy thin enough to skip its
own test runtime (testkit can stand up a fake mini over HTTP).

## Auth and the threat model

**Browser door.** Recommended: Cloudflare Access (Zero Trust) in front of the whole Worker —
Google/GitHub login, email allowlist, zero auth code, real session management done for us.
Works with the installed PWA and the iOS Shortcut (first open shows the login once).
Alternative if Access is unwanted: in-app OAuth (PKCE + `state`, JWT session in an
`HttpOnly; Secure; SameSite=Strict` cookie signed with a Worker secret, ~a hundred lines).

**Mini door.** Cloudflare Tunnel (outbound-only from the mini — the "never funnel" rule stays
true; funnel is public ingress, a Tunnel with an Access policy is not). Three independent
checks in front of yt-dlp: (1) tunnel app policy accepts only the Worker's Access service
token, (2) the mini's bearer-token middleware, (3) cloudflared forwards to `127.0.0.1` only.
The old `tailscale serve` door can stay for debugging.

**CSRF.** Keep the `Sec-Fetch-Site: cross-site → 403` guard on the `/api` halves. It is built
and tested, and Access cookies are not `SameSite=Strict`, so the guard still earns its keep.

**Blast radius:**
- Random internet → sees only the Worker, behind Access. Nothing else is public.
- Malicious site in the phone's browser → CSRF guard + SameSite session.
- Compromised Worker → can reach the mini API (including wake and ssh-token minting), but the
  mini can only run yt-dlp on re-validated YouTube URLs, serve files by index (never path),
  and fill at most `MAX_DISK_MB`. No shells, no arbitrary files.
- Compromised mini → mp3s, `MINI_TOKEN` (rotatable from the Worker side), and the instabox
  key with its read/write machines scope — today's status quo, not a new exposure. SSH into
  boxes still requires a token minted on tap, shown once, never stored (unchanged).
- instabox abuse → key scope stays `machines:read`+`machines:write` only; the warming tick has
  a kill-switch env and must respect the existing cooldown rules.

**URL check on both sides.** The Worker validates the link before dispatching; the mini
re-validates because it must not blindly trust the Worker — different trust domains, and the
allow-list is what caps the blast radius of a compromised Worker.

**Secrets:** Worker secrets = `MINI_TOKEN` (+ OAuth client secret if hand-rolled). Mini
`.env` unchanged plus `MINI_TOKEN`; the instabox key never leaves the mini.

## Live progress

Keep polling: the browser already polls running items every 1 s; each poll is one hop
browser → Worker → tunnel → mini. SSE pass-through through two hops is a later upgrade if
polling ever feels slow; not planned.

## Warming tick on the mini — a behavior change

Today nothing wakes a box on a timer; every wake is a tap (the hourly retention sweep is the
only loop in the app). The warming tick joins the sweep as an in-process interval: interval +
target boxes in config, default off until you flip it, cooldown logic reused unchanged, and a
manual tap works exactly as now. It runs wherever the mini runs — if the mini is down,
warming pauses with it (the mini is already pinned awake: `pmset sleep 0`).

## Phases (strangler — the app keeps working after each one)

1. **Mini agent.** Mount both Api halves + bearer middleware behind a headless Deno entry;
   add the warming tick (off by default); permissions tightened to
   `127.0.0.1` + `api.instabox.sh` + yt-dlp + repo. Install `cloudflared`, point a Tunnel
   hostname at it, put the service-token policy on it. Existing Deno tests stay green.
2. **Worker shell.** Wrangler project; static assets; `views/` + `routes/` port; auth door
   on. Pages run against a fake mini (HTTP, via testkit). Deployed to the zone, installable
   on the phone.
3. **Wire the real mini.** Both proxies live: yt (start/status/cancel/files, Range
   pass-through) and ssh (boxes/wake/tokens). End-to-end: paste a link on the phone, get a
   tagged mp3 through Cloudflare.
4. **Cut-over.** Flip the warming tick on if wanted; the mini's web pages are deleted
   (Api halves remain); README, test plan, and permissions updated.

**Zero migration:** nothing moves. Jobs and leases stay in `data/` on the mini; the Worker
holds nothing. The only new artifact is `MINI_TOKEN` in both `.env` files.

## Open questions

1. **Access vs in-app OAuth?** (Plan assumes Access; in-app OAuth if you want no Zero-Trust
   dependency or non-browser clients.)
2. **Warming policy:** which boxes, what interval, confirm off-by-default.
3. **Files through the home uplink OK?** mp3s stream mini → tunnel → Cloudflare → phone.
   R2 (mini uploads on completion; downloads never touch the home connection) is the later
   upgrade if uplink bandwidth or mini-downtime ever matters.
4. **Which Cloudflare zone** hosts the Worker and the tunnel hostname?

## Deliberately not planned

Any Cloudflare storage or runtime (Durable Objects, D1, KV, R2, Cron), SSE fan-out, a real
SPA framework, multi-user (the Access allowlist is the user model), retries/queues between
Worker and mini (the mini's own queue suffices), and a second test runtime for Worker glue.
