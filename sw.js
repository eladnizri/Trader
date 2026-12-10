/* Service worker: offline cache, and the half of the update flow that runs
 * outside the page.
 *
 * VERSION is rewritten by scripts/stamp_assets.py from the content hashes of
 * index.html, app.js and style.css, so it changes exactly when something the
 * browser would serve changes - and never when it would not. That matters
 * more than it sounds: the browser decides there is an update by comparing
 * THIS FILE byte for byte, so a VERSION nobody bumped is an update nobody
 * receives, and a VERSION bumped on every build is a prompt shown for a
 * deploy that changed nothing.
 */
const VERSION = "6fe0baddf5";
/* The prefix is this app's own. GitHub Pages serves every project of the
   account from one origin, and Cache Storage belongs to the origin, not to
   the worker's scope: the personal app next door sees these caches and this
   worker sees its. So this worker only ever touches names with its prefix.
   (The app next door deletes every cache but its own when it updates. That
   costs this app its offline copy until the next load online - the fetch
   handler below refills the cache from the network - and nothing else.) */
const PREFIX = "swingplus-";
const CACHE = PREFIX + VERSION;

/* Only files that certainly exist. cache.addAll is all-or-nothing: one 404
   fails the install, and a service worker that never installs is invisible -
   the app keeps working and simply never updates itself again. */
const SHELL = [
  "./",
  "./index.html",
  "./style.css",
  "./app.js",
  "./shared/logic.js",
  "./manifest.json",
  "./vendor/lightweight-charts-4.2.3.js",
  "./vendor/supabase-js-2.120.0.js",
  "./icons/icon-192.png",
];

/* Everything is cached under its path alone, with the query string dropped.
 *
 * The app cache-busts on purpose: version.json?t=<now> and style.css?v=<hash>
 * / app.js?v=<hash> per build. Keyed by full URL, each of those is a new entry
 * forever. Keyed by path, each file has exactly one entry, the newest response
 * always replaces it, and offline gets the last good copy of each. */
function cacheKey(request) {
  const u = new URL(request.url);
  return u.origin + u.pathname;
}

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  // Deliberately no skipWaiting(): the new worker waits until the user
  // accepts it, so the page never reloads under someone mid-edit.
});

self.addEventListener("message", (e) => {
  if (e.data === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(PREFIX) && k !== CACHE).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
      /* Broadcast for anything that wants to know which build it is on. The
         page does not listen: it reloads the moment this worker takes over,
         so a message sent here reaches the page on its way out rather than
         the one replacing it. Settings reads the build hash off its own
         script tag instead, which survives the reload. */
      .then(() => self.clients.matchAll({ includeUncontrolled: true }))
      .then((clients) => clients.forEach(
        (c) => c.postMessage({ type: "VERSION", version: VERSION })
      ))
  );
});

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;

  /* Scoped to this app's own directory, not the whole origin. On GitHub
     Pages every project of an account shares one origin, so an origin-wide
     check would have this worker answering for the account's other sites. */
  if (!req.url.startsWith(self.registration.scope)) return;

  // Network first: an update is picked up the moment there is a connection,
  // and the cache is only ever the fallback.
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE)
            .then((c) => c.put(cacheKey(req), copy))
            .catch(() => {});
        }
        return res;
      })
      .catch(() =>
        caches.match(cacheKey(req), { cacheName: CACHE })
          .then((hit) => hit ||
            (req.mode === "navigate"
              ? caches.match(self.registration.scope + "index.html", { cacheName: CACHE })
              : undefined))
      )
  );
});
