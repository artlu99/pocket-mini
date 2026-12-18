/**
 * Build the Cloudflare Worker's Build Output into `.cloudflare/output/v1/`, which
 * `cf deploy --prebuilt` uploads. Three steps: bundle `worker/index.tsx` with `deno bundle`,
 * copy `static/` to the asset store under its real URL paths, write the two config files.
 *
 *   deno task worker          # build
 *   cf deploy --prebuilt      # upload (needs Cloudflare auth)
 *
 * MINI_URL in the environment sets the agent endpoint baked into the Worker's variables.
 */
const out = ".cloudflare/output/v1";
const workerDir = `${out}/workers/default`;
const bundle = `${workerDir}/bundle/index.js`;
const assets = `${workerDir}/assets`;

await Deno.remove(out, { recursive: true }).catch(() => {});
await Deno.mkdir(`${workerDir}/bundle`, { recursive: true });

const bundleCmd = [Deno.execPath(), "bundle", "-o", bundle, "worker/index.tsx"];
const bundling = new Deno.Command(bundleCmd[0]!, {
  args: bundleCmd.slice(1),
  stdout: "inherit",
  stderr: "inherit",
}).spawn();
if (!(await bundling.status).success) throw new Error("bundling failed");

// `static/x` is served at /static/x; the two root files sit at the root. Everything else is
// copied as it is, so the paths the shell, the manifest and the service worker know keep working.
for await (const entry of walk("static")) {
  const url = entry === "sw.js" || entry === "manifest.webmanifest" ? entry : `static/${entry}`;
  const to = `${assets}/${url}`;
  await Deno.mkdir(to.slice(0, to.lastIndexOf("/")), { recursive: true });
  await Deno.copyFile(`static/${entry}`, to);
}

const miniUrl = Deno.env.get("MINI_URL") ?? "http://127.0.0.1:3100";
const workerConfig = {
  name: "pocket-mini",
  compatibilityDate: "2026-12-16",
  domains: [Deno.env.get("WORKER_DOMAIN") ?? "pocket-mini.artlu.xyz"],
  env: {
    ASSETS: { type: "assets" },
    MINI_URL: { type: "text", value: miniUrl },
    BASE_PATH: { type: "text", value: Deno.env.get("BASE_PATH") ?? "" },
    YT_EXTRA_HOSTS: { type: "text", value: Deno.env.get("YT_EXTRA_HOSTS") ?? "" },
    MINI_TOKEN: { type: "secret" },
    CF_ACCESS_CLIENT_ID: { type: "secret" },
    CF_ACCESS_CLIENT_SECRET: { type: "secret" },
  },
  manifest: { type: "partial", mainModule: "index.js", modules: {} },
};
const buildConfig = {
  producer: { name: "pocket-mini", version: "1" },
  buildContext: { isPreview: false, mode: "production" },
};
await Deno.writeTextFile(`${workerDir}/worker.config.json`, JSON.stringify(workerConfig));
await Deno.writeTextFile(`${out}/config.json`, JSON.stringify(buildConfig));

console.log(`worker built: ${out}  (MINI_URL=${miniUrl}; set MINI_TOKEN with a secrets file at deploy)`);

async function* walk(dir: string, prefix = ""): AsyncGenerator<string> {
  for await (const e of Deno.readDir(dir)) {
    if (e.isDirectory) yield* walk(`${dir}/${e.name}`, `${prefix}${e.name}/`);
    else if (e.isFile) yield `${prefix}${e.name}`;
  }
}
