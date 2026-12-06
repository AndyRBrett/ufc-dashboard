// check:finish-calls — finish calls between rounds (`// finish-calls:start
// … :end`, migration 0029).
//
// Guards: the open round follows ESPN's live round and the bell, and closes
// with the result; calls score 3 for a finish in the called round, 1 for the
// distance on a decision or draw, 0 otherwise, nothing for a no contest; a
// tap only changes the open round and a second tap clears it; the night's
// board ranks the room's members and keeps the bells apart from the calls;
// the panel writes names as text; and the migration locks a called round
// once a bell for it rings in one of the player's rooms.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const sql = readFileSync(join(ROOT, "supabase/migrations/0029_finish_calls.sql"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const fc = block("finish-calls"), rs = block("round-score");
check("text only (no innerHTML)", !/innerHTML/.test(fc));
check("live view calls fcRender", /fcRender\(f\)/.test(html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"))));
check("live view has the calls panel", /id="fnl-calls"/.test(html));

const store = {};
const els = {};
const mkEl = id => {
  const e = { id, hidden: true, children: [], textContent: "", className: "", attrs: {},
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; } };
  Object.defineProperty(e, "textContent", { get() { return this._t || ""; }, set(v) { this._t = String(v); if (v === "") this.children = []; } });
  return e;
};
const toasts = [];
const timers = [];
let rpcCalls = 0, rpcNext = () => Promise.resolve([]);
const ctx = vm.createContext({
  localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: t => mkEl(t) },
  navigator: {}, Date, Math, Number, String, Object, JSON, Promise,
  boutDecided: f => !!(f && (f.winner || f.state === "post")),
  picksLocked: () => true, _fnNameShort: n => String(n || "").replace(/^\S+\s/, ""),
  _sessEmail: () => null, toast: m => toasts.push(m), USER_ID: "me", userName: "🥊 Andy",
  _espnLive: { okAt: 0, comps: [] }, ESPN_LIVE_STALE_MS: 90000, _espnLiveSurname: n => String(n || "").trim().split(/\s+/).pop().toLowerCase(),
  _curRoom: () => null, fnLive: false, fnModeOpen: () => false,
  setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  _roomRpc: () => { rpcCalls++; return rpcNext(); }
});
vm.runInContext(rs + fc, ctx);
const bout = (extra = {}) => Object.assign({ f1: { n: "Alex Pereira" }, f2: { n: "Sergei Pavlovich" }, lbl: "Main card" }, extra);
const three = (extra = {}) => Object.assign({ f1: { n: "Ana Ruiz" }, f2: { n: "Bea Cole" }, lbl: "Prelims" }, extra);

// The open round.
check("before the bout: round 1 open", ctx.fcOpenRound(three(), null, 0) === 1);
check("ESPN pre-fight: round 1 open", ctx.fcOpenRound(three(), { period: 0 }, 0) === 1);
check("ESPN in round 2: round 3 open", ctx.fcOpenRound(three(), { period: 2 }, 0) === 3);
check("ESPN in the last round: closed", ctx.fcOpenRound(three(), { period: 3 }, 0) === 0);
check("five-round bout keeps going", ctx.fcOpenRound(bout(), { period: 3 }, 0) === 4);
check("a bell moves it on without ESPN", ctx.fcOpenRound(three(), null, 1) === 2);
check("the later of ESPN and the bell wins", ctx.fcOpenRound(three(), { period: 1 }, 2) === 3);
check("ESPN says over: closed", ctx.fcOpenRound(three(), { post: true }, 0) === 0);
check("result in: closed", ctx.fcOpenRound(three({ winner: "Ana Ruiz", method: "KO/TKO", round: 2 }), null, 0) === 0);

// Scoring.
const ko2 = three({ winner: "Ana Ruiz", method: "KO/TKO", round: 2 });
const dec = three({ winner: "Bea Cole", method: "Decision (unanimous)", round: 3 });
const draw = three({ method: "Draw (split)", round: 3, state: "post" });
const nc = three({ method: "No contest", round: 1, state: "post" });
check("finish in the called round: 3", ctx.fcScore(ko2, 2, "finish") === 3);
check("finish in another round: 0", ctx.fcScore(ko2, 1, "finish") === 0);
check("distance on a finish: 0", ctx.fcScore(ko2, 1, "distance") === 0);
check("distance on a decision: 1", ctx.fcScore(dec, 2, "distance") === 1);
check("finish on a decision: 0", ctx.fcScore(dec, 3, "finish") === 0);
check("distance on a draw: 1", ctx.fcScore(draw, 1, "distance") === 1);
check("no contest voids the calls", ctx.fcScore(nc, 1, "finish") === null && ctx.fcScore(nc, 1, "distance") === null);
check("pending bout: nothing yet", ctx.fcScore(three(), 1, "finish") === null);
const night = ctx.fcNight([ko2, dec, nc], f => f === ko2 ? { 1: "distance", 2: "finish" } : f === dec ? { 1: "distance", 2: "distance", 3: "finish" } : { 1: "finish" });
check("night tally: 5 pts, 3 of 5 hit", night.pts === 5 && night.hits === 3 && night.made === 5);

