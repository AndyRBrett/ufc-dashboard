// check:survivor — the room's survivor pool (`// survivor:start … :end`,
// migration 0033).
//
// Guards: a loss or a started card with no pick puts a player out; a draw, a
// no contest or a bout that fell through doesn't; an undecided bout stops the
// count; only first-card pickers are in; older cards come from
// RESULTS_ARCHIVE; the last one in is champion (shared when everyone left
// goes out together, never while two are in); a used fighter isn't offered;
// the panels write names as text; and the migration takes picks only from
// members before the first bell, never a fighter twice a season, lets only
// the owner start a season, and hides other players' picks until the card
// starts.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
const sql = readFileSync(join(ROOT, "supabase/migrations/0033_survivor.sql"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const sv = block("survivor");
check("text only (no innerHTML)", !/innerHTML/.test(sv));
check("picking screen calls svRenderPick", /svRenderPick\(\)/.test(html.slice(html.indexOf("function updateFNPre"), html.indexOf("function updateFNPre") + 6000)));
check("live view calls svRenderLive", /svRenderLive\(\)/.test(html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"))));
check("both panels are in the page", /id="fn-survivor"/.test(html) && /id="fnl-survivor"/.test(html));

const els = {};
const mkEl = id => {
  const e = { id, hidden: true, children: [], className: "", attrs: {}, disabled: false, value: "", selected: false,
    appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; }, querySelector() { return null; } };
  Object.defineProperty(e, "textContent", { get() { return this._t || ""; }, set(v) { this._t = String(v); if (v === "") this.children = []; } });
  return e;
};
const toasts = [], timers = [];
let rpc = [], rpcNext = () => Promise.resolve([]);
const ctx = vm.createContext({
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)), createElement: t => mkEl(t), activeElement: null },
  Date, Math, Number, String, Object, JSON, Promise, Array,
  boutDecided: f => !!(f && (f.winner || f.state === "post")),
  picksLocked: ev => !!(ev && ev.started), _eventFinished: d => d < "2026-10-22", _fnNameShort: n => String(n || "").replace(/^\S+\s/, ""),
  _sessEmail: () => "a@b.c", toast: m => toasts.push(m), USER_ID: "me", userName: "🥊 Andy",
  _curRoom: () => ({ id: "room1", name: "Fight Club", owner_id: "me" }), fnLive: false, fnModeOpen: () => false,
  confirm: () => true,
  setInterval: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
  _roomRpc: (fn, args) => { rpc.push({ fn, args }); return rpcNext(fn, args); }
});
const b = (a, c, extra = {}) => Object.assign({ f1: { n: a }, f2: { n: c } }, extra);
// Two old cards only in the archive, one past card in EVENTS, and tonight's.
ctx.RESULTS_ARCHIVE = {
  "2026-10-01": { name: "UFC 330: Old", fights: [{ f1: "Ana Ruiz", f2: "Bea Cole", winner: "Ana Ruiz", method: "KO/TKO" }, { f1: "Cara Dunn", f2: "Dee Fox", winner: "Dee Fox", method: "Decision" }, { f1: "Eve Gray", f2: "Fay Hill", winner: "Eve Gray", method: "Submission" }] },
  "2026-10-08": { name: "UFC Fight Night: Gil vs. Hal", fights: [{ f1: "Gil Ivy", f2: "Hal Jay", winner: "", method: "Draw (majority)" }, { f1: "Ike Kim", f2: "Jo Lee", winner: "Jo Lee", method: "KO/TKO" }] },
  "2026-09-01": { name: "Before the season", fights: [] }
};
ctx.EVENTS = [
  { date: "2026-10-15", name: "UFC 331: Past", started: true, fights: [b("Kai Moe", "Lu Ng", { winner: "Kai Moe", method: "KO/TKO" }), b("Max Ode", "Ned Pax", { method: "No contest", state: "post" }), b("Ty Vu", "Uma Wex")] },
  { date: "2026-10-22", name: "UFC 332: Tonight", started: false, fights: [b("Oz Quin", "Pat Ray"), b("Ana Ruiz", "Sky Tor")] }
];
vm.runInContext(sv, ctx);

