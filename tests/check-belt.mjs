// check:belt — the title on the line in the live view (scoring.js's
// beltOnTheLine, index.html's `// room-belt:start … :end`, #fnl-belt).
//
// The live banner tells a room, on a TV, who walks out with its belt if the
// card ended now. That is a promise about what computeBeltLineage will decide
// once the card is final, so the gate is mostly about the two never
// disagreeing:
//   1. the projection, on every random card, names exactly the holder (or the
//      vacancy) that the lineage crowns once the same card finishes;
//   2. the rules it words: ties to the champ, a champ with no picks loses to
//      anyone who scores, tied challengers go to accuracy, a dead heat
//      vacates, a room's belt never counts someone outside it;
//   3. the finished card's report (won / took from / defended / vacated);
//   4. the block: names as text only, hidden off the UFC board or with no
//      picks read, the room's name in the title, wired into updateFNLive.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const scoring = readFileSync(join(ROOT, "scoring.js"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};

const ctx = vm.createContext({ console: { log() {}, warn() {}, error: console.error }, EVENTS: [], RESULTS_ARCHIVE: {},
  DAY_MS: 86400000, lbScope: "all", USER_ID: null, MAIN_CARD_BOUTS: 5, userName: "", _lbRows: null, _commRows: null });
vm.runInContext(scoring, ctx);
check("scoring.js defines beltOnTheLine", typeof ctx.beltOnTheLine === "function");

// Far-future dates, so _eventFinished's "two days old" rule never kicks in.
const D = ["2099-01-03", "2099-01-10", "2099-01-17", "2099-01-24"];
const bout = (i, winner, live) => ({ lbl: "", wc: "Lightweight", f1: { n: "Red" + i }, f2: { n: "Blue" + i },
  winner: winner || "", method: winner ? "KO/TKO" : "", odds: null, state: winner && !live ? "post" : (winner ? "in" : "pre") });
const pick = (who, date, i, side, extra) => Object.assign({ user_id: "u-" + who, nickname: "🥊 " + who, event_date: date,
  f1: "Red" + i, f2: "Blue" + i, pick: (side ? "Blue" : "Red") + i, promotion: "ufc" }, extra || {});
const card = (date, winners, liveLast) => ({ name: "UFC Test " + date, date,
  fights: winners.map((w, i) => bout(i, w === null ? "" : (w ? "Blue" : "Red") + i, liveLast && i === winners.length - 1)) });

// --- 1. the projection matches the lineage once the card is final -------------
let seed = 7;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const PLAYERS = ["Ann", "Bob", "Cat", "Dee", "Eli"];
let agree = 0, tries = 0, changes = 0, retains = 0, vacates = 0;
for (let t = 0; t < 400; t++) {
  const n = 2 + Math.floor(rnd() * 3), cards = D.slice(0, 1 + Math.floor(rnd() * 3)).concat([D[3]]);
  const results = cards.map(() => Array.from({ length: n }, () => rnd() < 0.5));
  const rows = [];
  cards.forEach((d, ci) => PLAYERS.forEach((p) => {
    if (rnd() < 0.2) return;                                   // sat this card out
    for (let i = 0; i < n; i++) if (rnd() < 0.8) rows.push(pick(p, d, i, rnd() < 0.5));
  }));
  const tonight = cards[cards.length - 1];
  // Every bout decided, the last one still "in": scored, not finished.
  ctx.EVENTS = cards.map((d, ci) => card(d, results[ci], d === tonight));
  const proj = ctx.beltOnTheLine(rows, null, tonight);
  ctx.EVENTS = cards.map((d, ci) => card(d, results[ci], false));
  const lin = ctx.computeBeltLineage(rows), fin = ctx.beltOnTheLine(rows, null, tonight);
  tries++;
  const holder = lin && lin.holderBase;
  let ok;
  if (proj.state === "none") ok = fin === null && (proj.champ ? holder === proj.champ.base : !holder);
  else if (proj.state === "retain") { ok = holder === proj.champ.base && fin.state === "defended"; retains++; }
  else if (proj.state === "take") { ok = holder === proj.leader.base && fin.state === "won"; changes++; }
  else if (proj.state === "vacate") { ok = !holder && (!proj.champ || fin.state === "vacated"); vacates++; }
  if (ok) agree++;
  else if (agree + 3 > tries) console.error("    mismatch", JSON.stringify({ proj: proj.state, leader: proj.leader, champ: proj.champ, holder, fin }));
}
check("projection equals the lineage's verdict on " + tries + " random cards", agree === tries);
check("…and the random cards cover a change, a defence and a vacancy", changes > 20 && retains > 20 && vacates > 0);

