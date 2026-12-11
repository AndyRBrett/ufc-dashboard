// Guard: the first card guide offers a bout that can still be picked, says
// truthfully when it locks, re-checks the lock where the pick is made, and
// stays switched off through UFC 335.
//
// The guide sits on the fight-night path (join a room, make a pick), so the
// ways it can hurt are quiet ones: offering a bout that already locked, so a
// new player's first tap is a "Picks are locked" toast; saying "locks at 9"
// for a fight that locks when the one before it ends; letting a pick through
// after the bout locked while the sign-in sheet was up; or switching itself
// on during a card. This runs the real fcgNextOpen and fcgLockText over the
// real segment helpers, then checks the wiring.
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

const ctx = vm.createContext({ String, Object, Array, JSON, Math, Date, localStorage: { getItem: () => null } });
vm.runInContext(["isMainCardBout", "isEarlyPrelimBout", "boutSegmentKey", "segmentRunOrder", "boutDecided", "boutSegmentTime"].map(fn).join("\n"), ctx);
vm.runInContext(block("first-card"), ctx);

const bout = (a, b, lbl, winner) => ({ f1: { n: a }, f2: { n: b }, lbl, winner: winner || "", state: winner ? "post" : "pre" });
// A PPV, top of the card first, as data.js lists it.
const ppv = { name: "UFC 335: Oliveira vs. Lopes", date: "2026-12-12", time: "21:00", prelimTime: "19:00", earlyPrelimTime: "17:00", fights: [
  bout("Charles Oliveira", "Diego Lopes", "Main Event"),
  bout("Co A", "Co B", "Co-Main"),
  bout("Main A", "Main B", "Main Card"),
  bout("Pre A", "Pre B", "Prelim"),
  bout("Pre C", "Pre D", "Prelim"),
  bout("Early A", "Early B", "Early Prelim"),
] };
const next = { name: "UFC Fight Night: Next", date: "2026-12-19", time: "19:00", prelimTime: "16:00", fights: [bout("N1", "N2", "Main Event")] };
const lockedSet = (...names) => (ev, f) => names.includes(f.f1.n);

// --- which bout ------------------------------------------------------------
check("before the card: the main event", JSON.stringify(ctx.fcgNextOpen([ppv, next], () => false)) === '{"ei":0,"fi":0}');
check("a locked bout is skipped for the next open one, top of the card down",
  JSON.stringify(ctx.fcgNextOpen([ppv, next], lockedSet("Charles Oliveira", "Co A"))) === '{"ei":0,"fi":2}');
check("a finished bout is skipped even if the lock rule says open",
  JSON.stringify(ctx.fcgNextOpen([{ ...ppv, fights: [bout("X", "Y", "Main Event", "X"), ppv.fights[1]] }], () => false)) === '{"ei":0,"fi":1}');
check("a card that is all locked moves on to the next card",
  JSON.stringify(ctx.fcgNextOpen([ppv, next], (ev) => ev === ppv)) === '{"ei":1,"fi":0}');
check("nothing open anywhere is null, not a locked bout", ctx.fcgNextOpen([ppv, next], () => true) === null);
check("a bout with a fighter missing is never offered",
  ctx.fcgNextOpen([{ ...ppv, fights: [{ f1: { n: "Solo" }, lbl: "Main Event" }] }], () => false) === null);

// --- when it locks -----------------------------------------------------------
const fmt = (ms) => "T" + ms;
const segAt = { "17:00": 1700, "19:00": 1900, "21:00": 2100 };
const deps = (server) => ({ serverMs: () => server, segMs: (ev, t) => (t in segAt ? segAt[t] : null), fmt });
check("the server's lock time wins when it has one", ctx.fcgLockText(ppv, ppv.fights[0], deps(4242)) === "Locks at T4242.");
check("a segment opener locks at its bell (the main card's opener)",
  ctx.fcgLockText(ppv, ppv.fights[2], deps(null)) === "Locks at T2100, when the main card starts.");
check("the early prelims' opener locks at the early bell",
  ctx.fcgLockText(ppv, ppv.fights[5], deps(null)) === "Locks at T1700, when the early prelims start.");
check("the main event locks when the fight before it ends, not at the main card's bell",
  ctx.fcgLockText(ppv, ppv.fights[0], deps(null)) === "Locks when the fight before it ends. The main card starts at T2100.");
check("a later prelim says the same, with the prelims' bell",
  ctx.fcgLockText(ppv, ppv.fights[3], deps(null)) === "Locks when the fight before it ends. The prelims start at T1900.");
check("no clock on the card: no made-up time",
  ctx.fcgLockText({ ...ppv, time: "TBD" }, ppv.fights[2], { ...deps(null), segMs: () => null }) === "Locks when the main card starts.");

