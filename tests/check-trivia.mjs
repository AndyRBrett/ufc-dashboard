// check:trivia — between-bout trivia (`// trivia:start … :end`, migration 0032).
//
// Guards: the question comes from the card and fighter data, is the same on
// every phone, skips facts that are unknown or tied and keeps one right
// option among four for the wins count; it's open only until the bout starts
// (ESPN's round 1, a round-1 bell, the result); one answer per bout, graded
// when given and kept with the question as asked; the room race gives the
// first right answer 3, the second 2, later ones 1, by the server's clock;
// who got it right stays hidden while the question is open; the panel writes
// names as text; and the migration takes one answer per bout, refuses one
// after a round-1 bell and keeps the room read to members.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const sql = readFileSync(join(ROOT, "supabase/migrations/0032_trivia.sql"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const tq = block("trivia"), fc = block("finish-calls"), rs = block("round-score");
check("text only (no innerHTML)", !/innerHTML/.test(tq));
check("live view calls tqRender", /tqRender\(f\)/.test(html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"))));
check("live view has the trivia panel", /id="fnl-trivia"/.test(html));

const store = {};
const els = {};
const mkEl = id => {
  const e = { id, hidden: true, children: [], className: "", attrs: {}, disabled: false,
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; } };
  Object.defineProperty(e, "textContent", { get() { return this._t || ""; }, set(v) { this._t = String(v); if (v === "") this.children = []; } });
  return e;
};
const toasts = [], timers = [];
let rpcCalls = [], rpcNext = () => Promise.resolve([]);
const STATS = {
  "Ana Ruiz": { rec: "14-2-0", rch: "66\"", ht: "5' 6\"", dob: "Mar 02, 1994", slpm: 5.1, td: 1.2, acc: 50, tdd: 70, stn: "Southpaw", form: [{ r: "W" }] },
  "Bea Cole": { rec: "11-3-0", rch: "68\"", ht: "5' 7\"", dob: "Jul 11, 1997", slpm: 3.4, td: 2.8, acc: 45, tdd: 60, stn: "Orthodox", form: [{ r: "W" }] },
  "Cara Dunn": { rec: "9-1-0", rch: "70\"", ht: "5' 8\"", dob: "Jan 01, 1995" },
  "Dee Fox": { rec: "9-4-0", rch: "70\"", ht: "5' 8\"", dob: "Jan 01, 1995" }
};
const ctx = vm.createContext({
  localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: t => mkEl(t) },
  navigator: {}, Date, Math, Number, String, Object, JSON, Promise, Array, isFinite, isNaN, parseFloat,
  boutDecided: f => !!(f && (f.winner || f.state === "post")),
  picksLocked: () => true, _fnNameShort: n => String(n || "").replace(/^\S+\s/, ""),
  _sessEmail: () => null, toast: m => toasts.push(m), USER_ID: "me", userName: "🥊 Andy",
  _espnLive: { okAt: 0, comps: [] }, ESPN_LIVE_STALE_MS: 90000, _espnLiveSurname: n => String(n || "").trim().split(/\s+/).pop().toLowerCase(),
  _curRoom: () => null, fnLive: false, fnModeOpen: () => false,
  FIGHTER_STATS: STATS, stOf: f => f.s || STATS[f.n] || null,
  noRates: s => !!s && s.slpm == null && s.acc == null && s.td == null && s.tdd == null,
  noFightData: s => !!s && !(s.form && s.form.length) && !(s.slpm || s.acc || s.td || s.tdd),
  setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  _roomRpc: (fn, args) => { rpcCalls.push({ fn, args }); return rpcNext(fn, args); }
});
vm.runInContext(rs + fc + tq, ctx);
const bout = (extra = {}) => Object.assign({ f1: { n: "Ana Ruiz" }, f2: { n: "Bea Cole" }, lbl: "Prelims", odds: { f1: -180, f2: 150 } }, extra);
const D = "2026-12-12";

