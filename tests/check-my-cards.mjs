// Guard: My Cards must tell a player about each card exactly the way the
// board scored it.
//
// My Cards is a fourth reader of the pick rows (after the board, the card
// recap and Year Wrapped), so its failure mode is theirs: drift. A sheet that
// says 4/5 and #1 while the board scoped to that card says 3/5 and #2, counts
// a card still in progress as your best night, or puts someone else's card in
// your history doesn't throw. It just says something false about you. So this
// runs the REAL scoring (fighter-names + pick-match blocks, _eventFinished,
// _lbScoreUsers, boardStandings and the recap helpers) under myCardHistory
// and checks its answers against the board, then checks the wiring.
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
  if (a < 0 || b < 0) {
    console.error(`  ✗ index.html: no // ${name}:start … // ${name}:end block — renamed or removed?`);
    process.exit(1);
  }
  return html.slice(a, b);
}
function fn(name) {
  const a = html.indexOf(`function ${name}(`);
  if (a < 0) { console.error(`  ✗ index.html: function ${name} not found`); process.exit(1); }
  let i = html.indexOf("{", a), depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(a, i + 1);
  }
  throw new Error("unbalanced " + name);
}

const DAY = 86400000;
const splitNick = (n) => ({ name: String(n || "").replace(/^\S+\s+/, "") });
const ctx = vm.createContext({
  console: { log() {}, warn() {}, error: console.error },
  String, Object, Array, JSON, Math, Date, isFinite,
  DAY_MS: DAY, EVENTS: [], RESULTS_ARCHIVE: {}, lbScope: "all", MAIN_CARD_BOUTS: 5,
  USER_ID: null, splitNick,
});
vm.runInContext(block("fighter-names"), ctx);
vm.runInContext(block("pick-match"), ctx);
vm.runInContext(fn("_eventFinished"), ctx);
vm.runInContext(fn("_isUfcRow"), ctx);
vm.runInContext(fn("_lbScoreUsers"), ctx);
vm.runInContext(fn("standingsKeep") + fn("boardStandings"), ctx);
vm.runInContext(block("card-recap"), ctx);
vm.runInContext(block("my-cards"), ctx);
vm.runInContext(block("my-fighters"), ctx);

const bout = (a, b, winner, odds) => ({
  f1: { n: a }, f2: { n: b }, winner: winner || "", state: winner ? "post" : "pre",
  method: winner ? "KO/TKO" : "", odds: odds || null,
});
const pick = (who, date, a, b, p, extra) =>
  Object.assign({ nickname: "🥊 " + who, event_date: date, f1: a, f2: b, pick: p, event_name: "Row name " + date }, extra || {});

// Dates are fixed, never today's: a "live" card is one with a bout still to
// go and a date far ahead, so _eventFinished can't call it old.
const OLD = "2025-11-01", C1 = "2026-09-26", C2 = "2026-10-03", LIVE = "2099-01-03";
ctx.RESULTS_ARCHIVE = { [OLD]: { name: "UFC Archived Night", fights: [
  { f1: "Z1", f2: "Y1", winner: "Z1", method: "KO/TKO" },
  { f1: "Z2", f2: "Y2", winner: "Z2", method: "KO/TKO" },
] } };
ctx.EVENTS = [
  { name: "UFC Fight Night: One", date: C1, fights: [
    bout("A1", "B1", "A1", { f1: -200, f2: 170 }),
    bout("A2", "B2", "B2", { f1: -300, f2: 260 }),   // B2 is the +260 underdog
    bout("A3", "B3", "A3"),
  ] },
  { name: "UFC 331: Two", date: C2, fights: [
    bout("C1", "D1", "C1"), bout("C2", "D2", "D2"), bout("C3", "D3", "C3"),
  ] },
  { name: "UFC 999: Live", date: LIVE, fights: [
    bout("E1", "F1", "E1"), bout("E2", "F2", ""),
  ] },
];

