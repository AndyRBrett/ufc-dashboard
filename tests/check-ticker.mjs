// check:ticker — the watch-party ticker in FN Mode's live view
// (`// fn-ticker:start … :end`).
//
// Guards: a fight that ends adds one line with the result and who called it;
// opening the view mid-card doesn't replay the fights already over; with a
// room selected only its members' picks and reactions show; a burst of one
// reaction folds into ×N; a reaction that isn't one of the five buttons is
// dropped; the feed is capped; a new card starts it over; names are text.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const SCORING = readFileSync(join(ROOT, "scoring.js"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
function block(name) {
  const a = html.indexOf(`// ${name}:start`), b = html.indexOf(`// ${name}:end`);
  if (a < 0 || b < 0) { console.error(`  ✗ block ${name} not found`); process.exit(1); }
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
const blk = block("fn-ticker");
check("text only (no innerHTML)", !/innerHTML/.test(blk));

const bout = (a, b, extra = {}) => ({ lbl: "Prelim", wc: "Lightweight", f1: { n: a }, f2: { n: b }, winner: "", method: "", round: 0, state: "pre", ...extra });
function makeCtx(room) {
  const els = {};
  const node = (tag) => ({ tag, className: "", _t: "", hidden: false, children: [],
    appendChild(c) { this.children.push(c); return c; },
    get textContent() { return this._t + this.children.map((c) => c.textContent).join("\n"); }, set textContent(v) { this._t = String(v); this.children = []; } });
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error: console.error }, Object, Array, String, JSON, Math, Date, Number,
    document: { getElementById: (id) => els[id] || (els[id] = node("div")), createElement: node },
    _fnPicksAllBouts: {}, _curRoom: () => room || null,
  });
  vm.runInContext(SCORING, ctx);
  vm.runInContext(fn("pk") + "\n" + fn("_fnNameShort") + "\n" + fn("_noWinnerLbl"), ctx);
  vm.runInContext(blk, ctx);
  ctx.__els = els;
  return ctx;
}
const lines = (ctx) => { ctx.tkRender(); return ctx.__els["fnl-ticker"].textContent; };
const ev = { date: "2026-12-05", name: "UFC 999" };