// The questions.
const all = ctx.tqQuestions(bout(), D);
check("more pro wins: 14 beats 11", all.wins && all.wins.ans === "Ana Ruiz" && all.wins.opts.length === 2);
check("longer reach: 68 over 66", all.reach.ans === "Bea Cole");
check("taller reads feet and inches", all.taller.ans === "Bea Cole");
check("older: the earlier birthday", all.older.ans === "Ana Ruiz");
check("favorite: the lower odds", all.fav.ans === "Ana Ruiz");
check("strikes per minute and takedowns", all.slpm.ans === "Ana Ruiz" && all.td.ans === "Bea Cole");
check("southpaw: only when exactly one is", all.stance.ans === "Ana Ruiz");
check("wins count: four different numbers, one right", all.count && all.count.opts.length === 4 && new Set(all.count.opts).size === 4 && all.count.opts.filter(o => o === all.count.ans).length === 1 && all.count.opts.every(o => /^\d+$/.test(o)));
check("wins count names one of the two", /does (Ana Ruiz|Bea Cole) have\?$/.test(all.count.q) && all.count.ans === (/Ana/.test(all.count.q) ? "14" : "11"));
const tied = ctx.tqQuestions(bout({ f1: { n: "Cara Dunn" }, f2: { n: "Dee Fox" }, odds: null }), D);
check("ties and unknowns aren't asked", tied.wins === undefined && !tied.reach && !tied.taller && !tied.older && !tied.fav && !tied.slpm && !tied.stance);
check("no rates on file: no rate questions", !tied.td);
check("same question on every phone", JSON.stringify(ctx.tqQuestion(bout(), D)) === JSON.stringify(ctx.tqQuestion(bout(), D)));
check("flipped fighter order asks the same kind", ctx.tqQuestion(bout(), D).id === ctx.tqQuestion(bout({ f1: { n: "Bea Cole" }, f2: { n: "Ana Ruiz" }, odds: { f1: 150, f2: -180 } }), D).id);
const kinds = new Set();
for (let i = 1; i <= 28; i++) kinds.add(ctx.tqQuestion(bout(), "2026-12-" + String(i).padStart(2, "0")).id);
check("the kind varies from bout to bout", kinds.size >= 4);
check("unknown fighters: no question", ctx.tqQuestion(bout({ f1: { n: "Nobody One" }, f2: { n: "Nobody Two" }, odds: null }), D) === null);

// Open and closed.
check("before the bout: open", ctx.tqOpen(bout(), null, 0) === true);
check("ESPN pre-fight: open", ctx.tqOpen(bout(), { period: 0 }, 0) === true);
check("ESPN round 1: closed", ctx.tqOpen(bout(), { period: 1 }, 0) === false);
check("ESPN over: closed", ctx.tqOpen(bout(), { post: true }, 0) === false);
check("round-1 bell: closed", ctx.tqOpen(bout(), null, 1) === false);
check("result in: closed", ctx.tqOpen(bout({ winner: "Ana Ruiz" }), null, 0) === false);

// Answering.
ctx.fnEv = { date: D }; ctx.fnFights = [bout()]; ctx.fnIdx = 0;
const q = ctx.tqQuestion(bout(), D);
const wrong = q.opts.find(o => o !== q.ans);
ctx.tqAnswer("Not an option");
check("an answer that isn't an option is ignored", ctx.tqMine(D, bout()) === null);
ctx.tqAnswer(wrong);
const mine = ctx.tqMine(D, bout());
check("an answer is graded and kept with its question", mine && mine.ans === wrong && mine.ok === false && mine.q === q.q && mine.right === q.ans && mine.opts.length === q.opts.length);
ctx.tqAnswer(q.ans);
check("one shot: a second answer is ignored", ctx.tqMine(D, bout()).ans === wrong);
check("flipped fighter order finds the same answer", ctx.tqMine(D, { f1: { n: "Bea Cole" }, f2: { n: "Ana Ruiz" } }).ans === wrong);
check("no email: nothing sent", rpcCalls.length === 0);
ctx.fnFights = [bout({ f1: { n: "Cara Dunn" }, f2: { n: "Bea Cole" } })];
ctx.fcRing(1);
const q2 = ctx.tqQuestion(ctx.fnFights[0], D);
ctx.tqAnswer(q2 && q2.ans);
check("after your own round-1 bell: closed", ctx.tqMine(D, ctx.fnFights[0]) === null);