const rows = [
  // Archived card: Ann 2/2, Bob 0/2.
  pick("Ann", OLD, "Z1", "Y1", "Z1"), pick("Ann", OLD, "Z2", "Y2", "Z2"),
  pick("Bob", OLD, "Z1", "Y1", "Y1"), pick("Bob", OLD, "Z2", "Y2", "Y2"),
  // Card 1: Ann perfect with the dog and a hit lock, Bob 1/3, Cat 3/3 without the dog.
  pick("Ann", C1, "A1", "B1", "A1", { method: "KO/TKO", confidence: 1 }),
  pick("Ann", C1, "A2", "B2", "B2"), pick("Ann", C1, "A3", "B3", "A3"),
  pick("Bob", C1, "A1", "B1", "A1"), pick("Bob", C1, "A2", "B2", "A2"), pick("Bob", C1, "A3", "B3", "B3"),
  pick("Cat", C1, "A1", "B1", "A1"), pick("Cat", C1, "A2", "B2", "B2"), pick("Cat", C1, "A3", "B3", "A3"),
  // Card 2: Ann 1/3, Bob 2/3, Cat 2/3 (Bob and Cat tie for first).
  pick("Ann", C2, "C1", "D1", "C1"), pick("Ann", C2, "C2", "D2", "C2"), pick("Ann", C2, "C3", "D3", "D3"),
  pick("Bob", C2, "C1", "D1", "C1"), pick("Bob", C2, "C2", "D2", "D2"), pick("Bob", C2, "C3", "D3", "D3"),
  pick("Cat", C2, "C1", "D1", "C1"), pick("Cat", C2, "C2", "D2", "D2"), pick("Cat", C2, "C3", "D3", "D3"),
  // Live card: Ann 1/1 so far with one bout to go.
  pick("Ann", LIVE, "E1", "F1", "E1"), pick("Ann", LIVE, "E2", "F2", "E2"),
  // Another promotion's pick never reaches the UFC history.
  pick("Ann", "2026-10-01", "P1", "Q1", "P1", { promotion: "pfl" }),
  // Dee only ever picked a card Ann didn't: none of it is Ann's.
  pick("Dee", "2026-10-10", "G1", "H1", "G1"),
];

const h = ctx.myCardHistory(rows, "ann");
const byDate = (d) => h.cards.find((c) => c.date === d);
const boardFor = (d, base) => {
  const b = ctx.boardStandings(ctx._recapBoardOrder(rows), { date: d });
  const me = b.find((u) => ctx._lbBaseName(u.nickname) === base);
  return { b, me, pts: ctx.userPts(me), rank: 1 + b.filter((v) => ctx.userPts(v) > ctx.userPts(me)).length };
};

// --- which cards ---------------------------------------------------------
check("only cards this player picked on, oldest first, other promotions left out",
  JSON.stringify(h.cards.map((c) => c.date)) === JSON.stringify([OLD, C1, C2, LIVE]));
check("nobody with no picks has a history", ctx.myCardHistory(rows, "nobody") === null && ctx.myCardHistory(rows, "") === null);
check("another player's card never shows up in yours", !h.cards.some((c) => c.date === "2026-10-10"));
check("an archived card keeps its name", byDate(OLD).evName === "UFC Archived Night");
check("a card in EVENTS uses the card's own name", byDate(C1).evName === "UFC Fight Night: One");

// --- every number is the board's number for that card ----------------------
for (const d of [OLD, C1, C2]) {
  const c = byDate(d), b = boardFor(d, "ann");
  check(`${d}: points equal the card-scoped board`, c.pts === b.pts);
  check(`${d}: record equals the board`, c.correct === b.me.correct && c.total === b.me.picks.filter((p) => p.result !== null).length);
  check(`${d}: finish equals the board (ties share a rank) and the field size`, c.rank === b.rank && c.of === b.b.length);
}
check("every player's card rank matches the board, not just yours",
  ["bob", "cat"].every((x) => ctx.myCardHistory(rows, x).cards.filter((c) => c.final).every((c) => c.rank === boardFor(c.date, x).rank)));
check("a tie for first is two card wins, not one", ctx.myCardHistory(rows, "bob").cards.find((c) => c.date === C2).rank === 1 &&
  ctx.myCardHistory(rows, "cat").cards.find((c) => c.date === C2).rank === 1);
check("the underdog and the lock are counted on the card they landed", byDate(C1).dogs === 1 && byDate(C1).locks === 1 && byDate(C1).locksHit === 1);
check("a perfect card is flagged", byDate(C1).perfect === true && byDate(C2).perfect === false);

// --- a card still going ---------------------------------------------------
const live = byDate(LIVE);
check("a card in progress is marked live", live.final === false && live.correct === 1 && live.picks === 2);
check("a card in progress stays out of the totals", h.played === 3 && h.correct === 2 + 3 + 1 && h.total === 2 + 3 + 3);
check("the pick rate is the scored cards' rate", h.acc === Math.round(6 / 8 * 100));
check("the running pick rate is cumulative, card by card",
  byDate(OLD).runAcc === 100 && byDate(C1).runAcc === 100 && byDate(C2).runAcc === Math.round(6 / 8 * 100) && live.runAcc === byDate(C2).runAcc);
check("best card is a finished card, the most points", h.best.date === C1 && h.best.pts === byDate(C1).pts);
check("wins and top 3s count finished cards", h.wins === 2 && h.podiums === 3 && h.perfect === 1);
check("average finish is the finished cards' average", h.avgFinish === Math.round((1 + 1 + 3) / 3 * 10) / 10);

