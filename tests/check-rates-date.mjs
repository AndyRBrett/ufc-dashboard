// check:ratesdate — each fighter's stats date on the Live tab's Tale of the
// Tape, the Fantasy fighter card, the Profile modal and the Compare sheet.
//
// Guards ratesDateNote and _tapeRatesNotes: a fighter with a saved rates date
// reads "as of <date>" (flagged when they've fought since), one with rates but
// no saved date reads "date unavailable", one with no rates gets no line, a
// tape with no strike or takedown rows gets no lines, and both tapes and the
// Fantasy card call the helpers.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const slice = (from, to) => {
  const a = html.indexOf(from), b = html.indexOf(to, a);
  if (a < 0 || b < 0) { console.error("  ✗ block not found: " + from); process.exit(1); }
  return html.slice(a, b);
};
const src = slice("function noRates(s)", "// Stat value for display") +
            slice("var _TAPE_RATE_ROWS", "// In the live view the tape sits folded");

function el() { return { kids: [], className: "", textContent: "", appendChild(k) { this.kids.push(k); } }; }
const STATS = {
  "Dated Fighter": { slpm: 4.1, acc: 50, td: 1.2, tdd: 70, rates_at: "2026-11-26", fetched_at: "2026-12-05T00:00:00Z" },
  "Stale Fighter": { slpm: 3.0, acc: 45, td: 0, tdd: 60, rates_at: "2026-10-01", rates_stale: true, fetched_at: "2026-12-05T00:00:00Z" },
  "Undated Fighter": { slpm: 5.2, acc: 48, td: 2.0, tdd: 80, fetched_at: "2026-12-05T00:00:00Z" },
  "New Fighter": { fetched_at: "2026-12-05T00:00:00Z" },
};
const ctx = { document: { createElement: () => el() }, FIGHTER_STATS: STATS, Date };
vm.createContext(ctx);
vm.runInContext(src + "\nfunction stOf(f){return f.s||(FIGHTER_STATS[f.n]||null);}", ctx);
const now = Date.parse("2026-12-05T12:00:00Z");

check("saved date reads as of", ctx.ratesDateNote(STATS["Dated Fighter"], now) === "Strike and takedown numbers as of Nov 26, 2026");
check("stale date is flagged", ctx.ratesDateNote(STATS["Stale Fighter"], now) === "Strike and takedown numbers as of Oct 1, 2026, before their latest fight");
check("rates with no date read date unavailable", ctx.ratesDateNote(STATS["Undated Fighter"], now) === "Strike and takedown numbers (date unavailable)");
check("no rates, no line", ctx.ratesDateNote(STATS["New Fighter"], now) === "");
check("no stats, no line", ctx.ratesDateNote(null, now) === "");

const f = { f1: { n: "Dated Fighter" }, f2: { n: "Undated Fighter" } };
let box = el();
ctx._tapeRatesNotes(box, f, [["Height", "6'0\"", "5'11\""], ["Str / Min", "4.1", "5.2"]]);
check("tape with rate rows gets a line per fighter", box.kids.length === 2);
check("tape line names the fighter and date", box.kids[0].textContent === "Dated Fighter: strike and takedown numbers as of Nov 26, 2026.");
check("tape line says date unavailable", box.kids[1].textContent === "Undated Fighter: strike and takedown numbers (date unavailable).");
check("tape lines use the asof class", box.kids.every((k) => k.className === "fnl-tape-asof"));
box = el();
ctx._tapeRatesNotes(box, f, [["Height", "6'0\"", "5'11\""], ["Reach", "74\"", "72\""]]);
check("tape with no rate rows gets no lines", box.kids.length === 0);
box = el();
ctx._tapeRatesNotes(box, { f1: { n: "New Fighter" }, f2: { n: "Dated Fighter" } }, [["TD Def", "—", "70%"]]);
check("fighter with no rates is skipped", box.kids.length === 1 && box.kids[0].textContent.startsWith("Dated Fighter"));

const tape = slice("function fnRenderTape(f)", "\n}\n");
check("Live tape calls _tapeRatesNotes", tape.includes("_tapeRatesNotes(el,f,rows)"));
check("pick-view tape calls _tapeRatesNotes", html.includes("_tapeAppend(tape,rows);_tapeRatesNotes(tape,f,rows);"));
const card = slice("function _fzFighterCard(", "function openFantasy(");
check("Fantasy card shows ratesDateNote", /ratesDateNote\(st\)/.test(card) && card.includes('"fz-fc-asof"'));
check("styles exist", html.includes(".fnl-tape-asof{") && html.includes(".fz-fc-asof{"));

// Profile and Compare: same words, and an undated fighter is no longer silent.
check("profile line: saved date", ctx.statsDateLine(STATS["Dated Fighter"], now) === "Strike and takedown numbers as of Nov 26, 2026");
check("profile line: undated rates say date unavailable", ctx.statsDateLine(STATS["Undated Fighter"], now) === "Strike and takedown numbers (date unavailable)");
check("profile line: no rates and fresh entry, no line", ctx.statsDateLine(STATS["New Fighter"], now) === "");
check("profile line: no rates but an old entry says when it last updated",
  ctx.statsDateLine({ fetched_at: "2026-10-01T00:00:00Z" }, now) === "Stats last updated Oct 1, 2026");
check("Profile modal uses statsDateLine", html.includes("var _asOf=statsDateLine(s);"));
check("Compare sheet uses statsDateLine", html.includes("forEach(function(p){var a=statsDateLine(p[1]);"));

if (failures) { console.error(failures + " failed"); process.exit(1); }
console.log("rates date checks passed");
