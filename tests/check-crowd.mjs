// check:crowd — the live view's crowd meter (`// crowd-meter:start … :end`).
//
// Guards: it shows only while the bout on screen is under way; a phone sends
// at most one cheer message per CM_SEND_MS, carrying counts, never one per
// tap; each person counts for at most CM_USER_MAX cheers in the window; old
// cheers fall out of the window; two phones that list the corners the other
// way round agree on the bar; a room counts only its members; doctored
// payloads are clamped; it never writes a pick; and names render as text.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const cm = block("crowd-meter");
const live = html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"));
check("text only (no innerHTML)", !/innerHTML/.test(cm));
check("live view calls cmRender", /cmRender\(f\)/.test(live));
check("live view has the crowd panel", /id="fnl-crowd"/.test(html));
check("the realtime channel hands cheers to cmOnCheer", /payload\.event==="cheer"[\s\S]{0,120}cmOnCheer\(m\.payload\.payload\)/.test(html));
check("never writes a pick or calls the database", !/preds\[[^\]]+\]\s*=|savePick|_pickPush|_roomRpc|fetch\(/.test(cm));
check("TV hides the buttons", /\.fn-tv \.cm-row\{display:none\}/.test(html));
check("What's New entry", /id:"2026-12-10-v2-crowd-meter"/.test(html));

const els = {};
const mkEl = id => {
  const e = { id, hidden: true, children: [], className: "", attrs: {}, style: {},
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; } };
  Object.defineProperty(e, "textContent", { get() { return this._t != null ? this._t : this.children.map(c => c.textContent).join(" "); }, set(v) { this._t = v === "" ? null : String(v); if (v === "") this.children = []; } });
  return e;
};
const sent = [];
const timers = [];
const ws = { readyState: 1, send: m => sent.push(JSON.parse(m)) };
const ctx = vm.createContext({
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: t => mkEl(t) },
  navigator: {}, Date, Math, Number, String, Object, JSON,
  USER_ID: "me", userName: "🥊 Andy",
  _rtWs: ws, _rtOpen: true, _rtRef: 0, _rtJoinRef: "1",
  boutDecided: f => !!(f && (f.winner || f.state === "post")),
  fightLocked: (ev, f) => !!f.started,
  _fnNameShort: n => String(n || "").replace(/^\S+\s/, ""),
  _rsPair: (a, b) => { const x = String(a || "").trim(), y = String(b || "").trim(); return x.toLowerCase() <= y.toLowerCase() ? [x, y] : [y, x]; },
  _rsBoutKey: (a, b) => { const x = String(a).toLowerCase(), y = String(b).toLowerCase(); return x <= y ? x + "|" + y : y + "|" + x; },
  _curRoom: () => null, fnLive: true, fnModeOpen: () => true,
  fnEv: { date: "2026-12-12" }, fnFights: [], fnIdx: 0,
  setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {},
  setInterval: () => 99, clearInterval: () => {}
});
vm.runInContext(cm, ctx);
const run = src => vm.runInContext(src, ctx);
const bout = (extra = {}) => Object.assign({ f1: { n: "Zed Vale" }, f2: { n: "Ana Ruiz" }, started: true }, extra);
ctx.fnFights = [bout()];
run("fnFights=this.fnFights");

// Visibility.
check("hidden before the bout starts", (run("cmOpen")(bout({ started: false }))) === false);
check("open while the bout is under way", run("cmOpen")(bout()) === true);
check("closed once there's a winner", run("cmOpen")(bout({ winner: "Ana Ruiz" })) === false);
run("cmRender")(bout({ started: false }));
check("panel hidden before the bout", els["fnl-crowd"].hidden === true);

// Corners agree whichever order a card lists them in.
check("cmSide is alphabetical (Ana = 0)", run("cmSide")(bout(), "Ana Ruiz") === 0 && run("cmSide")(bout(), "Zed Vale") === 1);
check("cmSide agrees when the card is flipped", run("cmSide")({ f1: { n: "Ana Ruiz" }, f2: { n: "Zed Vale" } }, "Ana Ruiz") === 0);

