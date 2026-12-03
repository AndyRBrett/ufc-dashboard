// check:auth — an email account is never swapped for an anonymous one.
//
// On 2026-12-03 an iPhone's renewal came back "Refresh Token Not Found" and
// _ensureAuth answered every 4xx by minting an anonymous user over the email
// account: same nickname on screen, but no email, no rooms, no picks, and
// "Not signed in" beside the saved name. The login itself was still valid.
// Now an email session the server won't renew is SIGNED OUT (user_id and
// lost_email kept, no tokens), and the app asks that player to sign back in.
//
// Holds:
//   - a refused renewal of an email session mints nothing and keeps the uid
//   - a signed-out device stays signed out across boots, with no network call
//   - an anonymous session still gets a fresh anonymous user (nothing to keep)
//   - a network / 5xx failure changes nothing
//   - every caller shares one refresh (refresh tokens rotate: two spends race)
//   - a token another copy of the app already rotated is picked up, not lost
//   - a magic link that fails to verify goes back to the session it replaced
//   - in a browser: the menu says "Signed out · Tap to sign back in", Rooms
//     and the sign-in sheet say sign back in, with the email filled in
//
// Unit checks run the real auth section of index.html in a VM against a
// stubbed GoTrue; the last section boots the app headlessly.
import vm from "node:vm";
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { launchChromium, NO_PROD_DB_ARG } from "./lib/browser.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };

const A = html.indexOf("var USER_ID=null,_sbToken=null");
const B = html.indexOf("var _authReady=_ensureAuth()");
check("index.html has the auth section", A > 0 && B > A);
const AUTH = html.slice(A, B);
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setTimeout(r, 0)); };
const NOW = Math.floor(Date.now() / 1000);

// refresh: (token) => {status, json} | "reject"; user: GET /auth/v1/user reply
function makeCtx({ session, refresh, user, hash } = {}) {
  const store = new Map();
  if (session !== undefined) store.set("ufc_sb_session", JSON.stringify(session));
  const calls = [];
  const ctx = vm.createContext({
    console, JSON, Math, Date, Promise, Error, RegExp, Object, String, Number, decodeURIComponent,
    setTimeout: () => 0, clearTimeout() {},
    SUPABASE_URL: "https://sb.test", SUPABASE_ANON: "anon",
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    location: { hash: hash || "", pathname: "/", search: "" },
    history: { replaceState() {} },
    __lost: 0, _onSessionLost() { ctx.__lost++; },
    fetch: (url, init = {}) => {
      const path = url.replace("https://sb.test", "");
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ path, body });
      let r;
      if (path.startsWith("/auth/v1/token")) r = refresh ? refresh(body.refresh_token, calls) : { status: 400, json: { msg: "not found" } };
      else if (path === "/auth/v1/signup") r = { status: 200, json: { access_token: "anon-tok", refresh_token: "anon-rt", expires_in: 3600, user: { id: "u-anon" } } };
      else if (path === "/auth/v1/user") r = user || { status: 401, json: {} };
      else r = { status: 404, json: {} };
      if (r === "reject") return Promise.reject(new TypeError("network"));
      return Promise.resolve({ ok: r.status < 300, status: r.status, json: () => Promise.resolve(r.json), text: () => Promise.resolve(JSON.stringify(r.json)) });
    },
  });
  vm.runInContext(AUTH, ctx, { filename: "index.html#auth" });
  ctx.__store = store; ctx.__calls = calls;
  ctx.saved = () => JSON.parse(store.get("ufc_sb_session") || "null");
  return ctx;
}
const EMAIL = { access_token: "old", refresh_token: "rt-1", expires_at: NOW - 10, user_id: "u-andy", email: "andy@example.com" };
const signups = (ctx) => ctx.__calls.filter((c) => c.path === "/auth/v1/signup").length;
const refreshes = (ctx) => ctx.__calls.filter((c) => c.path.startsWith("/auth/v1/token"));