// Taps.
ctx.fnEv = { date: "2026-12-12" }; ctx.fnFights = [three()]; ctx.fnIdx = 0;
ctx.fcTap(1, "finish");
check("a tap calls the open round", ctx.fcCalls("2026-12-12", three())[1] === "finish");
ctx.fcTap(2, "distance");
check("a tap on a round that isn't open does nothing", !ctx.fcCalls("2026-12-12", three())[2]);
ctx.fcTap(1, "distance");
check("a different call replaces it", ctx.fcCalls("2026-12-12", three())[1] === "distance");
ctx.fcTap(1, "distance");
check("the same call again clears it", !ctx.fcCalls("2026-12-12", three())[1]);
ctx.fcTap(1, "finish");
check("flipped fighter order finds the same calls", ctx.fcCalls("2026-12-12", { f1: { n: "Bea Cole" }, f2: { n: "Ana Ruiz" } })[1] === "finish");
ctx.fcRing(1);
check("no room: the player's own bell locks round 1", ctx.fcOpenRound(three(), null, ctx._fcBellMax(three())) === 2);
ctx.fcTap(1, "distance");
check("a locked round can't be changed", ctx.fcCalls("2026-12-12", three())[1] === "finish");
check("the bell isn't read as a call", Object.keys(ctx.fcCalls("2026-12-12", three())).join() === "1");

// The room's board.
const rows = [
  { user_id: "u1", nickname: "🦁 Jordan", f1: "Ana Ruiz", f2: "Bea Cole", round: 2, call: "finish" },
  { user_id: "u2", nickname: "🐻 Sam", f1: "Bea Cole", f2: "Ana Ruiz", round: 1, call: "distance" },
  { user_id: "me", nickname: "🥊 Andy", f1: "Ana Ruiz", f2: "Bea Cole", round: 1, call: "finish" },
  { user_id: null, nickname: null, f1: "Ana Ruiz", f2: "Bea Cole", round: 2, call: "bell" },
  { user_id: null, nickname: null, f1: "Bea Cole", f2: "Ana Ruiz", round: 1, call: "bell" }
];
const idx = ctx.fcRoomIndex(rows, "me");
check("bells by bout, the latest round", idx.bells[ctx._rsBoutKey("Ana Ruiz", "Bea Cole")] === 2);
check("my own room rows are left to the device", !idx.by.me && idx.by.u1 && idx.by.u2);
const board = ctx.fcBoard([ko2], f => ({ 2: "finish" }), idx, "You");
check("board ranks by points", board[0].isMe && board[0].t.pts === 3 && board.some(x => x.name === "Jordan" && x.t.pts === 3) && board[board.length - 1].name === "Sam");

// The panel.
ctx.fnFights = [ko2];
ctx.fcRender(ko2);
const flat = e => [e._t || ""].concat((e.children || []).flatMap(flat));
const txt = flat(els["fnl-calls"]).join(" | ");
check("panel shows, scores the calls, no open round", !els["fnl-calls"].hidden && /Your calls: R1 finish ✗/.test(txt) && !/does it end/.test(txt));

// A dropped ESPN feed keeps the round it last showed.
{
  const pair = three({ f1: { n: "Cara Dunn" }, f2: { n: "Dee Fox" } });
  const comp = (state, period) => ({ competitors: [{ athlete: { displayName: "Cara Dunn" } }, { athlete: { displayName: "Dee Fox" } }], status: { period, type: { state } } });
  ctx._espnLive.okAt = Date.now(); ctx._espnLive.comps = [comp("in", 2)];
  const live = ctx.fcLiveRound("2026-12-12", pair);
  check("live ESPN round is read", live && live.period === 2 && live.live);
  ctx._espnLive.okAt = 0; ctx._espnLive.comps = [];
  const held = ctx.fcLiveRound("2026-12-12", pair);
  check("feed drops: round 2 is held", held && held.period === 2 && held.held);
  check("feed drops: round 1 stays shut", ctx.fcOpenRound(pair, held, 0) === 3);
  ctx._espnLive.okAt = Date.now(); ctx._espnLive.comps = [comp("pre", 0)];
  check("a stale pre-fight reading can't rewind it", ctx.fcLiveRound("2026-12-12", pair).period === 2);
  ctx._espnLive.comps = [comp("post", 3)];
  check("ESPN post is read", ctx.fcLiveRound("2026-12-12", pair).post === true);
  ctx._espnLive.okAt = 0; ctx._espnLive.comps = [];
  check("feed drops after the end: still closed", ctx.fcOpenRound(pair, ctx.fcLiveRound("2026-12-12", pair), 0) === 0);
}

