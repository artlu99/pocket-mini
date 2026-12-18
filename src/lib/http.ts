import type { Context, MiddlewareHandler } from "hono";
import { fileSlice, parseRange } from "./range.ts";

/** A JSX node's markup as a string (it may be a promise when a child awaits). */
export async function render(node: unknown): Promise<string> {
  return await (node as { toString(): string | Promise<string> }).toString();
}

/**
 * Refuse requests another site made the browser send (it cannot read the answer, but the
 * request alone would wake a box or start a download). Same-origin pages send
 * `same-origin`; a direct tap on a link sends `none`.
 */
export const sameSiteOnly: MiddlewareHandler = async (c, next) => {
  if (c.req.header("sec-fetch-site") === "cross-site") {
    return c.text("Refused: cross-site request.", 403);
  }
  await next();
};

/** `inline` for the player, `attachment` for Save. The real name travels as UTF-8 `filename*`. */
export function contentDisposition(
  kind: "inline" | "attachment",
  filename: string,
): string {
  const name = filename.trim() || "download.mp3";
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** An htmx fragment response: the element(s) to swap in, plus optional htmx headers. */
export async function fragment(
  node: unknown,
  opts: { status?: number; retarget?: string; reswap?: string; push?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (opts.retarget) headers["HX-Retarget"] = opts.retarget;
  if (opts.reswap) headers["HX-Reswap"] = opts.reswap;
  if (opts.push) headers["HX-Push-Url"] = opts.push;
  return new Response(await render(node), {
    status: opts.status ?? 200,
    headers,
  });
}

const MIME: Record<string, string> = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

/** `rel` narrowed to a safe relative path: no way up, no empty segment, no backslash or control character. Null otherwise. */
export function safeRel(rel: string): string | null {
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return null;
  // deno-lint-ignore no-control-regex -- NUL and its kin reach the handler as %00
  return /[\u0000-\u001f\\]/.test(rel) ? null : rel;
}

/** Serve a file under `root` by its relative path, refusing anything that would escape the directory. */
export async function serveFile(
  c: Context,
  root: string,
  rel: string,
  opts: { cache?: string } = {},
): Promise<Response> {
  if (safeRel(rel) === null) return c.text("Not found", 404);
  let stat: Deno.FileInfo;
  try {
    stat = await Deno.stat(`${root}/${rel}`);
  } catch {
    return c.text("Not found", 404);
  }
  if (!stat.isFile) return c.text("Not found", 404);
  const mtime = Math.floor((stat.mtime?.getTime() ?? 0) / 1000);
  const modified = new Date(mtime * 1000).toUTCString();
  if (
    c.req.method === "GET" && c.req.header("if-modified-since") === modified
  ) {
    return new Response(null, { status: 304 });
  }
  const headers = new Headers({
    "Content-Type": MIME[rel.slice(rel.lastIndexOf("."))] ??
      "application/octet-stream",
    "Content-Length": String(stat.size),
    "Last-Modified": modified,
    "Cache-Control": opts.cache ?? "no-cache",
    "Accept-Ranges": "bytes",
  });
  if (c.req.method === "HEAD") return new Response(null, { headers });
  const range = parseRange(c.req.header("range"), stat.size);
  if (range === "unsatisfiable") {
    headers.set("Content-Range", `bytes */${stat.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (range) {
    const length = range.end - range.start + 1;
    headers.set(
      "Content-Range",
      `bytes ${range.start}-${range.end}/${stat.size}`,
    );
    headers.set("Content-Length", String(length));
    return new Response(
      await fileSlice(`${root}/${rel}`, range.start, length),
      { status: 206, headers },
    );
  }
  const body = (await Deno.open(`${root}/${rel}`)).readable;
  return new Response(body, { headers });
}