// The race.
const e = (user_id, ok, at, nick = "") => ({ user_id, nick, ok, at });
const pts = ctx.tqBoutPoints([e("u1", true, 300), e("u2", true, 100), e("u3", false, 50), e("u4", true, 400), e("me", true, 200)], null, "me");
check("first right answer 3, second 2, later 1, wrong 0", pts.u2 === 3 && pts.me === 2 && pts.u1 === 1 && pts.u4 === 1 && pts.u3 === 0);
check("alone, a right answer is 3", ctx.tqBoutPoints([], { ok: true, at: 5 }, "me", true).me === 3);
check("the server's row of mine wins over the device's time", ctx.tqBoutPoints([e("me", true, 900), e("u1", true, 500)], { ok: true, at: 1 }, "me", true).me === 2);
check("in a room, an answer that never reached the server doesn't race", !("me" in ctx.tqBoutPoints([e("u1", true, 300)], { ok: true, at: 100 }, "me", false)) && ctx.tqBoutPoints([e("u1", true, 300)], { ok: true, at: 100 }, "me", false).u1 === 3);
const rows = [
  { user_id: "u1", nickname: "🦁 Jordan", f1: "Bea Cole", f2: "Ana Ruiz", qid: "wins", correct: true, answered_at: "2026-12-13T01:00:00Z" },
  { user_id: "me", nickname: "🥊 Andy", f1: "Ana Ruiz", f2: "Bea Cole", qid: "wins", correct: false, answered_at: "2026-12-13T01:00:05Z" },
  { user_id: "u2", nickname: "🐻 Sam", f1: "Ana Ruiz", f2: "Bea Cole", qid: "wins", correct: true, answered_at: "2026-12-13T01:00:09Z" }
];
const idx = ctx.tqRoomIndex(rows);
const k = ctx._rsBoutKey("Ana Ruiz", "Bea Cole");
check("room rows by bout, either fighter order", idx[k] && idx[k].length === 3);
const done = bout({ winner: "Ana Ruiz", method: "KO/TKO", round: 1 });
const board = ctx.tqBoard([done], D, idx, "me", () => true);
check("board ranks the room", board[0].name === "Jordan" && board[0].pts === 3 && board[1].name === "Sam" && board[1].pts === 2 && board[2].isMe && board[2].pts === 0 && board[2].made === 1);
{
  // Device says right, server says wrong (answered wrong on another device first): the server wins.
  const saved = ctx._tqLoad(); const day = saved[D] || (saved[D] = {});
  const before = day[k];
  day[k] = { qid: "wins", ans: "x", ok: true, at: 1 };
  const b2 = ctx.tqBoard([done], D, idx, "me", () => true, false);
  const meRow = b2.find(x => x.isMe);
  check("the server's grade wins on the board", meRow.right === 0 && meRow.pts === 0 && meRow.made === 1);
  if (before) day[k] = before; else delete day[k];
}
check("an open question isn't on the board yet", ctx.tqBoard([bout()], D, idx, "me", () => false).every(x => x.made === 0));

// The panel.
const flat = el => [el._t || ""].concat((el.children || []).flatMap(flat));
ctx.fnFights = [bout()]; ctx.fnIdx = 0;
ctx.tqRender(bout());
let txt = flat(els["fnl-trivia"]).join(" | ");
check("panel shows the question I answered and my miss", !els["fnl-trivia"].hidden && txt.includes(q.q) && /Not this time/.test(txt));
{
  const cls = [];
  const w = el => { if (el.className) cls.push(el.className); (el.children || []).forEach(w); };
  w(els["fnl-trivia"]);
  check("while open, the right option isn't shown", cls.some(c => /tq-btn wrong/.test(c)) && !cls.some(c => /tq-btn right/.test(c)));
}
ctx.fnFights = [done];
ctx.tqRender(done);
const right = [];
const walk = el => { if (el.className && /tq-btn.*right/.test(el.className)) right.push(el._t); (el.children || []).forEach(walk); };
walk(els["fnl-trivia"]);
check("once closed, the right option is shown", right.includes(q.ans));
ctx.picksLocked = () => false; ctx.tqRender(bout());
check("before the card starts: hidden", els["fnl-trivia"].hidden === true);
ctx.picksLocked = () => true;