// --- 2. the rules ---------------------------------------------------------
const T = D[1];
const setup = (tonightWinners) => { ctx.EVENTS = [card(D[0], [false, false]), card(T, tonightWinners, true)]; };
// Ann won the belt on D[0] (2 of 2), Bob 1 of 2.
const base = [pick("Ann", D[0], 0, 0), pick("Ann", D[0], 1, 0), pick("Bob", D[0], 0, 0), pick("Bob", D[0], 1, 1)];
setup([false, null]);
let b = ctx.beltOnTheLine(base.concat([pick("Ann", T, 0, 0), pick("Bob", T, 0, 0)]), null, T);
check("walks in with the champ and 0 defenses", b.champ && b.champ.base === "ann" && b.champ.defenses === 0);
check("a tie goes to the champion", b.state === "retain" && b.champPts === 1);
b = ctx.beltOnTheLine(base.concat([pick("Bob", T, 0, 0)]), null, T);
check("a champ with no picks loses to anyone who scores", b.state === "take" && b.leader.base === "bob" && !b.champIn);
b = ctx.beltOnTheLine(base.concat([pick("Ann", T, 0, 1)]), null, T);
check("nobody scoring yet is 'none', not a defence", b.state === "none");
// Two challengers level above the champ: Cat (3 of 3 career) beats Bob (2 of 3).
const tb = base.concat([pick("Cat", D[0], 0, 0), pick("Ann", T, 0, 1), pick("Bob", T, 0, 0), pick("Cat", T, 0, 0)]);
setup([false, null]);
b = ctx.beltOnTheLine(tb, null, T);
check("tied challengers go to career accuracy", b.state === "take" && b.leader.base === "cat" && b.via === "accuracy");
const dh = [pick("Bob", T, 0, 0), pick("Cat", T, 0, 0)];
ctx.EVENTS = [card(T, [false, null], true)];
b = ctx.beltOnTheLine(dh, null, T);
check("a dead heat for a vacant belt leaves it vacant", b.state === "vacate" && !b.champ);
// A room's belt: Ann holds the app's belt, but she isn't in Bob and Cat's room.
setup([false, null]);
const room = { users: ["u-Bob", "u-Cat"] };
b = ctx.beltOnTheLine(base.concat([pick("Ann", T, 0, 0), pick("Cat", T, 0, 0)]), room, T);
check("a room's belt is the room's: its champ, never an outsider", b.champ && b.champ.base === "bob" && b.state === "take" && b.leader.base === "cat"
  && !(b.top || []).some((e) => e.base === "ann"));

// --- 3. the finished card's report ------------------------------------------
ctx.EVENTS = [card(D[0], [false, false]), card(T, [false, false])];
b = ctx.beltOnTheLine(base.concat([pick("Bob", T, 0, 0), pick("Bob", T, 1, 0), pick("Ann", T, 0, 0)]), null, T);
check("a finished card reports who took it from whom", b.state === "won" && b.base === "bob" && /Ann/.test(b.took));
b = ctx.beltOnTheLine(base.concat([pick("Ann", T, 0, 0), pick("Bob", T, 0, 0)]), null, T);
check("…or the defence, numbered", b.state === "defended" && b.base === "ann" && b.defenses === 1);
check("no date, no banner", ctx.beltOnTheLine(base, null, null) === null);