// 1. The incident: expired email session, renewal refused.
{
  const ctx = makeCtx({ session: EMAIL });
  const uid = await ctx._ensureAuth();
  const s = ctx.saved();
  check("a refused renewal of an email session mints no anonymous user", signups(ctx) === 0);
  check("...keeps the player's uid", uid === "u-andy" && vm.runInContext("USER_ID", ctx) === "u-andy");
  check("...is saved signed out: lost_email kept, no tokens", s.user_id === "u-andy" && s.lost_email === "andy@example.com" && !s.access_token && !s.refresh_token && !s.email);
  check("...reads as signed out (_sessEmail would be null) with the email to sign back in", vm.runInContext("_lostEmail()", ctx) === "andy@example.com" && vm.runInContext("_sbToken", ctx) === null);
  check("...and tells the UI straight away", ctx.__lost === 1);
}
// 2. Next boot: still signed out, no network at all.
{
  const ctx = makeCtx({ session: { user_id: "u-andy", lost_email: "andy@example.com", lost_at: NOW - 60 } });
  const uid = await ctx._ensureAuth();
  check("a signed-out device boots as the same player without calling GoTrue", uid === "u-andy" && ctx.__calls.length === 0);
}
// 3. Expired email session with its refresh token already gone.
{
  const ctx = makeCtx({ session: Object.assign({}, EMAIL, { refresh_token: null }) });
  await ctx._ensureAuth();
  check("an email session with no refresh token left is signed out, not replaced", signups(ctx) === 0 && ctx.saved().lost_email === "andy@example.com");
}
// 4. Anonymous sessions keep the old behaviour: nothing to sign back in to.
{
  const ctx = makeCtx({ session: Object.assign({}, EMAIL, { email: null }) });
  const uid = await ctx._ensureAuth();
  check("an anonymous session whose renewal is refused gets a fresh anonymous user", signups(ctx) === 1 && uid === "u-anon" && !ctx.saved().lost_email);
}
// 5. Transient failures change nothing.
for (const [label, refresh] of [["a network error", () => "reject"], ["a 500", () => ({ status: 500, json: {} })]]) {
  const ctx = makeCtx({ session: EMAIL, refresh });
  const uid = await ctx._ensureAuth();
  const s = ctx.saved();
  check(`${label} on renewal keeps the session as it was`, uid === "u-andy" && signups(ctx) === 0 && s.refresh_token === "rt-1" && s.email === "andy@example.com" && ctx.__lost === 0);
}
// 6. One refresh for every caller.
{
  const ctx = makeCtx({ session: EMAIL, refresh: () => ({ status: 200, json: { access_token: "new", refresh_token: "rt-2", expires_in: 3600, user: { id: "u-andy", email: "andy@example.com" } } }) });
  const a = ctx._ensureFreshToken(), b = ctx._ensureFreshToken(), c = ctx._refreshSession();
  await Promise.all([a, b, c]);
  check("concurrent callers spend the refresh token once", refreshes(ctx).length === 1);
  check("...and the renewed session keeps its email", ctx.saved().refresh_token === "rt-2" && ctx.saved().email === "andy@example.com");
  const room = html.slice(html.indexOf("function _roomRpc"), html.indexOf("function _roomRpc") + 600);
  const acct = html.slice(html.indexOf("function _accountToken"), html.indexOf("function _accountToken") + 300);
  const timer = AUTH.slice(AUTH.indexOf("function _scheduleRefresh"), AUTH.indexOf("function _scheduleRefresh") + 400);
  check("the room retry, the account-token upgrade and the timer all renew through _refreshSession", /_refreshSession\(\)/.test(room) && /_refreshSession\(\)/.test(acct) && /_refreshSession\(\)/.test(timer));
  check("nothing else in the page spends a refresh token", (html.match(/_refreshToken\(/g) || []).length === 2);
}
// 7. Another copy of the app rotated the token first.
{
  const ctx = makeCtx({ session: EMAIL, refresh: (rt) => {
    if (rt === "rt-1") {   // meanwhile the other copy saved its renewal
      ctx.__store.set("ufc_sb_session", JSON.stringify(Object.assign({}, EMAIL, { refresh_token: "rt-9", access_token: "tok-9", expires_at: NOW - 5 })));
      return { status: 400, json: { msg: "Invalid Refresh Token: Already Used" } };
    }
    return { status: 200, json: { access_token: "tok-10", refresh_token: "rt-10", expires_in: 3600, user: { id: "u-andy", email: "andy@example.com" } } };
  } });
  const ok = await ctx._refreshSession();
  check("a token another copy already rotated is retried with the saved one, not signed out", ok === true && refreshes(ctx).map((c) => c.body.refresh_token).join() === "rt-1,rt-9" && ctx.saved().refresh_token === "rt-10" && ctx.__lost === 0);
}
// 7b. Another account was signed into while the old renewal was in flight.
for (const [label, reply] of [["a refusal", { status: 400, json: { msg: "not found" } }], ["a late success", { status: 200, json: { access_token: "a-new", refresh_token: "a-rt", expires_in: 3600, user: { id: "u-andy", email: "andy@example.com" } } }]]) {
  const B = { access_token: "b-tok", refresh_token: "b-rt", expires_at: NOW + 3000, user_id: "u-bea", email: "bea@example.com" };
  const ctx = makeCtx({ session: EMAIL, refresh: () => { ctx.__store.set("ufc_sb_session", JSON.stringify(B)); return reply; } });
  const ok = await ctx._refreshSession();
  const s = ctx.saved();
  check(`${label} for the old account leaves a newer sign-in untouched`, ok === true && s.user_id === "u-bea" && s.email === "bea@example.com" && s.refresh_token === "b-rt" && !s.lost_email && vm.runInContext("USER_ID", ctx) === "u-bea" && ctx.__lost === 0);
}
// 8. A magic link that won't verify.
{
  const prev = Object.assign({}, EMAIL, { expires_at: NOW + 3000 });
  const ctx = makeCtx({ session: prev, hash: "#access_token=bad&refresh_token=bad&expires_in=3600" });
  // the landing code ran inside AUTH and replaced the session with the link's
  const uid = await ctx._ensureAuth();
  check("a magic link that fails goes back to the session it replaced", uid === "u-andy" && signups(ctx) === 0 && ctx.saved().email === "andy@example.com");
}

// --- in a browser ---------------------------------------------------------------
{
  const { chromium } = await import("playwright");
  const TYPES = { ".html": "text/html", ".js": "text/javascript", ".json": "application/json", ".css": "text/css", ".png": "image/png", ".woff2": "font/woff2", ".svg": "image/svg+xml" };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(req.url.split("?")[0]); if (p === "/") p = "/index.html";
    const file = join(ROOT, p);
    if (!file.startsWith(ROOT) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" }); res.end(readFileSync(file));
  });
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await launchChromium(chromium);
  try {
    // No test browser reaches the real project: an unstubbed request fails
    // like an offline phone instead of signing up a throwaway user in
    // production (61,659 of them piled up before this, 2026-07 to 2026-12).
    {
      const page = await browser.newPage();
      await page.goto(base + "/manifest.json").catch(() => {});
      const r = await page.evaluate(() => fetch("https://gkccophrdqtqcowmblre.supabase.co/auth/v1/health").then((x) => "reached " + x.status, (e) => "blocked: " + e.message));
      check("browser: a test browser can't reach the real Supabase project", /^blocked/.test(r) || (console.error("    " + r), false));
      await page.route(/supabase\.co/, (route) => route.fulfill({ status: 200, contentType: "application/json", body: '{"ok":true}' }));
      const stubbed = await page.evaluate(() => fetch("https://gkccophrdqtqcowmblre.supabase.co/x").then((x) => x.json()).then((j) => j.ok, () => false));
      check("...while a test's own stub still answers", stubbed === true);
      // The line above can pass on a network that's offline anyway: hold the
      // launcher itself to the rule too.
      let seen = null;
      await launchChromium({ launch: (o) => { seen = o; return Promise.resolve(null); } }, { args: ["--x"] });
      check("every test browser launches with *.supabase.co unresolvable", /MAP \*\.supabase\.co ~NOTFOUND/.test(NO_PROD_DB_ARG) && seen && seen.args.includes(NO_PROD_DB_ARG) && seen.args.includes("--x"));
      await page.close();
    }
    const page = await browser.newPage(), calls = [], errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript((now) => {
      try {
        if (sessionStorage.getItem("seeded")) return;
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem("ufc_sb_session", JSON.stringify({ access_token: "old", refresh_token: "rt-1", expires_at: now - 10, user_id: "u-andy", email: "andy@example.com" }));
        localStorage.setItem("ufc_name", "🥊 AB"); localStorage.setItem("ufc_whatsnew_seen", "9999");
      } catch (e) {}
    }, NOW);
    await page.route(/supabase\.co/, (route) => {
      const req = route.request(), u = req.url();
      calls.push(u);
      if (/\/auth\/v1\/token/.test(u)) return route.fulfill({ status: 400, contentType: "application/json", body: '{"error_code":"refresh_token_not_found"}' });
      if (/\/auth\/v1\/signup/.test(u)) return route.fulfill({ status: 200, contentType: "application/json", body: '{"access_token":"a","refresh_token":"b","expires_in":3600,"user":{"id":"u-anon"}}' });
      route.fulfill({ status: 200, contentType: "application/json", body: "[]" });
    });
    await page.goto(base + "/index.html", { waitUntil: "load", timeout: 20000 });
    await page.waitForFunction(() => { try { return !!JSON.parse(localStorage.getItem("ufc_sb_session")).lost_email; } catch (e) { return false; } }, null, { timeout: 8000 }).catch(() => {});
    const st = await page.evaluate(() => ({ s: JSON.parse(localStorage.getItem("ufc_sb_session")), uid: window.USER_ID }));
    check("browser: the refused renewal leaves the device signed out as the same player", st.uid === "u-andy" && st.s.lost_email === "andy@example.com" && !calls.some((u) => /signup/.test(u)));
    const ui = await page.evaluate(() => {
      window._syncAcctBtn();
      const out = { sub: document.getElementById("drawerSub").textContent, name: document.getElementById("drawerName").textContent, btn: document.getElementById("acctBtnLbl").textContent };
      window.openRoomSheet();
      out.room = document.getElementById("roomNoAcctMsg").textContent; out.roomBtn = document.getElementById("roomNoAcctBtn").textContent;
      window.closeRoomSheet(); window.openAcct();
      out.title = document.getElementById("acctTitle").textContent; out.email = document.getElementById("acctEmail").value; out.desc = document.getElementById("acctDesc").textContent;
      return out;
    });
    check("browser: the menu card says signed out beside the saved name, not 'Not signed in'", ui.name === "AB" && /Signed out · Tap to sign back in/.test(ui.sub) && ui.btn === "Sign back in");
    check("browser: Rooms says the sign-in expired and offers Sign back in", /expired/.test(ui.room) && ui.roomBtn === "Sign back in");
    check("browser: the sign-in sheet is 'Sign Back In' with the email filled in", ui.title === "Sign Back In" && ui.email === "andy@example.com" && /andy@example\.com/.test(ui.desc));
    await page.reload({ waitUntil: "load" });
    await page.waitForTimeout(800);
    check("browser: a reload stays signed out as the same player, minting nothing", await page.evaluate(() => window.USER_ID === "u-andy") && !calls.some((u) => /signup/.test(u)));
    check("browser: no page errors", errors.length === 0 || (console.error("    " + errors.join("\n    ")), false));
  } finally { await browser.close(); server.close(); }
}

if (failures) { console.error(`\ncheck:auth: ${failures} failing`); process.exit(1); }
console.log("\ncheck:auth: all passing");
