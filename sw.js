// Offline support for every page on eonicmystic.github.io (the hub, the anime sites and the cubing tools).
// Lives at the site root so it covers all of them, including repos that don't mention it.
//
// Strategy: network first, so you always get the latest version when you're online, with the last
// copy saved on this device used when you're offline or the network takes too long.
// Only this site's own files are saved; AniList, the dub list and other sites are never touched.

const CACHE = "blakes-sites-v1";
const TIMEOUT = 4000;            // ms to wait for the network before using a saved copy
const MAX_BYTES = 15 * 1024 * 1024;  // don't save anything bigger than this

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(["/", "/icons/icon-192.png"])).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

async function save(req, res) {
  if (!res || !res.ok || res.type !== "basic") return;
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_BYTES) return;
  try { const c = await caches.open(CACHE); await c.put(req, res); } catch (e) { /* storage full: skip */ }
}

async function networkFirst(event) {
  const req = event.request;
  const cached = caches.match(req);
  const network = fetch(req);
  // Keep the worker alive until the fresh copy is saved, even if a saved copy was shown first.
  event.waitUntil(network.then(res => save(req, res.clone())).catch(() => {}));
  // Use the network unless it fails or is slow and a saved copy exists.
  const timer = new Promise(resolve => setTimeout(resolve, TIMEOUT));
  try {
    const first = await Promise.race([network, timer.then(() => cached)]);
    if (first) return first;
    return await network;
  } catch (e) {
    const hit = await cached;
    if (hit) return hit;
    if (req.mode === "navigate") return offlinePage();
    throw e;
  }
}

function offlinePage() {
  return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Offline</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f14;color:#e8ecf1;font:16px/1.5 -apple-system,system-ui,sans-serif;text-align:center;padding:24px}a{color:#58a6ff}</style>
<div><h1 style="font-size:22px;margin:0 0 6px">You're offline</h1><p style="color:#98a3b1;margin:0 0 14px">This page hasn't been saved on this device yet. Pages you've opened before work offline.</p><a href="/">Back to Blake's Sites</a></div>`,
    { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

self.addEventListener("fetch", event => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;  // AniList, MAL-Dubs, fonts, covers: straight to the network
  event.respondWith(networkFirst(event));
});
