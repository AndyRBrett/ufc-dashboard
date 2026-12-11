// Guard: the weak-signal pick resync re-sends only changes made on this phone
// that never reached the server, only on bouts that can still count, never
// over a newer pick another device saved, only through the app's own
// syncPick, and only when the connection comes back.
//
// It sits on the pick path, so its failure modes are the quiet ones: re-sending
// a pick on a bout that already locked (the database refuses it, but a phone
// that had changed the pick offline would look as if it counted), putting an
// old pick over a newer one from another phone (Dot, Dec 11), hammering
// the API on every flicker of the radio, uploading someone else's picks, or
// switching itself on during a card. This runs the real wifiResyncList and
// checks the wiring.
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8") + "\n" + readFileSync(join(ROOT, "scoring.js"), "utf8");
let failures = 0;
const fail = (m) => { console.error("  ✗ " + m); failures++; };
const check = (name, cond) => cond ? console.log("  ✓ " + name) : fail(name);
function block(name) {
  const a = html.indexOf(`// ${name}:start`), b = html.indexOf(`// ${name}:end`);
  if (a < 0 || b < 0) { console.error(`  ✗ no // ${name}:start … // ${name}:end block`); process.exit(1); }
  return html.slice(a, b);
}
function fn(name) {
  const a = html.indexOf(`function ${name}(`);
  if (a < 0) { console.error(`  ✗ function ${name} not found`); process.exit(1); }
  let i = html.indexOf("{", a), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(a, i + 1);
  }
  throw new Error("unbalanced " + name);
}

const listeners = {};
const ctx = vm.createContext({
  String, Object, Array, Promise, Date,
  localStorage: { getItem: () => null },
  navigator: { onLine: true },
  window: { addEventListener: (k, f) => { (listeners[k] = listeners[k] || []).push(f); } },
  document: { visibilityState: "visible", addEventListener: (k, f) => { (listeners["doc:" + k] = listeners["doc:" + k] || []).push(f); } },
});
vm.runInContext(fn("boutDecided") + fn("pk"), ctx);
vm.runInContext(block("weak-wifi"), ctx);
const T0 = "2026-12-11T20:00:00.000Z", T1 = "2026-12-11T20:05:00.000Z", TOLD = "2026-12-11T19:00:00.000Z";

const bout = (a, b, winner) => ({ f1: { n: a }, f2: { n: b }, winner: winner || "", state: winner ? "post" : "pre" });
const ev = { date: "2026-12-12", fights: [bout("A", "B"), bout("C", "D"), bout("E", "F", "E"), bout("G", "H")] };
const mine = { "2026-12-12|A|B": "A", "2026-12-12|C|D": "D", "2026-12-12|E|F": "E" };
const allUnsent = { "2026-12-12|A|B": { at: T0 }, "2026-12-12|C|D": { at: T0 }, "2026-12-12|E|F": { at: T0 }, "2026-12-12|G|H": { at: T0 } };
const list = ctx.wifiResyncList([ev], mine, (e, f) => f.f1.n !== "C", allUnsent);
check("only my picks on bouts still open: not a locked bout, not a finished one, not one I didn't pick",
  list.length === 1 && list[0].f.f1.n === "A");
check("a pick the server already took is never re-sent, even on an open bout (Dot's old-pick-over-new-pick bug)",
  ctx.wifiResyncList([ev], mine, () => true, {}).length === 0 &&
  ctx.wifiResyncList([ev], mine, () => true, { "2026-12-12|C|D": { at: T0 } }).map((x) => x.f.f1.n).join() === "C");
check("nothing to send is an empty list", ctx.wifiResyncList([ev], {}, () => true, allUnsent).length === 0);
check("a bout with a fighter missing is skipped", ctx.wifiResyncList([{ date: "x", fights: [{ f1: { n: "Solo" } }] }], { "x|Solo|undefined": "Solo" }, () => true, { "x|Solo|undefined": { at: T0 } }).length === 0);

