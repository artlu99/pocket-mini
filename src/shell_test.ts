import { deepStrictEqual as eq, ok } from "node:assert/strict";

/** The committed shell: app.css, the manifest, the service worker, the icons. */
const staticDir = new URL("../static/", import.meta.url);
const file = (rel: string) => new URL(rel.replace(/^\.\//, ""), staticDir);
/** The file behind a URL relative to the app's root (`./static/x`, or the manifest, which is served from there). */
const served = (rel: string) =>
  new URL(rel.replace(/^\.\//, "").replace(/^(?!static\/)/, "static/"), new URL("../", import.meta.url));

Deno.test("css: every class the views use is in the built stylesheet", async () => {
  const css = await Deno.readTextFile(file("app.css"));
  const used = new Set<string>();
  for await (const entry of Deno.readDir(new URL("./views/", import.meta.url))) {
    if (!entry.name.endsWith(".tsx")) continue;
    const source = await Deno.readTextFile(new URL(`./views/${entry.name}`, import.meta.url));
    for (const m of source.matchAll(/class="([^"]*)"/g)) {
      for (const token of m[1].split(/\s+/)) if (token) used.add(token);
    }
    // Class maps and cx() literals: a quoted name that starts with a component's.
    for (const m of source.matchAll(/"((?:badge|btn|alert|text|progress|input|toggle|dock)-[a-z0-9-]+)"/g)) {
      used.add(m[1]);
    }
  }
  const missing = [...used].filter((token) => {
    // A class as it is written in a stylesheet: every character but letters, digits, `-` and `_` escaped.
    const asWritten = `.${token.replace(/[^\w-]/g, (c) => `\\${c}`)}`;
    const at = css.indexOf(asWritten);
    return at === -1 || /[\w-]/.test(css[at + asWritten.length] ?? "{");
  });
  eq(missing, [], `these classes are not in static/app.css (run \`deno task css\`): ${missing.join(", ")}`);
  ok(used.size > 80, `only ${used.size} classes were found: the scan itself is broken`);
  ok(
    css.includes("--color-base-100") && css.includes("--color-primary"),
    "daisyUI's theme variables are in it",
  );
  ok(
    css.includes("prefers-color-scheme:dark") || css.includes("prefers-color-scheme: dark"),
    "dark follows the system",
  );
  ok(css.includes("#f4f4f5") && css.includes("#111113"), "both the light and the dark page colors are in it");
});

Deno.test("pwa: the manifest and the service worker only point at what exists", async () => {
  const manifest = JSON.parse(await Deno.readTextFile(file("manifest.webmanifest")));
  eq(manifest.display, "standalone");
  eq(manifest.start_url, "./", "relative to where it is served, so BASE_PATH needs no change here");
  eq(manifest.scope, "./");
  eq(manifest.share_target, {
    action: "./yt/share",
    method: "POST",
    enctype: "multipart/form-data",
    params: { url: "url", title: "title", text: "text" },
  });
  eq(manifest.shortcuts.map((s: { url: string }) => s.url).sort(), ["./ssh", "./yt"]);

  /** Read a PNG's own idea of its size. */
  const png = async (src: string) => {
    const bytes = (await Deno.readFile(served(src))).slice(0, 24);
    const view = new DataView(bytes.buffer);
    return {
      w: view.getUint32(16),
      h: view.getUint32(20),
      is: bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47,
    };
  };
  for (const icon of manifest.icons as { src: string; sizes: string; purpose?: string }[]) {
    const [w, h] = icon.sizes.split("x").map(Number);
    eq(await png(icon.src), { w, h, is: true }, `${icon.src} is a PNG of the size it claims`);
  }
  eq(
    (manifest.icons as { purpose?: string }[]).some((i) => i.purpose === "maskable"),
    true,
    "one icon Android may crop",
  );
  for (const shortcut of manifest.shortcuts as { icons: { src: string }[] }[]) {
    for (const icon of shortcut.icons) eq((await png(icon.src)).is, true, icon.src);
  }
  eq((await png("./static/icons/apple-touch-icon.png")).w, 180, "iOS's size");

  const sw = await Deno.readTextFile(file("sw.js"));
  for (const page of ['"./"', '"./yt"', '"./ssh"']) ok(sw.includes(page), `the worker caches ${page}`);
  for (const [, path] of sw.matchAll(/"\.\/([^"]+)"/g)) {
    if (path === "yt" || path === "ssh") continue; // pages are routes, not files
    ok((await Deno.stat(served(path))).isFile, `the worker caches ${path}, which is not there`);
  }
  ok(
    sw.includes('path.startsWith("api/")') && sw.includes('path.startsWith("yt/files/")'),
    "never the API or the media",
  );

  // What the layout hands the browser is what the server serves (/sw.js and the manifest live in static/ too).
  const layout = await Deno.readTextFile(new URL("./views/layout.tsx", import.meta.url));
  for (
    const needle of [
      "/static/htmx.min.js",
      "/static/sse.min.js",
      "/static/motion.js",
      "/static/motion-boot.js",
      "/static/app.css",
      "/manifest.webmanifest",
      "/sw.js",
      "/static/icons/apple-touch-icon.png",
      "/static/icons/icon-192.png",
    ]
  ) {
    ok(layout.includes(needle), needle);
    const path = needle.slice(1);
    ok((await Deno.stat(served(path))).isFile, needle);
  }
});
