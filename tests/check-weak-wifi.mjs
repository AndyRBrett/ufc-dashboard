// Guard: the weak-signal pick resync re-sends only picks that can still
// count, only through the app's own syncPick, only when the connection comes
// back, and ships switched off through UFC 335.
//
// It sits on the pick path, so its failure modes are the quiet ones: re-sending
// a pick on a bout that already locked (the database refuses it, but a phone
// that had changed the pick offline would look as if it counted), hammering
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

const bout = (a, b, winner) => ({ f1: { n: a }, f2: { n: b }, winner: winner || "", state: winner ? "post" : "pre" });
const ev = { date: "2026-12-12", fights: [bout("A", "B"), bout("C", "D"), bout("E", "F", "E"), bout("G", "H")] };
const mine = { "2026-12-12|A|B": "A", "2026-12-12|C|D": "D", "2026-12-12|E|F": "E" };
const list = ctx.wifiResyncList([ev], mine, (e, f) => f.f1.n !== "C");
check("only my picks on bouts still open: not a locked bout, not a finished one, not one I didn't pick",
  list.length === 1 && list[0].f.f1.n === "A");
check("nothing to send is an empty list", ctx.wifiResyncList([ev], {}, () => true).length === 0);
check("a bout with a fighter missing is skipped", ctx.wifiResyncList([{ date: "x", fights: [{ f1: { n: "Solo" } }] }], { "x|Solo|undefined": "Solo" }, () => true).length === 0);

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
  const run = (onLine, preview = true) => {
    const c = vm.createContext({
      String, Object, Array, Promise, Date, Math,
      localStorage: { getItem: (k) => (preview && k === "ufc_wifi_preview" ? "1" : null) },
      navigator: { onLine }, window: { addEventListener() {} }, document: { visibilityState: "visible", addEventListener() {} },
      setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
      toast: (m) => toasts.push(m), userName: "🥊 Ann", EVENTS: [ev], preds: mine,
      fightLocked: (e, f) => f.f1.n === "C",
      _serverLocksAt: 5, render() {}, _loadServerLocks: () => { locksAsked.push(c0Locks()); return Promise.resolve(); },
      syncPick: (e, f, notify) => { sent.push(f.f1.n + (notify ? "!" : "")); return Promise.resolve(answer()); },
    });
    vm.runInContext(fn("boutDecided") + fn("pk"), c);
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
  check("on reconnect: only the open pick is sent, with no push", JSON.stringify(sent) === '["A"]');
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
}
check("the upload is the app's own syncPick, without the 'is picking' pushes",
  /syncPick\(x\.ev,x\.f,false\)/.test(fn("wifiResync")) && !/fetch\(|rest\/v1/.test(block("weak-wifi")));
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
  /rows\.length\?true:"refused"/.test(fn("syncPick")) && /pickSentNote\(key,false,myPick\)/.test(fn("syncPick")) &&
  /pickSentNote\(key,"clear"\)/.test(fn("syncPick")) && /pickSentNote\(pk\(ev,fight\),"clear"\)/.test(fn("undoPick")));
check("with the switch off the upload asks for exactly what it did before", /return="\+\(wantRow\?"representation":"minimal"\)/.test(fn("syncPick")));
check("only confirmed picks count: the countdown counts only stored picks with drafts beside, and the pick list says a missed one didn't count",
  /if\(mine&&!st\)picked\+\+;/.test(html) && /" draft\)":" drafts\)"/.test(html) && /bdg\.textContent="Didn't count"/.test(html));
check("the bout row shows the status line under the pick buttons", /var sendNote=myPick\?pickSendLine\(key\):null;if\(sendNote\)row\.appendChild\(sendNote\);/.test(html));
check("the honest status rides the same switch as the resync", /function pickSentNote\(key,ok,v,fresh\)\{\n {2}if\(!key\|\|!_wifiOn\(\)\)return;/.test(html) && /if\(!key\|\|!_wifiOn\(\)\)return "";/.test(html));

if (failures) { console.error(`\ncheck:wifi — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:wifi — all good");