const cards = ctx.svCards("2026-10-01");
check("cards from the season's start on, archive then EVENTS, in order", cards.map(c => c.date).join() === "2026-10-01,2026-10-08,2026-10-15,2026-10-22");
check("archived cards count as started", cards[0].started && cards[1].started && cards[2].started && !cards[3].started);
check("win, loss, draw, no contest", ctx.svOutcome(cards[0], "ana ruiz") === "win" && ctx.svOutcome(cards[0], "Cara Dunn") === "loss" && ctx.svOutcome(cards[1], "Gil Ivy") === "push" && ctx.svOutcome(cards[2], "Ned Pax") === "push");
check("a fighter not on a started card: the bout fell through", ctx.svOutcome(cards[2], "Nobody Here") === "push");
check("a bout left undecided on a finished card was cancelled: a push", ctx.svOutcome(cards[2], "Ty Vu") === "push" && cards[2].finished && !cards[3].finished);
check("an undecided bout is pending", ctx.svOutcome(cards[3], "Oz Quin") === "pending");

const row = (user_id, event_date, fighter, nickname = "") => ({ kind: "pick", user_id, nickname, event_date, fighter });
const rows = [
  { kind: "season", user_id: "me", event_date: "2026-10-01" },
  row("me", "2026-10-01", "Ana Ruiz", "🥊 Andy"), row("u1", "2026-10-01", "Dee Fox", "🦁 Jordan"), row("u2", "2026-10-01", "Cara Dunn", "🐻 Sam"),
  row("u3", "2026-10-01", "Eve Gray", "🐺 Lee"),
  row("me", "2026-10-08", "Jo Lee"), row("u1", "2026-10-08", "Gil Ivy"), row("u3", "2026-10-08", "Ike Kim"),
  row("me", "2026-10-15", "Ned Pax"), row("u1", "2026-10-15", "Kai Moe"),
  row("u9", "2026-10-08", "Hal Jay", "🦊 Late"),
  row("me", "2026-10-22", "Oz Quin"), row("u1", "2026-10-22", null)
];
const idx = ctx.svIndex(rows);
const st = ctx.svStandings(idx, ctx.svCards(idx.season.start));
const P = id => st.players.find(p => p.id === id);
check("only first-card pickers are in", st.players.length === 4 && !P("u9"));
check("a loss puts a player out on that card", !P("u2").alive && P("u2").outOn === "2026-10-01" && P("u2").outWith === "Cara Dunn");
check("a loss later on", !P("u3").alive && P("u3").outOn === "2026-10-08");
check("a draw keeps a player in", P("u1").alive);
check("a no contest keeps a player in", P("me").alive);
check("two still in: no champion", !st.over && st.champs.length === 0);
check("tonight's picks are pending, hidden ones too", P("me").log.at(-1).res === "pending" && P("u1").log.at(-1).res === "pending");
{
  const r2 = rows.filter(x => !(x.user_id === "u1" && x.event_date === "2026-10-15"));
  const s2 = ctx.svStandings(ctx.svIndex(r2), ctx.svCards("2026-10-01"));
  check("a started card with no pick puts a player out", !s2.players.find(p => p.id === "u1").alive && s2.players.find(p => p.id === "u1").why === "none");
  check("the last one in is champion", s2.over && s2.champs.join() === "me");
}
{
  const r3 = [{ kind: "season", user_id: "me", event_date: "2026-10-01" }, row("me", "2026-10-01", "Bea Cole"), row("u1", "2026-10-01", "Cara Dunn")];
  const s3 = ctx.svStandings(ctx.svIndex(r3), ctx.svCards("2026-10-01"));
  check("everyone left out on the same card: they share it", s3.over && s3.champs.sort().join() === "me,u1");
}
{
  const s4 = ctx.svStandings(ctx.svIndex([{ kind: "season", user_id: "me", event_date: "2026-10-01" }, row("me", "2026-10-01", "Ana Ruiz"), row("me", "2026-10-08", "Hal Jay")]), ctx.svCards("2026-10-01"));
  check("playing alone: never crowned, out on a loss", !s4.over && !s4.players[0].alive);
}
{
  ctx.EVENTS[1].started = true;
  const s5 = ctx.svStandings(idx, ctx.svCards("2026-10-01"));
  check("a started card with an undecided bout stops the count", s5.pending && P("me").alive);
  ctx.EVENTS[1].started = false;
}
check("used fighters are this season's other cards", JSON.stringify(Object.keys(ctx.svUsed(idx, "me", "2026-10-22")).sort()) === JSON.stringify(["ana ruiz", "jo lee", "ned pax"]));

