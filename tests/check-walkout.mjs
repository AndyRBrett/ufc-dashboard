// check:walkout — the walkout intro (`// walkout:start … :end`).
//
// Guards: in TV party mode it plays once per bout on deck, waits for the
// upset siren, and never plays outside TV mode on its own; 🎬 plays the bout
// on screen anywhere; each corner shows its billing, rank, record, stats,
// last three and line; the room split comes from the fan chips' picks; it
// never writes a pick, stores or fetches; every name goes in as text.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const a = html.indexOf("// walkout:start"), b = html.indexOf("// walkout:end");
if (a < 0 || b < 0) { console.error("  ✗ walkout block not found"); process.exit(1); }
const wk = html.slice(a, b);

check("text only (innerHTML only ever cleared)", !/innerHTML=(?!"")/.test(wk));
check("never writes a pick, saves or fetches", !/preds\[[^\]]+\]\s*=|savePick|_pickPush|_roomRpc|fetch\(|localStorage/.test(wk));
check("the live view's render calls it, wrapped", /try\{wkAuto\(\);\}catch\(e\)\{console\.warn\("\[walkout\]",e\);\}/.test(html));
check("TV mode resets it on, closes it off", /_wk\.last=null;/.test(html) && /if\(typeof wkHide==="function"\)wkHide\(\);/.test(html));
check("markup: a dialog with a real Skip button, and a 🎬 header button", /id="wk" role="dialog"[^>]*hidden/.test(html) && /<button type="button" class="wk-skip" onclick="wkHide\(\)">Skip<\/button>/.test(html) && /id="fnl-wkbtn" onclick="wkTap\(\)"/.test(html));
check("reduced motion stops it moving", /prefers-reduced-motion:reduce\)\{\.wk,\.wk \*,\.wk::after\{animation:none!important/.test(html));
check("it sits above the upset siren", /\.wk\{position:fixed;inset:0;z-index:9;/.test(html));
check("Escape skips it in the shared dispatcher, before the live view can close", /if\(typeof _wk!=="undefined"&&_wk\.on\)\{try\{wkHide\(\);\}catch\(_\)\{\}e\.preventDefault\(\);return;\}\s*for\(var i=0;i<_escClosers\.length/.test(html) && !/addEventListener\("keydown",function\(e\)\{if\(_wk\.on/.test(html));
check("What's New entry", /id:"2026-12-10-v4-walkout"/.test(html));

const els = {};
function mkEl(tag, id) {
  const e = { tag, id, hidden: true, className: "", _text: "", children: [], style: {}, offsetWidth: 1,
    classList: { set: new Set(), add(...c) { c.forEach(x => this.set.add(x)); }, remove(...c) { c.forEach(x => this.set.delete(x)); }, contains(c) { return this.set.has(c); } },
    appendChild(c) { this.children.push(c); return c; },
    get textContent() { return this._text + this.children.map(c => c.textContent).join(""); }, set textContent(v) { this._text = String(v); this.children = []; },
    get innerHTML() { return ""; }, set innerHTML(v) { if (v !== "") throw new Error("innerHTML with markup"); this.children = []; this._text = ""; } };
  return e;
}
const timers = [];
const ctx = vm.createContext({
  document: { getElementById: id => els[id] || (els[id] = mkEl("div", id)), createElement: t => mkEl(t), createTextNode: t => ({ textContent: String(t) }), addEventListener: () => {} },
  requestAnimationFrame: fn => fn(), Number, String, isFinite, Math, Array, console,
  fmtOdds: n => (n > 0 ? "+" + n : "" + n),
  wcShort: wc => (wc === "Lightweight" ? "LW" : wc || ""),
  pk: (ev, f) => ev.date + "|" + f.f1.n + "|" + f.f2.n,
  _psSurname: n => String(n).trim().split(/\s+/).pop(),
  FIGHTER_STATS: { "Charles Oliveira": { ht: "5' 10\"", rch: "74\"", stn: "Orthodox", form: [{ r: "W" }, { r: "L" }, { r: "W" }, { r: "W" }] } },
  fnEv: { date: "2026-12-12" }, fnLive: true, fnIdx: 0, preds: {}, _fnPicksByFight: {},
  _tv: { on: false }, fnModeOpen: () => true,
  _liveFightIdx: fs => fs.findIndex(f => !f.winner),
  setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimeout: () => {}
});
vm.runInContext(wk, ctx);
const run = src => vm.runInContext(src, ctx);
const main = { lbl: "Main Event", wc: "Lightweight", title: true, belt: "BMF", odds: { f1: -155, f2: 124 },
  f1: { n: "Charles Oliveira", r: "37-11-0", rk: "C" }, f2: { n: "Diego <b>Lopes</b>", r: "28-8-0", rk: "4" }, winner: "" };
const co = { lbl: "Co-Main", wc: "Lightweight", odds: null, f1: { n: "A One" }, f2: { n: "B Two" }, winner: "" };
ctx.fnFights = [main, co];

const red = run("wkCorner")(main, "f1"), blue = run("wkCorner")(main, "f2");
check("the champion wears the crown", red.tag === "👑 Champion");
check("a ranked fighter shows the rank", blue.tag === "Ranked #4");
check("height, reach and stance from the stats", red.facts.join(" · ") === "5' 10\" · 74\" reach · Orthodox");
check("the last three results", red.form.join("") === "WLW");
check("the line", red.odds === "-155" && blue.odds === "+124");
check("no line, no odds pill", run("wkCorner")(co, "f1").odds === "");
check("the billing names the belt", run("wkBilling")(main) === "Main Event · LW · BMF title");
check("first names over the surname", JSON.stringify(run("wkNameParts")("Charles Oliveira")) === '{"first":"Charles","last":"Oliveira"}' && run("wkNameParts")("Prates").last === "Prates");

ctx._tv.on = false;
run("wkAuto")();
check("outside TV mode it never plays by itself", run("_wk").on === false);
run("wkTap")();
check("🎬 plays the bout on screen anywhere", run("_wk").on === true && els["wk-bill"].textContent === "Main Event · LW · BMF title");
check("a name with markup stays text", els["wk-blue"].textContent.includes("<b>Lopes</b>"));
run("wkHide")();
check("Skip ends it", els.wk.hidden === true && run("_wk").on === false);

ctx._tv.on = true;
const key = "2026-12-12|Charles Oliveira|Diego <b>Lopes</b>";
ctx._fnPicksByFight[key] = { f1: [{}, {}, {}], f2: [{}] };
ctx.preds[key] = "Charles Oliveira";
run("wkAuto")();
check("TV mode plays the bout on deck", run("_wk").on === true && els["wk-red"].textContent.includes("Oliveira"));
check("the room's split and your pick", els["wk-room"].textContent === "The room: 3 Oliveira · 1 <b>Lopes</b>   ·   Your pick: Oliveira" && els["wk-room"].hidden === false);
const t = timers.at(-1);
check("it ends itself after WK_SHOW_MS", t.ms === run("WK_SHOW_MS"));
t.fn(); timers.at(-1).fn();
check("…and is gone", els.wk.hidden === true);
run("wkAuto")();
check("once per bout", run("_wk").on === false);

main.winner = "Charles Oliveira";
els["fnl-siren"] = mkEl("div", "fnl-siren"); els["fnl-siren"].hidden = false;
run("wkAuto")();
check("it waits while the upset siren is up", run("_wk").on === false && timers.at(-1).ms === 1000);
els["fnl-siren"].hidden = true;
timers.at(-1).fn();
check("…then plays the next bout", run("_wk").on === true && els["wk-red"].textContent.includes("One"));
check("no picks, no room line", els["wk-room"].hidden === true);

if (failures) { console.error("\n" + failures + " walkout check(s) failed"); process.exit(1); }
console.log("\nwalkout checks passed");
