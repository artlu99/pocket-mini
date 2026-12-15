import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Context } from "hono";
import type { Machine } from "../instabox/client.ts";
import { LEASE_SECONDS } from "../instabox/client.ts";
import { describeError } from "../instabox/warm.ts";
import { fragment, render } from "../lib/http.ts";
import type { AppEnv } from "../app.ts";
import { ActionPanel, BoxList, LogLine, SshCommand, SshPage } from "../views/ssh.tsx";
import { Notice } from "../views/ui.tsx";

/** instabox ids look like `m_…`. Anything else is a 404 here, before it can become part of an API path. */
function machineId(c: Context<AppEnv>): string | null {
  const id = c.req.param("id") ?? "";
  return /^[a-z0-9_]{3,64}$/.test(id) ? id : null;
}

/** The boxes and which of them Pocket Mini holds awake; an instabox failure becomes the page's notice. */
async function state(
  c: Context<AppEnv>,
): Promise<{ boxes: Machine[]; held: Record<string, string>; error?: string }> {
  try {
    const boxes = await c.var.instabox.list();
    const held = Object.fromEntries(
      boxes.map((m) => [m.id, c.var.leases.active(m.id)]).filter(([, until]) => until),
    );
    return { boxes, held };
  } catch (e) {
    return { boxes: [], held: {}, error: describeError(e) };
  }
}

/** A refusal lands in the notice at the top, whatever button was pressed. */
const refuse = (e: unknown) =>
  fragment(Notice(describeError(e)), {
    retarget: "#notice",
    reswap: "innerHTML",
  });

/** Warm up, Resume and Start all answer with the panel that streams the box's steps. */
async function begin(
  c: Context<AppEnv>,
  verb: string,
  revive = false,
): Promise<Response> {
  const { instabox, warmups, cfg } = c.var;
  const id = machineId(c);
  if (!id) return c.text("Not found", 404);
  try {
    const m = await instabox.get(id);
    warmups.start(instabox, id, { revive, leaseSeconds: LEASE_SECONDS });
    return await fragment(
      <ActionPanel base={cfg.basePath} id={id} title={`${verb} ${m.name}`} />,
    );
  } catch (e) {
    return await refuse(e);
  }
}

export const ssh = new Hono<AppEnv>()
  .get(
    "/",
    async (c) => c.html(render(<SshPage base={c.var.cfg.basePath} {...await state(c)} />)),
  )
  .get(
    "/boxes",
    async (c) => fragment(<BoxList base={c.var.cfg.basePath} {...await state(c)} />),
  );

/** The half behind the cross-site guard: mounted under /api/. */
export const sshApi = new Hono<AppEnv>()
  .get("/ssh/boxes/:id/events", (c) => {
    const session = c.var.warmups.get(c.req.param("id"));
    // Nothing to stream (no `204` would make EventSource retry forever).
    if (!session) return new Response(null, { status: 204 });
    return streamSSE(c, async (stream) => {
      let shown = 0;
      let open = true;
      stream.onAbort(() => {
        open = false;
      });
      while (open) {
        // Replay first: someone joining late sees the steps from the beginning.
        while (shown < session.lines.length) {
          const line = session.lines[shown++];
          await stream.writeSSE({
            event: "log",
            data: render(<LogLine {...line} />),
          });
        }
        if (session.done) {
          await stream.writeSSE({ event: "refresh", data: "" });
          return await stream.writeSSE({ event: "close", data: "" });
        }
        await stream.sleep(150);
      }
    });
  })
  .post("/ssh/boxes/:id/warm", (c) => begin(c, "Warm up"))
  .post("/ssh/boxes/:id/resume", (c) => begin(c, "Resume", true))
  .post("/ssh/boxes/:id/start", (c) => begin(c, "Start", true))
  .post("/ssh/boxes/:id/lease", async (c) => {
    const { instabox, leases } = c.var;
    const id = machineId(c);
    if (!id) return c.text("Not found", 404);
    try {
      leases.set(id, (await instabox.lease(id, LEASE_SECONDS)).expiresAt);
      return await fragment(
        <BoxList base={c.var.cfg.basePath} {...await state(c)} />,
      );
    } catch (e) {
      return await refuse(e);
    }
  })
  .delete("/ssh/boxes/:id/lease", async (c) => {
    const { instabox, leases } = c.var;
    const id = machineId(c);
    if (!id) return c.text("Not found", 404);
    try {
      await instabox.releaseLease(id);
      leases.clear(id);
      return await fragment(
        <BoxList base={c.var.cfg.basePath} {...await state(c)} />,
      );
    } catch (e) {
      return await refuse(e);
    }
  })
  .post("/ssh/boxes/:id/ssh-token", async (c) => {
    const { instabox } = c.var;
    const id = machineId(c);
    if (!id) return c.text("Not found", 404);
    try {
      const m = await instabox.get(id);
      const token = await instabox.sshToken(id, 24 * 3600);
      return await fragment(<SshCommand name={m.name} token={token} />);
    } catch (e) {
      return await refuse(e);
    }
  });
