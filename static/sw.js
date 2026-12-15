// Pocket Mini's service worker: the shell works offline; the API and the media never come from a cache.
// Every path is relative to this worker's scope, so mounting under BASE_PATH changes nothing here.
const VERSION = "v5";
const CACHE = `pocket-mini-${VERSION}`;
const PAGES = ["./", "./yt", "./ssh"];
const SHELL = [
  ...PAGES,
  "./static/app.css",
  "./static/htmx.min.js",
  "./static/sse.min.js",
  "./static/motion.js",
  "./static/motion-boot.js",
  "./static/photos/home.jpg",
  "./static/photos/yt.jpg",
  "./static/photos/ssh.jpg",
  "./manifest.webmanifest",
  "./static/icons/icon-192.png",
  "./static/icons/icon-512.png",
  "./static/icons/apple-touch-icon.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // Being offline on the first visit must not keep the worker from installing.
      await Promise.all(SHELL.map((url) => cache.add(url).catch(() => {})));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        if (key.startsWith("pocket-mini-") && key !== CACHE) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/** `https://host/tt/yt?job=1` under scope `https://host/tt/` becomes `yt`. */
function underScope(url) {
  const scope = self.registration.scope;
  return url.href.startsWith(scope) ? url.href.slice(scope.length) : null;
}

/** Which cached page stands in for a path when the network is down. */
function shellFor(path) {
  const segment = path.split(/[/?#]/)[0];
  return PAGES.find((page) => page !== "./" && page === `./${segment}`) || "./";
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const path = underScope(new URL(request.url));
  // Another origin (a thumbnail), the API, or an mp3: always the network.
  if (path === null || path.startsWith("api/") || path.startsWith("yt/files/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        try {
          const response = await fetch(request);
          // Keep the offline copy of a shell page as fresh as the last visit to it.
          if (response.ok && shellFor(path) !== "./" && path === shellFor(path).slice(2)) {
            await cache.put(shellFor(path), response.clone());
          } else if (response.ok && (path === "" || path === "/")) {
            await cache.put("./", response.clone());
          }
          return response;
        } catch {
          return (
            (await cache.match(shellFor(path))) ||
            (await cache.match("./")) ||
            new Response("Pocket Mini is offline.", { status: 503, headers: { "Content-Type": "text/plain" } })
          );
        }
      })(),
    );
    return;
  }

  // Static files: what we have at once, refreshed in the background for next time.
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(request, { ignoreSearch: true });
      const refresh = fetch(request)
        .then((response) => {
          if (response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => null);
      return cached || (await refresh) || new Response("", { status: 504 });
    })(),
  );
});
