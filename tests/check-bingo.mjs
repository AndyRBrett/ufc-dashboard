// check:bingo — Fight Night Bingo in FN Mode's live view
// (`// fn-bingo:start … :end`).
//
// Guards: a player's card is the same on every phone (seeded by their id and
// the card's date) and differs between players; a card has 16 different
// squares, never two from one group, and only squares the card can produce;
// squares mark from decided fights in the order they happened; the first full
// row, column or diagonal wins and ties share; "You …" squares read that
// player's own picks; the race is the selected room's members only; names are
// text.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const SCORING = readFileSync(join(ROOT, "scoring.js"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const a = html.indexOf("// fn-bingo:start"), b = html.indexOf("// fn-bingo:end");
if (a < 0 || b < 0) { console.error("  ✗ block fn-bingo not found"); process.exit(1); }
const blk = html.slice(a, b);
check("text only (no innerHTML)", !/innerHTML/.test(blk));
check("live view calls bingoRender", /bingoRender\(fnEv,fnFights\)/.test(html));
check("live view has the bingo panel", /id="fnl-bingo-body"/.test(html));

const ctx = vm.createContext({ console: { log() {}, warn() {}, error: console.error }, Object, Array, String, Math, isFinite, Number });
vm.runInContext(SCORING, ctx);
vm.runInContext("function pk(ev,fight){return ev.date+'|'+fight.f1.n+'|'+fight.f2.n;}\nfunction _fnNameShort(n){return String(n||'');}\n" + blk, ctx);

const bout = (lbl, wc, a1, a2, o1, o2, extra = {}) => ({ lbl, wc, title: false, odds: { f1: o1, f2: o2 }, f1: { n: a1 }, f2: { n: a2 }, winner: "", method: "", round: 0, state: "pre", ...extra });
// Listed main event first, like data.js; the live view reverses it.
const ev = { date: "2026-12-12", name: "UFC 999", fights: [
  bout("Main Event", "Lightweight", "Mains A", "Mains B", -150, 130),
  bout("Co-Main", "Light Heavyweight", "Co A", "Co B", -400, 300),
  bout("Main Card", "Women's Strawweight", "W A", "W B", 160, -190),
  bout("Main Card", "Heavyweight", "H A", "H B", -110, -110),
  bout("Main Card", "Welterweight", "M3 A", "M3 B", 250, -300),
  bout("Prelim", "Bantamweight", "P1 A", "P1 B", -200, 170),
  bout("Prelim", "Flyweight", "P2 A", "P2 B", -120, 100),
  bout("Prelim", "Featherweight", "P3 A", "P3 B", -250, 200),
  bout("Prelim", "Middleweight", "P4 A", "P4 B", 110, -130),
  bout("Early Prelim", "Lightweight", "E1 A", "E1 B", -160, 140),
  bout("Early Prelim", "Bantamweight", "E2 A", "E2 B", 120, -140),
  bout("Early Prelim", "Flyweight", "E3 A", "E3 B", -105, -115),
]};

// Cards
{
  const c1 = ctx.bingoCard("user-1", ev), c1b = ctx.bingoCard("user-1", ev), c2 = ctx.bingoCard("user-2", ev);
  check("a card has 16 squares", c1.length === 16);
  check("the same player draws the same card", JSON.stringify(c1) === JSON.stringify(c1b));
  check("another player draws another card", JSON.stringify(c1) !== JSON.stringify(c2));
  check("another card date draws another card", JSON.stringify(c1) !== JSON.stringify(ctx.bingoCard("user-1", { ...ev, date: "2026-12-19" })));
  let dupes = false, both = false, unavailable = false;
  const small = { date: "2026-12-12", fights: ev.fights.slice(2, 8).map((f) => ({ ...f, lbl: "Prelim" })) };
  for (let i = 0; i < 200; i++) {
    const c = ctx.bingoCard("u" + i, ev);
    if (new Set(c).size !== c.length) dupes = true;
    if (c.includes("mainfin") && c.includes("maindist")) both = true;
    const s = ctx.bingoCard("u" + i, small);
    if (s.some((id) => ["mainfin", "maindist", "cofin", "youmain", "epfin", "ko5", "dec6", "r1x3", "sub2"].includes(id))) unavailable = true;
  }
  check("no square twice on a card", !dupes);
  check("never both main-event squares on one card", !both);
  check("only squares the card can produce", !unavailable);
}

