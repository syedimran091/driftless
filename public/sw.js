// Lets the app open with no network. The data is in IndexedDB; this keeps the code.
const CACHE = "driftless-1";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  const page = event.request.mode === "navigate";
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const saved = await cache.match(page ? "/" : event.request);
    // File names in /assets/ carry a hash, so a saved one is never out of date.
    if (saved && url.pathname.startsWith("/assets/")) return saved;
    try {
      const fresh = await fetch(event.request);
      if (fresh.ok) await cache.put(page ? "/" : event.request, fresh.clone());
      return fresh;
    } catch (error) {
      if (saved) return saved;
      throw error;
    }
  })());
});