// --- the switch --------------------------------------------------------------
// Switched ON Fri Dec 11, 2026 at Andy's word. Flip this check with the switch.
check("FIRST_CARD_GUIDE ships on", /\nvar FIRST_CARD_GUIDE=true;\n/.test(block("first-card")) && ctx.FIRST_CARD_GUIDE === true && ctx._fcgOn() === true);
ctx.FIRST_CARD_GUIDE = false;
check("off means off: no preview flag, no guide", ctx._fcgOn() === false);
ctx.localStorage = { getItem: (k) => (k === "ufc_fc_preview" ? "1" : null) };
check("the localStorage preview turns it on for one phone", ctx._fcgOn() === true);
check("a guide that throws can't undo a join", /try\{firstCardGuideAfterJoin\(r\);\}catch\(e\)/.test(fn("joinRoom")));
check("the switch can't be turned on by a date or a remote value", !/Date\.now|new Date|fetch\(/.test(fn("_fcgOn")));

// --- wiring ----------------------------------------------------------------
const ui = block("first-card-ui");
const after = fn("firstCardGuideAfterJoin");
check("joining asks the guide, and the guide returns at once when off",
  /toast\("Joined "\+r\.name\+" 👥"\);[\s\S]{0,120}firstCardGuideAfterJoin\(r\);/.test(fn("joinRoom")) && /^function firstCardGuideAfterJoin\(r\)\{\s*if\(!_fcgOn\(\)\)return;/.test(after));
check("it only opens for someone with no pick on that card, and never over another sheet",
  /_fcgHasPicks\(EVENTS\[at\.ei\]\)\)return/.test(after) && /_anyOverlayOpen\(\)/.test(after));
{
  const tap = fn("_fcgTap");
  const cb = tap.slice(tap.indexOf("checkName(function(){"));
  check("the tap checks the lock before sign-in", /fightLocked\(b\.ev,b\.f\)\)\{_fcgReroute\(\);return;\}/.test(tap.slice(0, tap.indexOf("checkName("))));
  check("and again inside the sign-in callback, routing to the next open bout", /fightLocked\(b\.ev,b\.f\)\)\{_fcgReroute\(\);return;\}/.test(cb));
  check("the pick goes through the app's own pick(), never a second write", /pick\(ri,side\)/.test(cb) && !/syncPick|rest\/v1\/picks\?on_conflict/.test(ui));
}
check("'saved' is read back from the account, with retries for a weak signal",
  /FCG_CONFIRM_MS=\[/.test(ui) && /select=pick/.test(fn("_fcgConfirm")) && /_fcg\.saved="pending"/.test(fn("_fcgConfirm")));
check("the sheet writes text only, never markup", !/innerHTML|insertAdjacentHTML|outerHTML/.test(ui + block("first-card")));
check("the sheet exists with an X and a dialog role",
  /id="fcg-panel" role="dialog" aria-modal="true" aria-labelledby="fcg-heading"/.test(html) &&
  /id="fcg-close-btn" onclick="closeFirstCardGuide\(\)" aria-label="Close"/.test(html));
check("Tab stays inside the sheet", /id="fcg-panel"[^>]*onkeydown="_fcgTrapFocus\(event\)"/.test(html) && /last\.focus\(\)[\s\S]*first\.focus\(\)/.test(fn("_fcgTrapFocus")));
check("Escape closes it", /\["fcg-overlay",function\(\)\{closeFirstCardGuide\(\);\}\]/.test(html));

{
  // The finish calls feature owns the _fc / fc- names (fcRender, _fcOn, .fc-note …):
  // a guide that reused them redeclared its globals and restyled its sheet.
  const mine = block("first-card") + block("first-card-ui");
  const decl = [...mine.matchAll(/\n(?:var|function) ([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);   // top-level names
  check("every name the guide declares is its own (fcg prefix, no finish-calls names)", decl.length > 5 && decl.every((n) => /^(_?fcg|_?FCG_|FIRST_CARD_GUIDE$|firstCardGuideAfterJoin$|openFirstCardGuide$|closeFirstCardGuide$|_fcg)/i.test(n)));
  const outside = html.replace(block("first-card"), "").replace(block("first-card-ui"), "");
  check("none of them is declared anywhere else", decl.every((n) => !new RegExp("(?:var|function)\\s+" + n.replace(/\$/g, "\\$") + "\\b").test(outside)));
  check("its classes and ids are its own (fcg-)", !/["'.#]fc-/.test(mine) && /class="fcg-|"fcg-/.test(mine + html.slice(html.indexOf("<!-- 🥊 First card guide."), html.indexOf("<!-- 🥊 First card guide.") + 800)));
}
if (failures) { console.error(`\ncheck:firstcard — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:firstcard — all good");