// The picking panel.
const flat = e => [e._t || ""].concat((e.children || []).flatMap(flat));
const find = (e, cls) => (e.className === cls ? [e] : []).concat((e.children || []).flatMap(c => find(c, cls)));
ctx.fnEv = ctx.EVENTS[1]; ctx.fnFights = ctx.EVENTS[1].fights;
rpcNext = fn => Promise.resolve(fn === "room_survivor" ? rows : true);
await ctx.svLoad(true);
const el = els["fn-survivor"];
let txt = flat(el).join(" | ");
check("panel shows who's still in", !el.hidden && /2 of 4 still in/.test(txt));
const sel = find(el, "sv-sel")[0];
const opts = sel ? sel.children.slice(1) : [];
const ana = opts.find(o => o.value === "Ana Ruiz");
check("every fighter on the card is offered", opts.length === 4);
check("a fighter used this season is marked and can't be picked", ana && ana.disabled && /used/.test(ana._t));
check("your own pick shows", /Your pick: Oz Quin/.test(txt));
check("standings: hidden pick, and who's out", /Picked, hidden until the card starts/.test(txt) && /Out: Cara Dunn lost/.test(txt) && /Out: Ike Kim lost/.test(txt));
rpc = [];
await ctx.svPick("Pat Ray");
const sent = rpc.find(c => c.fn === "survivor_pick");
check("a pick goes to the room", sent && sent.args.p_fighter === "Pat Ray" && sent.args.p_date === "2026-10-22" && sent.args.p_room === "room1");
rpcNext = fn => fn === "survivor_pick" ? Promise.reject(new Error("already used")) : Promise.resolve(rows);
await ctx.svPick("Ana Ruiz");
check("the server's refusal of a used fighter is explained", toasts.some(t => /already used Ana Ruiz/.test(t)));
rpcNext = fn => Promise.resolve(fn === "room_survivor" ? rows : true);

// Out players and late joiners don't get the list; the owner can't restart mid-season.
ctx.USER_ID = "u2"; ctx.svRenderPick();
txt = flat(el).join(" | ");
check("an out player sees why, and no list", !find(el, "sv-sel").length && /You're out: Cara Dunn lost on UFC 330/.test(txt));
ctx.USER_ID = "u9"; ctx.svRenderPick();
check("someone who missed the first card waits for the next season", !find(el, "sv-sel").length && /You can join the next one/.test(flat(el).join(" | ")));
ctx.USER_ID = "me"; ctx.svRenderPick();
check("no new-season button while a season runs", !flat(el).some(t => /Start a new season/.test(t)));

// No season yet.
rpcNext = fn => Promise.resolve(fn === "room_survivor" ? [] : true);
await ctx.svLoad(true);
check("owner can start a season on an upcoming card", flat(el).some(t => /Start a season on this card/.test(t)));
rpc = [];
await ctx.svStart();
check("starting sends the card date", rpc.some(c => c.fn === "survivor_start" && c.args.p_date === "2026-10-22"));
ctx._curRoom = () => ({ id: "room1", name: "Fight Club", owner_id: "u1" });
ctx.svRenderPick();
check("a member can't start one", !flat(el).some(t => /Start a season/.test(t)) && flat(el).some(t => /host starts a season/.test(t)));
rpc = []; await ctx.svStart();
check("…and nothing is sent", !rpc.length);

// No migration yet.
rpcNext = () => Promise.reject(new Error("function public.room_survivor does not exist"));
ctx._sv.room = { key: "", rows: null, state: "", at: 0 };
await ctx.svLoad(true);
ctx.svRenderPick();
check("no migration yet: the panel stays hidden", ctx._sv.room.state === "off" && el.hidden);
check("one poll timer", timers.length === 1 && timers[0].ms === ctx.SV_POLL_MS);

// The migration.
check("picks lock at the card's first bell", /now\(\) >= public\.card_first_bell\(p_date\) then raise exception 'card started'/.test(sql));
check("never the same fighter twice a season", /raise exception 'already used'/.test(sql) && /survivor_picks_once[\s\S]*?lower\(fighter\)/.test(sql));
check("only the owner starts a season", /owner_id = me\) then raise exception 'room owners only'/.test(sql));
check("others' picks hidden until the first bell", /case when p\.user_id = auth\.uid\(\)::text or now\(\) >= public\.card_first_bell\(p\.event_date\) then p\.fighter end/.test(sql));
check("no direct table access for clients", /revoke all on public\.survivor_seasons, public\.survivor_picks from anon, authenticated;/.test(sql));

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
  -- The card's first bell, set per card by the test; far off otherwise.
  create table public.pick_locks (event_date text, a text, b text, lock_at timestamptz, primary key (event_date, a, b));
  create table public.test_bells (event_date text primary key, at timestamptz);
  create function public.card_first_bell(p_date text) returns timestamptz language sql stable as
    $$ select coalesce((select at from public.test_bells where event_date = p_date), 'infinity'::timestamptz) $$;
  grant execute on function public.card_first_bell(text) to anon, authenticated, service_role;
