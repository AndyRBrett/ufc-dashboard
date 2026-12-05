// check:fantasy — a room's fantasy league.
//
// Guards the ways the league could go wrong without anything throwing:
//   1. the database: a draft (in free agency, after the live draft) from an anonymous session, a non-member, a sixth
//      fighter, a fighter already on a roster (any spelling), a season that
//      isn't this year or next, a backdated draft, someone else's release, a
//      release after 24 hours, or a draft surviving its room or its account;
//      and the database's fighter key drifting from scoring.js's fantasyKey.
//   1b. the live draft (0028): only the commissioner starts it, nobody drafts
//      before it starts or out of turn, the snake order matches scoring.js,
//      a run-out clock drafts from the queue or passes, the commissioner can
//      skip, nothing is released mid-draft, the draft ends after the last
//      round, a queue stays private, and a deleted account leaves the order.
//   2. scoring.js's fantasyStandings: a win 3, a finish 5, a loss 0, nothing
//      from before the draft day or outside the season, the newest results
//      (EVENTS) over the archive, and the whole room listed.
//   3. the app's `// fantasy:start … :end` block: the sheet says "not on yet"
//      before 0025/0028 are applied; has League, Scores, Draft, Team and
//      Players tabs; the commissioner starts the draft with a clock; you pick
//      only on your clock, queue fighters, and a run-out clock ticks the
//      database once; free agency adds through the RPC for the selected room
//      and season; it refuses what the database would, offers Undo only
//      inside 24 hours and never mid-draft, rolls the season over in
//      December, and renders names with textContent only.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const SCORING = readFileSync(join(ROOT, "scoring.js"), "utf8");
const mig = (f) => readFileSync(join(ROOT, "supabase/migrations", f), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
function block(name, src = html) {
  const a = src.indexOf(`// ${name}:start`), b = src.indexOf(`// ${name}:end`);
  if (a < 0 || b < 0) { console.error(`  ✗ block ${name} not found`); process.exit(1); }
  return src.slice(a, b);
}

// --- 1. the database ------------------------------------------------------------
console.log("database (0025 + 0028 in PGlite, free agency)");
const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333", ANON = "44444444-4444-4444-4444-444444444444";
const MIGS = ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0025_room_fantasy.sql", "0028_fantasy_live_draft.sql", "0014_delete_account.sql"];
async function freshDb() {
  const d = new PGlite();
  await d.exec(`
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
  for (const m of MIGS) await d.exec(mig(m));   // 0014 again last: it now lists fantasy_picks and fantasy_queue
  return d;
}
const db = await freshDb();
for (const [u, n] of [[A, "alice"], [B, "bob"], [C, "carol"]]) await db.query(`insert into auth.users (id, email) values ($1, $2)`, [u, n + "@x.test"]);
await db.exec(`
  insert into rooms (id, name, code, owner_id) values
    ('aaaaaaaa-0000-4000-8000-000000000001', 'Fight Club', 'AAAAAAAAAA', '${A}'),
    ('aaaaaaaa-0000-4000-8000-000000000002', 'Other room', 'BBBBBBBBBB', '${C}');
  insert into room_members (room_id, user_id) values
    ('aaaaaaaa-0000-4000-8000-000000000001', '${A}'), ('aaaaaaaa-0000-4000-8000-000000000001', '${B}'),
    ('aaaaaaaa-0000-4000-8000-000000000002', '${C}');
`);
const R1 = "aaaaaaaa-0000-4000-8000-000000000001", R2 = "aaaaaaaa-0000-4000-8000-000000000002";
async function as(uid, sql, params = [], anon = false) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false);
    select set_config('request.jwt.claims', '${JSON.stringify({ is_anonymous: anon })}', false); set role authenticated;`);
  try { return await db.query(sql, params); } finally { await db.exec("reset role;"); }
}
const err = async (p) => { try { await p; return ""; } catch (e) { return e.message; } };
const yr = Number((await db.query(`select extract(year from (now() at time zone 'America/New_York'))::int y`)).rows[0].y);
// Section 1 drafts in free agency: each league's live draft is already over.
for (const [room, season, who] of [["aaaaaaaa-0000-4000-8000-000000000001", yr, A], ["aaaaaaaa-0000-4000-8000-000000000001", yr + 1, A], ["aaaaaaaa-0000-4000-8000-000000000002", yr, C]])
  await db.query(`insert into fantasy_leagues (room_id, season, status, draft_order, pick_seconds, finished_at) values ($1, $2, 'done', $3, 60, now())`, [room, season, [who]]);
const draft = (uid, room, fighter, season = yr, anon = false) =>
  as(uid, `select * from public.fantasy_draft($1, $2, $3, $4)`, [room, season, fighter, "Nick " + uid.slice(0, 1)], anon);

check("an anonymous session can't draft", /link an email/.test(await err(draft(ANON, R1, "Jon Jones", yr, true))));
check("someone outside the room can't draft into it", /not in this room/.test(await err(draft(C, R1, "Jon Jones"))));
const first = (await draft(A, R1, "José Aldo")).rows[0];
check("a member drafts: the row names the fighter, the drafter and the season",
  first && first.fighter === "José Aldo" && first.user_id === A && first.season === yr);
const etToday = (await db.query(`select ((now() at time zone 'America/New_York')::date)::text d`)).rows[0].d;
check("drafted_on is today's Eastern date, set by the database", String(first.drafted_on instanceof Date ? first.drafted_on.toISOString().slice(0, 10) : first.drafted_on).slice(0, 10) === etToday);
check("the same fighter in another spelling is already drafted", /already drafted/.test(await err(draft(B, R1, "jose  ALDO"))));
check("…but another room can draft him", !(await err(draft(C, R2, "Jose Aldo"))));
check("a season that isn't this year or next is refused",
  /wrong season/.test(await err(draft(A, R1, "Max Holloway", yr - 1))) && /wrong season/.test(await err(draft(A, R1, "Max Holloway", yr + 2))));
check("next year's draft is open", !(await err(draft(A, R1, "Max Holloway", yr + 1))));
for (const f of ["Alex Pereira", "Ilia Topuria", "Tom Aspinall", "Islam Makhachev"]) await draft(A, R1, f);
check("a sixth fighter is refused (5 per member per room per season)", /roster full/.test(await err(draft(A, R1, "Khamzat Chimaev"))));
check("…but another member still drafts", !(await err(draft(B, R1, "Khamzat Chimaev"))));
check("a blank or one-letter fighter is refused", /no such fighter/.test(await err(draft(B, R1, " x "))));
check("nobody inserts a row directly (no backdating drafted_on)",
  !!(await err(as(B, `insert into fantasy_picks (room_id, season, fighter_key, fighter, user_id, drafted_on) values ('${R1}', ${yr}, 'zz', 'Zz Top', '${B}', '2000-01-01')`))));
check("nobody updates a row directly", !!(await err(as(A, `update fantasy_picks set drafted_on = '2000-01-01' where user_id = '${A}'`))) ||
  (await db.query(`select count(*)::int n from fantasy_picks where drafted_on = '2000-01-01'`)).rows[0].n === 0);
const seen = async (uid) => (await as(uid, `select fighter from fantasy_picks where room_id = '${R1}'`)).rows.length;
check("members read their room's draft", (await seen(A)) === 7 && (await seen(B)) === 7);
check("someone outside the room reads nothing of it", (await seen(C)) === 0);
check("an anonymous session reads nothing", (await as(ANON, `select fighter from fantasy_picks`, [], true)).rows.length === 0);
check("nobody releases someone else's fighter", /not your fighter/.test(await err(as(B, `select public.fantasy_release($1, $2, $3)`, [R1, yr, "Alex Pereira"]))));
check("a member releases their own within 24 hours", !(await err(as(A, `select public.fantasy_release($1, $2, $3)`, [R1, yr, "alex pereira"]))) &&
  (await db.query(`select count(*)::int n from fantasy_picks where fighter = 'Alex Pereira'`)).rows[0].n === 0);
await db.exec(`update fantasy_picks set created_at = now() - interval '25 hours' where fighter = 'Ilia Topuria'`);
check("…but not after 24 hours", /24 hours/.test(await err(as(A, `select public.fantasy_release($1, $2, $3)`, [R1, yr, "Ilia Topuria"]))) &&
  (await db.query(`select count(*)::int n from fantasy_picks where fighter = 'Ilia Topuria'`)).rows[0].n === 1);
check("the database's fighter key matches scoring.js's fantasyKey", await (async () => {
  const ctx = vm.createContext({}); vm.runInContext(SCORING, ctx);
  const names = ["José Aldo", "Jiří Procházka", "Khalil Rountree Jr.", "Ľudovít Klein", "ÉDSON BARBOZA", "Łukasz Brzeski", "Ørjan Ågren", "Mateusz Gamrot", "Paddy  Pimblett", "Benoît Saint Denis", "Michał Oleksiejczuk", "Kai Kara-France", "Waldo Cortes-Acosta"];
  for (const n of names) {
    const k = (await db.query(`select public.fantasy_key($1) k`, [n])).rows[0].k;
    if (k !== ctx.fantasyKey(n)) { console.error(`    ${n}: db ${k} vs app ${ctx.fantasyKey(n)}`); return false; }
  }
  return true;
})());
// Deleting: the room takes its draft; an account takes its drafts everywhere.
await draft(B, R1, "Merab Dvalishvili");
const left = async (uid) => (await db.query(`select count(*)::int n from fantasy_picks where user_id = $1`, [uid])).rows[0].n;
check("Delete my account removes the account's drafts", (await as(B, `select public.delete_my_account() r`)).rows[0].r["fantasy_picks.user_id"] === 2 && (await left(B)) === 0);
check("…and nobody else's", (await left(A)) === 5);
check("a deleted account's leftover token can't draft again", /account deleted/.test(await err(draft(B, R1, "Sean O'Malley"))) ||
  /not in this room/.test(await err(draft(B, R1, "Sean O'Malley"))));
await db.exec(`delete from auth.users where id = '${C}'`);
check("a login deleted any other way takes its drafts too", (await left(C)) === 0);
await db.exec(`delete from rooms where id = '${R1}'`);
check("deleting a room deletes its draft", (await left(A)) === 0);
check("the RPCs aren't callable with the anon key", /permission denied/.test(await err((async () => {
  await db.exec(`reset role; set role anon;`);
  try { return await db.query(`select public.fantasy_draft('${R2}', ${yr}, 'Jon Jones', '')`); } finally { await db.exec("reset role;"); }
})())));

// --- 1b. the live draft (0028) -----------------------------------------------------
console.log("the live draft (0028 in PGlite)");
{
  const D = "55555555-5555-5555-5555-555555555555", R = "bbbbbbbb-0000-4000-8000-000000000001";
  const db2 = await freshDb();
  for (const [u, n] of [[A, "alice"], [B, "bob"], [C, "carol"], [D, "dan"]]) await db2.query(`insert into auth.users (id, email) values ($1, $2)`, [u, n + "@x.test"]);
  await db2.exec(`insert into rooms (id, name, code, owner_id) values ('${R}', 'Draft Night', 'CCCCCCCCCC', '${A}');
    insert into room_members (room_id, user_id) values ('${R}', '${A}'), ('${R}', '${B}'), ('${R}', '${C}');`);
  const as2 = async (uid, sql, params = []) => {
    await db2.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false);
      select set_config('request.jwt.claims', '{"is_anonymous":false}', false); set role authenticated;`);
    try { return await db2.query(sql, params); } finally { await db2.exec("reset role;"); }
  };
  const league = async () => (await db2.query(`select * from fantasy_leagues where room_id = $1 and season = $2`, [R, yr])).rows[0];
  const pick = (uid, f) => as2(uid, `select * from public.fantasy_draft($1, $2, $3, $4)`, [R, yr, f, "N"]);
  const start = (uid, secs) => as2(uid, `select * from public.fantasy_start_draft($1, $2, $3)`, [R, yr, secs]);
  const tick = (uid) => as2(uid, `select * from public.fantasy_tick($1, $2)`, [R, yr]);
  const queue = (uid, list) => as2(uid, `select public.fantasy_set_queue($1, $2, $3, $4) q`, [R, yr, list, "N"]);
  const picks = async () => (await db2.query(`select user_id, fighter, pick_no from fantasy_picks where room_id = $1 order by pick_no nulls last`, [R])).rows;

  check("nobody drafts before the commissioner starts the draft", /draft not started/.test(await err(pick(B, "Jon Jones"))));
  check("only the room's owner (the commissioner) starts it", /only the commissioner/.test(await err(start(B, 60))));
  check("a pick clock under 30 seconds or over a day is refused", /bad clock/.test(await err(start(A, 10))) && /bad clock/.test(await err(start(A, 90000))));
  const L0 = (await start(A, 30)).rows[0];
  check("the commissioner starts it: drafting, turn 0, every member once in the order",
    L0.status === "drafting" && L0.turn === 0 && L0.rounds === 5 && [...L0.draft_order].sort().join() === [A, B, C].sort().join());
  check("…and only once", /already started/.test(await err(start(A, 60))));
  const order = L0.draft_order, [s0, s1, s2] = order;
  check("a member who isn't on the clock can't draft", /not your turn/.test(await err(pick(s1, "Jon Jones"))));
  const p1 = (await pick(s0, "Jon Jones")).rows[0];
  check("the manager on the clock drafts: pick 1, and the clock moves to the next seat", p1.pick_no === 1 && (await league()).turn === 1);
  check("nothing is released during the live draft", /draft in progress/.test(await err(as2(s0, `select public.fantasy_release($1, $2, $3)`, [R, yr, "Jon Jones"]))));
  const q = (await queue(s1, ["Jon Jones", "Max Holloway", " x "])).rows[0].q;
  check("a queue keeps its order and drops junk names", q.join("|") === "Jon Jones|Max Holloway");
  check("a queue is private to its owner", (await as2(s1, `select fighters from fantasy_queue`)).rows.length === 1 &&
    (await as2(s2, `select fighters from fantasy_queue`)).rows.length === 0);
  check("a queue over 25 is refused", /queue too long/.test(await err(queue(s1, Array.from({ length: 26 }, (_, i) => "Fighter " + i)))));
  check("someone outside the room keeps no queue for it", /not in this room/.test(await err(queue(D, ["Jon Jones"]))));
  await tick(s2);
  check("a clock that hasn't run out isn't moved on by a tick", (await league()).turn === 1);
  await db2.query(`update fantasy_leagues set turn_started_at = now() - interval '31 seconds' where room_id = $1`, [R]);
  const ran = (await db2.query(`select turn_started_at + interval '30 seconds' d, ((turn_started_at + interval '30 seconds') at time zone 'America/New_York')::date::text e from fantasy_leagues where room_id = $1`, [R])).rows[0];
  await tick(s2);
  const after = await picks();
  check("a run-out clock drafts the first free fighter in that manager's queue (skipping a taken one)",
    after.some((r) => r.user_id === s1 && r.fighter === "Max Holloway" && r.pick_no === 2) && (await league()).turn === 2);
  const auto = (await db2.query(`select created_at, drafted_on::text d from fantasy_picks where room_id = $1 and pick_no = 2`, [R])).rows[0];
  check("…dated by the clock that ran out, not by the tick (so a late catch-up costs it no card)",
    auto && +auto.created_at === +ran.d && auto.d === ran.e);
  check("…and the next clock started when the last one ran out, not at the tick",
    Date.parse((await league()).turn_started_at) < Date.now() - 500);
  const nonOwner = [s0, s1, s2].find((u) => u !== A);
  check("only the commissioner skips a pick", /only the commissioner/.test(await err(as2(nonOwner, `select * from public.fantasy_skip_turn($1, $2)`, [R, yr]))));
  await as2(A, `select * from public.fantasy_skip_turn($1, $2)`, [R, yr]);
  check("the commissioner skips the pick on the clock: the turn passes with no pick", (await league()).turn === 3 && !(await picks()).some((r) => r.pick_no === 3));
  check("the database's snake order matches scoring.js's fantasySnakeSeat", await (async () => {
    const ctx = vm.createContext({}); vm.runInContext(SCORING, ctx);
    for (let n = 1; n <= 7; n++) for (let t = 0; t < 40; t++) {
      const s = (await db2.query(`select public.fantasy_snake_seat($1, $2) s`, [t, n])).rows[0].s;
      if (s !== ctx.fantasySnakeSeat(t, n)) { console.error(`    turn ${t} of ${n}: db ${s} vs app ${ctx.fantasySnakeSeat(t, n)}`); return false; }
    }
    return ctx.fantasySnakeSeat(3, 3) === 2 && ctx.fantasySnakeSeat(5, 3) === 0 && ctx.fantasySnakeSeat(6, 3) === 0;
  })());
  await db2.query(`update fantasy_leagues set turn_started_at = now() - interval '2 hours' where room_id = $1`, [R]);
  await tick(s0);
  const L1 = await league();
  check("a draft nobody finishes catches up on the next tick and ends after the last round",
    L1.status === "done" && L1.turn === 15 && !!L1.finished_at && (await picks()).length === 2);
  check("once it's over the commissioner has nothing to skip", /no draft on the clock/.test(await err(as2(A, `select * from public.fantasy_skip_turn($1, $2)`, [R, yr]))));
  check("after the draft a pick can be undone in its first 24 hours", !(await err(as2(s0, `select public.fantasy_release($1, $2, $3)`, [R, yr, "Jon Jones"]))));
  await db2.query(`insert into room_members (room_id, user_id) values ($1, $2)`, [R, D]);
  const fa = (await as2(D, `select * from public.fantasy_draft($1, $2, $3, $4)`, [R, yr, "Islam Makhachev", "Dan"])).rows[0];
  check("someone who joined after the draft adds a free agent (no pick number)", fa && fa.fighter === "Islam Makhachev" && fa.pick_no === null);
  await queue(B, ["Ilia Topuria"]);
  const del = (await as2(B, `select public.delete_my_account() r`)).rows[0].r;
  check("Delete my account removes the account's queue", del["fantasy_queue.user_id"] >= 1 &&
    (await db2.query(`select count(*)::int n from fantasy_queue where user_id = $1`, [B])).rows[0].n === 0);
  check("…and takes it out of the draft order (its seat is left blank)", !(await league()).draft_order.includes(B) && (await league()).draft_order.includes(""));
  check("the draft's inner functions aren't callable by a signed-in user",
    /permission denied/.test(await err(as2(A, `select public._fantasy_advance($1, $2)`, [R, yr]))));
  check("the live-draft RPCs aren't callable with the anon key", /permission denied/.test(await err((async () => {
    await db2.exec(`reset role; set role anon;`);
    try { return await db2.query(`select public.fantasy_start_draft('${R}', ${yr}, 60)`); } finally { await db2.exec("reset role;"); }
  })())));
}

// --- 2. scoring ---------------------------------------------------------------------
console.log("scoring.js fantasyStandings");
function scoringCtx(EVENTS, RESULTS_ARCHIVE, FIGHTER_ALIASES) {
  const ctx = vm.createContext({ EVENTS, RESULTS_ARCHIVE, FIGHTER_ALIASES, DAY_MS: 86400000 });
  vm.runInContext(SCORING, ctx, { filename: "scoring.js" });
  return ctx;
}
const bout = (a, b, winner, method) => ({ f1: { n: a }, f2: { n: b }, winner: winner || "", method: method || "", state: winner ? "post" : "pre" });
const EVENTS = [
  { date: "2027-03-07", name: "UFC 340", fights: [bout("Jiří Procházka", "Alex Pereira", "Jiří Procházka", "KO/TKO"), bout("Tom Aspinall", "Ciryl Gane", "Ciryl Gane", "Decision (Unanimous)")] },
  { date: "2027-03-14", name: "UFC FN", fights: [bout("Tom Aspinall", "Jon Jones")] },
];
const ARCHIVE = {
  "2027-02-01": { fights: [{ f1: "Jiri Prochazka", f2: "Magomed Ankalaev", winner: "Jiri Prochazka", method: "Decision (Split)" }] },
  "2027-01-10": { fights: [{ f1: "Ciryl Gane", f2: "Sergei Pavlovich", winner: "Ciryl Gane", method: "Submission" }] },
  "2026-12-12": { fights: [{ f1: "Jiri Prochazka", f2: "Khalil Rountree Jr.", winner: "Jiri Prochazka", method: "KO/TKO" }] },
  // A date still in EVENTS: the live card wins over its archived copy.
  "2027-03-07": { fights: [{ f1: "Jiri Prochazka", f2: "Alex Pereira", winner: "Alex Pereira", method: "KO/TKO" }] },
};
{
  const s = scoringCtx(EVENTS, ARCHIVE);
  const rows = [
    { user_id: "u1", nickname: "🥊 AB", fighter: "Jiri Prochazka", season: 2027, drafted_on: "2027-01-05" },
    { user_id: "u2", nickname: "🦂 JP", fighter: "Ciryl Gane", season: 2027, drafted_on: "2027-01-20" },
    { user_id: "u2", nickname: "🦂 JP", fighter: "Alex Pereira", season: 2027, drafted_on: "2027-01-05" },
    { user_id: "u1", nickname: "🥊 AB", fighter: "Tom Aspinall", season: 2027, drafted_on: "2027-01-05" },
    { user_id: "u3", nickname: "Old", fighter: "Jiri Prochazka", season: 2026, drafted_on: "2026-12-01" },
  ];
  const t = s.fantasyStandings(rows, 2027, ["u1", "u2", "u4"]);
  const u1 = t.find((u) => u.user_id === "u1"), u2 = t.find((u) => u.user_id === "u2"), u4 = t.find((u) => u.user_id === "u4");
  const pro = u1.fighters.find((f) => f.fighter === "Jiri Prochazka");
  check("a decision win is 3 and a KO/TKO win 5, under any spelling of the name", pro.pts === 8 && pro.wins === 2 && pro.finishes === 1);
  check("a card dated in EVENTS reads EVENTS, not its archived copy", pro.bouts.some((b) => b.date === "2027-03-07" && b.won));
  check("a loss scores 0, and an undecided bout isn't listed", u1.fighters.find((f) => f.fighter === "Tom Aspinall").pts === 0 &&
    u1.fighters.find((f) => f.fighter === "Tom Aspinall").bouts.length === 1);
  check("nothing from before the draft day counts (Gane's January submission)", u2.fighters.find((f) => f.fighter === "Ciryl Gane").pts === 3);
  check("another season's card doesn't count (December 2026)", !pro.bouts.some((b) => b.date.startsWith("2026")));
  check("a member who hasn't drafted is listed at 0", u4 && u4.pts === 0 && u4.fighters.length === 0);
  check("another season's draft rows are left out", !t.some((u) => u.user_id === "u3"));
  check("the table is sorted by points, with rank", t[0].user_id === "u1" && t[0].rank === 1 && t[1].user_id === "u2" && t[1].rank === 2 && u4.rank === 3);
  const tied = s.fantasyStandings([{ user_id: "a", fighter: "Ciryl Gane", season: 2027, drafted_on: "2027-02-10" }, { user_id: "b", fighter: "Jiri Prochazka", season: 2027, drafted_on: "2027-03-10" }], 2027, ["c"]);
  check("a tie shares a rank", tied[0].pts === 3 && tied[1].pts === 0 && tied[2].pts === 0 && tied[1].rank === 2 && tied[2].rank === 2);
  {
    const sa = scoringCtx([{ date: "2027-04-04", fights: [bout("Nicolle Caliari", "Someone Else", "Nicolle Caliari", "Submission")] }], {}, { "Nicole Caliari": "Nicolle Caliari" });
    const t2 = sa.fantasyStandings([
      { user_id: "a", fighter: "Nicolle Caliari", season: 2027, drafted_on: "2027-01-02", created_at: "2027-01-02T10:00:00Z" },
      { user_id: "a", fighter: "Nicole Caliari", season: 2027, drafted_on: "2027-01-03", created_at: "2027-01-03T10:00:00Z" },
      { user_id: "b", fighter: "nicole  caliari", season: 2027, drafted_on: "2027-01-04", created_at: "2027-01-04T10:00:00Z" },
    ], 2027, []);
    const a = t2.find((u) => u.user_id === "a"), b2 = t2.find((u) => u.user_id === "b");
    check("two spellings of one fighter (FIGHTER_ALIASES) score once: the first drafted, a later one is listed at 0",
      a.pts === 5 && a.fighters.filter((f) => f.dup).length === 1 && b2.pts === 0 && b2.fighters[0].dup === true);
  }
  check("the draft day itself doesn't count, the next card does",
    s.fantasyFighterScore("Ciryl Gane", 2027, "2027-03-07").pts === 0 && s.fantasyFighterScore("Ciryl Gane", 2027, "2027-03-06").pts === 3);
  check("a finish is a KO/TKO or a submission, not a DQ or a decision",
    s.fantasyFinish("KO/TKO") && s.fantasyFinish("Submission") && s.fantasyFinish("Technical sumbission (twister)") &&
    !s.fantasyFinish("DQ") && !s.fantasyFinish("Decision (Split)"));
  check("the scoring constants are what the sheet and FightBot say (5 fighters, 3 and +2)",
    s.FANTASY_ROSTER === 5 && s.FANTASY_WIN === 3 && s.FANTASY_FINISH === 2 &&
    /drafts up to 5 UFC fighters/i.test(readFileSync(join(ROOT, "supabase/functions/ai-breakdown/index.ts"), "utf8")) &&
    /win is 3 points, and a KO\/TKO or submission win is 5/.test(readFileSync(join(ROOT, "supabase/functions/ai-breakdown/index.ts"), "utf8")));
  {
    const before = s.fantasyStandings(rows, 2027, ["u1", "u2", "u4"], "2027-03-07");
    const b1 = before.find((u) => u.user_id === "u1");
    check("the table before a card leaves that card out (how the sheet shows who moved)", b1.pts === 3 && !b1.fighters.some((f) => f.bouts.some((x) => x.date >= "2027-03-07")));
    const cards = s.fantasyCardScores(rows, 2027, ["u1", "u2", "u4"]);
    check("card scores come newest first, one entry per card a rostered fighter fought on", cards.map((c) => c.date).join() === "2027-03-07,2027-02-01");
    check("…each manager's points on a card add up to the season table",
      ["u1", "u2"].every((u) => cards.reduce((n, c) => n + ((c.users[u] || {}).pts || 0), 0) === t.find((x) => x.user_id === u).pts) &&
      cards[0].users.u1.pts === 5 && cards[0].users.u1.bouts.length === 2 && cards[0].users.u2.pts === 3);
    const feed = s.fantasyActivity(rows.map((r, i) => Object.assign({ created_at: r.drafted_on + "T12:00:00Z", pick_no: i + 1 }, r)), 2027, ["u1", "u2"], 30);
    check("the feed lists picks and results, newest first, with the manager's nickname",
      feed[0].kind === "result" && feed[0].date === "2027-03-07" && feed.some((e) => e.kind === "pick" && e.fighter === "Ciryl Gane" && e.nickname === "🦂 JP" && e.pick_no === 2) &&
      feed.every((e, i) => !i || feed[i - 1].at >= e.at) && !feed.some((e) => e.user_id === "u3"));
    check("…and stops at its limit", s.fantasyActivity(rows, 2027, [], 2).length === 2);
  }
}

// --- 3. the app -----------------------------------------------------------------------
console.log("the app's fantasy block");
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
function makeCtx(opts = {}) {
  const calls = [], els = {}, innerHTMLWrites = [];
  const node = (tag) => {
    const n = { tag, className: "", textContent: "", value: "", children: [], attrs: {}, hidden: false, style: {},
      classList: { _s: new Set(), add(c) { this._s.add(c); }, remove(c) { this._s.delete(c); }, contains(c) { return this._s.has(c); }, toggle(c, on) { on ? this._s.add(c) : this._s.delete(c); } },
      setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); return c; },
      focus() { ctx.__focused = this; }, setSelectionRange(a, b) { this.__sel = [a, b]; } };
    Object.defineProperty(n, "innerHTML", { get() { return ""; }, set(v) { innerHTMLWrites.push(v); this.children = []; } });
    return n;
  };
  const el = (id) => els[id] || (els[id] = Object.assign(node("div"), { id }));
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error: console.error },
    String, Object, Array, JSON, Math, Date, Number, Promise, RegExp, Error, encodeURIComponent, setTimeout,
    DAY_MS: 86400000, EVENTS: opts.EVENTS || [], RESULTS_ARCHIVE: {}, RANKINGS: opts.RANKINGS || {}, setInterval: opts.setInterval, clearInterval: opts.clearInterval, FIGHTER_STATS: opts.FIGHTER_STATS || {}, FIGHTER_ALIASES: opts.FIGHTER_ALIASES || {},
    USER_ID: "u-me", userName: "🥊 Me", _lbRows: opts.lbRows || null, _commRows: null, lbRoom: "r1",
    SUPABASE_URL: "https://sb.test", SUPABASE_ANON: "anon", _authReady: Promise.resolve(),
    _authBearer: () => "Bearer t", _sessEmail: () => (opts.noEmail ? null : "me@x.test"),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: "https://x.test/", origin: "https://x.test", pathname: "/" }, history: { replaceState() {} },
    navigator: {}, confirm: () => true, prompt: () => null, openAcct() {}, loadLeaderboard() {}, _anyOverlayOpen: () => false,
    toast: (m) => ctx.__toasts.push(m), __toasts: [],
    document: { getElementById: el, createElement: node, createTextNode: (t) => ({ text: t }), activeElement: null },
    fetch: (url, init = {}) => {
      const method = init.method || "GET", body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, method, body });
      const path = url.replace("https://sb.test", "").split("?")[0];
      let r = (opts.replies || {})[path + " " + method];
      if (typeof r === "function") r = r({ url, body });
      if (!r && path === "/rest/v1/rooms") r = { status: 200, json: [{ id: "r1", name: "Fight <b>Club</b>", code: "AB12CD", owner_id: "u-me", room_members: [{ user_id: "u-me" }, { user_id: "u-jp" }] }] };
      if (!r) r = { status: 200, json: null };
      return Promise.resolve({ ok: r.status < 300, status: r.status, text: () => Promise.resolve(r.json == null ? "" : JSON.stringify(r.json)) });
    },
  });
  ctx.__calls = calls; ctx.__els = els; ctx.__inner = innerHTMLWrites;
  vm.runInContext(SCORING, ctx, { filename: "scoring.js" });
  vm.runInContext(block("rooms"), ctx, { filename: "index.html#rooms" });
  // The fighter card's stats-date line comes from the page's rate helpers.
  const ra = html.indexOf("function noRates(s)"), rb = html.indexOf("// Stat value for display", ra);
  vm.runInContext(html.slice(ra, rb), ctx, { filename: "index.html#rates" });
  vm.runInContext(block("fantasy"), ctx, { filename: "index.html#fantasy" });
  return ctx;
}
const texts = (n, out = []) => { if (n.textContent) out.push(n.textContent); (n.children || []).forEach((c) => texts(c, out)); return out; };
const find = (n, pred) => { if (pred(n)) return n; for (const c of n.children || []) { const f = find(c, pred); if (f) return f; } return null; };
const soon = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
const UPCOMING = [{ date: soon, fights: [bout("Jiří Procházka", "Alex Pereira"), bout("Tom Aspinall", "Jon Jones")] }];
const draftRow = (uid, fighter, hoursAgo = 1, nick = "🦂 JP") => ({ user_id: uid, nickname: nick, fighter, season: Number(soon.slice(0, 4)), drafted_on: soon, created_at: new Date(Date.now() - hoursAgo * 3600000).toISOString() });
const LG = (o = {}) => Object.assign({ status: "done", draft_order: ["u-me", "u-jp"], rounds: 5, pick_seconds: 120, turn: 10,
  turn_started_at: new Date().toISOString(), started_at: new Date().toISOString(), finished_at: new Date().toISOString() }, o);
const all = (n, pred, out = []) => { if (pred(n)) out.push(n); (n.children || []).forEach((c) => all(c, pred, out)); return out; };
const byText = (n, t) => find(n, (x) => x.tag === "button" && x.textContent === t);
const tab = async (ctx, name) => { const b = find(ctx.__els.fantasyBody, (n) => /\bfz-navb\b/.test(n.className) && n.textContent.startsWith(name)); b.onclick(); await settle(); return ctx.__els.fantasyBody; };
const rpcs = (ctx, fn) => ctx.__calls.filter((c) => c.url.endsWith("/rpc/" + fn));
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 404, json: { message: 'relation "public.fantasy_picks" does not exist' } } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const body = ctx.__els.fantasyBody;
  check("before 0025 is applied the sheet says the league isn't on yet", texts(body).some((t) => /isn't switched on yet/.test(t)));
  check("…and offers no search or draft", !find(body, (n) => n.id === "fantasyPick") && !find(body, (n) => /\bfz-nav\b/.test(n.className)));
  check("the sheet opened over Ranks", ctx.__els.fantasyBg.classList.contains("open"));
}
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] },
    "/rest/v1/fantasy_leagues GET": { status: 404, json: { message: 'relation "public.fantasy_leagues" does not exist' } } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  check("…and the same before 0028 is applied", texts(ctx.__els.fantasyBody).some((t) => /isn't switched on yet/.test(t)));
}
{
  // A league after its draft (free agency), with a rival whose nickname is markup.
  const got = [];
  const rows = [draftRow("u-jp", "Alex Pereira", 30, "<img src=x onerror=alert(1)>")];
  const ctx = makeCtx({ EVENTS: UPCOMING, FIGHTER_STATS: { "Islam Makhachev": { rec: "27-1-0", slpm: 2.4, res: ["W SUB R4 2026"], opp: ["Someone"] } },
    replies: { "/rest/v1/fantasy_picks GET": ({ url }) => { got.push(url); return { status: 200, json: rows }; },
      "/rest/v1/fantasy_leagues GET": ({ url }) => { got.push(url); return { status: 200, json: [LG()] }; },
      "/rest/v1/fantasy_queue GET": ({ url }) => { got.push(url); return { status: 200, json: [] }; },
      "/rest/v1/rpc/fantasy_draft POST": ({ body }) => { rows.push(Object.assign(draftRow("u-me", body.p_fighter, 0, "🥊 Me"), { pick_no: null })); return { status: 200, json: rows.at(-1) }; } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const yr = ctx.fantasySeason();
  check("it reads the room's draft, league and your own queue for the season",
    got.length === 3 && got.every((u) => /room_id=eq\.r1/.test(u) && new RegExp("season=eq\\." + yr).test(u)) && /fantasy_queue\?.*user_id=eq\.u-me/.test(got[2]));
  let body = ctx.__els.fantasyBody;
  check("the sheet has the app's tabs: League, Scores, Draft, Team, Players",
    all(body, (n) => /\bfz-navb\b/.test(n.className)).map((n) => n.textContent).join() === "League,Scores,Draft,Team,Players");
  check("the League tab shows your rank card and every member in the standings, the rival by name",
    !!find(body, (n) => n.className === "fz-hero") && texts(body).includes("<img src=x onerror=alert(1)>") && texts(body).includes("🥊 Me"));
  check("…and this week's card with the league's fighters on it", texts(body).some((t) => /^This week/.test(t)) && texts(body).includes("Alex Pereira vs Jiří Procházka"));
  check("…and the league's activity", texts(body).some((t) => /added Alex Pereira/.test(t)));
  check("names reach the page as text: nothing but clearing is written as HTML", ctx.__inner.every((v) => v === ""));
  check("the room name in the title is text too", ctx.__els.fantasyTitle.textContent === "🏟️ Fight <b>Club</b>");
  body = await tab(ctx, "Players");
  check("Players lists every fighter: free ones with + Add, a rostered one with its manager",
    !!find(body, (n) => n.attrs["aria-label"] === "Add Jiří Procházka") && !find(body, (n) => n.attrs["aria-label"] === "Add Alex Pereira") &&
    all(body, (n) => /\bfz-own\b/.test(n.className)).some((n) => n.textContent === "<img src=x onerror=alert(1)>"));
  const free = byText(body, "Free agents"); free.onclick(); await settle(); body = ctx.__els.fantasyBody;
  check("…and the Free agents filter leaves the rostered one out", !texts(find(body, (n) => n.id === "fantasyList")).includes("Alex Pereira") &&
    texts(find(body, (n) => n.id === "fantasyList")).includes("Islam Makhachev"));
  find(body, (n) => n.attrs["aria-label"] === "Open Islam Makhachev").onclick(); await settle(); body = ctx.__els.fantasyBody;
  const card = find(body, (n) => n.className === "fz-fc");
  check("tapping a fighter opens a fighter card with record, stats and recent results",
    !!card && texts(card).includes("27-1-0") && texts(card).includes("2.4") && texts(card).some((t) => /W SUB R4 2026 vs Someone/.test(t)) && texts(card).includes("Free agent"));
  check("…and says its strike numbers have no saved date", texts(card).includes("Strike and takedown numbers (date unavailable)."));
  check("…with an Add button while your roster has room", !!byText(card, "Add to my roster"));
  byText(card, "x").onclick(); await settle();
  check("…which closes again", !find(ctx.__els.fantasyBody, (n) => n.className === "fz-fc"));
  await ctx.fantasyDraft("alex pereira");
  check("a fighter on someone's roster isn't sent to the database", !rpcs(ctx, "fantasy_draft").length && /already on a roster/.test(ctx.__toasts.at(-1)));
  await ctx.fantasyDraft("Conor McGregor");
  check("a name that isn't in the pool isn't sent either", !rpcs(ctx, "fantasy_draft").length && /No UFC fighter called/.test(ctx.__toasts.at(-1)));
  await ctx.fantasyDraft("jiri prochazka"); await settle();
  const call = rpcs(ctx, "fantasy_draft")[0];
  check("a pickup goes through fantasy_draft with the room, the season and the pool's spelling",
    call && call.body.p_room === "r1" && call.body.p_season === yr && call.body.p_fighter === "Jiří Procházka" && call.body.p_nick === "🥊 Me");
  check("…and the sheet re-reads the league", ctx._fz.rows.length === 2);
  body = await tab(ctx, "Team");
  check("Team shows your five slots, the new fighter in one and four empty", texts(body).includes("Jiří Procházka") && all(body, (n) => /\bfz-slot empty\b/.test(n.className)).length === 4);
  check("Undo is offered for a fighter added in the last 24 hours", !!byText(body, "Undo"));
  find(body, (n) => /\bfz-chip\b/.test(n.className) && n.attrs["aria-label"] === "<img src=x onerror=alert(1)>'s team").onclick(); await settle();
  check("tapping a manager shows their team, without Undo", texts(ctx.__els.fantasyBody).includes("Alex Pereira") && !byText(ctx.__els.fantasyBody, "Undo"));
}
{
  // Before the draft: the commissioner sets the clock and starts it; nobody drafts yet.
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] },
    "/rest/v1/rpc/fantasy_start_draft POST": { status: 200, json: LG({ status: "drafting", turn: 0 }) } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  check("before the draft the League tab points to draft day", texts(ctx.__els.fantasyBody).some((t) => /You're the commissioner/.test(t)));
  await ctx.fantasyDraft("Tom Aspinall");
  check("…and nothing is drafted before it starts", !rpcs(ctx, "fantasy_draft").length && /Start the draft first/.test(ctx.__toasts.at(-1)));
  let body = await tab(ctx, "Draft");
  check("the Draft tab gives the commissioner the pick clocks and a Start button", !!byText(body, "10 min") && !!find(body, (n) => n.id === "fantasyStart"));
  byText(body, "10 min").onclick(); await settle(); body = ctx.__els.fantasyBody;
  find(body, (n) => n.id === "fantasyStart").onclick(); await settle();
  const st = rpcs(ctx, "fantasy_start_draft")[0];
  check("Start sends the room, the season and the chosen clock", st && st.body.p_room === "r1" && st.body.p_season === ctx.fantasySeason() && st.body.p_pick_seconds === 600);
}
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] },
    "/rest/v1/rooms GET": { status: 200, json: [{ id: "r1", name: "R", code: "AB12CD", owner_id: "u-jp", room_members: [{ user_id: "u-me" }, { user_id: "u-jp" }] }] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const body = await tab(ctx, "Draft");
  check("a member who isn't the commissioner waits, with no Start button", !find(body, (n) => n.id === "fantasyStart") && texts(body).some((t) => /Waiting for/.test(t)));
  await ctx.fantasyDraft("Tom Aspinall");
  check("…and can't draft before it starts", !rpcs(ctx, "fantasy_draft").length && /hasn't started/.test(ctx.__toasts.at(-1)));
}
{
  // The live draft, you on the clock; the clock runs out on screen.
  let every = null, cleared = 0;
  const lg = LG({ status: "drafting", turn: 0, finished_at: null });
  const ctx = makeCtx({ EVENTS: UPCOMING, RANKINGS: { "Tom Aspinall": 0 },
    setInterval: (fn) => { every = fn; return 7; }, clearInterval: () => { cleared++; },
    replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] }, "/rest/v1/fantasy_leagues GET": () => ({ status: 200, json: [lg] }),
      "/rest/v1/fantasy_queue GET": { status: 200, json: [{ fighters: ["Jon Jones"] }] },
      "/rest/v1/rpc/fantasy_draft POST": { status: 200, json: {} }, "/rest/v1/rpc/fantasy_set_queue POST": ({ body }) => ({ status: 200, json: body.p_fighters }),
      "/rest/v1/rpc/fantasy_tick POST": { status: 200, json: lg } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  let body = ctx.__els.fantasyBody;
  check("during the live draft every tab shows who's on the clock", texts(body).some((t) => /^You're on the clock/.test(t)) && /🔴/.test(find(body, (n) => /\bfz-navb\b/.test(n.className) && /^Draft/.test(n.textContent)).textContent));
  body = await tab(ctx, "Draft");
  check("the draft room shows the clock, round and pick", !!find(body, (n) => n.className === "fz-clock me") && texts(body).some((t) => /^Round 1 · Pick 1\.01/.test(t)) && texts(body).some((t) => /^[12]:\d\d$/.test(t)));
  check("…the board, a column per manager and a row per round", all(body, (n) => /(^| )fz-bh( |$)/.test(n.className)).length === 2 && all(body, (n) => /(^| )fz-bc( |$)/.test(n.className)).length === 10);
  check("…your queue", texts(find(body, (n) => n.className === "fz-queue")).some((t) => /Jon Jones/.test(t)));
  const list = find(body, (n) => n.id === "fantasyList");
  check("…and the best available, a ranked fighter on the next card first, each with Draft", find(list, (n) => n.className === "fz-pl-n").textContent === "Tom Aspinall" && !!find(list, (n) => n.attrs["aria-label"] === "Draft Tom Aspinall"));
  find(list, (n) => n.attrs["aria-label"] === "Queue Tom Aspinall").onclick(); await settle();
  const sq = rpcs(ctx, "fantasy_set_queue")[0];
  check("starring a fighter adds it to the end of your queue", sq && sq.body.p_fighters.join("|") === "Jon Jones|Tom Aspinall" && ctx._fz.queue.length === 2);
  find(ctx.__els.fantasyBody, (n) => n.attrs["aria-label"] === "Move Tom Aspinall up").onclick(); await settle();
  check("…and the arrows reorder it", rpcs(ctx, "fantasy_set_queue").at(-1).body.p_fighters.join("|") === "Tom Aspinall|Jon Jones");
  find(ctx.__els.fantasyBody, (n) => n.attrs["aria-label"] === "Draft Tom Aspinall").onclick(); await settle();
  check("Draft sends your pick", rpcs(ctx, "fantasy_draft").length === 1 && rpcs(ctx, "fantasy_draft")[0].body.p_fighter === "Tom Aspinall");
  check("no Undo during the live draft", !ctx._fzCanRelease(draftRow("u-me", "X", 0)));
  lg.turn_started_at = new Date(Date.now() - 200000).toISOString();
  await ctx.fantasyLoad("r1", ctx.fantasySeason()); await settle();
  check("a live draft runs a once-a-second clock while the sheet is open", typeof every === "function");
  every(); await settle();
  check("…and a clock that ran out asks the database to move the draft on", rpcs(ctx, "fantasy_tick").length === 1 && rpcs(ctx, "fantasy_tick")[0].body.p_room === "r1");
  every(); await settle();
  check("…once, not every second", rpcs(ctx, "fantasy_tick").length === 1);
  const c0 = cleared; ctx.closeFantasy();
  check("closing the sheet stops the clock", cleared > c0 && ctx._fz.timer === 0);
}
{
  // Before the draft, an open sheet keeps checking for the commissioner's start.
  let every = null, lg = null;
  const ctx = makeCtx({ EVENTS: UPCOMING, setInterval: (fn) => { every = fn; return 9; }, clearInterval() {},
    replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] }, "/rest/v1/fantasy_leagues GET": () => ({ status: 200, json: lg ? [lg] : [] }),
      "/rest/v1/rooms GET": { status: 200, json: [{ id: "r1", name: "R", code: "AB12CD", owner_id: "u-jp", room_members: [{ user_id: "u-me" }, { user_id: "u-jp" }] }] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  check("an open pre-draft sheet keeps checking for the start", typeof every === "function");
  lg = LG({ status: "drafting", turn: 0, finished_at: null });
  for (let i = 0; i < 5; i++) every();
  await settle();
  check("…and shows the draft once the commissioner starts it", ctx._fzDrafting() && texts(ctx.__els.fantasyBody).some((t) => /^You're on the clock/.test(t)));
}
{
  // A refresh during the draft doesn't take the search box away from someone typing.
  let every = null;
  const lg = LG({ status: "drafting", turn: 0, finished_at: null });
  const rows = [];
  const ctx = makeCtx({ EVENTS: UPCOMING, setInterval: (fn) => { every = fn; return 9; }, clearInterval() {},
    replies: { "/rest/v1/fantasy_picks GET": () => ({ status: 200, json: rows }), "/rest/v1/fantasy_leagues GET": () => ({ status: 200, json: [lg] }) } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const body = await tab(ctx, "Players");
  const inp = find(body, (n) => n.id === "fantasyPick");
  inp.value = "tom"; inp.selectionStart = inp.selectionEnd = 3; inp.oninput(); ctx.document.activeElement = inp;
  const writes = ctx.__inner.length;
  for (let i = 0; i < 5; i++) every();
  await settle();
  check("a refresh that changed nothing doesn't redraw the sheet", ctx.__inner.length === writes && find(ctx.__els.fantasyBody, (n) => n.id === "fantasyPick") === inp);
  rows.push(Object.assign(draftRow("u-jp", "Jon Jones", 0), { pick_no: 1 }));
  for (let i = 0; i < 5; i++) every();
  await settle();
  const inp2 = find(ctx.__els.fantasyBody, (n) => n.id === "fantasyPick");
  check("…and one that did keeps the search box focused, with its text and cursor", inp2 !== inp && ctx.__focused === inp2 && inp2.value === "tom" && String(inp2.__sel) === "3,3");
}
{
  // The live draft, someone else on the clock.
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] },
    "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG({ status: "drafting", turn: 1, finished_at: null })] },
    "/rest/v1/rpc/fantasy_skip_turn POST": { status: 200, json: {} } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  await ctx.fantasyDraft("Tom Aspinall");
  check("out of turn nothing is sent", !rpcs(ctx, "fantasy_draft").length && /isn't your pick/.test(ctx.__toasts.at(-1)));
  const body = await tab(ctx, "Draft");
  check("the board shows whose pick it is and no Draft buttons", texts(body).some((t) => /is on the clock$/.test(t)) && !find(body, (n) => /^Draft /.test(n.attrs["aria-label"] || "")));
  byText(body, "Skip this pick").onclick(); await settle();
  check("the commissioner can skip the pick on the clock", rpcs(ctx, "fantasy_skip_turn").length === 1);
}
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] },
    "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG({ status: "drafting", turn: 0, finished_at: null })] },
    "/rest/v1/rpc/fantasy_draft POST": { status: 400, json: { message: "not your turn" } } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  await ctx.fantasyDraft("Tom Aspinall"); await settle();
  check("a pick that lost the race with the clock says the pick moved on", /clock ran out/.test(ctx.__toasts.at(-1)));
}
{
  const mine = [1, 2, 3, 4, 5].map((i) => draftRow("u-me", "Fighter Number" + i, 30));
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: mine }, "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG()] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  await ctx.fantasyDraft("Tom Aspinall");
  check("a full roster sends nothing", !rpcs(ctx, "fantasy_draft").length && /roster is full/.test(ctx.__toasts.at(-1)));
  const body = await tab(ctx, "Team");
  check("…and no Undo after 24 hours", !byText(body, "Undo"));
}
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] }, "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG()] },
    "/rest/v1/rpc/fantasy_draft POST": { status: 400, json: { message: "already drafted" } } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  await ctx.fantasyDraft("Tom Aspinall"); await settle();
  check("a fighter someone else just drafted says so", /just drafted by someone else/.test(ctx.__toasts.at(-1)));
}
{
  const ctx = makeCtx({ noEmail: true });
  await ctx.roomsLoad(); ctx.lbRoom = "r1"; ctx._rooms = [{ id: "r1", name: "R", members: ["u-me"] }]; ctx._roomsFor = "u-me";
  ctx.openFantasy("r1"); await settle();
  check("without an email account nothing is read", !ctx.__calls.some((c) => /fantasy_/.test(c.url)) && texts(ctx.__els.fantasyBody).some((t) => /email accounts/.test(t)));
}
{
  // December, the year's last card done: the draft moves to next year.
  const s1 = makeCtx({ EVENTS: [{ date: "2000-01-01", fights: [bout("A B", "C D", "A B", "KO/TKO")] }] }).fantasySeason();
  const etYear = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 4));
  const s2 = makeCtx({ EVENTS: [{ date: `${etYear + 5}-01-01`, fights: [bout("A B", "C D")] }] }).fantasySeason();
  check("with no UFC card left this year, the season is next year", s1 === etYear + 1 && s2 === etYear + 1);
  const s3 = makeCtx({ EVENTS: [{ date: `${etYear}-12-31`, fights: [bout("A B", "C D")] }] }).fantasySeason();
  check("with a card left this year, the season is this year", s3 === etYear || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }) > `${etYear}-12-31`);
}
{
  // One fighter, two spellings: the pool offers the current one, and the old
  // spelling of a drafted fighter reads as taken.
  const rows = [draftRow("u-jp", "Nicolle Caliari", 2)];
  const ctx = makeCtx({ EVENTS: UPCOMING, FIGHTER_STATS: { "Nicole Caliari": {}, "Nicolle Caliari": {}, "Amanda Lemos": {} },
    FIGHTER_ALIASES: { "Nicole Caliari": "Nicolle Caliari" }, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: rows }, "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG()] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const pool = ctx.fantasyPool();
  check("the pool lists one fighter once, under the current spelling", pool.includes("Nicolle Caliari") && !pool.includes("Nicole Caliari"));
  await ctx.fantasyDraft("Nicole Caliari");
  check("the old spelling of a drafted fighter is already on a roster", !rpcs(ctx, "fantasy_draft").length && /already on a roster/.test(ctx.__toasts.at(-1)));
  let body = await tab(ctx, "Players");
  byText(body, "Free agents").onclick(); await settle(); body = ctx.__els.fantasyBody;
  const pick = find(body, (n) => n.id === "fantasyPick");
  pick.value = "lem"; pick.oninput();
  check("typing part of a name narrows the list to the fighters it fits", texts(find(ctx.__els.fantasyBody, (n) => n.id === "fantasyList")).includes("Amanda Lemos") &&
    !texts(find(ctx.__els.fantasyBody, (n) => n.id === "fantasyList")).some((t) => /Caliari|Procházka/.test(t)));
  pick.value = "Cal"; pick.oninput();
  check("…and free agents never show a taken one", !texts(find(ctx.__els.fantasyBody, (n) => n.id === "fantasyList")).some((t) => /Caliari/.test(t)));
}
{
  // Part of a name drafts the one fighter it fits; an ambiguous part drafts nobody.
  const ctx = makeCtx({ FIGHTER_STATS: { "Ian Machado Garry": {}, "Ian Garry Jr": {}, "Natália Silva": {}, "Amanda Lemos": {} },
    replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] }, "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG()] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  await ctx.fantasyDraft("Ian");
  check("a part two fighters fit drafts nobody and says so", !rpcs(ctx, "fantasy_draft").length && /More than one/.test(ctx.__toasts.at(-1)));
  await ctx.fantasyDraft("natalia");
  const d = rpcs(ctx, "fantasy_draft")[0];
  check("an accent-free part one fighter fits drafts that fighter's own spelling", !!d && d.body.p_fighter === "Natália Silva");
}
{
  // Last season's final table stays one tap away once the draft moves on.
  const etYear = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 4));
  const urls = [];
  const ctx = makeCtx({ EVENTS: [{ date: "2000-01-01", fights: [bout("A B", "C D", "A B", "KO/TKO")] }],
    replies: { "/rest/v1/fantasy_picks GET": ({ url }) => { urls.push(url); return { status: 200, json: [] }; } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const open = ctx.fantasySeason(), tabs = all(ctx.__els.fantasyBody, (n) => /\bfz-tab\b/.test(n.className));
  check("the sheet offers the open season and the one before it", open === etYear + 1 && tabs.map((b) => b.textContent).join() === `${open - 1},${open}`);
  tabs[0].onclick(); await settle();
  check("tapping last season reads its draft", new RegExp("season=eq\\." + (open - 1)).test(urls.at(-1)) && ctx._fz.season === open - 1);
  check("…shows its final table", texts(ctx.__els.fantasyBody).some((t) => /final table/.test(t)));
  await ctx.fantasyDraft("A B");
  check("…and drafts nothing into a closed season", !rpcs(ctx, "fantasy_draft").length && /closed/.test(ctx.__toasts.at(-1)));
}
{
  // Scores: a decided card, each manager's points on it, the week's winner first.
  const past = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const yr = Number(past.slice(0, 4)), early = `${yr}-01-01`;
  const rows = [{ user_id: "u-jp", nickname: "🦂 JP", fighter: "Jiří Procházka", season: yr, drafted_on: early, created_at: early + "T10:00:00Z" },
    { user_id: "u-me", nickname: "🥊 Me", fighter: "Alex Pereira", season: yr, drafted_on: early, created_at: early + "T10:00:00Z" }];
  const ctx = makeCtx({ EVENTS: [{ date: past, name: "UFC 999", fights: [bout("Jiří Procházka", "Alex Pereira", "Jiří Procházka", "KO/TKO")] }, ...UPCOMING],
    replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: rows }, "/rest/v1/fantasy_leagues GET": { status: 200, json: [LG()] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  if (ctx._fz.season === yr) {
    const body = await tab(ctx, "Scores");
    const sc = all(body, (n) => /^fz-sc( |$)/.test(n.className));
    check("Scores lists the card with each manager's points, the week's winner first",
      !!byText(body, "UFC 999") && sc.length === 2 && texts(sc[0]).includes("🏆 🦂 JP") && texts(sc[0]).includes("5") && texts(sc[1]).includes("0"));
  } else check("Scores lists the card with each manager's points, the week's winner first (season rolled over: skipped)", true);
}
check("Escape closes the fantasy sheet before the room sheet and Ranks",
  html.indexOf('["fantasyBg"') > 0 && html.indexOf('["fantasyBg"') < html.indexOf('["roomBg"') && html.indexOf('["fantasyBg"') < html.indexOf('["lbPanel"'));
check("the 🏟️ button on Ranks shows only with a room selected", /function _syncFantasyBtn\(\)\{[\s\S]*?b\.hidden=!_curRoom\(\);/.test(html) &&
  /id="lbFantasyBtn"[^>]*hidden/.test(html) && /_syncFantasyBtn\(\)/.test(block("rooms")));
check("the privacy policy lists fantasy drafts", /fantasy league/i.test(readFileSync(join(ROOT, "privacy.html"), "utf8")));

if (failures) { console.error(`\ncheck:fantasy — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:fantasy — the draft holds in the database, scores from scoring.js, and the sheet fails closed.");
