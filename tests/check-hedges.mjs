// check:hedges — between-round hedges (`// hedges:start … :end`, migration
// 0034).
//
// Guards: a hedge opens only once round 1 has started, using finish calls'
// round (ESPN and the bell) and closes with the result; it scores +2 when the
// corner hedged to wins, −1 when the other does, nothing for a draw or no
// contest; a tap hedges to a corner, the same corner again takes it back,
// and a hedge made before a round that has started is locked; the pick is
// never touched; the room's board ranks members; the panel writes names as
// text; and the migration locks a hedge once its round's bell rings.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const sql = readFileSync(join(ROOT, "supabase/migrations/0034_hedges.sql"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const hg = block("hedges"), fc = block("finish-calls"), rs = block("round-score");
check("text only (no innerHTML)", !/innerHTML/.test(hg));
check("live view calls hgRender", /hgRender\(f\)/.test(html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"))));
check("live view has the hedge panel", /id="fnl-hedge"/.test(html));
check("never writes a pick", !/preds\[[^\]]+\]\s*=|savePick|_pickPush|upsert_pick/.test(hg));

const store = {};
const els = {};
const mkEl = id => {
  const e = { id, hidden: true, children: [], className: "", attrs: {},
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; } };
  Object.defineProperty(e, "textContent", { get() { return this._t || ""; }, set(v) { this._t = String(v); if (v === "") this.children = []; } });
  return e;
};
const toasts = [];
const timers = [];
let rpcLog = [], rpcNext = () => Promise.resolve([]);
const preds = {};
const ctx = vm.createContext({
  localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: t => mkEl(t) },
  navigator: {}, Date, Math, Number, String, Object, JSON, Promise,
  boutDecided: f => !!(f && (f.winner || f.state === "post")),
  picksLocked: () => true, _fnNameShort: n => String(n || "").replace(/^\S+\s/, ""),
  _sessEmail: () => null, toast: m => toasts.push(m), USER_ID: "me", userName: "🥊 Andy",
  _espnLive: { okAt: 0, comps: [] }, ESPN_LIVE_STALE_MS: 90000, _espnLiveSurname: n => String(n || "").trim().split(/\s+/).pop().toLowerCase(),
  _curRoom: () => null, fnLive: false, fnModeOpen: () => false,
  preds, pk: (ev, f) => ev.date + "|" + f.f1.n + "|" + f.f2.n,
  setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  _roomRpc: (fn, args) => { rpcLog.push({ fn, args }); return rpcNext(fn, args); }
});
vm.runInContext(rs + fc + hg, ctx);
const three = (extra = {}) => Object.assign({ f1: { n: "Ana Ruiz" }, f2: { n: "Bea Cole" }, lbl: "Prelims" }, extra);
const DATE = "2026-12-12";

// When a hedge is open.
check("before the bout: no hedge", ctx.hgOpenRound(three(), null, 0) === 0);
check("round 1 under way (ESPN): hedge before round 2", ctx.hgOpenRound(three(), { period: 1 }, 0) === 2);
check("round 1 bell: hedge before round 2", ctx.hgOpenRound(three(), null, 1) === 2);
check("last round under way: closed", ctx.hgOpenRound(three(), { period: 3 }, 0) === 0);
check("five-rounder in round 4: hedge before round 5", ctx.hgOpenRound(three({ lbl: "Main event" }), { period: 4 }, 0) === 5);
check("result in: closed", ctx.hgOpenRound(three({ winner: "Ana Ruiz", method: "KO/TKO", round: 2 }), { period: 1 }, 0) === 0);

