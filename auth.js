// Blake's Sites account: one sign-in for every page on eonicmystic.github.io (the hub, the anime sites and the
// cubing tools). Signed in, everything these sites save in this browser (follows, binges, your Tracker list,
// check-ins, filters, cubing settings) is kept in your account and synced to every other device you sign in on.
//
// How it works: the sites keep saving to this browser as before. This file notes when each saved item changes and
// sends it to your account (Firebase, Google's free service); changes from your other devices come back the same
// way. For each item the newest change wins. Caches the sites can rebuild, and AniList/MAL sign-ins, aren't synced.
//
// The config below is public by design (every Firebase website has it in its pages). It only names the project;
// the database rules only let a signed-in account read and write its own data.
//
// Load it in <head>, before the page's own scripts: <script src="/auth.js"></script>
(function () {
  "use strict";
  const CONFIG = {
    apiKey: "AIzaSyCZtVkzkmMpsYCF4RINEW5dfl_Lvdh8XMY",
    // Google sign-in runs through this site's own copy of Firebase's sign-in helper (/__/auth/, kept up to date by
    // the "Firebase sign-in helper" workflow), so iPhone Safari doesn't lose track of it partway through.
    authDomain: "eonicmystic.github.io",
    projectId: "blakes-sites-c8b52",
    storageBucket: "blakes-sites-c8b52.firebasestorage.app",
    messagingSenderId: "988733130680",
    appId: "1:988733130680:web:fa2b48ee63a4493ee5f14d",
  };
  const SDK = "https://www.gstatic.com/firebasejs/10.12.2/";
  // Web Push key (public) from Firebase → Project settings → Cloud Messaging → Web Push certificates.
  const VAPID = "BOfNU9MjcbDUSFo-cjb2gNkU7zCpoAmRlc0PC6c93eaZo14f1easgzbEyoF09UavX70-4KrAk8T8meKgS7yFHmg";

  let LS; try { LS = window.localStorage; LS.getItem("x"); } catch (e) { return; }
  const P = Storage.prototype, rawSet = P.setItem, rawRemove = P.removeItem, rawGet = P.getItem;
  const get = k => { try { return rawGet.call(LS, k); } catch (e) { return null; } };
  const put = (k, v) => { try { rawSet.call(LS, k, v); } catch (e) {} };
  const drop = k => { try { rawRemove.call(LS, k); } catch (e) {} };

  // Not synced: this file's own notes, AniList/MAL sign-ins, and caches the sites rebuild themselves.
  const SKIP = [/^sync:/, /^firebase/i, /^tracker:auth$/, /^tracker:dubs$/, /^tracker:recs$/, /^tracker:filler:/,
    /^tracker:related$/, /^wo5:graph/, /^wo:seed:/, /^binge:incoming$/];
  const syncable = k => !SKIP.some(r => r.test(k));

  // When each item last changed in this browser: { key: ms }. A key listed here but missing from storage was deleted.
  const META = "sync:meta";
  const readMeta = () => { try { return JSON.parse(get(META) || "{}") || {}; } catch (e) { return {}; } };
  const writeMeta = m => put(META, JSON.stringify(m));
  function stamp(keys, t) { const m = readMeta(); for (const k of keys) m[k] = t; writeMeta(m); }

  // Every save on these sites goes through here; changed items are noted and (signed in) sent shortly after.
  let applying = false;
  const dirty = new Set();
  P.setItem = function (k, v) {
    k = String(k);
    const watch = this === LS && !applying && syncable(k), before = watch ? rawGet.call(this, k) : null;
    const r = rawSet.call(this, k, v);
    if (watch && before !== String(v)) changed(k);
    return r;
  };
  P.removeItem = function (k) {
    k = String(k);
    const watch = this === LS && !applying && syncable(k) && rawGet.call(this, k) !== null;
    const r = rawRemove.call(this, k);
    if (watch) changed(k);
    return r;
  };
  function changed(k) { stamp([k], Date.now()); dirty.add(k); queueFlush(); }

  /* ---------- account ---------- */
  const UID = "sync:uid", LAST = "sync:last";
  let fb = null, user = null, booting = null, unsub = null, flushTimer = null, ready = false;
  const remote = new Map();  // key -> { t, n } as last seen in your account
  const loadedAt = Date.now();
  let touched = false, justIn = false;  // justIn: you just signed in from the sign-in box
  ["pointerdown", "keydown"].forEach(ev => addEventListener(ev, () => { touched = true; }, { capture: true, passive: true }));

  function boot() {
    if (!CONFIG) return Promise.reject(new Error("not set up"));
    if (!booting) booting = Promise.all([
      import(SDK + "firebase-app.js"), import(SDK + "firebase-auth.js"), import(SDK + "firebase-firestore.js"),
    ]).then(([A, U, F]) => {
      const app = A.initializeApp(CONFIG), auth = U.getAuth(app), db = F.getFirestore(app);
      fb = { A, U, F, app, auth, db };
      U.onAuthStateChanged(auth, u => onUser(u));
      // Coming back from Google sign-in by redirect (the Home Screen app): finish it, or show what went wrong.
      let back = false; try { back = sessionStorage.getItem("sync:google") === "1"; sessionStorage.removeItem("sync:google"); } catch (e) {}
      if (back) U.getRedirectResult(auth).then(r => { if (r && r.user) justIn = true; }).catch(e => { openPanel(); setTimeout(() => { const el = panel && panel.querySelector(".err"); if (el) { el.textContent = errText(e); el.hidden = false; } }, 400); });
      return fb;
    });
    return booting;
  }

  async function onUser(u) {
    user = u; ready = false;
    if (unsub) { unsub(); unsub = null; }
    if (!u) { paint(); return; }
    put(UID + ":last", u.uid);
    paint("Syncing…");
    try { await mergeAll(); } catch (e) { paint("Couldn't sync"); return; }
    ready = true; paint();
    listen();
    pushRefresh();
    queueFlush(0);
  }

  // Firestore: users/{uid}/kv/{key}. Big items are split into parts (a document holds about 1 MB).
  const PART = 300000;
  const docId = k => encodeURIComponent(k).replace(/\./g, "%2E");
  const col = () => fb.F.collection(fb.db, "users", user.uid, "kv");

  function readSnap(docs) {
    const main = new Map(), parts = new Map();
    docs.forEach(d => {
      const x = d.data(); if (!x || typeof x.k !== "string") return;
      if (x.part) parts.set(x.k + "\n" + x.part, x); else main.set(x.k, x);
    });
    const out = new Map();
    for (const [k, x] of main) {
      if (x.del) { out.set(k, { t: x.t, del: true, n: 0 }); continue; }
      let v = x.v || "", ok = true;
      for (let i = 1; i < (x.n || 1); i++) { const p = parts.get(k + "\n" + i); if (!p || p.t !== x.t) { ok = false; break; } v += p.v; }
      if (ok) out.set(k, { t: x.t, v, n: x.n || 1 });
    }
    return out;
  }

  async function mergeAll() {
    const snap = await fb.F.getDocs(col());
    const rem = readSnap(snap.docs);
    const meta = readMeta(), first = get(UID) !== user.uid;
    const local = new Set();
    for (let i = 0; i < LS.length; i++) { const k = LS.key(i); if (k && syncable(k)) local.add(k); }
    for (const k of Object.keys(meta)) if (syncable(k)) local.add(k);

    // First time this account is used in this browser, and both have different data for the same things:
    // ask which one to keep for those. Anything only one side has is kept either way.
    if (first && rem.size) {
      const clash = [...local].filter(k => get(k) !== null && rem.has(k) && !rem.get(k).del && rem.get(k).v !== get(k));
      if (clash.length) {
        const keepHere = await choose(clash.length);
        stamp(clash, keepHere ? Date.now() : 0);
      }
    }
    put(UID, user.uid);

    const m = readMeta(), now = Date.now(), up = [], gotKeys = [];
    for (const k of new Set([...local, ...rem.keys()])) {
      if (!syncable(k)) continue;
      const r = rem.get(k), here = get(k), lt = m[k] || 0, rt = r ? r.t : -1;
      if (r) remote.set(k, { t: r.t, n: r.n });
      if (rt > lt) {
        // Newer in your account: use it here.
        if (r.del ? here !== null : here !== r.v) gotKeys.push(k);
        applyRemote(k, r);
      } else if (lt > rt || (!r && here !== null)) {
        // Newer here (or only here): send it. Items saved before signing in get today's time so other devices take them.
        if (!lt) stamp([k], now);
        up.push(k);
      }
    }
    for (const k of up) dirty.add(k);
    await flush();
    put(LAST, String(Date.now()));
    if (gotKeys.length) refreshPage(gotKeys);
  }

  function applyRemote(k, r) {
    applying = true;
    try { if (r.del) drop(k); else put(k, r.v); } finally { applying = false; }
    stamp([k], r.t);
  }

  // Changes from your other devices while this page is open.
  function listen() {
    unsub = fb.F.onSnapshot(col(), snap => {
      if (snap.metadata.hasPendingWrites) return;
      const rem = readSnap(snap.docs), m = readMeta(), got = [];
      for (const [k, r] of rem) {
        if (!syncable(k)) continue;
        remote.set(k, { t: r.t, n: r.n });
        if (r.t > (m[k] || 0)) {
          const here = get(k);
          if (r.del ? here !== null : here !== r.v) got.push(k);
          applyRemote(k, r);
        }
      }
      if (got.length) { put(LAST, String(Date.now())); refreshPage(got); paint(); }
    }, () => paint("Couldn't sync"));
  }

  function queueFlush(ms) {
    if (!user || !ready) return;
    clearTimeout(flushTimer);
    flushTimer = setTimeout(() => flush().catch(() => paint("Couldn't sync")), ms == null ? 1500 : ms);
  }
  async function flush() {
    if (!user || !dirty.size) return;
    const keys = [...dirty]; dirty.clear();
    const m = readMeta();
    let batch = fb.F.writeBatch(fb.db), ops = 0;
    const commit = async () => { if (ops) await batch.commit(); batch = fb.F.writeBatch(fb.db); ops = 0; };
    try {
      for (const k of keys) {
        const v = get(k), t = m[k] || Date.now(), id = docId(k), oldN = (remote.get(k) || {}).n || 1;
        if (ops > 400) await commit();
        if (v === null) {
          batch.set(fb.F.doc(col(), id), { k, t, del: true }); ops++;
          for (let i = 1; i < oldN; i++) { batch.delete(fb.F.doc(col(), id + "~" + i)); ops++; }
          remote.set(k, { t, n: 0 });
        } else {
          const n = Math.max(1, Math.ceil(v.length / PART));
          batch.set(fb.F.doc(col(), id), { k, t, n, v: v.slice(0, PART) }); ops++;
          for (let i = 1; i < n; i++) { batch.set(fb.F.doc(col(), id + "~" + i), { k, t, part: i, v: v.slice(i * PART, (i + 1) * PART) }); ops++; }
          for (let i = n; i < oldN; i++) { batch.delete(fb.F.doc(col(), id + "~" + i)); ops++; }
          remote.set(k, { t, n });
        }
      }
      await commit();
      put(LAST, String(Date.now())); paint();
    } catch (e) { keys.forEach(k => dirty.add(k)); throw e; }
  }
  addEventListener("pagehide", () => { if (dirty.size) flush().catch(() => {}); });
  document.addEventListener("visibilitychange", () => { if (document.hidden && dirty.size) flush().catch(() => {}); });

  // The page was built from what this browser had. Tell it what changed (pages that listen update in place), and
  // reload it if the changes came in right after it opened and you haven't started using it yet.
  function refreshPage(keys) {
    for (const k of keys) {
      try { window.dispatchEvent(new StorageEvent("storage", { key: k, newValue: get(k), storageArea: LS, url: location.href })); } catch (e) {}
    }
    let tries = 0; try { tries = Number(sessionStorage.getItem("sync:reloaded") || 0); } catch (e) {}
    if (justIn || (!touched && Date.now() - loadedAt < 8000 && tries < 2)) {
      justIn = false;
      try { sessionStorage.setItem("sync:reloaded", String(tries + 1)); } catch (e) {}
      location.reload(); return;
    }
    bar("Updated from your other device", "Refresh", () => location.reload());
  }
  addEventListener("load", () => setTimeout(() => { try { sessionStorage.removeItem("sync:reloaded"); } catch (e) {} }, 10000));

  /* ---------- look ---------- */
  const CSS = `
.bsa-btn{background:none;border:0;padding:0;font:inherit;color:var(--muted,#8a93a6);cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.bsa-btn:hover{color:var(--accent,#5b7cfa)}
.bsa-dot{width:8px;height:8px;border-radius:50%;background:#3fb27f;display:inline-block}
.bsa-dot.off{background:#d9534f}.bsa-dot.wait{background:#e0a23a}
.bsa-wrap{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(5,8,15,.55)}
.bsa{--b-bg:#ffffff;--b-ink:#141a2b;--b-mut:#5b6478;--b-line:#dde2ec;--b-acc:#4766f0;--b-soft:#eef1fe;--b-err:#c03b36;
  width:100%;max-width:380px;max-height:calc(100vh - 32px);overflow:auto;background:var(--b-bg);color:var(--b-ink);border-radius:16px;padding:22px;
  font:400 15px/1.45 Inter,-apple-system,system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.35)}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]) .bsa{--b-bg:#161c2a;--b-ink:#e8ecf5;--b-mut:#99a2b8;--b-line:#273047;--b-acc:#7d9bff;--b-soft:#1e2740;--b-err:#ff8a84}}
:root[data-theme="dark"] .bsa{--b-bg:#161c2a;--b-ink:#e8ecf5;--b-mut:#99a2b8;--b-line:#273047;--b-acc:#7d9bff;--b-soft:#1e2740;--b-err:#ff8a84}
.bsa h2{margin:0 0 4px;font:700 20px/1.25 inherit;font-family:inherit}
.bsa p{margin:0 0 14px;color:var(--b-mut);font-size:14px}
.bsa label{display:block;font-size:13px;font-weight:600;margin:10px 0 4px}
.bsa input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid var(--b-line);border-radius:10px;background:transparent;color:inherit;font:inherit;font-size:16px}
.bsa input:focus{outline:2px solid var(--b-acc);outline-offset:1px}
.bsa .b{display:flex;width:100%;justify-content:center;align-items:center;gap:8px;box-sizing:border-box;padding:11px 14px;border-radius:999px;border:1px solid var(--b-line);background:transparent;color:inherit;font:600 15px inherit;font-family:inherit;cursor:pointer;margin-top:10px}
.bsa .b.pri{background:var(--b-acc);border-color:var(--b-acc);color:#fff}
.bsa .b:disabled{opacity:.6;cursor:default}
.bsa .or{display:flex;align-items:center;gap:10px;color:var(--b-mut);font-size:12px;margin:14px 0 2px}.bsa .or:before,.bsa .or:after{content:"";flex:1;height:1px;background:var(--b-line)}
.bsa .lk{background:none;border:0;padding:0;color:var(--b-acc);font:inherit;font-size:14px;cursor:pointer}
.bsa .row{display:flex;justify-content:space-between;gap:10px;margin-top:12px;flex-wrap:wrap}
.bsa .err{color:var(--b-err);font-size:14px;margin:10px 0 0}
.bsa .ok{background:var(--b-soft);border-radius:10px;padding:10px 12px;font-size:14px;margin:10px 0 0}
.bsa .x{float:right;background:none;border:0;color:var(--b-mut);font-size:22px;line-height:1;cursor:pointer;margin:-6px -6px 0 0;padding:4px}
.bsa-bar{position:fixed;left:50%;transform:translateX(-50%);bottom:calc(14px + env(safe-area-inset-bottom,0px));z-index:9999;display:flex;align-items:center;gap:12px;max-width:calc(100% - 32px);
  padding:10px 12px 10px 16px;border-radius:12px;background:#141a2b;color:#e8ecf5;font:500 14px/1.3 Inter,-apple-system,system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.35)}
.bsa-bar button{border:0;border-radius:999px;padding:7px 14px;background:#7d9bff;color:#0e121c;font:600 14px Inter,-apple-system,system-ui,sans-serif;cursor:pointer}
.bsa-bar button.n{background:none;color:#99a2b8;font-size:18px;padding:0 4px}`;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  let btn = null, status = "";
  function mount() {
    if (!CONFIG || btn) return;
    const st = document.createElement("style"); st.textContent = CSS; document.head.appendChild(st);
    const nav = document.querySelector("nav.appnav, nav.jump");
    btn = document.createElement(nav && nav.classList.contains("jump") ? "a" : "button");
    btn.className = nav && nav.classList.contains("jump") ? "bsa-acct" : "bsa-btn";
    if (btn.tagName === "A") btn.href = "#account"; else btn.type = "button";
    btn.addEventListener("click", e => { e.preventDefault(); openPanel(); });
    if (nav) nav.appendChild(btn);
    else { btn.style.cssText = "position:fixed;top:calc(10px + env(safe-area-inset-top,0px));right:max(12px,env(safe-area-inset-right,0px));z-index:50"; document.body.appendChild(btn); }
    paint();
    // Signed in before in this browser: start syncing right away. Otherwise the account code only loads when you tap Sign in.
    let back = false; try { back = sessionStorage.getItem("sync:google") === "1"; } catch (e) {}
    if (get(UID + ":last") || back || location.hash === "#account") boot().catch(() => paint());
    if (location.hash === "#account") openPanel();
  }
  function paint(s) {
    if (s !== undefined) status = s; else if (ready || !user) status = "";
    if (!btn) return;
    const dot = !user ? "" : `<span class="bsa-dot ${status === "Couldn't sync" ? "off" : status ? "wait" : ""}" aria-hidden="true"></span>`;
    btn.innerHTML = user ? `${dot}${esc(status || "Synced")}` : "Sign in";
    btn.setAttribute("aria-label", user ? `Account: ${user.email || "signed in"}, ${status || "synced"}` : "Sign in to Blake's Sites");
    if (panel && panel.isConnected && panel.dataset.view === "me") showMe();
  }
  function bar(text, act, fn) {
    if (document.querySelector(".bsa-bar")) return;
    const b = document.createElement("div"); b.className = "bsa-bar"; b.setAttribute("role", "status");
    b.innerHTML = `<span>${esc(text)}</span><button type="button">${esc(act)}</button><button type="button" class="n" aria-label="Dismiss">×</button>`;
    const [a, n] = b.querySelectorAll("button"); a.onclick = () => { b.remove(); fn(); }; n.onclick = () => b.remove();
    document.body.appendChild(b);
  }

  let panel = null, wrap = null;
  function ensureWrap() {
    if (!wrap) {
      wrap = document.createElement("div"); wrap.className = "bsa-wrap";
      wrap.innerHTML = `<div class="bsa" role="dialog" aria-modal="true" aria-labelledby="bsa-h"></div>`;
      panel = wrap.firstChild;
      wrap.addEventListener("click", e => { if (e.target === wrap) closePanel(); });
      document.addEventListener("keydown", e => { if (e.key === "Escape" && wrap.isConnected) closePanel(); });
    }
    document.body.appendChild(wrap);
  }
  function openPanel() {
    ensureWrap();
    boot().then(() => user ? showMe() : showSignIn("in")).catch(() => { panel.innerHTML = `<h2 id="bsa-h">Couldn't load sign-in</h2><p>Check your connection and try again.</p><button class="b" type="button" id="bsa-close">Close</button>`; panel.querySelector("#bsa-close").onclick = closePanel; });
    if (!fb) panel.innerHTML = `<p>Loading…</p>`;
  }
  function closePanel() { if (wrap) wrap.remove(); if (location.hash === "#account") history.replaceState(null, "", location.pathname + location.search); }

  const ERR = {
    "auth/invalid-email": "That email address doesn't look right.",
    "auth/missing-password": "Enter your password.",
    "auth/invalid-credential": "Wrong email or password.",
    "auth/wrong-password": "Wrong email or password.",
    "auth/user-not-found": "No account with that email. Create one below.",
    "auth/email-already-in-use": "There's already an account with that email. Sign in instead.",
    "auth/weak-password": "Use a password of at least 6 characters.",
    "auth/too-many-requests": "Too many tries. Wait a few minutes and try again.",
    "auth/popup-closed-by-user": "Google sign-in was closed before it finished.",
    "auth/cancelled-popup-request": "Google sign-in was closed before it finished.",
    "auth/popup-blocked": "The Google sign-in window was blocked. Allow pop-ups for this site, or use email.",
    "auth/network-request-failed": "No connection. Check your internet and try again.",
    "auth/unauthorized-domain": "This site isn't on the account's allowed list yet.",
  };
  const errText = e => ERR[e && e.code] || "Something went wrong. Try again.";

  function showSignIn(mode) {
    panel.dataset.view = mode;
    const up = mode === "up";
    panel.innerHTML = `<button class="x" type="button" aria-label="Close">×</button>
      <h2 id="bsa-h">${up ? "Create your account" : "Sign in to Blake's Sites"}</h2>
      <p>One account for every site here. Your follows, binges, lists and settings are saved to it and stay the same on every device you sign in on.</p>
      <button class="b" type="button" data-g><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>Continue with Google</button>
      <div class="or">or with email</div>
      <form novalidate>
        <label for="bsa-e">Email</label><input id="bsa-e" type="email" autocomplete="email" required>
        <label for="bsa-p">Password</label><input id="bsa-p" type="password" autocomplete="${up ? "new-password" : "current-password"}" required minlength="6">
        <div class="err" role="alert" hidden></div><div class="ok" role="status" hidden></div>
        <button class="b pri" type="submit">${up ? "Create account" : "Sign in"}</button>
      </form>
      <div class="row">${up ? `<button class="lk" type="button" data-mode="in">I already have an account</button>` : `<button class="lk" type="button" data-mode="up">Create an account</button><button class="lk" type="button" data-reset>Forgot password?</button>`}</div>`;
    const err = panel.querySelector(".err"), ok = panel.querySelector(".ok"), form = panel.querySelector("form");
    const say = (el, t) => { err.hidden = ok.hidden = true; if (t) { el.textContent = t; el.hidden = false; } };
    const busy = on => panel.querySelectorAll("button").forEach(b => { b.disabled = on; });
    panel.querySelector(".x").onclick = closePanel;
    panel.querySelectorAll("[data-mode]").forEach(b => b.onclick = () => showSignIn(b.dataset.mode));
    panel.querySelector("[data-g]").onclick = async () => {
      say(); busy(true);
      // The Home Screen app can't keep a pop-up window linked to the page, so it signs in by going to Google and back.
      const standalone = navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
      const viaRedirect = async () => { try { sessionStorage.setItem("sync:google", "1"); } catch (e) {} await fb.U.signInWithRedirect(fb.auth, new fb.U.GoogleAuthProvider()); };
      try {
        justIn = true;
        if (standalone) { await viaRedirect(); return; }
        try { await fb.U.signInWithPopup(fb.auth, new fb.U.GoogleAuthProvider()); }
        catch (e) { if (e && (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment")) { await viaRedirect(); return; } throw e; }
        doneIn();
      }
      catch (e) { justIn = false; say(err, errText(e)); } finally { busy(false); }
    };
    const reset = panel.querySelector("[data-reset]");
    if (reset) reset.onclick = async () => {
      const email = panel.querySelector("#bsa-e").value.trim();
      if (!email) { say(err, "Type your email above, then tap Forgot password."); return; }
      busy(true);
      try { await fb.U.sendPasswordResetEmail(fb.auth, email); say(ok, `If there's an account for ${email}, a reset link is on its way.`); }
      catch (e) { say(err, errText(e)); } finally { busy(false); }
    };
    form.onsubmit = async e => {
      e.preventDefault();
      const email = panel.querySelector("#bsa-e").value.trim(), pw = panel.querySelector("#bsa-p").value;
      if (!email) { say(err, "Enter your email."); return; }
      if (up && pw.length < 6) { say(err, ERR["auth/weak-password"]); return; }
      say(); busy(true);
      try {
        justIn = true;
        if (up) await fb.U.createUserWithEmailAndPassword(fb.auth, email, pw);
        else await fb.U.signInWithEmailAndPassword(fb.auth, email, pw);
        doneIn();
      } catch (x) { justIn = false; say(err, errText(x)); } finally { busy(false); }
    };
    setTimeout(() => panel.querySelector("#bsa-e").focus(), 30);
  }

  // Signed in: close the box, unless it's now asking which data to keep.
  function doneIn() { if (panel.dataset.view === "in" || panel.dataset.view === "up") closePanel(); }
  function showMe() {
    panel.dataset.view = "me";
    const last = Number(get(LAST) || 0);
    const when = !last ? "not yet" : Date.now() - last < 60e3 ? "just now" : new Date(last).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    panel.innerHTML = `<button class="x" type="button" aria-label="Close">×</button>
      <h2 id="bsa-h">Your account</h2>
      <p>Signed in as <b>${esc(user.email || "your Google account")}</b>. Everything you save on these sites syncs to every device you're signed in on.</p>
      <div class="ok" role="status">${status === "Couldn't sync" ? "Couldn't reach your account. Changes are kept here and sent when you're back online." : status ? esc(status) : `Synced · last update ${esc(when)}`}</div>
      ${pushHtml()}
      <button class="b" type="button" data-sync>Sync now</button>
      <button class="b" type="button" data-out>Sign out</button>
      <p style="margin:12px 0 0;font-size:13px">Signing out keeps what's saved in this browser; it just stops syncing. Your AniList and MyAnimeList sign-ins are separate.</p>`;
    panel.querySelector(".x").onclick = closePanel;
    panel.querySelector("[data-sync]").onclick = async ev => {
      ev.target.disabled = true; paint("Syncing…");
      try { await mergeAll(); ready = true; paint(); } catch (e) { paint("Couldn't sync"); }
    };
    const pb = panel.querySelector("[data-push]");
    if (pb) pb.onclick = async () => {
      pb.disabled = true; pushMsg = "";
      try { if (pb.dataset.push === "on") await pushOn(); else await pushOff(); }
      catch (e) { pushMsg = pushErr(e); }
      if (panel.dataset.view === "me") showMe();
    };
    panel.querySelector("[data-out]").onclick = async () => {
      try { if (get(PUSH)) await pushOff(); } catch (e) {}
      try { await flush(); } catch (e) {}
      await fb.U.signOut(fb.auth); drop(UID + ":last"); closePanel();
    };
  }

  /* ---------- episode notifications ---------- */
  // Turned on per device from the account box. The device's Firebase Cloud Messaging token is saved to
  // users/{uid}/push/{id}; the schedule's notify workflow sends each new episode of the shows you follow to it.
  // iPhone only allows this in the Home Screen app (iOS 16.4 or later).
  const PUSH = "sync:push";  // this device's token (not synced: it belongs to this device)
  let pushMsg = "";
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const isStandalone = () => navigator.standalone === true || (window.matchMedia && matchMedia("(display-mode: standalone)").matches);
  const canPush = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const tokenId = t => { let a = 5381, b = 52711; for (let i = 0; i < t.length; i++) { const c = t.charCodeAt(i); a = (a * 33) ^ c; b = (b * 31) ^ c; } return "d" + (a >>> 0).toString(36) + (b >>> 0).toString(36); };
  function pushHtml() {
    if (!VAPID) return "";
    const on = !!get(PUSH) && canPush() && Notification.permission === "granted";
    let body;
    if (!canPush()) body = isIOS && !isStandalone()
      ? `<p style="margin:0;font-size:14px">On iPhone, notifications only work in the Home Screen app: tap <b>Share → Add to Home Screen</b>, open Blake's Sites from your Home Screen, sign in there, and turn them on.</p>`
      : `<p style="margin:0;font-size:14px">This browser can't show notifications from websites.</p>`;
    else if (Notification.permission === "denied") body = `<p style="margin:0;font-size:14px">Notifications are blocked for this site. Allow them in your ${isIOS ? "iPhone Settings → Notifications → Blake's Sites" : "browser's site settings"}, then come back here.</p>`;
    else body = `<p style="margin:0 0 4px;font-size:14px">${on ? "<b>On for this device.</b> " : ""}Get a notification when a new episode of a show you follow comes out on a US streaming service.</p>
      <button class="b ${on ? "" : "pri"}" type="button" data-push="${on ? "off" : "on"}">${on ? "Turn off notifications" : "Turn on notifications"}</button>`;
    return `<div style="border-top:1px solid var(--b-line);margin-top:14px;padding-top:12px"><h3 style="margin:0 0 6px;font-size:15px">Episode notifications</h3>${body}${pushMsg ? `<div class="err" role="alert">${esc(pushMsg)}</div>` : ""}</div>`;
  }
  async function messaging() {
    const M = await import(SDK + "firebase-messaging.js");
    if (M.isSupported && !(await M.isSupported())) throw Object.assign(new Error(), { code: "unsupported" });
    const reg = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
    await navigator.serviceWorker.ready;
    return { M, m: M.getMessaging(fb.app), reg };
  }
  async function pushOn() {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw Object.assign(new Error(), { code: perm === "denied" ? "denied" : "dismissed" });
    const { M, m, reg } = await messaging();
    const token = await M.getToken(m, { vapidKey: VAPID, serviceWorkerRegistration: reg });
    if (!token) throw new Error("no token");
    await savePush(token);
    try { await reg.showNotification("Notifications are on", { body: "You'll get one when a new episode of a show you follow is out.", icon: "/icons/icon-192.png", tag: "push-on" }); } catch (e) {}
  }
  async function savePush(token) {
    const F = fb.F, old = get(PUSH);
    await F.setDoc(F.doc(fb.db, "users", user.uid, "push", tokenId(token)), { token, at: Date.now(), device: (isIOS ? "iPhone/iPad" : navigator.platform || "browser") + (isStandalone() ? " (Home Screen app)" : "") });
    await F.setDoc(F.doc(fb.db, "users", user.uid), { push: true }, { merge: true });
    if (old && old !== token) { try { await F.deleteDoc(F.doc(fb.db, "users", user.uid, "push", tokenId(old))); } catch (e) {} }
    put(PUSH, token); put(PUSH + ":at", String(Date.now()));
  }
  async function pushOff() {
    const token = get(PUSH);
    try { const { M, m } = await messaging(); await M.deleteToken(m); } catch (e) {}
    if (token && user) { try { await fb.F.deleteDoc(fb.F.doc(fb.db, "users", user.uid, "push", tokenId(token))); } catch (e) {} }
    drop(PUSH); drop(PUSH + ":at");
  }
  // Tokens can change; once a day, re-check this device's token and update the account if it did.
  async function pushRefresh() {
    if (!VAPID || !get(PUSH) || !canPush() || Notification.permission !== "granted") return;
    if (Date.now() - Number(get(PUSH + ":at") || 0) < 24 * 3600e3) return;
    try { const { M, m, reg } = await messaging(); const t = await M.getToken(m, { vapidKey: VAPID, serviceWorkerRegistration: reg }); if (t) await savePush(t); } catch (e) {}
  }
  function pushErr(e) {
    const c = e && e.code || "";
    if (c === "denied") return "Notifications were blocked. Allow them in Settings, then try again.";
    if (c === "dismissed") return "Notifications weren't allowed. Tap Turn on notifications again and choose Allow.";
    if (c === "unsupported") return "This browser can't show notifications from websites.";
    if (/permission-blocked|permission-default/.test(c)) return "Notifications weren't allowed. Tap Turn on notifications again and choose Allow.";
    return "Couldn't turn on notifications. Check your connection and try again.";
  }

  // First sign-in in a browser that already has its own saved data that differs from the account's.
  function choose(n) {
    return new Promise(resolve => {
      ensureWrap();
      panel.dataset.view = "choose";
      panel.innerHTML = `<h2 id="bsa-h">Which data should win?</h2>
        <p>This browser and your account both have saved data for ${n} ${n === 1 ? "thing" : "things"} (like follows, binges or your list) that ${n === 1 ? "doesn't" : "don't"} match. Pick which to keep for ${n === 1 ? "it" : "those"}. Anything only one of them has is kept either way.</p>
        <button class="b pri" type="button" data-k="acct">Use my account's data</button>
        <button class="b" type="button" data-k="here">Use this browser's data</button>`;
      panel.querySelectorAll("[data-k]").forEach(b => b.onclick = () => { closePanel(); resolve(b.dataset.k === "here"); });
    });
  }

  window.BlakeAccount = { open: openPanel, get user() { return user; }, sync: () => user && mergeAll() };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount); else mount();
})();
