// check:bold-calls — bold call receipts (`// bold-calls:start … :end`,
// migration 0030).
//
// Guards: a call settles at two votes (one in a room of two) with more of one
// than the other, and a tie stays open; the 🎯 badge goes to hits only; a call
// that settles while the live view is open lands in the ticker once, and calls
// already settled at the first read stay out; the panels write names and calls
// as text; the picker hides once the card starts; and the migration takes
// calls only before the first bell, votes only after it, never on your own
// call, and only from members of the room.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const sql = readFileSync(join(ROOT, "supabase/migrations/0030_bold_calls.sql"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const bc = block("bold-calls");
check("text only (no innerHTML)", !/innerHTML/.test(bc));
check("live view calls bcRender", /bcRender\(\)/.test(html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"))));
check("live view has the bold calls box", /id="fnl-bold"/.test(html) && /id="fnl-bold-body"/.test(html));
check("picking screen has the bold call slot", /id="fn-bold"/.test(html));
check("ticker draws bold rows", /bcTickerText\(/.test(html.slice(html.indexOf("function tkRender"), html.indexOf("function tkRender") + 4000)));
check("standings show the badge", /bcHits\(\)/.test(html.slice(html.indexOf("function fnRenderStandings"), html.indexOf("function fnRenderStandings") + 6000)));

const store = {};
const els = {};
const mkEl = id => {
  const e = { id, hidden: true, children: [], className: "", attrs: {}, value: "",
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; } };
  Object.defineProperty(e, "textContent", { get() { return this._t || ""; }, set(v) { this._t = String(v); if (v === "") this.children = []; } });
  return e;
};
const toasts = [], timers = [], ticker = [], rpc = [];
let rpcNext = () => Promise.resolve([]);
let locked = false;
const ctx = vm.createContext({
  localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: t => mkEl(t), hidden: false },
  navigator: {}, Date, Math, Number, String, Object, JSON, Promise, Array,
  picksLocked: () => locked, _fnNameShort: n => String(n || "").replace(/^\S+\s/, ""),
  _sessEmail: () => "a@b.c", toast: m => toasts.push(m), USER_ID: "me", userName: "🥊 Andy",
  _curRoom: () => ({ id: "room1", name: "Fight Club", members: [{}, {}, {}, {}] }),
  fnEv: { date: "2026-12-12" }, fnLive: false, fnModeOpen: () => false,
  _tkAdd: it => ticker.push(it),
  setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  _roomRpc: (fn, args) => { rpc.push({ fn, args }); return rpcNext(fn, args); }
});
vm.runInContext(bc, ctx);
const flat = e => [e._t || ""].concat((e.children || []).flatMap(flat));
const settle = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

// Verdicts.
check("two votes settle it in a big room", ctx.bcNeed(5) === 2 && ctx.bcNeed(3) === 2);
check("one vote settles it in a room of two", ctx.bcNeed(2) === 1 && ctx.bcNeed(1) === 1);
check("too few votes: open", ctx.bcVerdict({ hits: 1, misses: 0 }, 4) === "open");
check("2 hits: hit", ctx.bcVerdict({ hits: 2, misses: 0 }, 4) === "hit");
check("2 misses, 1 hit: miss", ctx.bcVerdict({ hits: 1, misses: 2 }, 4) === "miss");
check("a tie stays open", ctx.bcVerdict({ hits: 1, misses: 1 }, 4) === "open" && ctx.bcVerdict({ hits: 2, misses: 2 }, 6) === "open");
check("room of two: one hit settles it", ctx.bcVerdict({ hits: 1, misses: 0 }, 2) === "hit");
check("a missing row is open", ctx.bcVerdict(null, 4) === "open");

// The room's read, the badge, and the ticker.
const rows = () => [
  { user_id: "me", nickname: "🥊 Andy", call: "Pereira by first round KO", hits: 0, misses: 0, my_vote: null },
  { user_id: "u1", nickname: "🦁 Jordan", call: "Three subs on the prelims", hits: 2, misses: 0, my_vote: true },
  { user_id: "u2", nickname: "🐻 Sam", call: "Every main card fight goes the distance", hits: 1, misses: 1, my_vote: null }
];
rpcNext = () => Promise.resolve(rows());
await ctx.bcLoad(true);
check("reads the room's calls", rpc[0].fn === "room_bold_calls" && rpc[0].args.p_room === "room1" && rpc[0].args.p_date === "2026-12-12" && ctx._bc.room.state === "ok");
const hits = ctx.bcHits();
check("badge for hits only", hits.u1 === true && !hits.u2 && !hits.me);
check("bcMine finds my own call", ctx.bcMine().call === "Pereira by first round KO");
check("calls settled at the first read stay out of the ticker", ticker.length === 0);
ctx.fnLive = true;
rpcNext = () => Promise.resolve(rows().map(r => r.user_id === "u2" ? Object.assign(r, { misses: 2 }) : r));
await ctx.bcLoad(true);
check("a call that settles later lands in the ticker, tagged with its room", ticker.length === 1 && ticker[0].kind === "bold" && ticker[0].hit === false && ticker[0].uid === "u2" && ticker[0].room === "room1");
await ctx.bcLoad(true);
check("…once", ticker.length === 1);
check("ticker text for a miss", /Bold call missed: Sam said “Every main card fight goes the distance”/.test(ctx.bcTickerText(ticker[0]).join("")));
check("ticker text for a hit", /🎯 Jordan called it: “Three subs”/.test(ctx.bcTickerText({ hit: true, nick: "🦁 Jordan", call: "Three subs" }).join("")));
ctx.fnLive = false;

// The picker, before the card.
locked = false;
ctx.bcRenderPick();
let pick = flat(els["fn-bold"]).join(" | ");
check("picker shows my call before the card", !els["fn-bold"].hidden && /Pereira by first round KO/.test(pick) && /Change it/.test(pick) && /Take it back/.test(pick));
ctx._bc.draft = "";
ctx.bcRenderPick();
pick = flat(els["fn-bold"]).join(" | ");
check("change it shows the box and Lock it in", /Lock it in/.test(pick) && /Cancel/.test(pick));
ctx._bc.draft = null;
toasts.length = 0;
check("too short is refused before any write", (await ctx.bcSave("no")) === false && /3 to 140/.test(toasts[0]));
rpc.length = 0; rpcNext = fn => Promise.resolve(fn === "room_bold_calls" ? rows() : null);
await ctx.bcSave("  Pereira   by   KO  ");
check("saves the call, squeezed", rpc[0].fn === "make_bold_call" && rpc[0].args.p_call === "Pereira by KO" && rpc[0].args.p_nick === "🥊 Andy");
// A poll while the player is typing keeps their box (focus, caret, keyboard).
ctx._bc.draft = "Half-typed";
ctx.bcRenderPick();
const box = els["fn-bold"].children.find(c => c.className === "bc-in");
els["fn-bold"].querySelector = sel => els["fn-bold"].children.find(c => sel === ".bc-in" && c.className === "bc-in") || null;
ctx.document.activeElement = box;
rpcNext = () => Promise.resolve(rows());
await ctx.bcLoad(true);
check("a poll while typing leaves the box in place", els["fn-bold"].children.includes(box) && box.value === "Half-typed");
ctx.document.activeElement = null;
ctx.bcRenderPick();
check("…and it redraws once the box loses focus", !els["fn-bold"].children.includes(box));
ctx._bc.draft = null;
locked = true;
ctx.bcRenderPick();
check("picker hides once the card starts", els["fn-bold"].hidden);
rpc.length = 0;
check("no saving after the card starts", (await ctx.bcSave("Something bold")) === false && rpc.length === 0);

// The live box, once the card has started.
ctx.fnEv = { date: "2026-12-12" };
rpcNext = () => Promise.resolve(rows());
await ctx.bcLoad(true);
ctx.bcRender();
const live = flat(els["fnl-bold-body"]).join(" | ");
check("live box lists calls with verdicts", !els["fnl-bold"].hidden && /Andy \(you\)/.test(live) && /Called it/.test(live) && /✅ 1 · ❌ 1/.test(live));
check("summary counts calls and hits", els["fnl-bold-sum"]._t === "🎯 Bold calls · 3 · 1 hit");
const myItem = els["fnl-bold-body"].children.find(c => /\(you\)/.test(flat(c).join(" ")));
check("no vote buttons on my own call", !flat(myItem).some(t => /Hit|Miss/.test(t)));
check("vote buttons on others' calls", /✅ Hit/.test(live) && /❌ Miss/.test(live));
rpc.length = 0; rpcNext = fn => Promise.resolve(fn === "room_bold_calls" ? rows() : null);
const p = ctx.bcVote("u2", true);
check("a vote shows at once", ctx._bc.room.rows.find(r => r.user_id === "u2").hits === 2);
await p;
check("…and is written", rpc[0].fn === "vote_bold_call" && rpc[0].args.p_caller === "u2" && rpc[0].args.p_hit === true);
rpc.length = 0;
check("no vote on my own call", (await ctx.bcVote("me", true)) === false && rpc.length === 0);
rpc.length = 0;
await ctx.bcVote("u1", true);
check("the same vote again takes it back", rpc[0].args.p_hit === null);

// Failures back off; missing migration turns it off.
ctx._bc.room = { key: "", rows: null, state: "", at: 0 };
rpc.length = 0; rpcNext = () => Promise.reject(new Error("network down"));
await ctx.bcLoad(true);
check("failed read marks error", ctx._bc.room.state === "error");
await ctx.bcLoad(true);
check("no retry inside the interval", rpc.length === 1);
ctx._bc.room = { key: "", rows: null, state: "", at: 0 };
rpcNext = () => Promise.reject(new Error("function public.room_bold_calls does not exist"));
await ctx.bcLoad(true);
ctx.bcRender();
check("no migration: off and hidden", ctx._bc.room.state === "off" && els["fnl-bold"].hidden);
check("one poll timer at BC_POLL_MS", timers.length === 1 && timers[0].ms === ctx.BC_POLL_MS);
ctx._sessEmail = () => null; ctx._bc.off = false; ctx._bc.room = { key: "", rows: null, state: "", at: 0 };
locked = false; ctx.bcRenderPick();
check("signed out: no picker", els["fn-bold"].hidden);

// The migration.
check("calls close at the first bell", /now\(\) >= public\.card_first_bell\(p_date\) then raise exception 'card started'/.test(sql));
check("votes open at the first bell", /now\(\) < public\.card_first_bell\(p_date\) then raise exception 'card not started'/.test(sql));
check("no vote on your own call", /p_caller = me then raise exception 'not your own call'/.test(sql));
check("members only, every RPC", (sql.match(/public\.is_room_member\(p_room\)/g) || []).length === 3);
check("no direct table access for clients", /revoke all on public\.bold_calls, public\.bold_votes from anon, authenticated;/.test(sql));
check("account deletion covers both tables", /'bold_votes:voter'/.test(readFileSync(join(ROOT, "supabase/migrations/0014_delete_account.sql"), "utf8")));

// The database, in PGlite.
const mig = f => readFileSync(join(ROOT, "supabase/migrations", f), "utf8");
const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333", D = "44444444-4444-4444-4444-444444444444";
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
  -- The card's first bell: far off for 2099 cards, at midnight UTC otherwise.
  create function public.card_first_bell(p_date text) returns timestamptz language sql stable as
    $$ select case when p_date >= '2099' then 'infinity'::timestamptz else p_date::date::timestamptz end $$;
  grant execute on function public.card_first_bell(text) to anon, authenticated, service_role;
`);
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0030_bold_calls.sql"]) await db.exec(mig(m));
await db.exec(mig("0014_delete_account.sql"));
for (const [u, n] of [[A, "alice"], [B, "bob"], [C, "carol"], [D, "dan"]]) await db.query(`insert into auth.users (id, email) values ($1, $2)`, [u, n + "@x.test"]);
const R1 = "aaaaaaaa-0000-4000-8000-000000000001";
await db.exec(`
  insert into rooms (id, name, code, owner_id) values ('${R1}', 'Fight Club', 'AAAAAAAAAA', '${A}');
  insert into room_members (room_id, user_id) values ('${R1}', '${A}'), ('${R1}', '${B}'), ('${R1}', '${D}');
`);
async function as(uid, q, params = []) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false);
    select set_config('request.jwt.claims', '${JSON.stringify({ is_anonymous: false })}', false); set role authenticated;`);
  try { return await db.query(q, params); } finally { await db.exec("reset role;"); }
}
const err = async p => { try { await p; return ""; } catch (e) { return e.message; } };
const FUTURE = "2099-01-10";
const day = n => db.query(`select (((now() at time zone 'America/New_York')::date) - ${n})::text d`).then(r => r.rows[0].d);
const PAST = await day(1), OLD = await day(5);
const make = (uid, call, date = FUTURE, room = R1) => as(uid, `select public.make_bold_call($1, $2, $3, $4)`, [room, date, call, "Nick"]);
const vote = (uid, caller, hit, date = PAST, room = R1) => as(uid, `select public.vote_bold_call($1, $2, $3, $4)`, [room, date, caller, hit]);
const read = (uid, date) => as(uid, `select * from public.room_bold_calls($1, $2) order by user_id`, [R1, date]).then(r => r.rows);

