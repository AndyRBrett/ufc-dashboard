// check:reveal — the live view's pick reveal card (`// pick-reveal:start … :end`).
//
// Guards: the card itemizes exactly the points fnRevealResult already summed
// (winner, method, underdog, lock) and adds nothing to them; a miss shows the
// lock penalty or nothing; the float stays as the fallback when the card
// can't draw; it never writes a pick, saves or fetches; names are text.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const a = html.indexOf("// pick-reveal:start"), b = html.indexOf("// pick-reveal:end");
if (a < 0 || b < 0) { console.error("  ✗ pick-reveal block not found"); process.exit(1); }
const rv = html.slice(a, b);
const reveal = html.slice(html.indexOf("function fnRevealResult"), html.indexOf("function fnRevealResult") + 2400);

check("text only (no innerHTML)", !/innerHTML/.test(rv));
check("never writes a pick, saves or fetches", !/preds\[[^\]]+\]\s*=|savePick|_pickPush|_roomRpc|fetch\(|localStorage/.test(rv));
check("a hit passes the same sum the float shows", /var won=1\+\(bonus\?0\.5:0\)\+dog\+\(myLock\?LOCK_HIT:0\);[\s\S]{0,200}rvShow\(f,myPick,\{hit:true,method:bonus\?0\.5:0,dog:dog,lock:myLock\?LOCK_HIT:0,total:won\}\)/.test(reveal));
check("a miss passes only the lock penalty", /rvShow\(f,myPick,\{hit:false,method:0,dog:0,lock:missLock\?LOCK_MISS:0,total:missLock\?LOCK_MISS:0\}\)/.test(reveal));
check("the float stays as the fallback, both ways", /fnPtBadge\(\(myLock\?"🔒 ":""\)\+"\+"\+won,false\);/.test(reveal) && /fnPtBadge\(missLock\?"🔒 "\+LOCK_MISS:"MISS",true\);/.test(reveal));
check("both calls are guarded", (reveal.match(/if\(typeof rvShow==="function"\)try\{/g) || []).length === 2);
check("card markup, polite and tap-through", /id="rv" role="status" aria-live="polite" hidden/.test(html) && /\.rv\{position:fixed;inset:0;z-index:10;[^}]*pointer-events:none\}/.test(html));
check("large on the TV", /\.fn-tv \.rv-card\{/.test(html));
check("reduced motion drops the animation and confetti", /prefers-reduced-motion:reduce\)\{\.rv,\.rv \*\{animation:none!important\}\.rv-burst\{display:none\}\}/.test(html));
check("What's New entry", /id:"2026-12-10-v5-pick-reveal"/.test(html));

const els = {};
const mkEl = id => {
  const e = { id, hidden: true, className: "", _t: "", children: [], style: { setProperty() {} }, offsetWidth: 1,
    classList: { add(c) { if (!e.className.split(" ").includes(c)) e.className = (e.className + " " + c).trim(); }, remove(c) { e.className = e.className.split(" ").filter(x => x !== c).join(" "); } },
    appendChild(c) { e.children.push(c); return c; } };
  Object.defineProperty(e, "textContent", { get: () => e._t || e.children.map(c => c.textContent).join("|"), set: v => { e._t = String(v); e.children = []; } });
  return e;
};
const timers = [];
const ctx = vm.createContext({
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: () => mkEl("") },
  navigator: {}, window: {}, Math, String, console,
  _psSurname: n => String(n || "").trim().split(/\s+/).slice(-1)[0],
  setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {}
});
vm.runInContext(rv, ctx);
const run = src => vm.runInContext(src, ctx);
const bout = { f1: { n: "Charles Oliveira" }, f2: { n: "Diego Lopes" }, winner: "Diego Lopes", method: "KO/TKO" };

check("points read with a sign and a minus", run("rvPts")(1) === "+1" && run("rvPts")(0.5) === "+0.5" && run("rvPts")(-1) === "−1" && run("rvPts")(2.5) === "+2.5");
const lines = p => JSON.stringify(run("rvLines")(p));
check("a full hit lists winner, method, underdog, lock in order", lines({ hit: true, method: 0.5, dog: 1, lock: 1 }) === JSON.stringify([["Winner", 1], ["Method", 0.5], ["Underdog", 1], ["🔒 Lock", 1]]));
check("a plain hit lists only the winner", lines({ hit: true, method: 0, dog: 0, lock: 0 }) === JSON.stringify([["Winner", 1]]));
check("a locked miss lists the penalty", lines({ hit: false, lock: -1 }) === JSON.stringify([["🔒 Lock", -1]]));
check("a plain miss lists nothing", lines({ hit: false, lock: 0 }) === "[]");

check("draws for a hit", run("rvShow")(bout, "Diego Lopes", { hit: true, method: 0.5, dog: 1, lock: 0, total: 2.5 }) === true);
check("stamped NAILED IT, with your pick and the method", els["rv-stamp"].textContent === "Nailed it" && els["rv-pick"].textContent === "You picked Lopes · KO/TKO");
check("one row per line", els["rv-lines"].children.length === 3 && els["rv-lines"].children[2].textContent === "Underdog|+1");
check("confetti on a hit", els["rv-burst"].children.length === run("RV_CONFETTI") && els["rv"].hidden === false && !/miss/.test(els["rv"].className));
const later = timers.find(t => t.ms === run("RV_SHOW_MS"));
check("clears itself after RV_SHOW_MS", !!later);
later.fn(); timers.at(-1).fn();
check("hidden once cleared", els["rv"].hidden === true);

check("draws for a locked miss", run("rvShow")(bout, "Charles Oliveira", { hit: false, method: 0, dog: 0, lock: -1, total: -1 }) === true);
check("stamped MISSED IT, naming who won", els["rv-stamp"].textContent === "Missed it" && els["rv-pick"].textContent === "You picked Oliveira · Lopes won · KO/TKO" && /miss/.test(els["rv"].className));
check("no confetti on a miss", els["rv-burst"].children.length === 0);
check("the total counts to the sum (no animation frames here)", (timers.find(t => t.ms === 450 + 320).fn(), els["rv-num"].textContent === "−1"));
check("names are text", (run("rvShow")({ ...bout, winner: "<b>x</b>" }, "<img src=x>", { hit: false, lock: 0, total: 0 }), els["rv-pick"].textContent.includes("<b>x</b> won")));
check("no pick, no card", run("rvShow")(bout, "", { hit: true, total: 1 }) === false);
check("no card element, no card (the float takes over)", (delete els.rv, ctx.document.getElementById = id => (id === "rv" ? null : els[id] || (els[id] = mkEl(id))), run("rvShow")(bout, "Diego Lopes", { hit: true, total: 1 }) === false));

if (failures) { console.error("\n" + failures + " pick reveal check(s) failed"); process.exit(1); }