// Taps batch into one message per CM_SEND_MS.
const T0 = 1_000_000;
let ok = 0;
for (let i = 0; i < 20; i++) if (run("cmTap")("Zed Vale", T0 + i * 200)) ok++;
check("taps closer than CM_TAP_MS are dropped", run("cmTap")("Zed Vale", T0 + 19 * 200 + 10) === false);
check("one send timer for a burst of taps", timers.length === 1 && timers[0].ms === run("CM_SEND_MS"));
check("nothing sent until the timer fires", sent.length === 0);
timers[0].fn();
check("one message for the burst", sent.length === 1);
const msg = sent[0].payload;
check("message is a cheer broadcast on picks-live", sent[0].topic === "realtime:picks-live" && msg.event === "cheer");
check("a batch carries its real count, up to CM_BATCH_MAX", msg.payload.b === run("CM_BATCH_MAX") && msg.payload.a === 0 && run("CM_BATCH_MAX") >= Math.ceil(run("CM_SEND_MS") / run("CM_TAP_MS")));
check("message names the bout key and sender", msg.payload.k === "ana ruiz|zed vale" && msg.payload.uid === "me");

// Tally: my 20 taps count as 8; a friend's cheers count as theirs.
const K = "ana ruiz|zed vale";
let t = run("cmTally")(K, T0 + 4000, null);
check("one person counts for at most CM_USER_MAX", Math.abs(t.b - 8) < 1e-9 && t.a === 0 && t.fans === 1);
run("cmOnCheer")({ k: K, a: 5, b: 0, uid: "pal", by: "🔥 Sam Lee" }, T0 + 4000);
run("cmOnCheer")({ k: K, a: 999, b: -4, uid: "spam", by: "x" }, T0 + 4000);
t = run("cmTally")(K, T0 + 4500, null);
check("doctored counts are clamped", Math.abs(t.a - 13) < 1e-9 && Math.abs(t.b - 8) < 1e-9);
check("three fans cheering", t.fans === 3);
// Two batches from one phone (14 for one corner, then 8 for the other) keep
// their proportions on every phone: 14 of 22, not 8 of 16.
run("cmOnCheer")({ k: "p|q", a: 14, b: 0, uid: "two", by: "Two" }, T0 + 4000);
run("cmOnCheer")({ k: "p|q", a: 0, b: 8, uid: "two", by: "Two" }, T0 + 4200);
const two = run("cmTally")("p|q", T0 + 4500, null);
check("batches keep a person's corner proportions", Math.abs(two.share - 14 / 22) < 1e-9 && Math.abs(two.a + two.b - 8) < 1e-9);
check("a payload with no count is ignored", run("cmOnCheer")({ k: K, a: 0, b: 0, uid: "z" }) === false);
check("a payload with no key is ignored", run("cmOnCheer")({ a: 2, uid: "z" }) === false);
check("a cheer for another bout doesn't count", (run("cmOnCheer")({ k: "x|y", a: 3, uid: "q" }, T0 + 4500), run("cmTally")(K, T0 + 4500, null).fans === 3));
t = run("cmTally")(K, T0 + 4000 + run("CM_WINDOW_MS") + 1, null);
check("cheers fall out of the 30-second window", t.fans === 0 && t.share === 0.5);

// Room scoping.
const keep = uid => uid === "pal";
t = run("cmTally")(K, T0 + 4500, keep);
check("a room counts only its members, and you", t.fans === 2 && Math.abs(t.a - 5) < 1e-9);

// Render.
run("_cm.log=[]");
run("cmOnCheer")({ k: K, a: 6, b: 0, uid: "pal", by: "🔥 Sam Lee" }, Date.now());
run("cmOnCheer")({ k: K, a: 0, b: 2, uid: "bo", by: "Bo Fan" }, Date.now());
run("cmRender")(bout());
const panel = els["fnl-crowd"];
const flat = e => [e.textContent].concat(e.children.flatMap(flat));
const txt = flat(panel).join(" ");
check("panel shown while the bout is on", panel.hidden === false);
check("bar runs in the card's corner order (Zed left at 25%)", /Vale 25%/.test(txt) && /75% Ruiz/.test(txt));
check("says which corner the room is louder for", /louder for Ruiz/.test(txt));
check("names the loudest", /Loudest: Sam Lee\./.test(txt));
const btns = panel.children.find(c => /cm-row/.test(c.className));
check("two cheer buttons", btns && btns.children.length === 2 && /📣 Vale/.test(btns.children[0].textContent));

// No realtime: tapping still works locally and sends nothing.
run("_rtOpen=false;_cm.pend=null;_cm.timer=null;_cm.lastTap=0");
sent.length = 0;
check("tap works offline", run("cmTap")("Ana Ruiz", Date.now()) === true);
check("flush with the channel closed sends nothing", run("_cmFlush")() === false && sent.length === 0);

if (failures) { console.error("\n" + failures + " crowd meter check(s) failed"); process.exit(1); }
console.log("\ncrowd meter checks passed");
