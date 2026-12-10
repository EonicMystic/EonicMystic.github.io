// Offline support for every page on eonicmystic.github.io (the hub, the anime sites and the cubing tools).
// Lives at the site root so it covers all of them, including repos that don't mention it.
//
// Strategy: network first, so you always get the latest version when you're online, with the last
// copy saved on this device used when you're offline or the network takes too long.
// Only this site's own files are saved; AniList, the dub list and other sites are never touched.
//
// Update check: the worker remembers which version (ETag) of each page it gave each open tab or app window. When the
// page asks (on opening, coming back to it, and every half hour), it checks the site for a newer version and, if there
// is one, saves it and tells the page, which shows a "New version available" bar.

const CACHE = "blakes-sites-v1";
const SERVED = "blakes-sites-served";  // which page version each open window was given
const TIMEOUT = 4000;            // ms to wait for the network before using a saved copy
const MAX_BYTES = 15 * 1024 * 1024;  // don't save anything bigger than this

self.addEventListener("install", event => {
  event.waitUntil(caches.open(CACHE).then(c => c.addAll(["/", "/icons/icon-192.png"])).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE && k !== SERVED) await caches.delete(k);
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
  // Pages: always check with the site (cache: "no-cache"), so a new upload shows up right away instead of after
  // GitHub's 10-minute browser cache runs out. A redirect (like /anime-schedule to /anime-schedule/) is passed on.
  const network = req.mode === "navigate"
    ? fetch(req.url, { cache: "no-cache", credentials: "same-origin" }).then(r => r.redirected ? Response.redirect(r.url, 302) : r)
    : fetch(req);
  // Keep the worker alive until the fresh copy is saved, even if a saved copy was shown first.
  event.waitUntil(network.then(res => save(req, res.clone())).catch(() => {}));
  // Use the network unless it fails or is slow and a saved copy exists.
  const timer = new Promise(resolve => setTimeout(resolve, TIMEOUT));
  try {
    const first = await Promise.race([network, timer.then(() => cached)]);
    const res = first || await network;
    if (req.mode === "navigate") event.waitUntil(remember(event.resultingClientId, req.url, res));
    return res;
  } catch (e) {
    const hit = await cached;
    if (hit) return hit;
    if (req.mode === "navigate") return offlinePage();
    throw e;
  }
}

const versionOf = res => res && (res.headers.get("etag") || res.headers.get("last-modified"));
async function remember(clientId, url, res) {
  const tag = versionOf(res); if (!clientId || !tag) return;
  try { const c = await caches.open(SERVED); await c.put(new Request("/__served/" + clientId), new Response(JSON.stringify({ tag, url }))); } catch (e) {}
}
self.addEventListener("message", event => {
  if (!event.data || event.data.type !== "check" || !event.source) return;
  const client = event.source;
  event.waitUntil((async () => {
    const c = await caches.open(SERVED), hit = await c.match("/__served/" + client.id);
    if (hit) {
      const { tag, url } = await hit.json();
      let res = null; try { res = await fetch(url, { cache: "no-store" }); } catch (e) {}
      const now = res && res.ok ? versionOf(res) : null;
      if (now && now !== tag) { await save(new Request(url), res.clone()); client.postMessage({ type: "update-available" }); }
    }
    // Forget windows that have closed.
    const live = new Set((await self.clients.matchAll({ includeUncontrolled: true })).map(x => x.id));
    for (const k of await c.keys()) if (!live.has(k.url.split("/__served/")[1])) await c.delete(k);
  })());
});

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

// Episode notifications (turned on from the account box on any page). The schedule's notify workflow sends each one
// through Firebase Cloud Messaging as data: { title, body, url, tag }.
self.addEventListener("push", event => {
  let j = {}; try { j = event.data ? event.data.json() : {}; } catch (e) { j = { data: { body: event.data && event.data.text() } }; }
  const d = Object.assign({}, j.notification || {}, j.data || {});
  const title = d.title || "Blake's Sites";
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || "", tag: d.tag || undefined, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
    data: { url: d.url || "/anime-schedule/" },
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = new URL((event.notification.data && event.notification.data.url) || "/anime-schedule/", self.location.origin).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) if (w.url.split("#")[0] === url.split("#")[0] && "focus" in w) return w.focus();
    if (wins[0] && "navigate" in wins[0]) { try { await wins[0].navigate(url); return wins[0].focus(); } catch (e) {} }
    return self.clients.openWindow(url);
  })());
});
