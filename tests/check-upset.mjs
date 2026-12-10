// check:upset — the live view's upset siren (`// upset-siren:start … :end`).
//
// Guards: it sounds only for an underdog (+150 or longer) winning, BIG at
// +250; never for a favourite, a pick'em under +150, a bout with no line or
// no winner; once per bout; only from fnOnResult's once-per-bout guard (so a
// bout already decided when the live view opened stays quiet); it names who
// in the room called it; it never writes a pick or fetches; names are text.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const a = html.indexOf("// upset-siren:start"), b = html.indexOf("// upset-siren:end");
if (a < 0 || b < 0) { console.error("  ✗ upset-siren block not found"); process.exit(1); }
const us = html.slice(a, b);
const onResult = html.slice(html.indexOf("function fnOnResult"), html.indexOf("// upset-siren:start"));

check("text only (no innerHTML)", !/innerHTML/.test(us));
check("never writes a pick, saves or fetches", !/preds\[[^\]]+\]\s*=|savePick|_pickPush|_roomRpc|fetch\(|localStorage/.test(us));
check("fnOnResult sounds it inside the once-per-bout reveal guard", /if\(f&&f\.winner&&!_fnRevealed\[pk\(fnEv,f\)\]\)\{[\s\S]{0,120}usCheck\(f\)/.test(onResult));
check("bouts decided before the live view opened are marked revealed", /_fnRevealed=\{\};fnFights\.forEach\(function\(f\)\{if\(f\.winner\)_fnRevealed\[pk\(ev,f\)\]=true;\}\);/.test(html));
check("siren markup, closed by a real button", /id="fnl-siren"[^>]*role="alert"[^>]*hidden/.test(html) && /id="fnl-siren-called"/.test(html) && /<button type="button" class="fnl-siren-tap" onclick="usHide\(\)">Close<\/button>/.test(html));
check("full size on the TV", /\.fn-tv \.fnl-siren-hd\{/.test(html));
check("reduced motion stops the flashing", /prefers-reduced-motion:reduce\)\{\.fnl-siren\{animation:none\}/.test(html));
check("What's New entry", /id:"2026-12-10-v3-upset-siren"/.test(html));

const els = {};
const mkEl = id => ({ id, hidden: true, className: "", textContent: "" });
const timers = [];
const nmEq = (x, y) => String(x || "").trim().toLowerCase() === String(y || "").trim().toLowerCase();
const ctx = vm.createContext({
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)) },
  navigator: {}, Number, String, isFinite, console,
  nmEq, fmtOdds: n => (n > 0 ? "+" + n : "" + n),
  pk: (ev, f) => ev.date + "|" + f.f1.n + "|" + f.f2.n,
  _fnNameShort: n => String(n || "").replace(/^[^\p{L}\s<]+\s/u, ""),
  _fnAvatar: n => (String(n || "").match(/^(\S+)\s/) || [null, "🥊"])[1],
  fnEv: { date: "2026-12-12" },
  _fnPicksAllBouts: {}, _fnPicksByFight: {},
  setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {}
});
vm.runInContext(us, ctx);
const run = src => vm.runInContext(src, ctx);
const bout = (winner, o1, o2) => ({ f1: { n: "Charles Oliveira" }, f2: { n: "Diego Lopes" }, winner, odds: o1 === undefined ? null : { f1: o1, f2: o2 } });

check("a favourite winning is no upset", run("usLine")(bout("Charles Oliveira", -200, 170)) === null);
check("a dog under +150 is no upset", run("usLine")(bout("Diego Lopes", -140, 120)) === null);
check("a +150 dog is an upset", run("usLine")(bout("Diego Lopes", -180, 150)) === 150);
check("no line, no siren", run("usLine")(bout("Diego Lopes")) === null && run("usLine")({ ...bout("Diego Lopes", -180, null) }) === null);
check("no winner, no siren", run("usLine")(bout("", -180, 160)) === null);
check("the winner is matched by name, whatever the case", run("usLine")(bout("diego lopes", -300, 260)) === 260);
check("the siren spells the winner as the card does", run("usText")(bout("diego lopes", -300, 260), 260, []).main === "Diego Lopes (+260) def. Charles Oliveira");

const key = "2026-12-12|Charles Oliveira|Diego Lopes";
ctx._fnPicksAllBouts[key] = { f1: [{ nickname: "🐐 Bo Fan" }], f2: [{ nickname: "🔥 Sam Lee" }, { nickname: "🥊 Andy", isMe: true }, { nickname: "<b>x</b>" }] };
const big = bout("Diego Lopes", -320, 260);
check("sounds for the upset", run("usCheck")(big) === true);
check("BIG UPSET at +250 or longer", els["fnl-siren-hd"].textContent === "🚨 BIG UPSET 🚨" && /big/.test(els["fnl-siren"].className));
check("names the winner, the price and the loser", els["fnl-siren-main"].textContent === "Diego Lopes (+260) def. Charles Oliveira");
check("names who in the room called it, you included", els["fnl-siren-called"].textContent === "Called it: 🔥 Sam Lee, you, 🥊 <b>x</b>.");
check("shows, then clears itself", els["fnl-siren"].hidden === false && timers.at(-1).ms === run("US_SHOW_MS"));
timers.at(-1).fn();
check("cleared after US_SHOW_MS", els["fnl-siren"].hidden === true);
check("once per bout", run("usCheck")(big) === false);

ctx._fnPicksAllBouts = {};
ctx._fnPicksByFight[key.replace("2026-12-12", "2026-12-13")] = { f1: [], f2: [] };
ctx.fnEv = { date: "2026-12-13" };
check("a plain upset on another card", run("usCheck")(bout("Diego Lopes", -200, 180)) === true && els["fnl-siren-hd"].textContent === "🚨 UPSET 🚨");
check("nobody called it", els["fnl-siren-called"].textContent === "Nobody in here saw it coming.");
const many = { f1: [], f2: Array.from({ length: 8 }, (_, i) => ({ nickname: "🥊 P" + i })) };
check("a long list is cut to five and a count", run("usText")(bout("Diego Lopes", -200, 180), 180, many.f2).called === "Called it: 🥊 P0, 🥊 P1, 🥊 P2, 🥊 P3, 🥊 P4 and 3 more.");
run("usHide")();
check("Close clears it", els["fnl-siren"].hidden === true);

if (failures) { console.error("\n" + failures + " upset siren check(s) failed"); process.exit(1); }
console.log("\nupset siren checks passed");