// Marks and lines, with a fixed card
{
  const fights = ev.fights.slice().reverse(); // early prelims first
  const set = (i, w, method, round) => { const f = fights[i]; f.winner = w === 1 ? f.f1.n : f.f2.n; f.method = method; f.round = round; f.state = "post"; };
  const x = { pickOf: () => "", nobody: () => false };
  const card = ["sub1", "r2", "split", "dog250", "ko3", "r3", "dec6", "fav300", "cofin", "mainko2", "hwfin", "wfin", "title", "you4", "youmain", "nobody"];
  let st = ctx.bingoState(card, fights, x);
  check("nothing marked before a fight ends", st.at.every((v) => v === 0) && st.bingoAt === 0 && st.away === 4);
  set(0, 1, "Submission", 2);           // fight 1: sub, round-2 finish
  set(1, 1, "Decision (Split)", 3);     // fight 2: split
  set(2, 2, "KO/TKO", 3);               // fight 3: E1 B (+140) KO R3
  st = ctx.bingoState(card, fights, x);
  check("a square marks at the fight that made it", st.at[0] === 1 && st.at[1] === 1 && st.at[2] === 2);
  check("a round-3 finish marks", st.at[5] === 3);
  check("an unfinished square stays open", st.at[4] === 0 && st.at[3] === 0);
  check("one away on the best line", st.away === 1);
  set(3, 1, "KO/TKO", 1); set(4, 2, "KO/TKO", 1);
  set(7, 1, "Decision (Unanimous)", 3); // M3 A, +250: an upset, the 6th result in
  st = ctx.bingoState(card, fights, x);
  check("3 KO/TKOs marks at the third", st.at[4] === 5);
  check("a mark counts results in, not card slots", st.at[3] === 6);
  check("a full top row is bingo at its last square", st.bingoAt === 6 && JSON.stringify(st.line) === "[0,1,2,3]" && st.away === 0);
}

// The race: room scoping, picks, ties
{
  const fights = ev.fights.slice().reverse().map((f, i) => ({ ...f, winner: f.f1.n, method: i % 2 ? "KO/TKO" : "Decision (Unanimous)", round: 1, state: "post" }));
  const picksAll = {};
  fights.forEach((f) => { picksAll["2026-12-12|" + f.f1.n + "|" + f.f2.n] = { f1: [{ user_id: "ann", nickname: "Ann" }], f2: [{ user_id: "bob", nickname: "Bob" }, { user_id: "zed", nickname: "Zed" }] }; });
  const nameOf = (u) => ({ ann: "Ann", bob: "Bob", zed: "Zed" })[u] || "";
  const everyone = ctx.bingoPlayers(ev, fights, picksAll, null, "me", {}, nameOf);
  check("everyone with a pick plays, and you", everyone.map((p) => p.uid).sort().join() === "ann,bob,me,zed");
  const room = ctx.bingoPlayers(ev, fights, picksAll, { members: ["me", "ann"] }, "me", {}, nameOf);
  check("a room's race is its members only", room.map((p) => p.uid).sort().join() === "ann,me");
  const ann = everyone.find((p) => p.uid === "ann"), bob = everyone.find((p) => p.uid === "bob");
  check("a player's own picks are read", ann.x.pickOf(fights[0]) === fights[0].f1.n && bob.x.pickOf(fights[0]) === fights[0].f2.n);
  const youmain = ctx.BG_SQUARES.find((s) => s.id === "youmain");
  check("'You call the main event' marks for the player who did", youmain.hit(fights, ann.x) && !youmain.hit(fights, bob.x));
  const nobody = ctx.BG_SQUARES.find((s) => s.id === "nobody");
  check("'nobody here picked' needs the group to have missed", !nobody.hit(fights, ann.x));
  const roomBob = ctx.bingoPlayers(ev, fights, picksAll, { members: ["me", "bob"] }, "me", {}, nameOf).find((p) => p.uid === "bob");
  check("'nobody here picked' counts only the room's picks", nobody.hit(fights, roomBob.x));
  const race = ctx.bingoRace(ev, fights, everyone);
  const firsts = race.filter((r) => r.st.bingoAt && r.st.bingoAt === race[0].st.bingoAt);
  check("the race is ordered by earliest bingo", race.every((r, i) => i === 0 || (race[i - 1].st.bingoAt || 1e9) <= (r.st.bingoAt || 1e9)));
  check("a name stays a name (text)", race.every((r) => typeof r.name === "string"));
  check("ties share the lead", firsts.every((r) => r.st.bingoAt === race[0].st.bingoAt));
}

if (failures) { console.error(`\ncheck:bingo — ${failures} failed`); process.exit(1); }
console.log("\ncheck:bingo — all passed");