// --- 4. the block -----------------------------------------------------------
const rb = block("room-belt");
check("text only (no innerHTML)", !/innerHTML/.test(rb));
check("the live view renders it", /fnRenderBelt\(\)/.test(html.slice(html.indexOf("function updateFNLive"))));
check("the banner sits in the League tonight panel", /<div class="fnl-panel">\s*<div class="fnl-belt" id="fnl-belt" hidden><\/div>/.test(html));
check("a hidden banner is not shown", html.includes(".fnl-belt[hidden]{display:none}"));
check("it reads the scored rows only through beltOnTheLine", /beltOnTheLine\(_lbRows,/.test(rb) && !/pickPts|_lbScoreUsers|computeBeltLineage\(/.test(rb));

const els = {};
const el = (id) => els[id] || (els[id] = mkEl(id));
function mkEl(id) {
  const e = { id, hidden: true, className: "", children: [], _t: "", offsetWidth: 1,
    classList: { add(c) { e.className += " " + c; } }, appendChild(c) { e.children.push(c); return c; } };
  Object.defineProperty(e, "textContent", { get() { return e._t + e.children.map((c) => c.textContent).join("|"); }, set(v) { e._t = v; e.children = []; } });
  return e;
}
const uctx = vm.createContext({ console, String, Array, Object, Math, JSON,
  document: { getElementById: el, createElement: () => mkEl() },
  fnEv: null, fnFights: [], _lbRows: null, _lbGen: 1, SPORT: "ufc", curSport: () => uctx.SPORT,
  _curRoom: () => uctx.__room, __room: null,
  boutDecided: (f) => !!(f && (f.winner || f.state === "post")),
  _fnNameShort: (n) => String(n).replace(/^\S+\s+/, ""),
  _eventFinished: (d) => ctx._eventFinished(d), beltOnTheLine: (r, s, d) => ctx.beltOnTheLine(r, s, d) });
vm.runInContext(rb, uctx);
const banner = el("fnl-belt");
uctx.fnRenderBelt();
check("no live card: the banner hides", banner.hidden === true);
setup([false, null]);
uctx.fnEv = ctx.EVENTS[1]; uctx.fnFights = ctx.EVENTS[1].fights;
uctx.fnRenderBelt();
check("no picks read yet: the banner hides", banner.hidden === true);
uctx._lbRows = base.concat([pick("Bob", T, 0, 0)]);
uctx.fnRenderBelt();
check("a challenger ahead: 'takes it as it stands', in the take style",
  !banner.hidden && /Bob takes it as it stands · 1 to the champ's 0/.test(banner.textContent) && /take/.test(banner.className));
check("…with the champ and the defense on the line", /Champ: Ann · defense #1 tonight/.test(banner.textContent) && /0 DEF/.test(banner.textContent));
uctx._lbRows = base.concat([pick("Bob", T, 0, 0), pick("Ann", T, 0, 0)]);
uctx.fnRenderBelt();
check("the champ draws level: 'Retains', and the banner glows for the swing",
  /Retains as it stands · 1 to Bob's 1/.test(banner.textContent) && /flip/.test(banner.className));
// A refetch with the same number of rows but different contents (a nickname
// change rewrites old picks) must not reuse the cached banner.
uctx._lbRows = base.concat([pick("Bob", T, 0, 0), pick("Ann", T, 0, 0)]).map((p) => p.nickname === "🥊 Bob" ? { ...p, nickname: "🥊 Bo" } : p);
uctx.fnRenderBelt();
check("a refetch with as many rows but new contents recomputes the banner", /to Bo's 1/.test(banner.textContent));
uctx.__room = { id: "r1", name: "Jordan's <b>crew</b>", members: ["u-Ann", "u-Bob"] }; uctx._lbGen = 3;
uctx.fnRenderBelt();
check("in a room: the room's name, as text, in the title", banner.textContent.startsWith("🏆 Jordan's <b>crew</b> title"));
uctx.SPORT = "pfl"; uctx._lbGen = 4;
uctx.fnRenderBelt();
check("another sport's board: no UFC belt", banner.hidden === true);

if (failures) { console.error("check:belt: " + failures + " failed"); process.exit(1); }
console.log("check:belt: ok");