// --- the plan against what the account has stored --------------------------
{
  vm.runInContext("var nmEq=function(a,b){return !!a&&a===b;};" + fn("nmBout"), ctx);
  const one = [{ ev, f: ev.fights[0] }], K = "2026-12-12|A|B";
  const row = (pick, at) => ({ event_date: "2026-12-12", f1: "A", f2: "B", pick, updated_at: at });
  const plan = (rows, u) => { const p = ctx.wifiResyncPlan(one, rows, { [K]: u }); return p.send.length ? "send" : p.keep.length ? "keep" : p.done.length ? "done" : "none"; };
  check("no stored row and none known: send", plan([], { at: T0, base: null }) === "send");
  check("the stored row is still the one this phone knew when it changed the pick: send", plan([row("B", TOLD)], { at: T0, base: TOLD }) === "send");
  check("another device saved the bout since this phone's change: keep theirs", plan([row("B", T1)], { at: T0, base: TOLD }) === "keep");
  check("another device saved it, even with an older clock: keep theirs (the row changed)", plan([row("B", "2026-12-11T18:00:00.000Z")], { at: T0, base: TOLD }) === "keep");
  check("nothing known: a stored row newer than the change wins, an older one is overwritten",
    plan([row("B", T1)], { at: T0, base: null }) === "keep" && plan([row("B", TOLD)], { at: T0, base: null }) === "send");
  check("the stored row carries this change's own stamp: it already landed, nothing to send",
    plan([row("A", "2026-12-11T20:00:00+00:00")], { at: T0, base: TOLD }) === "done");
  check("a pick this phone knew was stored is gone (removed on another device): don't put it back", plan([], { at: T0, base: TOLD }) === "keep");
  check("a row for another bout or card doesn't count",
    plan([{ event_date: "2026-12-12", f1: "C", f2: "D", pick: "C", updated_at: T1 }, { event_date: "2026-12-05", f1: "A", f2: "B", pick: "B", updated_at: T1 }], { at: T0, base: null }) === "send");
  {
    vm.runInContext("var _pickUnsentM=null;", ctx);
    ctx.localStorage = { getItem: () => null, setItem() {} };
    ctx._baseSet(K, TOLD);
    const first = ctx.pickEdited(K), second = (ctx._unsentMap()[K] = { at: T1, base: TOLD }).at;
    ctx.pickStored(K, first, { updated_at: T0 });
    check("an earlier upload landing while a later change is pending: the pending change is now based on it, not taken for another device's",
      second === T1 && ctx._unsentMap()[K].base === T0 && plan([row("A", T0)], ctx._unsentMap()[K]) === "send");
    ctx.pickStored(K, T1, { updated_at: T1 });
    check("the latest change landing clears it", !(K in ctx._unsentMap()) && ctx._baseMap()[K] === T1);
    ctx.pickForget(K);
    const again = ctx.pickEdited(K);
    check("after this phone removes a pick, a new selection isn't taken for a removal on another device",
      ctx._unsentMap()[K].base === null && plan([], ctx._unsentMap()[K]) === "send" && typeof again === "string");
  }
  {
    const two = [{ ev, f: ev.fights[0] }, { ev, f: ev.fights[1] }, { ev, f: ev.fights[3] }];
    const mineS = { [K]: "A", "2026-12-12|C|D": "C", "2026-12-12|G|H": "G" };
    const names = (xs) => xs.map((x) => (x.x || x).f.f1.n).join();
    let p = ctx.startupSyncPlan(two, [row("B", T1), { event_date: "2026-12-12", f1: "C", f2: "D", pick: "C", updated_at: TOLD }], {}, mineS, {});
    check("app start, Dot's case: a stored pick that differs, with no change pending here, isn't sent but copied here; the same pick isn't re-sent; one with no row goes up",
      names(p.send) === "G" && names(p.keep) === "A" && p.keep[0].row.pick === "B" && p.done.length === 0);
    p = ctx.startupSyncPlan(two, [], {}, mineS, { [K]: TOLD });
    check("app start: a pick this phone knew was stored and is now gone (cleared on another device) isn't put back; the clearing is copied here",
      names(p.send) === "C,G" && names(p.keep) === "A" && p.keep[0].row === null);
    p = ctx.startupSyncPlan(two, [{ event_date: "2026-12-12", f1: "D", f2: "C", pick: "C", updated_at: TOLD }, { event_date: "2026-12-12", f1: "H", f2: "G", pick: "H", updated_at: TOLD }], {}, mineS, { [K]: TOLD });
    check("app start: a row in the old corner order with the same pick is re-sent (moves to the card's order); with a different pick it's copied here",
      names(p.send) === "C" && p.keep.some((y) => y.x.f.f1.n === "G" && y.row && y.row.pick === "H"));
    p = ctx.startupSyncPlan(two, [row("B", TOLD)], { [K]: { at: T0, base: TOLD } }, mineS, {});
    check("app start: a change pending here goes through the resync plan (sent when the row is the one it was based on)", names(p.send).startsWith("A"));
    p = ctx.startupSyncPlan(two, [row("B", T1)], { [K]: { at: T0, base: TOLD } }, mineS, {});
    check("app start: a change pending here loses to a newer one from another device", names(p.keep) === "A" && !names(p.send).includes("A"));
  }
  check("a corner flip in the stored row is the same bout", plan([{ event_date: "2026-12-12", f1: "B", f2: "A", pick: "B", updated_at: T1 }], { at: T0, base: TOLD }) === "keep");
}