`);
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0033_survivor.sql"]) await db.exec(mig(m));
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
const day = async n => (await db.query(`select (((now() at time zone 'America/New_York')::date) + $1::int)::text d`, [n])).rows[0].d;
const NEXT = await day(7), LATER = await day(14), PAST = await day(-7);
const pick = (uid, date, f) => as(uid, `select public.survivor_pick($1, $2, $3, $4)`, [R1, date, f, "Nick"]);
const start = (uid, date) => as(uid, `select public.survivor_start($1, $2)`, [R1, date]);
check("db: no season, no picks", /no season/.test(await err(pick(A, NEXT, "Jon Jones"))));
check("db: a member can't start a season", /room owners only/.test(await err(start(B, NEXT))));
check("db: not on a past card", /upcoming card/.test(await err(start(A, PAST))));
check("db: the owner starts one", !(await err(start(A, NEXT))));
check("db: members pick on the first card", !(await err(pick(A, NEXT, "Jon Jones"))) && !(await err(pick(B, NEXT, "Tom Aspinall"))));
check("db: an outsider can't", /members only/.test(await err(pick(C, NEXT, "Jon Jones"))));
check("db: a card before the season isn't in it", /not in this season/.test(await err(pick(A, PAST, "Jon Jones"))));
check("db: changing tonight's pick is fine", !(await err(pick(A, NEXT, "Alex Pereira"))));
check("db: the same fighter twice a season is refused, any case", /already used/.test(await err(pick(A, LATER, "alex pereira"))));
check("db: a fresh fighter on the next card is fine", !(await err(pick(A, LATER, "Jon Jones"))));
await db.exec(`insert into pick_locks values ('${LATER}', 'jon jones', 'tom aspinall', now() + interval '14 days'), ('${LATER}', 'ciryl gane', 'sergei pavlovich', now() + interval '14 days')`);
check("db: once the card's bouts are known, a fighter not on it is refused", /not on this card/.test(await err(pick(B, LATER, "Made Up Guy"))));
check("db: a fighter on it is fine, any case", !(await err(pick(B, LATER, "CIRYL GANE "))));
await db.exec(`insert into test_bells values ('${NEXT}', now() - interval '1 minute')`);
check("db: locked at the first bell", /card started/.test(await err(pick(B, NEXT, "Jon Jones"))));
const seen = (await as(B, `select * from public.room_survivor($1) where kind = 'pick' order by event_date, user_id`, [R1])).rows;
const aLater = seen.find(r => r.user_id === A && r.event_date === LATER), aNext = seen.find(r => r.user_id === A && r.event_date === NEXT);
check("db: another player's pick is hidden until its card starts", aLater && aLater.fighter === null && aNext && aNext.fighter === "Alex Pereira");
check("db: your own pick always shows", (await as(A, `select fighter from public.room_survivor($1) where kind = 'pick' and event_date = $2`, [R1, LATER])).rows[0].fighter === "Jon Jones");
check("db: the season row comes back", seen.length === 4 && (await as(B, `select * from public.room_survivor($1) where kind = 'season'`, [R1])).rows[0].event_date === NEXT);
check("db: an outsider reads nothing", (await as(C, `select * from public.room_survivor($1)`, [R1])).rows.length === 0);
check("db: no direct writes", /permission denied/.test(await err(as(A, `insert into survivor_picks (room_id, start_date, user_id, event_date, fighter) values ('${R1}', '${NEXT}', '${A}', '${LATER}', 'x y')`))));
check("db: a new season clears the old picks", !(await err(start(A, LATER))) && (await db.query(`select count(*)::int n from survivor_picks`)).rows[0].n === 0);
await pick(B, LATER, "Jon Jones");
await as(B, `select public.delete_my_account()`).catch(() => null);
check("db: deleting an account removes its picks", (await db.query(`select count(*)::int n from survivor_picks where user_id = $1`, [B])).rows[0].n === 0);

if (failures) { console.error("check:survivor: " + failures + " failed"); process.exit(1); }
console.log("check:survivor: ok");
