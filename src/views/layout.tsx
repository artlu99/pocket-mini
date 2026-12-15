import { raw } from "hono/html";
import type { FC, PropsWithChildren } from "hono/jsx";
import { cx, IconChevron, IconHome, IconMusic, IconTerminal } from "./ui.tsx";

export type Tab = "home" | "yt" | "ssh";

export const Layout: FC<
  PropsWithChildren<{ base: string; title: string; tab: Tab }>
> = ({ base, title, tab, children }) => {
  const item = (thisTab: Tab, href: string, label: string, icon: FC) => (
    <a
      href={href}
      class={cx(tab === thisTab && "dock-active")}
      aria-current={tab === thisTab ? "page" : undefined}
    >
      {icon({})}
      <span class="dock-label">{label}</span>
    </a>
  );
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, viewport-fit=cover"
        />
        <meta name="color-scheme" content="light dark" />
        <meta
          name="theme-color"
          content="#f4f4f5"
          media="(prefers-color-scheme: light)"
        />
        <meta
          name="theme-color"
          content="#111113"
          media="(prefers-color-scheme: dark)"
        />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta
          name="apple-mobile-web-app-status-bar-style"
          content="black-translucent"
        />
        <meta name="apple-mobile-web-app-title" content="Pocket Mini" />
        <link rel="manifest" href={`${base}/manifest.webmanifest`} />
        <link
          rel="icon"
          type="image/png"
          sizes="192x192"
          href={`${base}/static/icons/icon-192.png`}
        />
        <link
          rel="apple-touch-icon"
          href={`${base}/static/icons/apple-touch-icon.png`}
        />
        <link rel="stylesheet" href={`${base}/static/app.css`} />
        <script>
          {raw(
            `if(matchMedia("(prefers-reduced-motion: reduce)").matches===false)document.documentElement.classList.add("motion")`,
          )}
        </script>
        <title>{title}</title>
      </head>
      <body class="min-h-dvh bg-base-200 text-base-content" data-scene={tab} hx-ext="sse">
        <div class="scene" aria-hidden="true">
          <div class="scene-photo"></div>
        </div>
        <main class="mx-auto w-full max-w-lg p-4 pb-28 pt-[calc(env(safe-area-inset-top)+1rem)]">
          {children}
        </main>
        <nav class="dock dock-md">
          {item("home", `${base}/`, "Home", IconHome)}
          {item("yt", `${base}/yt`, "MP3", IconMusic)}
          {item("ssh", `${base}/ssh`, "SSH", IconTerminal)}
        </nav>
        <script src={`${base}/static/htmx.min.js`} />
        <script src={`${base}/static/sse.min.js`} />
        <script src={`${base}/static/motion.js`} />
        <script src={`${base}/static/motion-boot.js`} />
        <script>
          {raw(
            `if("serviceWorker"in navigator)addEventListener("load",()=>navigator.serviceWorker.register(${
              JSON.stringify(`${base}/sw.js`)
            }));`,
          )}
        </script>
      </body>
    </html>
  );
};

export function HomePage({ base, mock }: { base: string; mock: boolean }) {
  return (
    <Layout base={base} title="Pocket Mini" tab="home">
      <h1 class="text-3xl font-bold tracking-tight">Pocket Mini</h1>
      <p class="mt-1.5 max-w-xs text-sm leading-relaxed text-base-content/70">
        {mock ? "Mock mode: instabox is simulated on this server." : "Your own machine, from your phone."}
      </p>
      <div class="mt-6 flex flex-col gap-3">
        <a class="card launch-mp3 flex items-center gap-4 p-4" href={`${base}/yt`}>
          <div class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary">
            <IconMusic />
          </div>
          <div class="min-w-0 flex-1">
            <div class="font-semibold tracking-tight">YouTube → MP3</div>
            <p class="mt-0.5 text-sm leading-snug text-base-content/70">
              Paste a link. Save the mp3 to your phone.
            </p>
          </div>
          <IconChevron />
        </a>
        <a class="card launch-ssh flex items-center gap-4 p-4" href={`${base}/ssh`}>
          <div class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-secondary/10 text-secondary">
            <IconTerminal />
          </div>
          <div class="min-w-0 flex-1">
            <div class="font-semibold tracking-tight">SSH warm-up</div>
            <p class="mt-0.5 text-sm leading-snug text-base-content/70">
              Wake a box and prove it answers, before you sit down.
            </p>
          </div>
          <IconChevron />
        </a>
      </div>
    </Layout>
  );
}