// --- your fighters (lucky charm, kryptonite, most picked) -----------------
{
  const fl = ctx.myFighterLedger(h);
  check("your fighters read only finished cards' scored picks (8, never the live card)",
    fl.picks === 8 && !fl.top.some((m) => /E1|E2/.test(m.name)));
  check("one win isn't a lucky charm and one loss isn't kryptonite", fl.lucky === null && fl.bane === null);
  const rp = (date, f1, f2, pick, result) => ({ f1, f2, pick, result });
  const synth = { cards: [
    { date: "2026-01-01", resolved: [rp(0, "Ilia Topuria", "Max Holloway", "Ilia Topuria", true), rp(0, "Sean O'Malley", "Merab Dvalishvili", "Sean O'Malley", false)] },
    { date: "2026-03-01", resolved: [rp(0, "Ilia Topuria", "Charles Oliveira", "ilia topuria", true), rp(0, "Merab Dvalishvili", "Cory Sandhagen", "Cory Sandhagen", false)] },
    { date: "2026-05-01", resolved: [rp(0, "Alex Pereira", "Ilia Topuria", "Ilia Topuria", true), rp(0, "Jon Jones", "Tom Aspinall", "Jon Jones", null)] },
    { date: "2026-07-01", resolved: [] },
  ] };
  const sl = ctx.myFighterLedger(synth);
  check("the lucky charm is your unbeaten pick with 2+ wins, names matched the board's way",
    sl.lucky && sl.lucky.name === "Ilia Topuria" && sl.lucky.wins === 3 && sl.lucky.losses === 0);
  check("kryptonite is the fighter who beat your pick twice", sl.bane && sl.bane.name === "Merab Dvalishvili" && sl.bane.times === 2);
  check("a draw or no contest counts for nothing", sl.picks === 5 && !sl.top.some((m) => m.name === "Jon Jones"));
  check("most picked comes first, with your record", sl.top[0].name === "Ilia Topuria" && sl.top[0].picks === 3);
  ctx.setNameAliases({ "Nicole Caliari": "Nicolle Caliari" });
  const al = ctx.myFighterLedger({ cards: [
    { date: "2026-02-01", resolved: [rp(0, "Nicole Caliari", "A B", "Nicole Caliari", true), rp(0, "Nicole Caliari", "C D", "C D", false)] },
    { date: "2026-04-01", resolved: [rp(0, "Nicolle Caliari", "E F", "Nicolle Caliari", true), rp(0, "G H", "Nicolle Caliari", "G H", false)] },
  ] });
  ctx.setNameAliases(null);
  check("a corrected spelling is one fighter (FIGHTER_ALIASES), for picks and kryptonite",
    al.top[0].picks === 2 && al.top[0].wins === 2 && al.lucky && al.lucky.name === "Nicolle Caliari" && al.bane && al.bane.times === 2);
  check("no scored picks, no section", ctx.myFighterLedger({ cards: [{ date: "x", resolved: [] }] }) === null && ctx.myFighterLedger(null) === null);
  check("the sheet shows your fighters, as text", /myFighterLedger\(h\)/.test(fn("renderMyCards")) && !/innerHTML/.test(block("my-fighters")));
}

// --- wiring ----------------------------------------------------------------
const ui = block("my-cards-ui");
check("the sheet writes text only, never markup", !/innerHTML|insertAdjacentHTML|outerHTML/.test(ui + block("my-cards")));
check("it reads the same rows Wrapped reads", /var rows=_wrRows\(\)/.test(fn("openMyCards")));
check("the sheet exists with an X, a backdrop close and a dialog role",
  /id="mc-overlay" onclick="if\(event\.target===this\)closeMyCards\(\)"/.test(html) &&
  /id="mc-panel" role="dialog" aria-modal="true" aria-labelledby="mc-heading"/.test(html) &&
  /id="mc-close-btn" onclick="closeMyCards\(\)" aria-label="Close"/.test(html));
{
  const esc = (html.match(/var _escClosers=\[[\s\S]*?\n\];/) || [""])[0];
  const mi = esc.indexOf("mc-overlay"), li = esc.indexOf("lbPanel");
  check("Escape closes My Cards before the board beneath it", mi >= 0 && li > mi);
}
check("the scroll lock is only released if My Cards took it",
  /_mcLocked=document\.body\.style\.position!=="fixed"/.test(fn("openMyCards")) && /if\(_mcLocked\)unlockScroll\(\)/.test(fn("closeMyCards")));
check("Tab stays inside the sheet (a trap on the panel, both directions)",
  /id="mc-panel"[^>]*onkeydown="_mcTrapFocus\(event\)"/.test(html) &&
  /e\.shiftKey\)\{if\(a===first[\s\S]*last\.focus\(\)[\s\S]*a===last[\s\S]*first\.focus\(\)/.test(fn("_mcTrapFocus")));
check("focus returns to where it was on close", /_mcPrevFocus\.focus\(\)/.test(fn("closeMyCards")));
check("a finished card opens its recap", /closeMyCards\(\);openCardRecap\(c\.date\)/.test(ui) && /canOpen=c\.final&&!!_recapEvent\(c\.date\)/.test(ui));
check("reachable from the leaderboard", /openMyCards\(\)/.test(fn("loadLeaderboard")));
check("reachable from the More menu", /id="myCardsBtn"[^>]*openMyCards\(\)/.test(html));

if (failures) { console.error(`\ncheck:mycards — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:mycards — all good");