check("db: a member calls before the bell", !(await err(make(A, "Pereira by KO"))));
check("db: a second call replaces the first", !(await err(make(A, "Pereira by first round KO"))) && (await read(A, FUTURE)).length === 1 && (await read(A, FUTURE))[0].call === "Pereira by first round KO");
check("db: too short is refused", /3 to 140/.test(await err(make(B, "no"))));
check("db: an empty call takes it back", !(await err(make(B, "Three subs"))) && !(await err(make(B, ""))) && (await read(A, FUTURE)).length === 1);
check("db: an outsider can't call", /members only/.test(await err(make(C, "Bold words"))));
check("db: no call after the bell", /card started/.test(await err(make(A, "Too late", PAST))));
check("db: no votes before the bell", /card not started/.test(await err(vote(B, A, true, FUTURE))));
// Calls for a card that has started are put in directly: the RPC would refuse them now.
await db.exec(`
  insert into bold_calls (room_id, event_date, user_id, nickname, call) values
    ('${R1}', '${PAST}', '${A}', 'Alice', 'Pereira by KO'), ('${R1}', '${PAST}', '${B}', 'Bob', 'Three subs'),
    ('${R1}', '${OLD}', '${A}', 'Alice', 'Old news');
`);
check("db: a member votes after the bell", !(await err(vote(B, A, true))) && !(await err(vote(D, A, false))) && !(await err(vote(A, B, true))));
check("db: not on your own call", /not your own call/.test(await err(vote(A, A, true))));
check("db: an outsider can't vote", /members only/.test(await err(vote(C, A, true))));
check("db: no vote on a call that isn't there", /no such call/.test(await err(vote(B, D, true))));
check("db: voting closes after three days", /voting closed/.test(await err(vote(B, A, true, OLD))));
let got = await read(B, PAST);
const ra = got.find(r => r.user_id === A), rb = got.find(r => r.user_id === B);
check("db: the room reads the counts", ra.hits === 1 && ra.misses === 1 && rb.hits === 1 && rb.misses === 0);
check("db: my own vote comes back", ra.my_vote === true && rb.my_vote === null);
check("db: a changed vote replaces it", !(await err(vote(D, A, true))) && (await read(B, PAST)).find(r => r.user_id === A).hits === 2);
check("db: a null vote takes it back", !(await err(vote(D, A, null))) && (await read(B, PAST)).find(r => r.user_id === A).hits === 1);
check("db: an outsider reads nothing", (await read(C, PAST)).length === 0);
check("db: no direct writes", /permission denied/.test(await err(as(A, `insert into bold_calls (room_id, event_date, user_id, call) values ('${R1}', '${FUTURE}', '${A}', 'sneaky')`))));
check("db: no direct reads", /permission denied/.test(await err(as(A, `select * from bold_votes`))));
await db.query(`delete from room_members where room_id = $1 and user_id = $2`, [R1, D]);
await db.query(`insert into bold_votes (room_id, event_date, caller, voter, hit) values ($1, $2, $3, $4, false)`, [R1, PAST, A, D]);
check("db: a former member's vote isn't counted", (await read(B, PAST)).find(r => r.user_id === A).misses === 0);
await as(A, `select public.delete_my_account()`).catch(() => null);
const leftCalls = (await db.query(`select count(*)::int n from bold_calls where user_id = $1`, [A])).rows[0].n;
const leftVotes = (await db.query(`select count(*)::int n from bold_votes where voter = $1 or caller = $1`, [A])).rows[0].n;
check("db: deleting an account removes its calls and votes", leftCalls === 0 && leftVotes === 0);

if (failures) { console.error("check:bold-calls: " + failures + " failed"); process.exit(1); }
console.log("check:bold-calls: ok");
