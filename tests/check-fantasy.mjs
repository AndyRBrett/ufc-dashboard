// check:fantasy — a room's fantasy league.
//
// Guards the ways the league could go wrong without anything throwing:
//   1. the database: a draft from an anonymous session, a non-member, a sixth
//      fighter, a fighter already on a roster (any spelling), a season that
//      isn't this year or next, a backdated draft, someone else's release, a
//      release after 24 hours, or a draft surviving its room or its account;
//      and the database's fighter key drifting from scoring.js's fantasyKey.
//   2. scoring.js's fantasyStandings: a win 3, a finish 5, a loss 0, nothing
//      from before the draft day or outside the season, the newest results
//      (EVENTS) over the archive, and the whole room listed.
//   3. the app's `// fantasy:start … :end` block: the sheet says "not on yet"
//      (and offers no draft) before 0025 is applied, drafts through the RPC
//      for the selected room and season, refuses what the database would,
//      offers Undo only inside 24 hours, rolls the season over in December,
//      and renders names with textContent only.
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
console.log("database (0025 in PGlite)");
const A = "11111111-1111-1111-1111-111111111111", B = "22222222-2222-2222-2222-222222222222";
const C = "33333333-3333-3333-3333-333333333333", ANON = "44444444-4444-4444-4444-444444444444";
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
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0025_room_fantasy.sql"]) await db.exec(mig(m));
await db.exec(mig("0014_delete_account.sql"));   // re-runnable: now lists fantasy_picks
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
      setAttribute(k, v) { this.attrs[k] = v; }, appendChild(c) { this.children.push(c); return c; } };
    Object.defineProperty(n, "innerHTML", { get() { return ""; }, set(v) { innerHTMLWrites.push(v); this.children = []; } });
    return n;
  };
  const el = (id) => els[id] || (els[id] = Object.assign(node("div"), { id }));
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error: console.error },
    String, Object, Array, JSON, Math, Date, Number, Promise, RegExp, Error, encodeURIComponent, setTimeout,
    DAY_MS: 86400000, EVENTS: opts.EVENTS || [], RESULTS_ARCHIVE: {}, FIGHTER_STATS: opts.FIGHTER_STATS || {}, FIGHTER_ALIASES: opts.FIGHTER_ALIASES || {},
    USER_ID: "u-me", userName: "🥊 Me", _lbRows: opts.lbRows || null, _commRows: null, lbRoom: "r1",
    SUPABASE_URL: "https://sb.test", SUPABASE_ANON: "anon", _authReady: Promise.resolve(),
    _authBearer: () => "Bearer t", _sessEmail: () => (opts.noEmail ? null : "me@x.test"),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { href: "https://x.test/", origin: "https://x.test", pathname: "/" }, history: { replaceState() {} },
    navigator: {}, confirm: () => true, prompt: () => null, openAcct() {}, loadLeaderboard() {}, _anyOverlayOpen: () => false,
    toast: (m) => ctx.__toasts.push(m), __toasts: [],
    document: { getElementById: el, createElement: node, createTextNode: (t) => ({ text: t }) },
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
  vm.runInContext(block("fantasy"), ctx, { filename: "index.html#fantasy" });
  return ctx;
}
const texts = (n, out = []) => { if (n.textContent) out.push(n.textContent); (n.children || []).forEach((c) => texts(c, out)); return out; };
const find = (n, pred) => { if (pred(n)) return n; for (const c of n.children || []) { const f = find(c, pred); if (f) return f; } return null; };
const soon = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
const UPCOMING = [{ date: soon, fights: [bout("Jiří Procházka", "Alex Pereira"), bout("Tom Aspinall", "Jon Jones")] }];
const draftRow = (uid, fighter, hoursAgo = 1, nick = "🦂 JP") => ({ user_id: uid, nickname: nick, fighter, season: Number(soon.slice(0, 4)), drafted_on: soon, created_at: new Date(Date.now() - hoursAgo * 3600000).toISOString() });
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 404, json: { message: 'relation "public.fantasy_picks" does not exist' } } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const body = ctx.__els.fantasyBody;
  check("before 0025 is applied the sheet says the league isn't on yet", texts(body).some((t) => /isn't switched on yet/.test(t)));
  check("…and offers no draft box", !find(body, (n) => n.id === "fantasyPick"));
  check("the sheet opened over Ranks", ctx.__els.fantasyBg.classList.contains("open"));
}
{
  let got = null;
  const rows = [draftRow("u-jp", "Alex Pereira", 30, "<img src=x onerror=alert(1)>")];
  const ctx = makeCtx({ EVENTS: UPCOMING, FIGHTER_STATS: { "Islam Makhachev": {} },
    replies: { "/rest/v1/fantasy_picks GET": ({ url }) => { got = url; return { status: 200, json: rows }; },
      "/rest/v1/rpc/fantasy_draft POST": ({ body }) => { rows.push(draftRow("u-me", body.p_fighter, 0, "🥊 Me")); return { status: 200, json: rows[rows.length - 1] }; } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  check("it reads the selected room's draft for the season", /room_id=eq\.r1/.test(got) && new RegExp("season=eq\\." + ctx.fantasySeason()).test(got));
  const body = ctx.__els.fantasyBody;
  check("every member is in the table, the drafter by name", texts(body).includes("<img src=x onerror=alert(1)>") && texts(body).includes("🥊 Me"));
  check("names reach the page as text: nothing but clearing is written as HTML", ctx.__inner.every((v) => v === ""));
  check("the room name in the title is text too", ctx.__els.fantasyTitle.textContent === "🏟️ Fight <b>Club</b>");
  check("the pool offers upcoming fighters and the stats file, minus anyone taken",
    (() => { const v = ctx.fantasyPool(), s = texts(find(ctx.__els.fantasyBody, (n) => n.id === "fantasySugg"));
      return v.includes("Jiří Procházka") && v.includes("Islam Makhachev") && s.includes("Jiří Procházka") && !s.includes("Alex Pereira"); })());
  await ctx.fantasyDraft("alex pereira");
  check("a fighter on someone's roster isn't sent to the database", !ctx.__calls.some((c) => /fantasy_draft/.test(c.url)) && /already on a roster/.test(ctx.__toasts.at(-1)));
  await ctx.fantasyDraft("Conor McGregor");
  check("a name that isn't in the pool isn't sent either", !ctx.__calls.some((c) => /fantasy_draft/.test(c.url)) && /No UFC fighter called/.test(ctx.__toasts.at(-1)));
  await ctx.fantasyDraft("jiri prochazka"); await settle();
  const call = ctx.__calls.find((c) => /fantasy_draft/.test(c.url));
  check("a draft goes through fantasy_draft with the room, the season and the pool's spelling",
    call && call.body.p_room === "r1" && call.body.p_season === ctx.fantasySeason() && call.body.p_fighter === "Jiří Procházka" && call.body.p_nick === "🥊 Me");
  check("…and the sheet re-reads the draft", ctx._fz.rows.length === 2);
  const undo = find(ctx.__els.fantasyBody, (n) => n.textContent === "Undo");
  check("Undo is offered for a fighter drafted in the last 24 hours", !!undo);
}
{
  const mine = [1, 2, 3, 4, 5].map((i) => draftRow("u-me", "Fighter Number" + i, 30));
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: mine } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  check("a full roster gets no draft box", !find(ctx.__els.fantasyBody, (n) => n.id === "fantasyPick"));
  await ctx.fantasyDraft("Tom Aspinall");
  check("…and a draft isn't sent", !ctx.__calls.some((c) => /fantasy_draft/.test(c.url)) && /roster is full/.test(ctx.__toasts.at(-1)));
  check("no Undo after 24 hours", !find(ctx.__els.fantasyBody, (n) => n.textContent === "Undo"));
}
{
  const ctx = makeCtx({ EVENTS: UPCOMING, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] },
    "/rest/v1/rpc/fantasy_draft POST": { status: 400, json: { message: "already drafted" } } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  await ctx.fantasyDraft("Tom Aspinall"); await settle();
  check("a fighter someone else just drafted says so", /just drafted by someone else/.test(ctx.__toasts.at(-1)));
}
{
  const ctx = makeCtx({ noEmail: true });
  await ctx.roomsLoad(); ctx.lbRoom = "r1"; ctx._rooms = [{ id: "r1", name: "R", members: ["u-me"] }]; ctx._roomsFor = "u-me";
  ctx.openFantasy("r1"); await settle();
  check("without an email account nothing is read", !ctx.__calls.some((c) => /fantasy_picks/.test(c.url)) && texts(ctx.__els.fantasyBody).some((t) => /email accounts/.test(t)));
}
{
  // December, the year's last card done: the draft moves to next year.
  const y = new Date().getUTCFullYear();
  const s1 = makeCtx({ EVENTS: [{ date: "2000-01-01", fights: [bout("A B", "C D", "A B", "KO/TKO")] }] }).fantasySeason();
  const s2 = makeCtx({ EVENTS: [{ date: `${y + 5}-01-01`, fights: [bout("A B", "C D")] }] }).fantasySeason();
  const etYear = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 4));
  check("with no UFC card left this year, the season is next year", s1 === etYear + 1 && s2 === etYear + 1);
  const s3 = makeCtx({ EVENTS: [{ date: `${etYear}-12-31`, fights: [bout("A B", "C D")] }] }).fantasySeason();
  check("with a card left this year, the season is this year", s3 === etYear || new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }) > `${etYear}-12-31`);
}
{
  // One fighter, two spellings: the pool offers the current one, and the old
  // spelling of a drafted fighter reads as taken.
  const rows = [draftRow("u-jp", "Nicolle Caliari", 2)];
  const ctx = makeCtx({ EVENTS: UPCOMING, FIGHTER_STATS: { "Nicole Caliari": {}, "Nicolle Caliari": {}, "Amanda Lemos": {} },
    FIGHTER_ALIASES: { "Nicole Caliari": "Nicolle Caliari" }, replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: rows } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const pool = ctx.fantasyPool();
  check("the pool lists one fighter once, under the current spelling", pool.includes("Nicolle Caliari") && !pool.includes("Nicole Caliari"));
  await ctx.fantasyDraft("Nicole Caliari");
  check("the old spelling of a drafted fighter is already on a roster", !ctx.__calls.some((c) => /fantasy_draft/.test(c.url)) && /already on a roster/.test(ctx.__toasts.at(-1)));
  const sugg = () => (ctx.__els.fantasySugg ? ctx.__els.fantasySugg : find(ctx.__els.fantasyBody, (n) => n.id === "fantasySugg"));
  check("…and the suggestion list leaves it out", !!sugg() && !texts(sugg()).some((t) => /Caliari/.test(t)));
  const pick = find(ctx.__els.fantasyBody, (n) => n.id === "fantasyPick");
  pick.value = "lem"; pick.oninput();
  check("typing part of a name lists the fighters it fits, as buttons", texts(sugg()).join("|") === "Amanda Lemos");
  pick.value = "Cal"; pick.oninput();
  check("…and never a taken one", !texts(sugg()).some((t) => /Caliari/.test(t)));
}
{
  // Part of a name drafts the one fighter it fits; an ambiguous part drafts nobody.
  const ctx = makeCtx({ FIGHTER_STATS: { "Ian Machado Garry": {}, "Ian Garry Jr": {}, "Natália Silva": {}, "Amanda Lemos": {} },
    replies: { "/rest/v1/fantasy_picks GET": { status: 200, json: [] } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const box = find(ctx.__els.fantasyBody, (n) => n.id === "fantasySugg");
  check("with nothing typed, the list offers fighters to tap", texts(box).filter((t) => /Lemos|Silva|Garry/.test(t)).length === 4);
  await ctx.fantasyDraft("Ian");
  check("a part two fighters fit drafts nobody and says so", !ctx.__calls.some((c) => /fantasy_draft/.test(c.url)) && /More than one/.test(ctx.__toasts.at(-1)));
  await ctx.fantasyDraft("natalia");
  const d = ctx.__calls.find((c) => /fantasy_draft/.test(c.url));
  check("an accent-free part one fighter fits drafts that fighter's own spelling", !!d && d.body.p_fighter === "Natália Silva");
  const b = find(ctx.__els.fantasyBody, (n) => n.className === "fz-sugg-b" && n.textContent === "Amanda Lemos");
  check("tapping a suggestion fills the draft box", !!b && (b.onclick(), find(ctx.__els.fantasyBody, (n) => n.id === "fantasyPick").value === "Amanda Lemos"));
}
{
  // Last season's final table stays one tap away once the draft moves on.
  const etYear = Number(new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" }).slice(0, 4));
  const urls = [];
  const ctx = makeCtx({ EVENTS: [{ date: "2000-01-01", fights: [bout("A B", "C D", "A B", "KO/TKO")] }],
    replies: { "/rest/v1/fantasy_picks GET": ({ url }) => { urls.push(url); return { status: 200, json: [] }; } } });
  await ctx.roomsLoad(); ctx.openFantasy("r1"); await settle();
  const open = ctx.fantasySeason(), tabs = [];
  const walk = (n) => { if (n.className && /fz-tab\b/.test(n.className)) tabs.push(n); (n.children || []).forEach(walk); };
  walk(ctx.__els.fantasyBody);
  check("the sheet offers the open season and the one before it", open === etYear + 1 && tabs.map((b) => b.textContent).join() === `${open - 1},${open}`);
  tabs[0].onclick(); await settle();
  check("tapping last season reads its draft", new RegExp("season=eq\\." + (open - 1)).test(urls.at(-1)) && ctx._fz.season === open - 1);
  check("…shows its final table with no draft box", texts(ctx.__els.fantasyBody).some((t) => /final table/.test(t)) && !find(ctx.__els.fantasyBody, (n) => n.id === "fantasyPick"));
  await ctx.fantasyDraft("A B");
  check("…and drafts nothing into a closed season", !ctx.__calls.some((c) => /fantasy_draft/.test(c.url)) && /closed/.test(ctx.__toasts.at(-1)));
}
check("Escape closes the fantasy sheet before the room sheet and Ranks",
  html.indexOf('["fantasyBg"') > 0 && html.indexOf('["fantasyBg"') < html.indexOf('["roomBg"') && html.indexOf('["fantasyBg"') < html.indexOf('["lbPanel"'));
check("the 🏟️ button on Ranks shows only with a room selected", /function _syncFantasyBtn\(\)\{[\s\S]*?b\.hidden=!_curRoom\(\);/.test(html) &&
  /id="lbFantasyBtn"[^>]*hidden/.test(html) && /_syncFantasyBtn\(\)/.test(block("rooms")));
check("the privacy policy lists fantasy drafts", /fantasy league/i.test(readFileSync(join(ROOT, "privacy.html"), "utf8")));

if (failures) { console.error(`\ncheck:fantasy — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:fantasy — the draft holds in the database, scores from scoring.js, and the sheet fails closed.");