// Scoring.
const winA = three({ winner: "Ana Ruiz", method: "KO/TKO", round: 2 });
const winB = three({ winner: "Bea Cole", method: "Decision (unanimous)", round: 3 });
const draw = three({ method: "Draw (split)", round: 3, state: "post" });
const nc = three({ method: "No contest", round: 1, state: "post" });
check("hedged to the winner: +2", ctx.hgScore(winA, { round: 2, side: "Ana Ruiz" }) === 2);
check("hedged to the loser: -1", ctx.hgScore(winB, { round: 2, side: "Ana Ruiz" }) === -1);
check("case doesn't matter", ctx.hgScore(winA, { round: 3, side: "ana ruiz" }) === 2);
check("draw: void", ctx.hgScore(draw, { round: 2, side: "Ana Ruiz" }) === null);
check("no contest: void", ctx.hgScore(nc, { round: 2, side: "Ana Ruiz" }) === null);
check("pending: nothing yet", ctx.hgScore(three(), { round: 2, side: "Ana Ruiz" }) === null);
const night = ctx.hgNight([winA, winB, nc], f => ({ round: 2, side: "Ana Ruiz" }));
check("night tally: +1, 1 of 2 right", night.pts === 1 && night.right === 1 && night.made === 2);

// Taps.
ctx.fnEv = { date: DATE }; ctx.fnFights = [three()]; ctx.fnIdx = 0;
preds[DATE + "|Ana Ruiz|Bea Cole"] = "Ana Ruiz";
ctx.hgTap("Bea Cole");
check("no hedge before round 1 starts", ctx.hgMine(DATE, three()) === null);
ctx.fcRing(1);   // no room: the player's own bell
ctx.hgTap("Bea Cole");
let h = ctx.hgMine(DATE, three());
check("a tap hedges before round 2", h && h.round === 2 && h.side === "Bea Cole");
check("the pick is untouched", preds[DATE + "|Ana Ruiz|Bea Cole"] === "Ana Ruiz");
ctx.hgTap("Bea Cole");
check("the same corner again takes it back", ctx.hgMine(DATE, three()) === null);
ctx.hgTap("Bea Cole");
ctx.fcRing(2);
ctx.hgTap("Bea Cole");
h = ctx.hgMine(DATE, three());
check("once round 2 starts the hedge is locked", h && h.round === 2 && h.side === "Bea Cole");
ctx.hgTap("Ana Ruiz");
check("…and can't be switched later", ctx.hgMine(DATE, three()).side === "Bea Cole");
check("flipped fighter order finds the same hedge", ctx.hgMine(DATE, { f1: { n: "Bea Cole" }, f2: { n: "Ana Ruiz" } }).side === "Bea Cole");
check("a stray side isn't read", (() => { store.ufc_hedges = JSON.stringify({ [DATE]: { [ctx._rsBoutKey("X Y", "Z W")]: { round: 2, side: "Q R" } } }); ctx._hg.all = null; return ctx.hgMine(DATE, { f1: { n: "X Y" }, f2: { n: "Z W" } }) === null; })());
ctx._hg.all = null; delete store.ufc_hedges;

// The room's board.
const rows = [
  { user_id: "u1", nickname: "🦁 Jordan", f1: "Ana Ruiz", f2: "Bea Cole", round: 2, side: "Ana Ruiz" },
  { user_id: "u2", nickname: "🐻 Sam", f1: "Bea Cole", f2: "Ana Ruiz", round: 3, side: "Bea Cole" },
  { user_id: "me", nickname: "🥊 Andy", f1: "Ana Ruiz", f2: "Bea Cole", round: 2, side: "Ana Ruiz" },
  { user_id: "u3", nickname: "🐍 Lee", f1: "Ana Ruiz", f2: "Bea Cole", round: 1, side: "Ana Ruiz" }
];
const by = ctx.hgRoomIndex(rows, "me");
check("my own room rows are left to the device", !by.me && by.u1 && by.u2);
check("a round-1 row is ignored", !by.u3);
const board = ctx.hgBoard([winA], () => null, by, "You");
check("board ranks by points", board[0].name === "Jordan" && board[0].t.pts === 2 && board[board.length - 1].name === "Sam" && board[board.length - 1].t.pts === -1);

// The panel.
ctx.fnFights = [winA]; ctx.fnIdx = 0;
ctx._hgSetLocal(DATE, winA, { round: 2, side: "Bea Cole" });
ctx.hgRender(winA);
const flat = e => [e._t || ""].concat((e.children || []).flatMap(flat));
let txt = flat(els["fnl-hedge"]).join(" | ");
check("panel shows the locked hedge and its score", !els["fnl-hedge"].hidden && /You hedged to Cole before R2 · -1/.test(txt));
ctx._hgSetLocal(DATE, winA, null);
ctx.fnFights = [three({ f1: { n: "Cara Dunn" }, f2: { n: "Dee Fox" } })];
ctx.hgRender(ctx.fnFights[0]);
check("panel hidden before the bout with nothing to show", els["fnl-hedge"].hidden);

