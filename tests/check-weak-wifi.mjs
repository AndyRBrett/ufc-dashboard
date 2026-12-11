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
// OFF through UFC 335 (Sat Dec 12, 2026). Flip this check with the switch.
check("WEAK_WIFI_RESYNC ships off", /\nvar WEAK_WIFI_RESYNC=false,/.test(block("weak-wifi")) && ctx.WEAK_WIFI_RESYNC === false);
check("the switch can't be turned on by a date or a remote value", !/Date\.now|new Date|fetch\(/.test(fn("_wifiOn")));
ctx.localStorage = { getItem: (k) => (k === "ufc_wifi_preview" ? "1" : null) };
check("the localStorage preview turns it on for one phone", ctx._wifiOn() === true);

// --- behaviour, with the app's pieces stubbed --------------------------------
{
  const timers = [], toasts = [], sent = [];
  let answer = () => ({ ok: true, status: 201 });
  const run = (onLine, preview = true) => {
    const c = vm.createContext({
      String, Object, Array, Promise, Date, Math,
      localStorage: { getItem: (k) => (preview && k === "ufc_wifi_preview" ? "1" : null) },
      navigator: { onLine }, window: { addEventListener() {} }, document: { visibilityState: "visible", addEventListener() {} },
      setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; },
      toast: (m) => toasts.push(m), userName: "🥊 Ann", EVENTS: [ev], preds: mine,
      fightLocked: (e, f) => f.f1.n === "C",
      syncPick: (e, f, notify) => { sent.push(f.f1.n + (notify ? "!" : "")); return Promise.resolve(answer()); },
    });
    vm.runInContext(fn("boutDecided") + fn("pk"), c);
    vm.runInContext(block("weak-wifi"), c);
    return c;
  };
  const c0 = run(false);
  check("opened offline from the cache counts as offline", c0._wifiWasOffline === true);
  check("still offline: nothing is sent, and it stays pending", c0.wifiResync(1e12) === null && sent.length === 0 && c0._wifiWasOffline === true);

  const c = run(true);
  c._wifiWasOffline = true;
  await c.wifiResync(1e12);
  check("on reconnect: only the open pick is sent, with no push", JSON.stringify(sent) === '["A"]');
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

if (failures) { console.error(`\ncheck:wifi — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:wifi — all good");
