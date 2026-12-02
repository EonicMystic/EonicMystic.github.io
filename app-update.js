// "New version available" bar for every page on eonicmystic.github.io.
// Asks the site's service worker (sw.js) to check for a newer version of this page when it opens, whenever you come
// back to it, and every half hour while it's open. If there is one, a bar at the bottom offers to reload.
(function () {
  if (!("serviceWorker" in navigator)) return;
  let shown = false, last = 0;
  function check() {
    const sw = navigator.serviceWorker.controller;
    if (!sw || document.hidden || shown || Date.now() - last < 60e3) return;
    last = Date.now(); sw.postMessage({ type: "check" });
  }
  function show() {
    if (shown) return; shown = true;
    const bar = document.createElement("div");
    bar.setAttribute("role", "status");
    bar.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:9999;" +
      "display:flex;align-items:center;gap:12px;max-width:calc(100% - 32px);padding:10px 12px 10px 16px;border-radius:12px;" +
      "background:#141a2b;color:#e8ecf5;font:500 14px/1.3 Inter,-apple-system,system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35)";
    bar.innerHTML = '<span style="white-space:nowrap">New version available</span><button type="button" style="border:0;border-radius:999px;padding:7px 14px;background:#7d9bff;color:#0e121c;font:600 14px Inter,-apple-system,system-ui,sans-serif;cursor:pointer">Update</button>' +
      '<button type="button" aria-label="Later" style="border:0;background:none;color:#99a2b8;font-size:18px;cursor:pointer;padding:0 4px">×</button>';
    const [upd, later] = bar.querySelectorAll("button");
    upd.onclick = () => location.reload();
    later.onclick = () => bar.remove();
    document.body.appendChild(bar);
  }
  navigator.serviceWorker.addEventListener("message", e => { if (e.data && e.data.type === "update-available") show(); });
  addEventListener("load", () => setTimeout(check, 3000));
  document.addEventListener("visibilitychange", () => { if (!document.hidden) check(); });
  setInterval(check, 30 * 60e3);
})();
