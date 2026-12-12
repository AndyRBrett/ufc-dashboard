// Headless boot smoke test — the safety net for "the app still runs".
//
// check-web.mjs catches syntax-level breaks; this catches the ones that
// compile fine but throw on load (a renamed function, an undefined global, a
// bad data shape) — the kind that white-pages the app for everyone mid-card.
// It serves the real files over HTTP, opens index.html in headless Chromium,
// and asserts the app actually boots and its core surfaces work.
//
// Playwright resolution: uses the locally-installed `playwright` package (CI
// installs it via npm ci). Launches the system Chromium at PLAYWRIGHT_BROWSERS_PATH
// when present, else Playwright's own download.
import http from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { createRequire } from "node:module";
import { launchChromium } from "./lib/browser.mjs";
import vm from "node:vm";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

let chromium;
try { ({ chromium } = require("playwright")); }
catch {
  try { ({ chromium } = require("playwright-core")); }
  catch { console.error("Playwright not installed. Run `npm install` (or `npx playwright install chromium` in CI)."); process.exit(2); }
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
  ".json": "application/json", ".woff2": "font/woff2", ".png": "image/png",
  ".mp3": "audio/mpeg", ".webmanifest": "application/manifest+json" };

// Static server rooted at the repo so relative asset requests resolve like production.
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(req.url.split("?")[0]);
  if (p === "/") p = "/index.html";
  const file = join(ROOT, p);
  if (!file.startsWith(ROOT) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream" });
  res.end(readFileSync(file));
});

// Errors that are environment noise, not app bugs (no real backend in the test).
const BENIGN = /supabase|gkccophrdqtqcowmblre|wikipedia|wikimedia|Failed to load resource|net::|ERR_|the server responded with a status|401|403|Load failed|NetworkError|fetch/i;