// --- stored stamps survive a reload, per account (Dot: clear on A, reload B) --
{
  const store = {};
  const phone = (uid) => {
    const c = vm.createContext({
      String, Object, Array, Promise, Date, Math, JSON, isNaN, USER_ID: uid,
      localStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
      navigator: { onLine: true }, window: { addEventListener() {} }, document: { visibilityState: "visible", addEventListener() {} },
    });
    vm.runInContext(fn("boutDecided") + fn("pk") + "var nmEq=function(a,b){return !!a&&a===b;};" + fn("nmBout"), c);
    vm.runInContext(block("weak-wifi"), c);
    return c;
  };
  const K = "2026-12-12|A|B", item = [{ ev, f: ev.fights[0] }];
  const b1 = phone("u1");
  b1.pickStored(K, "x", { updated_at: TOLD });
  const b2 = phone("u1");   // the same phone after a reload
  const p = b2.startupSyncPlan(item, [], b2._unsentMap(), { [K]: "A" }, b2._baseMap());
  check("after a reload the phone still knows the server had the pick, so one cleared on another device isn't put back",
    b2._baseMap()[K] === TOLD && p.send.length === 0 && p.keep.length === 1 && p.keep[0].row === null);
  const b3 = phone("u2");
  const p3 = b3.startupSyncPlan(item, [], b3._unsentMap(), { [K]: "A" }, b3._baseMap());
  check("signed in as another account, those stamps don't count: this phone's pick is merged in, not dropped",
    !(K in b3._baseMap()) && p3.send.length === 1);
  b1.pickBaseSeen(K, "2026-12-11T18:00:00.000Z", true);
  check("the restore never puts an older stamp over a newer one", b1._baseMap()[K] === TOLD);
  b1.pickBaseSeen(K, T1, true);
  check("…and a newer stored row replaces it", b1._baseMap()[K] === T1);
  const b4 = phone("u1");
  b4._unsentMap()[K] = { at: T0, base: TOLD, uid: "u0" };
  b4.wifiTidyUnsent([ev], { [K]: "A" }, () => false);
  check("a change made under another account keeps going up, without that account's stamp", b4._unsentMap()[K].base === null && b4._unsentMap()[K].uid === "u1");
  const b5 = phone("u1");
  b5._unsentMap()[K] = { at: T0, base: TOLD };   // saved by the version before entries carried an account
  b5.wifiTidyUnsent([ev], { [K]: "A" }, () => false);
  const p5 = b5.startupSyncPlan(item, [], b5._unsentMap(), { [K]: "A" }, b5._baseMap());
  check("an unsent change saved before the update keeps its stamp, so a pick cleared elsewhere still isn't put back",
    b5._unsentMap()[K].base === TOLD && b5._unsentMap()[K].uid === "u1" && p5.send.length === 0 && p5.keep.length === 1 && p5.keep[0].row === null);
  b4._baseSet("2026-12-05|X|Y", T0);
  b4.wifiTidyUnsent([ev], {}, (e, f) => f.f1.n === "A");
  check("stamps for a locked bout or an old card are dropped", !("2026-12-05|X|Y" in b4._baseMap()) && !(K in b4._baseMap()));
}