// Room sync.
{
  check("one poll timer at TQ_POLL_MS", timers.some(t => t.ms === ctx.TQ_POLL_MS));
  ctx._sessEmail = () => "a@b.c"; ctx._curRoom = () => ({ id: "room1" });
  const fresh = bout({ f1: { n: "Ana Ruiz" }, f2: { n: "Dee Fox" } });
  ctx.fnFights = [fresh]; ctx.fnIdx = 0; rpcCalls = [];
  rpcNext = fn => fn === "answer_trivia" ? Promise.reject(new Error("bout started")) : Promise.resolve([]);
  const fq = ctx.tqQuestion(fresh, D);
  ctx.tqAnswer(fq.opts[0]);
  const sent = rpcCalls.find(c => c.fn === "answer_trivia");
  check("an email account sends the answer with its grade", sent && sent.args.p_qid === fq.id && sent.args.p_answer === fq.opts[0] && sent.args.p_correct === (fq.opts[0] === fq.ans));
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
  check("server says it started: the answer is dropped", ctx.tqMine(D, fresh) === null && toasts.some(t => /already started/.test(t)));
  rpcNext = () => Promise.reject(new Error("function public.room_trivia does not exist"));
  ctx._tq.room = { key: "", rows: null, state: "", at: 0 };
  await ctx.tqLoadRoom(true);
  check("no migration yet: the room race is off", ctx._tq.room.state === "off");
  ctx._sessEmail = () => null; ctx._curRoom = () => null;
}

// The migration.
check("one answer per bout", /raise exception 'already answered'/.test(sql) && /primary key \(user_id, event_date, f1, f2\)/.test(sql));
check("a round-1 bell in the player's rooms closes it", /round_bells g join room_members m on m\.room_id = g\.room_id and m\.user_id = me[\s\S]*?g\.round >= 1\) then\s+raise exception 'bout started'/.test(sql));
check("fight night only", /raise exception 'not fight night'/.test(sql));
check("room read is members only", /public\.is_room_member\(p_room\)/.test(sql));
check("the room read doesn't return the option chosen", !/returns table \([^)]*answer text/.test(sql));
check("no direct table access for clients", /revoke all on public\.trivia_answers from anon, authenticated;/.test(sql));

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
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0029_finish_calls.sql", "0032_trivia.sql"]) await db.exec(mig(m));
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
const answer = (uid, ans, ok, f1 = "Jon Jones", f2 = "Tom Aspinall", date = TODAY, qid = "wins") =>
  as(uid, `select public.answer_trivia($1, $2, $3, $4, $5, $6, $7)`, [date, f1, f2, qid, ans, ok, "Nick"]);
check("db: a member answers", !(await err(answer(A, "Jon Jones", true))));
check("db: one answer per bout, either fighter order", /already answered/.test(await err(answer(A, "Tom Aspinall", false, "Tom Aspinall", "Jon Jones"))));
check("db: fight night only", /fight night/.test(await err(answer(A, "Jon Jones", true, "Jon Jones", "Tom Aspinall", TWO))));
check("db: a question id is letters", /no such question/.test(await err(answer(B, "x", true, "Jon Jones", "Tom Aspinall", TODAY, "1; drop"))));
check("db: an answer can't be empty", /no answer/.test(await err(answer(B, "  ", true))));
await as(A, `select public.ring_round($1, $2, $3, $4, 1)`, [R1, TODAY, "Tom Aspinall", "Jon Jones"]);
check("db: a round-1 bell closes it for the room", /bout started/.test(await err(answer(B, "Jon Jones", true))));
check("db: someone outside the room isn't closed by it", !(await err(answer(C, "Jon Jones", false))));
check("db: another bout is still open", !(await err(answer(B, "Max Holloway", true, "Max Holloway", "Ilia Topuria"))));
check("db: no direct writes", /permission denied/.test(await err(as(A, `insert into trivia_answers (user_id, event_date, f1, f2, qid, answer, correct) values ('${A}', '${TODAY}', 'a b', 'c d', 'wins', 'x', true)`))));
const roomRows = (await as(B, `select * from public.room_trivia($1, $2)`, [R1, TODAY])).rows;
check("db: the room reads its members' answers", roomRows.length === 2 && !roomRows.some(r => r.user_id === C) && roomRows.every(r => r.answered_at && !("answer" in r)));
check("db: an outsider reads nothing of the room", (await as(C, `select * from public.room_trivia($1, $2)`, [R1, TODAY])).rows.length === 0);
check("db: a player reads only their own rows", (await as(B, `select distinct user_id from trivia_answers`)).rows.every(r => r.user_id === B));
await as(A, `select public.delete_my_account()`).catch(() => null);
const left = (await db.query(`select count(*)::int n from trivia_answers where user_id = $1`, [A])).rows[0].n;
check("db: deleting an account removes its answers", left === 0);

if (failures) { console.error("check:trivia: " + failures + " failed"); process.exit(1); }
console.log("check:trivia: ok");