{
  const ctx = makeCtx();
  const fights = [bout("Jon Jones", "Tom Aspinall", { winner: "Jon Jones", method: "KO/TKO", round: 2, state: "post" }), bout("Ana Lima", "Bea Kowal")];
  ctx.tkSync(ev, fights);
  check("opening the view mid-card doesn't replay fights already over", lines(ctx) === "" && ctx.__els["fnl-ticker"].hidden === true);
  ctx._fnPicksAllBouts[ev.date + "|Ana Lima|Bea Kowal"] = {
    f1: [{ nickname: "🥊 Andy", user_id: "u1" }, { nickname: "🦂 JP", user_id: "u2" }],
    f2: [{ nickname: "<img src=x onerror=alert(1)>", user_id: "u3" }],
  };
  Object.assign(fights[1], { winner: "Bea Kowal", method: "Decision (Split)", round: 3, state: "post" });
  ctx.tkSync(ev, fights); ctx.tkSync(ev, fights);
  const t = lines(ctx);
  check("a fight that ends adds its result once", (t.match(/🏁/g) || []).length === 1 && /🏁 Bea Kowal def\. Ana Lima · Decision \(Split\) · R3/.test(t));
  check("…who called it and who missed", /✅ Called it: <img src=x onerror=alert\(1\)>/.test(t) && /❌ Missed: Andy, JP/.test(t));
  check("the feed is shown", ctx.__els["fnl-ticker"].hidden === false);
  ctx.tkOnReaction({ e: "🔥", by: "🦂 JP", uid: "u2" }, 1000);
  ctx.tkOnReaction({ e: "🔥", by: "🦂 JP", uid: "u2" }, 5000);
  ctx.tkOnReaction({ e: "🔥", by: "🦂 JP", uid: "u2" }, 9000);
  check("a burst of one reaction folds into ×N, newest on top", lines(ctx).startsWith("🔥 JP ×3"));
  ctx.tkOnReaction({ e: "🔥", by: "🦂 JP", uid: "u2" }, 60000);
  check("…but not after a pause", /^🔥 JP\n🔥 JP ×3/.test(lines(ctx)));
  ctx.tkOnReaction({ e: "<b>spam</b>", by: "x", uid: "u9" });
  ctx.tkOnReaction({ e: "🍕", by: "x", uid: "u9" });
  check("only the five reaction buttons count", !/spam|🍕/.test(lines(ctx)));
  for (let i = 0; i < 30; i++) ctx.tkOnReaction({ e: i % 2 ? "😱" : "👏", by: "P" + i, uid: "p" + i }, 100000 + i);
  ctx.tkRender();
  check("the feed keeps the last 12 lines", ctx.__els["fnl-ticker"].children.length === 12);
  ctx.tkSync({ date: "2026-12-12", name: "UFC 1000" }, [bout("Cy Dee", "Ed Fox")]);
  check("a new card starts the feed over", lines(ctx) === "");
}
{
  const ctx = makeCtx({ id: "r1", members: ["u1", "u3"] });
  const fights = [bout("Ana Lima", "Bea Kowal")];
  ctx.tkSync(ev, fights);
  ctx._fnPicksAllBouts[ev.date + "|Ana Lima|Bea Kowal"] = {
    f1: [{ nickname: "🥊 Andy", user_id: "u1" }, { nickname: "🦂 JP", user_id: "u2" }],
    f2: [{ nickname: "🐻 Bo", user_id: "u4" }],
  };
  Object.assign(fights[0], { winner: "Bea Kowal", method: "KO/TKO", round: 1, state: "post" });
  ctx.tkSync(ev, fights);
  const t = lines(ctx);
  check("with a room selected, only its members' picks show", /❌ Missed: Andy/.test(t) && !/JP|Bo/.test(t));
  check("…and it says when nobody in the room had the winner", /Nobody in your room had Bea Kowal\./.test(t));
  ctx.tkOnReaction({ e: "💀", by: "🦂 JP", uid: "u2" });
  ctx.tkOnReaction({ e: "💀", by: "🥊 Andy", uid: "u1" });
  check("…and only its members' reactions", /💀 Andy/.test(lines(ctx)) && !/💀 JP/.test(lines(ctx)));
}
{
  // Reactions that came in under Everyone, then a room is picked mid-card.
  let room = null;
  const ctx = makeCtx();
  ctx._curRoom = () => room;
  ctx.tkSync(ev, [bout("Ana Lima", "Bea Kowal")]);
  ctx.tkOnReaction({ e: "🔥", by: "🦂 JP", uid: "u2" }, 1000);
  ctx.tkOnReaction({ e: "👏", by: "🥊 Andy", uid: "u1" }, 2000);
  check("under Everyone, everyone's reactions show", /JP/.test(lines(ctx)) && /Andy/.test(lines(ctx)));
  room = { id: "r1", members: ["u1"] };
  check("switching to a room drops the reactions of people outside it", /👏 Andy/.test(lines(ctx)) && !/JP/.test(lines(ctx)));
  room = { id: "r2", members: ["u9"] };
  check("…and hides the feed when nothing in it is the room's", lines(ctx) === "" && ctx.__els["fnl-ticker"].hidden === true);
}
{
  const ctx = makeCtx();
  const fights = [bout("Ana Lima", "Bea Kowal")];
  ctx.tkSync(ev, fights);
  Object.assign(fights[0], { method: "Draw", round: 3, state: "post" });
  ctx.tkSync(ev, fights);
  check("a draw or no contest gets a line with no winner", /🏁 Ana Lima vs Bea Kowal: Draw/.test(lines(ctx)) && !/Called it|Missed/.test(lines(ctx)));
}
{
  // Folded, the feed is one line: reactions since the last result as counts.
  const ctx = makeCtx();
  const fights = [bout("Ana Lima", "Bea Kowal")];
  ctx.tkSync(ev, fights);
  const sum = () => { ctx.tkRender(); return ctx.__els["fnl-tksum"]; };
  check("with nothing in the feed the summary line hides", sum().hidden === true && sum().textContent === "");
  Object.assign(fights[0], { winner: "Bea Kowal", method: "KO/TKO", round: 1, state: "post" });
  ctx.tkSync(ev, fights);
  check("after a result the summary is its headline", sum().hidden === false && sum().textContent === "🏁 Bea Kowal def. Ana Lima · KO/TKO · R1");
  ctx.tkOnReaction({ e: "💀", by: "🥊 AB", uid: "u1" }, 1000);
  ctx.tkOnReaction({ e: "💀", by: "🥊 AB", uid: "u1" }, 2000);
  ctx.tkOnReaction({ e: "😱", by: "🥊 AB", uid: "u1" }, 3000);
  ctx.tkOnReaction({ e: "🔥", by: "<b>x</b>", uid: "u2" }, 4000);
  ctx.tkOnReaction({ e: "😱", by: "🥊 AB", uid: "u1" }, 90000);
  check("reactions since it fold into counts in button order, with who, ahead of the result",
    sum().textContent === "🔥 😱×2 💀×2 · AB, <b>x</b>  ·  🏁 Bea Kowal def. Ana Lima · KO/TKO · R1");
  for (let i = 0; i < 6; i++) ctx.tkOnReaction({ e: "👏", by: "P" + i, uid: "p" + i }, 100000 + i);
  check("…naming three people and counting the rest", / · P5, P4, P3 \+\d+/.test(sum().textContent));
}
{
  // Bold calls (check:bold-calls): scoped to the room they were made in, and
  // a feed holding only bold calls still has a summary line to open it by.
  const ctx = makeCtx({ id: "A", members: ["u1", "u2"] });
  ctx.bcTickerText = (it) => [(it.hit ? "🎯 " : "❌ ") + it.call];
  ctx.tkSync(ev, [bout("Ana Lima", "Bea Kowal")]);
  ctx._tkAdd({ kind: "bold", room: "B", hit: true, nick: "U1", call: "Room B's call", uid: "u1", t: 1 });
  ctx._tkAdd({ kind: "bold", room: "A", hit: false, nick: "U1", call: "Room A's call", uid: "u1", t: 2 });
  const txt = lines(ctx);
  check("a bold call shows only in the room it was made in, even for a member of both", /Room A's call/.test(txt) && !/Room B's call/.test(txt));
  const sum = ctx.__els["fnl-tksum"];
  check("a feed of only bold calls still has a summary line", sum.hidden === false && sum.textContent === "❌ Room A's call");
}
check("the summary line is a button that opens the full feed", /<button type="button" class="fnl-tksum" id="fnl-tksum" onclick="fnTickerToggle\(\)"/.test(html) && /#fnLiveBody:not\(\.fnl-feed-open\) \.fnl-ticker\{display:none\}/.test(html));
check("the ticker's picks keep the prelims when Ranks shows Main Card only",
  /_fnPicksAllBouts=lbScope==="main"\?_fnIndexPicks\(boardStandings\(_boardRows,roomScope\(\{[^}]*mainCard:false\}\)\)\):_fnPicksByFight;/.test(html) &&
  /_fnPicksAllBouts\[it\.key\]/.test(blk));
const live = fn("updateFNLive"), react = fn("fnReact");
check("the live view syncs and draws the ticker", /tkSync\(fnEv,fnFights\)/.test(live) && /tkRender\(\)/.test(live));
check("your own reactions and everyone else's go in", /tkOnReaction\(\{e:emoji,by:userName,uid:USER_ID\}\)/.test(react) && /_fnOnReaction\(function\(p\)\{[^}]*tkOnReaction\(p\)/.test(html));
check("the ticker sits above the reaction bar", /id="fnl-ticker"[^>]*hidden><\/div>\s*<div class="fnl-react"[^>]*>/.test(html));

if (failures) { console.error(`\ncheck:ticker — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:ticker — results, who called them and reactions, room-scoped, capped, text only.");