// --- the switch --------------------------------------------------------------
// Switched ON Fri Dec 11, 2026 at Andy's word. Flip this check with the switch.
check("WEAK_WIFI_RESYNC ships on", /\nvar WEAK_WIFI_RESYNC=true,/.test(block("weak-wifi")) && ctx.WEAK_WIFI_RESYNC === true && ctx._wifiOn() === true);
ctx.WEAK_WIFI_RESYNC = false;
check("the switch can't be turned on by a date or a remote value", !/Date\.now|new Date|fetch\(/.test(fn("_wifiOn")));
ctx.localStorage = { getItem: (k) => (k === "ufc_wifi_preview" ? "1" : null) };
check("the localStorage preview turns it on for one phone", ctx._wifiOn() === true);

// --- behaviour, with the app's pieces stubbed --------------------------------
{
  const timers = [], toasts = [], sent = [], locksAsked = [];
  let lastCtx = null; const c0Locks = () => lastCtx && lastCtx._serverLocksAt;
  let answer = () => ({ ok: true, status: 201 });
  let stored = () => [], reads = 0;
  const run = (onLine, preview = true, unsent = { "2026-12-12|A|B": { at: T0, base: null } }, store = {}) => {
    store.ufc_pick_unsent = JSON.stringify(unsent);
    const c = vm.createContext({
      String, Object, Array, Promise, Date, Math, JSON, isNaN,
      localStorage: { getItem: (k) => (preview && k === "ufc_wifi_preview" ? "1" : store[k] || null), setItem: (k, v) => { store[k] = v; } },
      navigator: { onLine }, window: { addEventListener() {} }, document: { visibilityState: "visible", addEventListener() {} },
      setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
      toast: (m) => toasts.push(m), userName: "🥊 Ann", EVENTS: [ev], preds: { ...mine }, preds_method: {}, preds_conf: {},
      fightLocked: (e, f) => f.f1.n === "C",
      _serverLocksAt: 5, render() {}, save() {}, saveMethod() {}, saveConf() {},
      _loadServerLocks: () => { locksAsked.push(c0Locks()); return Promise.resolve(); },
      fetchMyPickRows: (dates) => { reads++; return Promise.resolve(stored(dates)); },
      syncPick: (e, f, notify, opts) => { sent.push(f.f1.n + (notify ? "!" : "") + (opts && opts.resend === true ? "~" : "")); return Promise.resolve(answer()); },
    });
    vm.runInContext(fn("boutDecided") + fn("pk") + "var nmEq=function(a,b){return !!a&&a===b;};" + fn("nmBout"), c);
    vm.runInContext(block("weak-wifi"), c);
    c.WEAK_WIFI_RESYNC = false;   // the preview flag decides, so off can be tested
    lastCtx = c;
    return c;
  };
  const c0 = run(false);
  check("opened offline from the cache counts as offline", c0._wifiWasOffline === true);
  check("still offline: nothing is sent, and it stays pending", c0.wifiResync(1e12) === null && sent.length === 0 && c0._wifiWasOffline === true);

  const c = run(true);
  c._wifiWasOffline = true;
  await c.wifiResync(1e12);
  check("on reconnect: only the unsent change on an open bout is sent, as a re-send, with no push", JSON.stringify(sent) === '["A~"]' && reads === 1);
  check("on reconnect the lock is checked again first: the server's lock times are re-read, past the minute throttle",
    locksAsked.length === 1 && locksAsked[0] === 0);
  check("all ok: the pending flag clears and it says so", c._wifiWasOffline === false && /up to date/.test(toasts.at(-1)));

  sent.length = 0; toasts.length = 0; answer = () => ({ ok: false, status: 503 });
  c._wifiWasOffline = true;
  await c.wifiResync(1e12 + 61000);
  check("a failed upload is not called a success", !toasts.some((m) => /up to date/.test(m)) && /hasn't reached your account/.test(toasts[0] || ""));
  check("a failed upload stays pending and books a retry for a minute on", c._wifiWasOffline === true && timers.length === 1 && timers[0].ms === 60000);

  c.wifiResync(1e12 + 61000 + 10000);
  check("while a retry is booked, another call doesn't book a second", timers.length === 1);
  timers.length = 0; c._wifiTimer = null;   // as if that retry had been cleared
  check("inside the minute it doesn't send, it books one retry for the time left",
    c.wifiResync(1e12 + 61000 + 20000) === null && timers.length === 1 && timers[0].ms === 40000 && c._wifiWasOffline === true);
  check("a rejected upload counts as failed, a pick syncPick chose not to send doesn't",
    c.wifiFailed([{ ok: true }, { ok: false, status: 0 }, null]) === 1);
  const off = run(true, false);
  off._wifiWasOffline = true;
  check("off means nothing is sent, even after a reconnect", off.wifiResync(1e12) === null);

  // Dot's case: phone A's pick went up long ago; phone B changed it since.
  answer = () => ({ ok: true, status: 201 }); sent.length = 0; toasts.length = 0; reads = 0;
  stored = () => [{ event_date: "2026-12-12", f1: "A", f2: "B", pick: "B", updated_at: T1 }];
  const a = run(true, true, {});
  a._wifiWasOffline = true;
  await a.wifiResync(1e12);
  check("Dot's case: a phone coming back with only an old, already-sent pick sends nothing and keeps the newer one",
    sent.length === 0 && a.preds["2026-12-12|A|B"] === "A" && a._wifiWasOffline === false);

  sent.length = 0; toasts.length = 0;
  const b = run(true, true, { "2026-12-12|A|B": { at: T0, base: TOLD } });
  b._wifiWasOffline = true;
  await b.wifiResync(1e12);
  check("changed offline here, but another device saved the bout since: theirs is kept, copied here, and said so",
    sent.length === 0 && b.preds["2026-12-12|A|B"] === "B" && !("2026-12-12|A|B" in b._unsentMap()) && /Kept a newer pick from your other device/.test(toasts.at(-1)));

  sent.length = 0; toasts.length = 0;
  stored = () => [{ event_date: "2026-12-12", f1: "A", f2: "B", pick: "A", updated_at: T0 }];
  const d = run(true, true, { "2026-12-12|A|B": { at: T0, base: TOLD } });
  d._wifiWasOffline = true;
  await d.wifiResync(1e12);
  check("its own change already landed (only the answer was lost): nothing re-sent, no longer unsent",
    sent.length === 0 && !("2026-12-12|A|B" in d._unsentMap()) && /up to date/.test(toasts.at(-1)));

  sent.length = 0; toasts.length = 0; timers.length = 0;
  stored = () => null;
  const e = run(true, true, { "2026-12-12|A|B": { at: T0, base: TOLD } });
  e._wifiWasOffline = true;
  await e.wifiResync(1e12);
  check("can't read what's stored: nothing is sent blind, it stays pending and tries again in a minute",
    sent.length === 0 && e._wifiWasOffline === true && timers.length === 1 && /hasn't reached your account/.test(toasts.at(-1)));

  sent.length = 0; toasts.length = 0;
  stored = () => [];
  const store = { ufc_pick_sent: JSON.stringify({ "2026-12-12|G|H": { s: "draft", v: "G" } }) };
  const g = run(true, true, { "2026-12-12|C|D": { at: T0, base: null }, "2026-12-05|X|Y": { at: T0, base: null } }, store);
  g.preds["2026-12-12|G|H"] = "G";
  g._wifiWasOffline = true;
  await g.wifiResync(1e12);
  check("a draft from before unsent changes were kept still goes up; entries on a locked bout or an old card are dropped",
    JSON.stringify(sent) === '["G~"]' && Object.keys(JSON.parse(store.ufc_pick_unsent)).join() === "2026-12-12|G|H");
}
check("the upload is the app's own syncPick, as a re-send, without the 'is picking' pushes",
  /syncPick\(x\.ev,x\.f,false,\{resend:true\}\)/.test(fn("wifiResync")) && !/fetch\(|rest\/v1/.test(block("weak-wifi")));
check("syncPick notes each upload as an unsent change stamped with when it was made; a re-send keeps that stamp; only the stored row clears it",
  /var stamp=\(opts&&opts\.resend===true&&pickUnsent\(key\)\)\|\|pickEdited\(key\);/.test(fn("syncPick")) &&
  /updated_at:stamp\|\|new Date\(\)\.toISOString\(\)/.test(fn("syncPick")) && /pickStored\(key,stamp,got\?rows\[0\]:null\);/.test(fn("syncPick")));
check("the app-start sync reads the account's stored picks first and sends only the plan's picks, never blind",
  /fetchMyPickRows\(dates\)/.test(fn("syncAllPicks")) && /startupSyncPlan\(items,rows,_unsentMap\(\),preds,_baseMap\(\)\)/.test(fn("syncAllPicks")) &&
  /if\(!Array\.isArray\(rows\)\)\{console\.warn\([^)]*\);return;\}/.test(fn("syncAllPicks")) &&
  (fn("syncAllPicks").match(/syncPick\(/g) || []).length === 1 && /plan\.send\.map\(function\(x\)\{return syncPick\(/.test(fn("syncAllPicks")));
check("the method repair doesn't put a pick back over a different stored one", /if\(row&&row\.pick&&!nmEq\(row\.pick,preds\[key\]\)&&!pickUnsent\(key\)\)return;/.test(fn("_reconcileMyMethods")));
check("removing a pick here forgets its stored stamp", /function deleteSbPick\(ev,fight\)\{\n {2}if\(typeof pickForget==="function"\)pickForget\(pk\(ev,fight\)\);/.test(html));
check("the stored-picks read is this account's own rows, with their stamps", /user_id=eq\."\+encodeURIComponent\(USER_ID\)/.test(fn("fetchMyPickRows")) && /updated_at/.test(fn("fetchMyPickRows")));
check("the account restore records the stored stamps (newest first wins)", /select=event_date,f1,f2,pick,method,confidence,bonus_pick,updated_at/.test(fn("_restoreMyPicks")) && (fn("_restoreMyPicks").match(/pickBaseSeen\([a-z]+,p\.updated_at,true\)/g) || []).length === 2);
check("the online and screen-return handlers keep the pending flag until a clean run",
  /addEventListener\('online',function\(\)\{if\(_wifiWasOffline\)wifiResync\(Date\.now\(\)\);\}\)/.test(block("weak-wifi")) &&
  (listeners.online || []).length === 1 && (listeners.offline || []).length === 1 && (listeners["doc:visibilitychange"] || []).length === 1);
check("the picks database connection is opened early (preconnect, in the CSP)",
  /<link rel="preconnect" href="https:\/\/gkccophrdqtqcowmblre\.supabase\.co" crossorigin>/.test(html) &&
  /connect-src[^;]*https:\/\/gkccophrdqtqcowmblre\.supabase\.co/.test(html));

// --- honest pick status (Dot): draft until the server has stored it -------
{
  const toasts = [], stored = {};
  const el = () => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, className: "", textContent: "" });
  const mk = (preview) => {
    const c = vm.createContext({
      String, Object, Array, Promise, Date, Math, JSON,
      localStorage: { getItem: (k) => (k === "ufc_wifi_preview" ? (preview ? "1" : null) : stored[k] || null), setItem: (k, v) => { stored[k] = v; } },
      navigator: { onLine: true }, window: { addEventListener() {} },
      document: { visibilityState: "visible", addEventListener() {}, createElement: el },
      setTimeout: () => 1, toast: (m) => toasts.push(m), render() {},
    });
    vm.runInContext(fn("boutDecided") + fn("pk"), c);
    vm.runInContext(block("weak-wifi"), c);
    c.WEAK_WIFI_RESYNC = false;   // the preview flag decides, so off can be tested
    return c;
  };
  const K = "2026-12-12|A|B", K2 = "2026-12-12|C|D";
  const rec = () => JSON.parse(stored.ufc_pick_sent || "{}");
  const off = mk(false);
  off.pickSentNote(K, null, "A", true); off.pickSentNote(K, false, "A");
  check("switched off: no draft is kept or shown", off.pickSendState(K) === "" && !stored.ufc_pick_sent);

  const c = mk(true);
  c.pickSentNote(K, null, "A", true);
  check("a pick on its way isn't flagged at once (a quick upload never flashes a draft)", c.pickSendState(K) === "" && c.pickSendLine(K) === null);
  c._pickFlying[K] = Date.now() - 5000;
  check("an upload still out after a few seconds says it's still sending", c.pickSendState(K) === "sending" && /not submitted yet/.test(c.pickSendLine(K).textContent));
  c.pickSentNote(K, true, "A");
  check("a stored pick (its row came back) has no flag", c.pickSendState(K) === "" && !(K in rec()));
  c.pickSentNote(K, null, "A", false); c.pickSentNote(K, false, "A");
  check("re-sending a pick the server holds (start-up sync, offline) never makes it a draft", c.pickSendState(K) === "" && !(K in rec()));
  c.pickSentNote(K, null, "A", true); c.pickSentNote(K, false, "A");
  const line = c.pickSendLine(K);
  check("a fresh pick whose upload failed reads 'Draft, not submitted', as text, and survives a reload",
    c.pickSendState(K) === "draft" && /^📶 Draft, not submitted\./.test(line.textContent) && line.attrs.role === "status" && rec()[K].s === "draft" && rec()[K].v === "A" && mk(true).pickSendState(K) === "draft");
  c.pickSentNote(K, null, "A", false); c.pickSentNote(K, false, "A");
  check("the resync's failed re-send keeps it a draft", c.pickSendState(K) === "draft");
  c.pickSentNote(K2, null, "C", true); c.pickSentNote(K2, "refused", "C");
  check("an ok with nothing stored (after the lock) is not a confirmation: it's marked as not counting", c.pickSendState(K2) === "missed");
  c.pickSentNote(K2, null, "C", false); c.pickSentNote(K2, true, "C");
  check("a later start-up re-send can't clear a missed mark", c.pickSendState(K2) === "missed");
  c.pickSentNote(K2, "clear");
  const ev2 = { date: "2026-12-12", fights: [bout("A", "B"), bout("C", "D"), bout("G", "H")] };
  c.pickSentNote(K2, null, "C", true); c.pickSentNote(K2, false, "C");
  const n = c.pickMarkMissed([ev2], { [K]: "A", [K2]: "C", "2026-12-12|G|H": "G" }, (e, f) => f.f1.n !== "C");
  check("after the reconnect lock check, a draft on a locked bout is marked as not counting; an open draft stays; a confirmed pick on a locked bout is left alone",
    n === 1 && c.pickSendState(K) === "missed" && c.pickSendState(K2) === "draft" && c.pickSendState("2026-12-12|G|H") === "" && /won't count/.test(toasts.at(-1)) && /won't count/.test(c.pickSendLine(K).textContent));
  check("a draft whose selection changed since isn't marked for the old one",
    c.pickMarkMissed([ev2], { [K2]: "D" }, () => true) === 0 && c.pickSendState(K2) === "draft");
  c.pickSentNote(K, false, "A");
  check("a late failure doesn't turn a missed pick back into a draft", c.pickSendState(K) === "missed");
  c.pickSentNote(K, "clear");
  check("removing the pick clears its flag", c.pickSendState(K) === "");
}
check("syncPick reports each upload: a tap's pick as fresh, confirmed only by the stored row, and a removed pick clears",
  /pickSentNote\(key,null,myPick,notifyFriends===true\)/.test(fn("syncPick")) && /var wantRow=wantLock\|\|_wifiOn\(\);/.test(fn("syncPick")) &&
  /got\?true:"refused"/.test(fn("syncPick")) && /pickSentNote\(key,false,myPick\)/.test(fn("syncPick")) &&
  /pickSentNote\(key,"clear"\)/.test(fn("syncPick")) && /pickSentNote\(pk\(ev,fight\),"clear"\)/.test(fn("undoPick")));
check("with the switch off the upload asks for exactly what it did before", /return="\+\(wantRow\?"representation":"minimal"\)/.test(fn("syncPick")));
check("only confirmed picks count: the countdown counts only stored picks with drafts beside, and the pick list says a missed one didn't count",
  /if\(mine&&!st\)picked\+\+;/.test(html) && /" draft\)":" drafts\)"/.test(html) && /bdg\.textContent="Didn't count"/.test(html));
check("the bout row shows the status line under the pick buttons", /var sendNote=myPick\?pickSendLine\(key\):null;if\(sendNote\)row\.appendChild\(sendNote\);/.test(html));
check("the honest status rides the same switch as the resync", /function pickSentNote\(key,ok,v,fresh\)\{\n {2}if\(!key\|\|!_wifiOn\(\)\)return;/.test(html) && /if\(!key\|\|!_wifiOn\(\)\)return "";/.test(html));

if (failures) { console.error(`\ncheck:wifi — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:wifi — all good");