// Room writes.
{
  ctx._sessEmail = () => "a@b.c"; ctx._hg.off = false;
  const bout = three({ f1: { n: "Eve Gale" }, f2: { n: "Fay Hart" } });
  ctx.fnFights = [bout]; ctx.fnIdx = 0;
  ctx.fcRing(1);
  rpcLog = []; rpcNext = () => Promise.resolve(true);
  ctx.hgTap("Fay Hart");
  await Promise.resolve(); await Promise.resolve();
  const w = rpcLog.find(x => x.fn === "hedge_bout");
  check("a hedge is sent to the room", w && w.args.p_round === 2 && w.args.p_side === "Fay Hart");
  rpcLog = []; rpcNext = () => Promise.reject(new Error("round started"));
  ctx.hgTap("Fay Hart");
  for (let i = 0; i < 6; i++) await Promise.resolve();
  check("refused as started: the device follows the room", toasts.some(t => /already started/.test(t)));
  const kept = ctx.hgMine(DATE, bout);
  check("refused take-back keeps the hedge the server took, not a stale room read", kept && kept.side === "Fay Hart" && kept.round === 2);
  ctx._hgHydrate(DATE, [{ user_id: "me", f1: "Eve Gale", f2: "Fay Hart", round: 3, side: "Eve Gale" }, { user_id: "pal", f1: "Gus Ide", f2: "Hal Jay", round: 2, side: "Gus Ide" }]);
  const hy = ctx.hgMine(DATE, bout);
  check("a room read brings back your own hedge as the server has it", hy && hy.side === "Eve Gale" && hy.round === 3);
  check("…and never writes someone else's", ctx.hgMine(DATE, three({ f1: { n: "Gus Ide" }, f2: { n: "Hal Jay" } })) === null);
  ctx._hgSetLocal(DATE, bout, { round: 2, side: "Fay Hart" });
  rpcNext = () => Promise.reject(new Error("function public.hedge_bout does not exist"));
  ctx.hgTap("Fay Hart");
  for (let i = 0; i < 6; i++) await Promise.resolve();
  check("no migration yet: room race switches off quietly", ctx._hg.off === true);
  ctx._sessEmail = () => null;
}
check("one poll timer at HG_POLL_MS", timers.filter(t => t.ms === ctx.HG_POLL_MS).length >= 1);

// The migration.
check("hedge_bout checks the bell in the player's rooms", /round_bells g join room_members m on m\.room_id = g\.room_id and m\.user_id = me[\s\S]*?g\.round >= p_round or \(was is not null and g\.round >= was\)[\s\S]*?raise exception 'round started'/.test(sql));
check("rounds 2 to 5 only", /p_round < 2 or p_round > 5/.test(sql));
check("fight night only", /raise exception 'not fight night'/.test(sql));
check("room reads are members only", /public\.is_room_member\(p_room\)/.test(sql));
check("no direct table access for clients", /revoke all on public\.hedges from anon, authenticated;/.test(sql));
check("account deletion covers hedges", /'hedges:user_id'/.test(readFileSync(join(ROOT, "supabase/migrations/0014_delete_account.sql"), "utf8")));