// --card-day: the same run with the page's clock pinned mid-card, 90 minutes
// after the first bell of the next unfinished card in data.js. A check that
// quietly assumes "no card is live" passes all week and fails the moment a card
// starts, and since verify gates every Pages deploy, that froze the live site
// (results, pick reveals, fixes) for an hour of Allen vs. Duncan (2026-10-10).
// This pass makes that failure show up in the week before, not during, a card.
const CARD_DAY = process.argv.includes("--card-day");
const etOffsetH = (date) => {
  // Hours ET is behind UTC on the card's own date (4 in EDT, 5 in EST).
  const noon = new Date(date + "T12:00:00Z");
  const et = new Date(noon.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const utc = new Date(noon.toLocaleString("en-US", { timeZone: "UTC" }));
  return Math.round((utc - et) / 3600e3);
};
function cardDayInstant() {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(readFileSync(join(ROOT, "data.js"), "utf8").replace(/^(const|let) /mg, "var "), ctx);
  const evs = (ctx.EVENTS || []).filter((e) => e && e.date && Array.isArray(e.fights) && e.fights.some((f) => !f.winner && f.state !== "post"))
    .sort((a, b) => a.date.localeCompare(b.date));
  for (const e of evs) {
    const t = [e.earlyPrelimTime, e.prelimTime, e.time].find((x) => /^\d{1,2}:\d{2}$/.test(x || ""));
    if (!t) continue;
    const [h, m] = t.split(":").map(Number), [y, mo, d] = e.date.split("-").map(Number);
    return { name: e.name, at: Date.UTC(y, mo - 1, d, h + etOffsetH(e.date), m) + 90 * 60e3 };
  }
  return null;
}

async function main() {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = await launchChromium(chromium);
  const page = await browser.newPage();
  if (CARD_DAY) {
    const cd = cardDayInstant();
    if (!cd) { console.log("smoke --card-day: no unfinished card with a clock in data.js; skipped."); await browser.close(); server.close(); return; }
    console.log(`smoke --card-day: clock pinned to ${new Date(cd.at).toISOString()} (90 min into ${cd.name})`);
    await page.clock.setFixedTime(cd.at);
  }
  const fatal = [];
  page.on("pageerror", (e) => fatal.push("Uncaught: " + e.message));
  page.on("console", (msg) => { if (msg.type() === "error" && !BENIGN.test(msg.text())) fatal.push("Console: " + msg.text()); });

  const checks = [];
  const assert = (name, cond) => { checks.push({ name, cond: !!cond }); };

  // What's New sits above the tab bar (as it must: see below), so a tab tap
  // would land on the popup. Mark it seen, as the other browser checks do.
  await page.addInitScript(() => { try { localStorage.setItem("ufc_whatsnew_seen", "9999"); } catch {} });
  try {
    await page.goto(base + "/index.html", { waitUntil: "load", timeout: 20000 });
    await page.waitForTimeout(700); // let deferred init settle

    const state = await page.evaluate(() => ({
      title: document.title,
      eventsOk: typeof window.EVENTS !== "undefined" && Array.isArray(window.EVENTS) && window.EVENTS.length > 0,
      bodyText: (document.body?.innerText || "").trim().length,
      // League, in the tab bar, is how Ranks opens.
      lbBtn: !!document.querySelector("#tabBar #tabLeague[onclick*=goTab]"),
      hasCards: document.querySelectorAll("[class*=ev],[class*=card],[class*=fight]").length,
    }));

    assert("app title renders", state.title && state.title.length > 0);
    assert("EVENTS data present", state.eventsOk);
    assert("page has visible content", state.bodyText > 200);
    assert("core UI rendered (cards)", state.hasCards > 0);
    assert("leaderboard (League) tab present", state.lbBtn);

    // Exercise a core interaction: opening the leaderboard must not throw and must open the panel.
    if (state.lbBtn) {
      await page.click("#tabLeague");
      await page.waitForTimeout(400);
      const lbOpen = await page.evaluate(() => {
        const p = document.getElementById("lbPanel");
        return !!(p && (p.classList.contains("open") || getComputedStyle(p).display !== "none")) &&
          document.getElementById("tabLeague").classList.contains("active");
      });
      assert("tapping League opens the leaderboard panel and marks the tab", lbOpen);
      // The tab bar stays on top of Ranks, so Cards brings the home screen back.
      await page.click("#tabCards");
      await page.waitForTimeout(300);
      const lbClosed = await page.evaluate(() => !document.getElementById("lbPanel").classList.contains("open") &&
        document.getElementById("tabCards").classList.contains("active"));
      assert("tapping Cards closes Ranks and marks the Cards tab", lbClosed);
    }
    // Year Wrapped's share card: a real canvas draw in a real browser, with
    // long names that have to be shrunk/ellipsised to fit.
    const card = await page.evaluate(() => {
      if (typeof window.drawWrappedCard !== "function") return null;
      const w = { year: "2026", name: "🐺 Somebody With A Really Very Long Nickname Indeed", rank: 2, of: 5, pts: 132.5,
        correct: 90, picks: 140, accuracy: 64, cards: 14, bestStreak: 9,
        bestCard: { pts: 14.5, evName: "UFC Fight Night: Nurmagomedov vs. Song", date: "2026-08-29" },
        upset: { pick: "Nina Nikolija Milosevic", line: 455 }, ride: { name: "Alonzo Menifield", n: 3, w: 2 },
        twin: { name: "🦅 Tristin", pct: 71 }, title: { reigns: 2, defenses: 3, holding: true },
        archetype: { em: "🐺", name: "Underdog Hunter" } };
      const cv = window.drawWrappedCard(document.createElement("canvas"), w);
      const px = cv.getContext("2d").getImageData(540, 1300, 1, 1).data;
      return { w: cv.width, h: cv.height, png: cv.toDataURL("image/png").length, painted: px[3] === 255 };
    });
    assert("Wrapped share card draws a 1080×1920 image", card && card.w === 1080 && card.h === 1920 && card.painted && card.png > 20000);
    // The tab bar (index.html's .tabbar) is fixed to the bottom of the screen,
    // so every bottom sheet must sit above it: at phone size, What's New's
    // "Got it" has to be the thing a tap at its centre lands on.
    await page.setViewportSize({ width: 390, height: 844 });
    const wnTap = await page.evaluate(async () => {
      window.renderWhatsNew(window.WHATS_NEW.slice(-1));
      await new Promise((r) => setTimeout(r, 500));   // past its slide-up
      const b = document.getElementById("wn-gotit-btn").getBoundingClientRect();
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      window.closeWhatsNew();
      return !!hit && hit.id === "wn-gotit-btn";
    });
    assert("What's New's Got it is tappable above the tab bar on a phone", wnTap);
    // With any tab's view open, every tab button is still what a tap at its
    // centre lands on. The Picks and FightBot backdrops once covered the whole
    // bar, so taps closed the sheet at best and the bar read as frozen.
    const covered = await page.evaluate(async () => {
      const bad = [];
      for (const open of ["picks", "live", "league", "bot"]) {
        window.goTab(open);
        await new Promise((r) => setTimeout(r, 400));
        document.querySelectorAll("#tabBar .tab-btn").forEach((b) => {
          const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          if (!hit || hit.closest(".tab-btn") !== b) bad.push(open + "→" + b.dataset.tab + " (" + (hit ? hit.id || hit.className : "none") + ")");
        });
        window.goTab("cards");
        await new Promise((r) => setTimeout(r, 300));
      }
      return bad;
    });
    assert("every tab stays tappable with any tab's view open" + (covered.length ? " (covered: " + covered.slice(0, 4).join(", ") + ")" : ""), covered.length === 0);
    // Paying a stake: a spin from "Pay up" marks that challenge paid (on this
    // device at once, and through mark_challenge_paid for both players); a
    // plain Wheel spin pays nothing. It used to record nothing at all.
    const payup = await page.evaluate(async () => {
      const calls = [], realFetch = window.fetch;
      window.fetch = (u, o) => { if (/rpc\/mark_challenge_paid/.test(String(u))) { calls.push(JSON.parse(o.body)); return Promise.resolve(new Response("true")); } return realFetch(u, o); };
      const spinOnce = async (payFor) => {
        window.openWheelSheet(); if (payFor) window._wheelPayFor = payFor;
        window.spinWheel(); await new Promise((r) => setTimeout(r, 4200));
        window.closeWheelSheet();
      };
      try {
        localStorage.removeItem("ufc_chal_paid");
        await spinOnce(null);
        const plain = Object.keys(window._chalPaidLocal()).length === 0 && calls.length === 0;
        // Closed mid-spin, then Pay up on another bet: the old spin pays nothing.
        window.openWheelSheet(); window._wheelPayFor = "chal-old"; window.spinWheel();
        await new Promise((r) => setTimeout(r, 500));
        window.closeWheelSheet(); window.openWheelSheet(); window._wheelPayFor = "chal-new";
        await new Promise((r) => setTimeout(r, 3800));
        const stray = Object.keys(window._chalPaidLocal()).length === 0 && calls.length === 0;
        window.closeWheelSheet();
        await spinOnce("chal-xyz");
        const local = window._chalPaid({ id: "chal-xyz" });
        return { plain, stray, local: !!(local && local.spin), rpc: calls.length === 1 && calls[0].p_id === "chal-xyz" && !!calls[0].p_spin,
          server: (window._chalPaid({ id: "other", paid_at: "2026-10-24T17:00:00Z", paid_spin: "🍺 Beer" }) || {}).spin === "🍺 Beer",
          none: window._chalPaid({ id: "nope" }) === null };
      } finally { window.fetch = realFetch; localStorage.removeItem("ufc_chal_paid"); }
    });
    assert("a spin from Pay up marks its challenge paid (here and via mark_challenge_paid); a plain spin, or one closed mid-spin, pays nothing",
      payup.plain && payup.stray && payup.local && payup.rpc && payup.server && payup.none);
    // Rooms that show picks before they lock (0024): the owner gets the switch,
    // a member sees which way it's set, and the merge adds only missing rows.
    const showPicks = await page.evaluate(() => {
      const keep = { rooms: window._rooms, for: window._roomsFor };
      const mk = (owner, on) => ({ id: "r-" + owner, name: "Club", code: "ABCDEFGH12", owner_id: owner, show_picks: on, members: [window.USER_ID, "other"] });
      try {
        window._roomsFor = window.USER_ID;
        window._rooms = [mk(window.USER_ID, false), mk("someone-else", true)];
        const box = document.getElementById("roomList"), was = box.style.display;
        window.renderRoomSheet();
        const txt = box.textContent;
        const merged = window._mergePickRows(
          [{ user_id: "a", event_date: "d", f1: "Ann One", f2: "Bea Two", pick: "Ann One" }],
          [{ user_id: "a", event_date: "d", f1: "Bea Two", f2: "Ann One", pick: "Bea Two" }, { user_id: "b", event_date: "d", f1: "Ann One", f2: "Bea Two", pick: "Ann One" }]);
        box.innerHTML = ""; box.style.display = was;
        return { owner: /👀 Show picks before lock/.test(txt), oneSwitch: (txt.match(/picks before lock|picks until lock/g) || []).length === 1,
          member: /Members' picks show here before they lock/.test(txt) && /Picks stay hidden until each fight locks/.test(txt),
          merge: merged.length === 2 && merged[0].pick === "Ann One" && merged[1].user_id === "b",
          sig: window._roomSig(mk("x", true)) !== window._roomSig(mk("x", false)) };
      } finally { window._rooms = keep.rooms; window._roomsFor = keep.for; }
    });
    assert("a room's owner (only) gets the show-picks switch, members see its state, early rows only fill gaps, and a flip re-renders the board",
      showPicks.owner && showPicks.oneSwitch && showPicks.member && showPicks.merge && showPicks.sig);
    // A tapped roast lifts Ranks over the tab bar (.tap-front); a closed sheet
    // slid below it (the wheel) must not show in the bar's place.
    const peek = await page.evaluate(async () => {
      window.goTab("league");
      await new Promise((r) => setTimeout(r, 400));
      const p = document.getElementById("lbPanel"), t = document.getElementById("trashSheet");
      p.classList.add("tap-front"); t.classList.add("open");
      await new Promise((r) => setTimeout(r, 450));
      const hidden = ["wheelSheet", "chalSheet"].every((id) => getComputedStyle(document.getElementById(id)).visibility === "hidden");
      t.classList.remove("open"); p.classList.remove("tap-front"); window.goTab("cards");
      await new Promise((r) => setTimeout(r, 300));
      return hidden;
    });
    assert("closed Ranks sheets (wheel, challenges) are hidden, not peeking under an open roast", peek);
    // "On the line" with a method picked: your fighter's win splits into "by
    // <method>" (+0.5 for everyone who called it) and "other way" (+1 only).
    const stakes = await page.evaluate(() => {
      const keep = { ev: window.fnEv, lb: window._lbSorted, by: window._fnPicksByFight };
      const f = { lbl: "Prelim", f1: { n: "Ann One" }, f2: { n: "Bea Two" }, odds: { f1: -125, f2: 104 }, winner: "", state: "pre" };
      window.fnEv = { date: "2099-01-02", name: "Test", fights: [f] };
      const k = window.pk(window.fnEv, f), kp = window.preds[k], km = window.preds_method[k];
      window.preds[k] = "Ann One"; window.preds_method[k] = "Dec";
      const u = (id, nick, me, methods) => ({ user_id: id, nickname: nick, isMe: me, correct: 5, methods, fotn: 0, dogPts: 0, lockPts: 0, picks: [] });
      window._lbSorted = [u("x", "👑 Xa", false, 1), u("me", "🥋 Me", true, 0)];
      window._fnPicksByFight = { [k]: { f1: [{ user_id: "me", method: "Dec" }, { user_id: "x", method: "KO/TKO" }], f2: [] } };
      window.fnRenderStakes(f);
      const rows = [...document.querySelectorAll("#fnl-stakes .fnl-stake-row")].map((r) => [...r.children].map((c) => c.textContent.trim()).join("|"));
      window.fnEv = keep.ev; window._lbSorted = keep.lb; window._fnPicksByFight = keep.by;
      if (kp === undefined) delete window.preds[k]; else window.preds[k] = kp;
      if (km === undefined) delete window.preds_method[k]; else window.preds_method[k] = km;
      return rows;
    });
    assert("On the line splits your fighter's win by your method (+1.5, 1st) and other way (+1, 2nd)" + (stakes.length ? " (" + stakes.join(" / ") + ")" : ""),
      stakes.length === 3 && /by Dec\|\+1\.5\|1st/.test(stakes[0]) && /other way\|\+1\|2nd/.test(stakes[1]) && /wins\|—\|2nd/.test(stakes[2]));
    // TV button with synthetic rows: both actual corner outcomes, no leak before
    // the existing reveal gate, room-only math, and no stale panel after the result.
    const leadWatch = await page.evaluate(() => {
      const w = window, f = { lbl: "Main Event", f1: { n: "Ann One" }, f2: { n: "Bea Two" }, odds: { f1: -125, f2: 104 }, winner: "", state: "pre" };
      const ev = { date: "2099-01-02", name: "Test card", fights: [f] };
      const keep = { room: w._curRoom, reveal: w._picksRevealed, rows: w._lbRows, ev: w.fnEv, fights: w.fnFights, idx: w.fnIdx };
      const panel = document.getElementById("fnl-lead"), button = document.getElementById("fnl-tvbtn"), mode = document.getElementById("fnMode");
      // Test the TV control without leaving the browser fullscreen for later viewport checks.
      const full = mode.requestFullscreen; mode.requestFullscreen = () => Promise.resolve();
      const row = (id, nickname, pick, confidence, method = "") => ({ user_id: id, nickname, event_date: ev.date, f1: f.f1.n, f2: f.f2.n, pick, confidence, method });
      const a = row("a", "<b>Red Guest</b>", "Ann One", 1);
      const b = row("b", "Gold Guest", "Bea Two", 0);
      const c = row("c", "Third Guest", "Ann One", 1, "Dec");
      const outsider = row("x", "Outside Guest", "Ann One", 1);
      const otherDate = { ...c, event_date: "2099-01-01" };
      let revealed = false;
      try {
        w.fnEv = ev; w.fnFights = [f]; w.fnIdx = 0;
        w._curRoom = () => ({ id: "test", members: ["a", "b", "c"] });
        w._picksRevealed = () => revealed;
        w._lbRows = [a, b, outsider, otherDate];
        button.click();
        const before = panel.hidden && !panel.textContent;
        revealed = true; w.fnRenderRoomLead(f);
        const cells = [...panel.querySelectorAll(".fnl-lead-name")].map(n => n.textContent);
        const after = !panel.hidden && cells.join("|") === "<b>Red Guest</b> leads|Gold Guest leads" &&
          !panel.querySelector("b") && !panel.textContent.includes("Outside Guest");
        w._lbRows = [a, b, { ...c, method: "" }]; w.fnRenderRoomLead(f);
        const tied = panel.querySelector(".fnl-lead-name").textContent.endsWith(" tied");
        w._lbRows = [a, b, c]; w.fnRenderRoomLead(f);
        const method = panel.querySelector(".fnl-lead-name").textContent === "Method could change the lead";
        f.winner = "Ann One"; f.state = "post"; w.fnRenderRoomLead(f);
        const resolved = panel.hidden && !panel.textContent;
        f.winner = ""; f.state = "pre"; w.fnRenderRoomLead(f);
        button.click();
        const off = panel.hidden && !panel.textContent;
        return { before, after, tied, method, resolved, off };
      } finally {
        w.tvToggle(false); mode.requestFullscreen = full; w._curRoom = keep.room; w._picksRevealed = keep.reveal;
        w._lbRows = keep.rows; w.fnEv = keep.ev; w.fnFights = keep.fights; w.fnIdx = keep.idx;
      }
    });
    assert("TV Room Lead Watch honors reveal, room scope, ties, methods, and removal after results or exit (" + JSON.stringify(leadWatch) + ")",
      Object.values(leadWatch).every(Boolean));
    // The header title sits between the avatar and the search button: in every
    // theme, at a 375px phone, it must fit between them. Silver's script title
    // must stay mixed case (the shared .logo-text is uppercase for Bebas/Barlow).
    await page.setViewportSize({ width: 375, height: 812 });
    const titles = await page.evaluate(async () => {
      const out = [];
      for (const t of ["octagon", "neon", "usa", "noche", "silver", "seasonal"]) {
        window.setTheme(t);
        await new Promise((r) => setTimeout(r, 150));
        const kids = [...document.querySelector(".logo").children]
          .filter((e) => !e.classList.contains("noche-papel") && getComputedStyle(e).display !== "none")
          .map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0);
        const av = document.getElementById("hdrAvatar").getBoundingClientRect().right;
        const sq = document.getElementById("hdrSearchBtn").getBoundingClientRect().left;
        const fits = Math.min(...kids.map((k) => k.left)) >= av && Math.max(...kids.map((k) => k.right)) <= sq;
        const tf = getComputedStyle(document.querySelector(".logo-text")).textTransform;
        out.push({ t, fits, tf });
      }
      window.setTheme("octagon");
      return out;
    });
    const misfit = titles.filter((x) => !x.fits).map((x) => x.t).join(", ");
    assert("every theme's header title fits between the avatar and search at 375px" + (misfit ? " (not: " + misfit + ")" : ""),
      titles.length === 6 && !misfit);
    assert("Silver's script title isn't forced to capitals", titles.some((x) => x.t === "silver" && x.tf === "none"));
    // The wheel's ✕, Edit and Done take a finger, not just their centre pixel:
    // the canvas wrap once covered all but a 14px sliver of ✕, so it wouldn't
    // close on a phone (2026-10-10). Every point of a 40px square must hit it.
    const wheelHits = await page.evaluate(async () => {
      document.getElementById("tabLeague").click();
      await new Promise((r) => setTimeout(r, 400));
      window.openWheelSheet();
      const sheet = document.getElementById("wheelSheet");
      sheet.style.transition = "none";
      const probe = (el) => {
        const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        for (let dx = -19; dx <= 19; dx += 19) for (let dy = -19; dy <= 19; dy += 19) {
          const hit = document.elementFromPoint(cx + dx, cy + dy);
          if (!hit || !(hit === el || el.contains(hit))) return false;
        }
        return true;
      };
      const close = sheet.querySelector(".lb-wheel-close");
      const out = { close: probe(close), edit: probe(document.getElementById("wheelEditBtn")) };
      window.showWheelView("manage");
      out.done = probe(document.getElementById("wheelBackBtn"));
      window.showWheelView("spin");
      close.click();
      out.closed = !sheet.classList.contains("open");
      sheet.style.transition = "";
      document.getElementById("tabCards").click();
      return out;
    });
    if (!(wheelHits.close && wheelHits.edit && wheelHits.done && wheelHits.closed)) console.log("  wheel hits:", JSON.stringify(wheelHits));
    assert("the wheel's ✕, Edit and Done are 40px+ targets nothing covers, and ✕ closes it",
      wheelHits.close && wheelHits.edit && wheelHits.done && wheelHits.closed);
    // FN Mode: once a bout is picked, its method and 🔒 lock are set right there,
    // through the same setters as the card row.
    const fnx = await page.evaluate(() => {
      const w = window, ev = w.EVENTS.find((e) => e.fights.some((f) => !f.winner && !w.fightLocked(e, f)));
      if (!ev) return { skipped: true };
      // Pick mode, never the live screen: on a card day the first card with an
      // open bout is in progress and openFN would show it live (no #fn-extras),
      // which failed every Pages deploy through Allen vs. Duncan (2026-10-10).
      const realLive = w.fnIsLive; w.fnIsLive = () => false;
      try { w.openFN(ev); } finally { w.fnIsLive = realLive; }
      const f = w.fnFights.find((x) => !x.winner && !w.fightLocked(ev, x));
      w.fnIdx = w.fnFights.indexOf(f);
      const k = w.pk(ev, f), had = w.preds[k];
      w.updateFN();
      const before = document.querySelectorAll("#fn-extras button").length;
      w.preds[k] = f.f1.n; w.updateFN();
      const btns = [...document.querySelectorAll("#fn-extras button")].map((b) => b.textContent);
      // A lock the server clamps (two already used on another phone) must
      // leave FN Mode too, not keep showing as locked.
      let clamped = true;
      if (w.locksOn(ev.date)) {
        const hadC = w.preds_conf[k];
        w.preds_conf[k] = 1; w.updateFN();
        const lockedShown = /Locked/.test(document.querySelector("#fn-extras .fn-ex-lock").textContent);
        w._lockClampCheck(k, [{ confidence: 0 }]);
        clamped = lockedShown && /Lock it/.test(document.querySelector("#fn-extras .fn-ex-lock").textContent);
        if (hadC === undefined) delete w.preds_conf[k]; else w.preds_conf[k] = hadC;
        w.saveConf();
      }
      if (had === undefined) delete w.preds[k]; else w.preds[k] = had;
      w.closeFN();
      return { before, btns, locks: w.locksOn(ev.date), clamped };
    });
    assert("FN Mode shows method (and lock) choices only once a bout is picked", fnx.skipped ||
      (fnx.before === 0 && ["KO/TKO", "Sub", "Dec"].every((m) => fnx.btns.includes(m)) &&
        (!fnx.locks || fnx.btns.some((b) => /Lock/.test(b)))));
    assert("a lock the server clamps is dropped from an open FN Mode too", fnx.skipped || fnx.clamped);
    // FN Mode's ✕ closes it from the live view and from a scrolled pick view.
    // It was absolutely positioned with no z-index: on iOS the live view's
    // touch-scrolling area (its own layer) took the tap, and the pick view
    // scrolled it away (2026-10-10). Fixed + a z-index above every positioned
    // thing in FN Mode is what holds on iOS; headless can only check that.
    const fnClose = await page.evaluate(async () => {
      const w = window, m = document.getElementById("fnMode"), x = m.querySelector(".fn-close");
      const ev = w.EVENTS.find((e) => e.fights.length > 1) || w.EVENTS[0];
      const probe = () => {
        const cs = getComputedStyle(x), r = x.getBoundingClientRect(), z = +cs.zIndex || 0;
        const others = [...m.querySelectorAll("*")].filter((e) => e !== x && !x.contains(e))
          .map((e) => getComputedStyle(e)).filter((c) => c.position !== "static").map((c) => +c.zIndex || 0);
        let hit = true;
        for (const dx of [-12, 0, 12]) for (const dy of [-12, 0, 12]) {
          const e = document.elementFromPoint(r.left + r.width / 2 + dx, r.top + r.height / 2 + dy);
          if (!e || !(e === x || x.contains(e))) hit = false;
        }
        // In the live view the ✕ must sit clear of every other button (the
        // fight arrows, Jump to Live) and inside the header band, so a tap
        // meant for it never lands on something else (2026-12-05).
        let clear = true;
        if (m.classList.contains("fn-mode-live")) {
          const hd = m.querySelector(".fnl-hdr").getBoundingClientRect();
          if (r.bottom > hd.bottom) clear = false;
          for (const b of m.querySelectorAll("button,[role=button],a")) {
            if (b === x || x.contains(b)) continue;
            const q = b.getBoundingClientRect();
            if (!q.width || !q.height) continue;
            if (q.left < r.right && q.right > r.left && q.top < r.bottom && q.bottom > r.top) clear = false;
          }
        }
        return { fixed: cs.position === "fixed", big: r.width >= 44 && r.height >= 44, onTop: z > Math.max(0, ...others),
          inView: r.top >= 0 && r.bottom <= innerHeight, hit, clear };
      };
      const realLive = w.fnIsLive, out = {};
      for (const mode of ["live", "pick"]) {
        w.fnIsLive = () => mode === "live";
        try { w.openFN(ev); } finally { w.fnIsLive = realLive; }
        await new Promise((r) => setTimeout(r, 50));
        if (mode === "pick") { m.scrollTop = 10000; await new Promise((r) => setTimeout(r, 50)); }
        out[mode] = probe();
        x.click();
        out[mode].closed = !m.classList.contains("open");
      }
      return out;
    });
    const fnBad = ["live", "pick"].flatMap((k) => Object.entries(fnClose[k]).filter(([, v]) => !v).map(([n]) => k + ":" + n));
    assert("FN Mode's ✕ is a fixed 44px target above everything, clear of the live view's other buttons, live and scrolled pick view, and closes it" + (fnBad.length ? " (" + fnBad.join(", ") + ")" : ""), fnBad.length === 0);
    // The Picks tab opens this week's card at a glance (one row per bout), not
    // the full history panel.
    const ps = await page.evaluate(() => {
      const w = window, ev = w._picksCard();
      document.getElementById("tabPicks").click();
      const out = { open: document.getElementById("picksSheet").classList.contains("open"),
        active: document.getElementById("tabPicks").classList.contains("active"),
        rows: document.querySelectorAll("#psList .ps-row").length, want: ev ? ev.fights.length : 0,
        history: document.getElementById("picksBody").classList.contains("open") };
      w.closePicksSheet();
      return out;
    });
    assert("the Picks tab opens this week's card, one row per bout, without the history panel",
      ps.open && ps.active && ps.rows === ps.want && !ps.history);
    // An open sheet keeps up with picks and results that land while it's up,
    // and on a live card a tapped bout opens the pick view on that bout.
    const ps2 = await page.evaluate(() => {
      const w = window, ev = w._picksCard();
      if (!ev) return { skipped: true };
      const f = ev.fights[ev.fights.length - 1], k = w.pk(ev, f), had = w.preds[k];
      delete w.preds[k];
      w.openPicksSheet();
      const before = document.getElementById("psSum").textContent;
      w.preds[k] = f.f1.n; w.render();
      const after = document.getElementById("psSum").textContent;
      if (had === undefined) delete w.preds[k]; else w.preds[k] = had;
      w.closePicksSheet(); w.render();
      const realLive = w.fnIsLive; w.fnIsLive = () => true;
      const target = ev.fights[1];
      w._fnJumpTo(ev, target);
      const jumped = !w.fnLive && w.fnFights[w.fnIdx] === target && !document.getElementById("fnMode").classList.contains("fn-mode-live");
      w.fnIsLive = realLive; w.closeFN();
      return { refreshed: before !== after, jumped };
    });
    assert("an open Picks sheet refreshes when picks or results change", ps2.skipped || ps2.refreshed);
    assert("on a live card, a bout tapped in the Picks sheet opens the pick view on that bout", ps2.skipped || ps2.jumped);
    // The menu: Year Wrapped only in December (clock pinned both ways), Edit
    // Profile only for a signed-in account.
    const menu = await page.evaluate(() => {
      const RD = Date, at = (m) => { window.Date = class extends RD { constructor(...a) { super(...(a.length ? a : [2026, m, 5, 12])); } static now() { return new RD(2026, m, 5, 12).getTime(); } }; window._syncProfile(); window.Date = RD; return document.getElementById("wrappedBtn").style.display; };
      return { dec: at(11), oct: at(9), profile: document.getElementById("profileBtn").style.display, signedIn: !!window._sessEmail() };
    });
    assert("Year Wrapped is in the menu in December and not in October", menu.dec === "" && menu.oct === "none");
    assert("Edit Profile shows in the menu's account area only when signed in", menu.signedIn ? menu.profile === "" : menu.profile === "none");
    // iOS zooms in on focus into a field under 16px and stays zoomed, which
    // sends the fixed header and tab bar sliding around. Every text field, the
    // fighter search and the dynamically built selects included, is 16px+.
    const small = await page.evaluate(() => {
      const probe = document.createElement("select"); probe.className = "fotn-sel"; document.body.appendChild(probe);
      const bad = [...document.querySelectorAll("input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=hidden]),textarea,select")]
        .filter((e) => parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => e.id || e.className || e.tagName);
      probe.remove(); return bad;
    });
    assert("every text field is 16px or larger, so iOS doesn't zoom the page on focus" + (small.length ? " (" + small.join(", ") + ")" : ""), small.length === 0);
    // Closing the menu returns focus where it was, but never into a text
    // field: re-focusing the fighter search zoomed the page on iOS.
    const refocus = await page.evaluate(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const s = document.getElementById("fighterSearch"); s.focus();
      window.openMoreMenu(); await sleep(120); window.closeMoreMenu(); await sleep(20);
      const back = document.activeElement === s;
      const btn = document.getElementById("hdrAvatar"); btn.focus();
      window.openMoreMenu(); await sleep(120); window.closeMoreMenu(); await sleep(20);
      return { search: back, button: document.activeElement === btn };
    });
    assert("closing the menu never re-focuses a text field (iOS would zoom), but still returns focus to a button", !refocus.search && refocus.button);
    // Keyboard reach: Enter on a role="button" element that isn't a <button>
    // must activate it (the activity feed header toggles the feed).
    const kb = await page.evaluate(() => {
      const hdr = document.querySelector('.feed-hdr[role="button"]'), feed = document.getElementById("activityFeed");
      if (!hdr || !feed) return null;
      const was = feed.classList.contains("open");
      hdr.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const now = feed.classList.contains("open");
      if (now !== was) window.toggleActivityFeed();   // put it back
      return { tabbable: hdr.tabIndex === 0, toggled: now !== was };
    });
    assert("a role=\"button\" control is tabbable and Enter activates it", kb && kb.tabbable && kb.toggled);
    // Click targets built in JS (el.onclick = …) are made reachable as they
    // enter the page, and a control disabled the CSS way stays disabled from the
    // keyboard (Codex on #277: a .fn-not-picked panel could be re-picked).
    const dyn = await page.evaluate(async () => {
      const sp = document.createElement("span"); let hits = 0;
      sp.onclick = () => { hits++; };
      document.body.appendChild(sp);
      await new Promise((r) => setTimeout(r, 0));
      const reach = sp.getAttribute("role") === "button" && sp.tabIndex === 0;
      sp.style.pointerEvents = "none";
      sp.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      const blocked = hits === 0;
      sp.style.pointerEvents = "";
      sp.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
      sp.remove();
      return { reach, blocked, works: hits === 1 };
    });
    assert("a click target built in JS gets role=button + tabindex as it enters the page", dyn && dyn.reach);
    assert("…Enter does nothing on one disabled with pointer-events:none, and Space works once it isn't", dyn && dyn.blocked && dyn.works);
    const unreachable = await page.evaluate(() => {
      window.openLeaderboard && window.openLeaderboard();
      return new Promise((r) => setTimeout(() => r([...document.querySelectorAll("div,span,li,td,p,section,header,img")]
        .filter((el) => typeof el.onclick === "function" && !el.hasAttribute("role")
          && !/event\.target\s*===\s*this/.test(el.getAttribute("onclick") || ""))
        .map((el) => el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ")[0] : ""))), 400));
    });
    assert(`no click target in the booted app (home + Ranks) is unreachable by keyboard${unreachable.length ? ": " + unreachable.slice(0, 5).join(", ") : ""}`, unreachable.length === 0);
    // Watch Plan on a narrow screen, using only fixture data and the real UI.
    if (!CARD_DAY) {
      const planPage = await browser.newPage({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, timezoneId: "America/Chicago" });
      try {
        await planPage.route("**/*", (route) => route.request().url().startsWith(base + "/") ? route.continue() : route.abort());
        await planPage.addInitScript(() => {
          localStorage.setItem("ufc_whatsnew_seen", "9999");
          Object.defineProperty(navigator, "share", { value: undefined });
          Object.defineProperty(navigator, "clipboard", { value: { writeText: async (text) => { window.__planCopy = text; } } });
        });
        await planPage.clock.setFixedTime(Date.UTC(2031, 11, 20, 12));
        await planPage.goto(base + "/index.html", { waitUntil: "load", timeout: 20000 });
        const checks = await planPage.evaluate(() => {
          const ev = { name: "Fixture, UFC; Night", date: "2031-12-20", time: "21:00", prelimTime: "19:00", earlyPrelimTime: "17:00", tv: "Fixture Sports", loc: "Houston, TX", fights: [] };
          const summer = { ...ev, date: "2031-07-19", earlyPrelimTime: "TBD", prelimTime: "25:75" };
          const winterSlots = window.watchPlanSlots(ev, Date.UTC(2031, 11, 20, 23));
          const summerSlots = window.watchPlanSlots(summer, Date.UTC(2031, 6, 19));
          const bad = window.watchPlanSlots({ ...ev, date: "2031-02-30" }, 0);
          const bout = { lbl: "Main Event", f1: { n: "Alex Test" }, f2: { n: "Bea Example" }, winner: "PRIVATE_RESULT", state: "post" };
          const posterEv = { ...ev, fights: [bout] };
          const posterLines = [];
          const probe = { getContext: () => ({ beginPath(){}, moveTo(){}, lineTo(){}, closePath(){}, fill(){}, stroke(){}, fillRect(){},
            fillText(s){ posterLines.push(s); } }) };
          window.drawWatchPlanPoster(probe, posterEv, winterSlots);
          const posterWords = posterLines.includes("ALEX TEST") && posterLines.includes("BEA EXAMPLE") &&
            posterLines.includes("9:00 PM ET") && !posterLines.includes("Early prelims") && !posterLines.includes("PRIVATE_RESULT");
          const plan = window.makeWatchPlan(posterEv);
          plan.id = "fixture-watch-plan";
          document.body.prepend(plan);
          const fold = window.watchPlanFold("SUMMARY:" + "🦊".repeat(50));
          return {
            winter: winterSlots.length === 2 && new Date(winterSlots[0].start).toISOString() === "2031-12-21T00:00:00.000Z"
              && winterSlots[0].key === "prelims" && new Date(winterSlots[1].start).toISOString() === "2031-12-21T02:00:00.000Z",
            // At exactly midnight ET-converted prelims have begun: only the main card remains.
            exact: window.watchPlanSlots(ev, Date.UTC(2031, 11, 21)).length === 1,
            summer: summerSlots.length === 1 && new Date(summerSlots[0].start).toISOString() === "2031-07-20T01:00:00.000Z",
            invalid: !bad.length, posterWords,
            fold: fold.split("\r\n").every((line) => new TextEncoder().encode(line).length <= 75) && fold.replace(/\r\n /g, "") === "SUMMARY:" + "🦊".repeat(50)
          };
        });
        assert("Watch Plan skips past/unknown times, handles both Eastern offsets and folds UTF-8 .ics lines", Object.values(checks).every(Boolean));
        const plan = planPage.locator("#fixture-watch-plan");
        await plan.locator("summary").click();
        const layout = await plan.evaluate((el) => ({
          width: el.clientWidth, scroll: el.scrollWidth, time: el.querySelector("dd:last-child").textContent
        }));
        assert("Watch Plan fits a 375px phone and shows the main card in Central time", layout.scroll <= layout.width + 1 && /8:00/.test(layout.time) && /CST/.test(layout.time));
        await plan.getByRole("button", { name: "Share schedule" }).click();
        const copied = await planPage.evaluate(() => window.__planCopy || "");
        assert("Share schedule contains public Eastern starts and broadcaster, not picks", copied.includes("Main card: 9:00 PM ET") && copied.includes("Fixture Sports") && !/lock|pick:/i.test(copied));
        const downloading = planPage.waitForEvent("download", { timeout: 5000 });
        await plan.getByRole("button", { name: "Add to calendar" }).click();
        const download = await downloading;
        const summary = readFileSync(await download.path(), "utf8");
        assert("Calendar action downloads three correctly escaped UTC events", download.suggestedFilename() === "picked-fight-2031-12-20.ics"
          && summary.includes("SUMMARY:Fixture\\, UFC\\; Night | Main card")
          && summary.includes("DTSTART:20311221T020000Z")
          && (summary.match(/BEGIN:VEVENT/g) || []).length === 3 && summary.endsWith("END:VCALENDAR\r\n"));
        await plan.getByRole("button", { name: "Fight-night poster" }).click();
        const poster = plan.getByRole("img", { name: /Fixture, UFC; Night/ });
        await poster.waitFor({ state: "visible" });
        const pfit = await poster.evaluate(e => e.width === 1080 && e.height === 1350 && e.getBoundingClientRect().width <= 375);
        const pngPending = planPage.waitForEvent("download", { timeout: 8000 });
        await plan.getByRole("button", { name: "Share or save PNG" }).click();
        const png = await pngPending;
        const posterBytes = readFileSync(await png.path());
        assert("Watch Plan poster fits a phone, exposes the spoiler-free schedule to assistive tech, and downloads a real 1080×1350 PNG",
          pfit && png.suggestedFilename() === "picked-fight-2031-12-20-watch-plan.png" &&
          posterBytes.subarray(0,8).toString("hex") === "89504e470d0a1a0a" &&
          posterBytes.readUInt32BE(16) === 1080 && posterBytes.readUInt32BE(20) === 1350);
        if (process.env.WATCH_PLAN_SCREENSHOT) await plan.screenshot({ path: process.env.WATCH_PLAN_SCREENSHOT });
      } finally {
        await planPage.close();
      }
    }
    // A fresh launch on the seasonal theme fills EVERY mascot slot, the Ranks
    // title's too: the boot-time fill ran before .lb-season existed, so the
    // leaderboard showed no mascot (and no sound button) until the app had
    // been backgrounded once. Every month: the clock is pinned to each.
    const seasonPage = await browser.newPage();
    await seasonPage.addInitScript(() => { try { localStorage.setItem("ufc_theme", "seasonal"); localStorage.setItem("ufc_whatsnew_seen", "9999"); } catch {} });
    const emptyMonths = [];
    for (let m = 0; m < 12; m++) {
      await seasonPage.clock.setFixedTime(Date.UTC(2027, m, 15, 17));
      await seasonPage.goto(base + "/index.html", { waitUntil: "load", timeout: 20000 });
      const ok = await seasonPage.evaluate(() => {
        const em = window.SEASONS[new Date().getMonth()].em, slots = [...document.querySelectorAll(".logo-season,.lb-season")];
        return slots.length >= 2 && slots.every((s) => s.textContent === em) && !!document.querySelector(".lb-title .lb-season");
      });
      if (!ok) emptyMonths.push(m + 1);
    }
    await seasonPage.close();
    assert(`seasonal theme: a fresh launch shows the month's mascot in the header AND the leaderboard title${emptyMonths.length ? " (missing in months " + emptyMonths.join(",") + ")" : ""}`, emptyMonths.length === 0);
  } catch (e) {
    fatal.push("Navigation/boot failed: " + e.message);
  } finally {
    await browser.close();
    server.close();
  }

  let bad = 0;
  for (const c of checks) { console.log(`  ${c.cond ? "✓" : "✗"} ${c.name}`); if (!c.cond) bad++; }
  if (fatal.length) { console.error("\n  Fatal errors during boot:"); fatal.slice(0, 10).forEach((e) => console.error("    • " + e.slice(0, 200))); }

  if (bad || fatal.length) { console.error(`\nsmoke: FAILED (${bad} assertion(s), ${fatal.length} fatal error(s)) — DO NOT deploy.`); process.exit(1); }
  console.log("\nsmoke: app boots and core surfaces work.");
}

main().catch((e) => { console.error("smoke harness crashed:", e); server.close(); process.exit(1); });