// Room reads back off after a failure, and a timer polls on its own.
{
  check("one poll timer at FC_POLL_MS", timers.length === 1 && timers[0].ms === ctx.FC_POLL_MS);
  ctx._sessEmail = () => "a@b.c"; ctx._curRoom = () => ({ id: "room1" }); ctx.fnEv = { date: "2026-12-12" };
  ctx._fc.off = false; ctx._fc.room = { key: "", rows: null, state: "", at: 0 };
  rpcCalls = 0; rpcNext = () => Promise.reject(new Error("network down"));
  await ctx.fcLoadRoom(true);
  check("failed read marks error", ctx._fc.room.state === "error");
  await ctx.fcLoadRoom(false); await ctx.fcLoadRoom(true);
  check("no retry inside the interval, forced or not", rpcCalls === 1);
  ctx._fc.room.at = Date.now() - ctx.FC_POLL_MS - 1; rpcNext = () => Promise.resolve([]);
  await ctx.fcLoadRoom(false);
  check("retries once the interval passes", rpcCalls === 2 && ctx._fc.room.state === "ok");
  ctx.fnLive = false; timers[0].fn();
  check("timer idle when the live view is shut", rpcCalls === 2);
  ctx.fnLive = true; ctx.fnModeOpen = () => true; ctx.fnFights = [three()]; ctx.fnIdx = 0;
  timers[0].fn(); await Promise.resolve(); await Promise.resolve();
  check("timer re-reads the room while the live view is open", rpcCalls === 3);
  ctx.fnLive = false; ctx.fnModeOpen = () => false; ctx._sessEmail = () => null; ctx._curRoom = () => null;
  ctx._fc.room = { key: "", rows: null, state: "", at: 0 };
}

// The migration.
check("call_finish checks the bell in the player's rooms", /round_bells g join room_members m on m\.room_id = g\.room_id and m\.user_id = me[\s\S]*?g\.round >= p_round[\s\S]*?raise exception 'round started'/.test(sql));
check("only room owners ring", /owner_id = me\) then raise exception 'room owners only'/.test(sql));
check("fight night only, both writers", (sql.match(/raise exception 'not fight night'/g) || []).length === 2);
check("room reads are members only", (sql.match(/public\.is_room_member\(p_room\)/g) || []).length === 2);
check("no direct table access for clients", /revoke all on public\.finish_calls, public\.round_bells from anon, authenticated;/.test(sql));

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
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0029_finish_calls.sql"]) await db.exec(mig(m));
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
const call = (uid, round, c, f1 = "Jon Jones", f2 = "Tom Aspinall", date = TODAY) =>
  as(uid, `select public.call_finish($1, $2, $3, $4, $5, $6)`, [date, f1, f2, round, c, "Nick"]);
const ring = (uid, round, f1 = "Tom Aspinall", f2 = "Jon Jones", room = R1) =>
  as(uid, `select public.ring_round($1, $2, $3, $4, $5)`, [room, TODAY, f1, f2, round]);
check("db: a member calls round 1", !(await err(call(A, 1, "finish"))) && !(await err(call(B, 1, "distance"))));
check("db: only finish or distance", /not a call|violates/.test(await err(call(A, 2, "ko"))));
check("db: fight night only", /fight night/.test(await err(call(A, 1, "finish", "Jon Jones", "Tom Aspinall", TWO))));
check("db: no round 6", /no such round/.test(await err(call(A, 6, "finish"))));
check("db: only the owner rings", /room owners only/.test(await err(ring(B, 1))));
check("db: the owner rings round 1 (either fighter order)", !(await err(ring(A, 1))));
check("db: a rung round is locked for the room's members", /round started/.test(await err(call(B, 1, "finish"))));
check("db: …even to clear it", /round started/.test(await err(call(B, 1, null))));
check("db: round 2 is still open", !(await err(call(B, 2, "finish"))));
check("db: someone outside the room isn't locked by it", !(await err(call(C, 1, "finish"))));
check("db: no direct writes", /permission denied/.test(await err(as(A, `insert into finish_calls (user_id, event_date, f1, f2, round, call) values ('${A}', '${TODAY}', 'a b', 'c d', 1, 'finish')`))));
const roomRows = (await as(B, `select * from public.room_finish_calls($1, $2) order by user_id nulls last, round`, [R1, TODAY])).rows;
check("db: the room reads members' calls and its bell", roomRows.filter(r => r.call === "bell").length === 1 && roomRows.filter(r => r.user_id).length === 3 && !roomRows.some(r => r.user_id === C));
check("db: an outsider reads nothing of the room", (await as(C, `select * from public.room_finish_calls($1, $2)`, [R1, TODAY])).rows.length === 0);
check("db: a player reads only their own rows", (await as(B, `select distinct user_id from finish_calls`)).rows.every(r => r.user_id === B));
await as(A, `select public.delete_my_account()`).catch(() => null);
const left = (await db.query(`select count(*)::int n from finish_calls where user_id = $1`, [A])).rows[0].n;
check("db: deleting an account removes its calls", left === 0);

if (failures) { console.error("check:finish-calls: " + failures + " failed"); process.exit(1); }
console.log("check:finish-calls: ok");