// The database, in PGlite.
const mig = f => readFileSync(join(ROOT, "supabase/migrations", f), "utf8");
const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333";
const db = new PGlite();
await db.exec(`
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  create schema auth;
  create function auth.uid() returns uuid language sql stable as
    $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create function auth.jwt() returns jsonb language sql stable as
    $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
  create table auth.users (id uuid primary key, email text);
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid(), auth.jwt() to anon, authenticated, service_role;
  grant usage on schema public to anon, authenticated, service_role;
  create table public.picks (id bigserial primary key, user_id text, event_date text, f1 text, f2 text, pick text);
  create table public.push_subs (user_id text primary key);
  create table public.challenges (id bigserial primary key, challenger_id text, target_id text);
`);
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0029_finish_calls.sql", "0034_hedges.sql"]) await db.exec(mig(m));
await db.exec(mig("0014_delete_account.sql"));
for (const [u, n] of [[A, "alice"], [B, "bob"], [C, "carol"]]) await db.query(`insert into auth.users (id, email) values ($1, $2)`, [u, n + "@x.test"]);
const R1 = "aaaaaaaa-0000-4000-8000-000000000001";
await db.exec(`
  insert into rooms (id, name, code, owner_id) values ('${R1}', 'Fight Club', 'AAAAAAAAAA', '${A}');
  insert into room_members (room_id, user_id) values ('${R1}', '${A}'), ('${R1}', '${B}');
`);
async function as(uid, q, params = []) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false);
    select set_config('request.jwt.claims', '${JSON.stringify({ is_anonymous: false })}', false); set role authenticated;`);
  try { return await db.query(q, params); } finally { await db.exec("reset role;"); }
}
const err = async p => { try { await p; return ""; } catch (e) { return e.message; } };
const TODAY = (await db.query(`select ((now() at time zone 'America/New_York')::date)::text d`)).rows[0].d;
const TWO = (await db.query(`select (((now() at time zone 'America/New_York')::date) - 2)::text d`)).rows[0].d;
const hedge = (uid, round, side, date = TODAY, f1 = "Jon Jones", f2 = "Tom Aspinall") =>
  as(uid, `select public.hedge_bout($1, $2, $3, $4, $5, $6)`, [date, f1, f2, round, side, "Nick"]);
const ring = (uid, round) => as(uid, `select public.ring_round($1, $2, $3, $4, $5)`, [R1, TODAY, "Tom Aspinall", "Jon Jones", round]);
check("db: no hedge before round 2", /no such round/.test(await err(hedge(A, 1, "Jon Jones"))));
check("db: a member hedges before round 2", !(await err(hedge(A, 2, "jon jones"))) && !(await err(hedge(B, 2, "Tom Aspinall"))));
check("db: the side is stored as the fighter's name", (await db.query(`select side from hedges where user_id = $1`, [A])).rows[0].side === "Jon Jones");
check("db: only a fighter in the bout", /not in this bout/.test(await err(hedge(A, 2, "Someone Else"))));
check("db: fight night only", /fight night/.test(await err(hedge(A, 2, "Jon Jones", TWO))));
check("db: switching before the round starts is fine", !(await err(hedge(B, 2, "Jon Jones"))));
check("db: the owner rings round 2", !(await err(ring(A, 2))));
check("db: a rung round's hedge is locked", /round started/.test(await err(hedge(B, 2, "Tom Aspinall"))));
check("db: …and can't be remade later", /round started/.test(await err(hedge(B, 3, "Tom Aspinall"))));
check("db: …or taken back", /round started/.test(await err(hedge(B, 2, null))));
check("db: someone outside the room isn't locked by it", !(await err(hedge(C, 2, "Tom Aspinall"))));
check("db: one hedge a bout", (await db.query(`select count(*)::int n from hedges where user_id = $1`, [B])).rows[0].n === 1);
check("db: no direct writes", /permission denied/.test(await err(as(A, `insert into hedges (user_id, event_date, f1, f2, round, side) values ('${A}', '${TODAY}', 'a b', 'c d', 2, 'a b')`))));
const roomRows = (await as(B, `select * from public.room_hedges($1, $2)`, [R1, TODAY])).rows;
check("db: the room reads members' hedges", roomRows.length === 2 && !roomRows.some(r => r.user_id === C));
check("db: an outsider reads nothing of the room", (await as(C, `select * from public.room_hedges($1, $2)`, [R1, TODAY])).rows.length === 0);
await as(A, `select public.delete_my_account()`).catch(() => null);
check("db: deleting an account removes its hedges", (await db.query(`select count(*)::int n from hedges where user_id = $1`, [A])).rows[0].n === 0);

if (failures) { console.error("check:hedges: " + failures + " failed"); process.exit(1); }
console.log("check:hedges: ok");
