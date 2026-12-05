// check:rounds — live round scoring on fight night.
//
// Guards the ways a scorecard could go wrong without anything throwing:
//   1. the database (0026): a card written by an anonymous session, on a day
//      that isn't fight night, with a score no judge could give (9-9, 10-11),
//      for a sixth round, or past the per-card cap; a write that isn't through
//      score_round; a player reading someone else's card outside a room; a
//      room's cards leaking to a non-member or including a non-member's; a card
//      surviving its account.
//   2. the `// round-score:start … :end` block: 10-9 / 10-8 / clear taps,
//      a card that survives the scrape flipping the fighters' order, the
//      judges' comparison (decision, split, draw, finish), the room's cards
//      (everyone but me, in this bout's order), a locked card once the result
//      is in, nothing sent for a player without an email account, the room
//      saying "not switched on yet" before 0026, and names as text only.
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

// --- 1. the database ------------------------------------------------------------
console.log("database (0026 in PGlite)");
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
for (const m of ["0006_rooms.sql", "0008_rooms_codes_throttle.sql", "0014_delete_account.sql", "0026_round_scores.sql"]) await db.exec(mig(m));
await db.exec(mig("0014_delete_account.sql"));   // re-runnable: now lists round_scores
for (const [u, n] of [[A, "alice"], [B, "bob"], [C, "carol"]]) await db.query(`insert into auth.users (id, email) values ($1, $2)`, [u, n + "@x.test"]);
const R1 = "aaaaaaaa-0000-4000-8000-000000000001";
await db.exec(`
  insert into rooms (id, name, code, owner_id) values ('${R1}', 'Fight Club', 'AAAAAAAAAA', '${A}');
  insert into room_members (room_id, user_id) values ('${R1}', '${A}'), ('${R1}', '${B}');
`);
async function as(uid, sql, params = [], anon = false) {
  await db.exec(`reset role; select set_config('request.jwt.claim.sub', '${uid}', false);
    select set_config('request.jwt.claims', '${JSON.stringify({ is_anonymous: anon })}', false); set role authenticated;`);
  try { return await db.query(sql, params); } finally { await db.exec("reset role;"); }
}
const err = async (p) => { try { await p; return ""; } catch (e) { return e.message; } };
const day = async (d) => (await db.query(`select (((now() at time zone 'America/New_York')::date) + $1::int)::text d`, [d])).rows[0].d;
const TODAY = await day(0), YDAY = await day(-1), TWO = await day(-2), TMRW = await day(1);
const score = (uid, s1, s2, round = 1, date = TODAY, f1 = "Jon Jones", f2 = "Tom Aspinall", anon = false) =>
  as(uid, `select public.score_round($1, $2, $3, $4, $5, $6, $7)`, [date, f1, f2, round, s1, s2, "Nick " + uid.slice(0, 1)], anon);
const rows = async (uid) => (await as(uid, `select user_id, round, s1, s2 from round_scores order by user_id, round`)).rows;

check("an anonymous session can't score", /link an email/.test(await err(score(ANON, 10, 9, 1, TODAY, "Jon Jones", "Tom Aspinall", true))));
check("a member scores a round tonight", !(await err(score(A, 10, 9))) && (await rows(A)).length === 1);
check("…and last night's card too (cards run past midnight)", !(await err(score(A, 9, 10, 1, YDAY))));
check("not two nights ago, and not tomorrow", /fight night/.test(await err(score(A, 10, 9, 1, TWO))) && /fight night/.test(await err(score(A, 10, 9, 1, TMRW))));
check("10-8, 8-10 and 10-10 are rounds", !(await err(score(A, 10, 8, 2))) && !(await err(score(A, 8, 10, 3))) && !(await err(score(A, 10, 10, 4))));
check("9-9, 10-11 and a single score aren't", /round score/.test(await err(score(A, 9, 9, 5))) &&
  /round score|violates/.test(await err(score(A, 10, 11, 5))) && /round score/.test(await err(score(A, 10, null, 5))));
check("there is no round 6 (or 0)", /no such round/.test(await err(score(A, 10, 9, 6))) && /no such round/.test(await err(score(A, 10, 9, 0))));
check("a fighter can't fight himself", /no such bout/.test(await err(score(A, 10, 9, 1, TODAY, "Jon Jones", "jon jones"))));
check("scoring a round again changes it", !(await err(score(A, 9, 10, 1))) &&
  (await rows(A)).filter((r) => r.round === 1).length === 2 /* tonight + last night */ &&
  (await as(A, `select s1 from round_scores where event_date = $1 and round = 1`, [TODAY])).rows[0].s1 === 9);
check("both scores empty clears the round", !(await err(score(A, null, null, 4))) &&
  (await as(A, `select count(*)::int n from round_scores where event_date = $1 and round = 4`, [TODAY])).rows[0].n === 0);
check("nobody writes the table directly", !!(await err(as(B, `insert into round_scores (user_id, event_date, f1, f2, round, s1, s2) values ('${B}', '${TODAY}', 'A b', 'C d', 1, 10, 9)`))));
await score(B, 10, 9, 1); await score(C, 10, 8, 1);
check("a player reads only their own cards", (await rows(B)).every((r) => r.user_id === B) && (await rows(C)).length === 1);
const roomRead = async (uid) => (await as(uid, `select user_id from public.room_round_scores($1, $2)`, [R1, TODAY])).rows.map((r) => r.user_id);
check("a room's members read the room's cards", (await roomRead(B)).includes(A) && (await roomRead(B)).includes(B));
check("…but not the card of someone outside the room", !(await roomRead(A)).includes(C));
check("someone outside the room reads none of it", (await roomRead(C)).length === 0);
check("the room read is for one card date", (await as(A, `select count(*)::int n from public.room_round_scores($1, $2)`, [R1, YDAY])).rows[0].n === 1);
check("the RPCs aren't callable with the anon key", /permission denied/.test(await err((async () => {
  await db.exec(`reset role; set role anon;`);
  try { return await db.query(`select public.room_round_scores('${R1}', '${TODAY}')`); } finally { await db.exec("reset role;"); }
})())));
{
  // Carol has 1 round on tonight's card; 149 more makes 150.
  for (let i = 0; i < 30; i++) for (let r = 1; r <= 5; r++) if (i * 5 + r <= 149) await score(C, 10, 9, r, TODAY, "Fighter " + i, "Other " + i);
  check("a card holds at most 150 rounds per player", /too many/.test(await err(score(C, 10, 9, 1, TODAY, "One More", "Bout Here"))));
  check("…but a round already on it can still change", !(await err(score(C, 9, 10, 1, TODAY, "Fighter 0", "Other 0"))));
}
check("a round scored with the names the other way round updates the same round", !(await err(score(A, 10, 9, 1, TODAY, "Bea Kowal", "Ana Lima"))) &&
  !(await err(score(A, 10, 8, 1, TODAY, "Ana Lima", "Bea Kowal"))) &&
  JSON.stringify((await as(A, `select f1, s1, s2 from round_scores where event_date = $1 and lower(f1) in ('ana lima', 'bea kowal')`, [TODAY])).rows) ===
  JSON.stringify([{ f1: "Ana Lima", s1: 10, s2: 8 }]));
check("…and clearing it the other way round clears it", !(await err(score(A, null, null, 1, TODAY, "Bea Kowal", "Ana Lima"))) &&
  (await as(A, `select count(*)::int n from round_scores where lower(f1) in ('ana lima', 'bea kowal')`)).rows[0].n === 0);
check("the stored scores swap with the names (Kowal 10-9 stored as Lima 9-10)", !(await err(score(A, 10, 9, 2, TODAY, "Bea Kowal", "Ana Lima"))) &&
  JSON.stringify((await as(A, `select f1, f2, s1, s2 from round_scores where lower(f1) = 'ana lima'`)).rows[0]) === JSON.stringify({ f1: "Ana Lima", f2: "Bea Kowal", s1: 9, s2: 10 }));
const left = async (uid) => (await db.query(`select count(*)::int n from round_scores where user_id = $1`, [uid])).rows[0].n;
check("Delete my account removes the account's cards", (await as(B, `select public.delete_my_account() r`)).rows[0].r["round_scores.user_id"] === 1 && (await left(B)) === 0);
check("…and nobody else's", (await left(A)) > 0);
await db.exec(`delete from auth.users where id = '${C}'`);
check("a login deleted any other way takes its cards too", (await left(C)) === 0);

// --- 2. the app -----------------------------------------------------------------------
console.log("the app's round-score block");
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };
const bout = (a, b, extra = {}) => ({ lbl: "Prelim", wc: "Lightweight", title: false, f1: { n: a }, f2: { n: b }, winner: "", method: "", round: 0, state: "pre", ...extra });
function makeCtx(opts = {}) {
  const calls = [], els = {}, inner = [], store = new Map(Object.entries(opts.storage || {}));
  const node = (tag) => {
    const n = { tag, className: "", textContent: "", hidden: false, disabled: false, children: [], style: {}, onclick: null,
      setAttribute() {}, appendChild(c) { this.children.push(c); return c; } };
    Object.defineProperty(n, "innerHTML", { get() { return ""; }, set(v) { inner.push(v); this.children = []; } });
    return n;
  };
  const el = (id) => els[id] || (els[id] = Object.assign(node("div"), { id }));
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error: console.error },
    String, Object, Array, JSON, Math, Date, Number, Promise, RegExp, Error, setTimeout,
    USER_ID: "u-me", userName: "🥊 Me", lbRoom: opts.room ? "r1" : "",
    SUPABASE_URL: "https://sb.test", SUPABASE_ANON: "anon", _authReady: Promise.resolve(),
    _authBearer: () => "Bearer t", _sessEmail: () => (opts.noEmail ? null : "me@x.test"),
    localStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) },
    navigator: {}, toast: (m) => ctx.__toasts.push(m), __toasts: [],
    document: { getElementById: el, createElement: node },
    fnEv: { date: "2026-12-05", name: "UFC 999" }, fnFights: opts.fights, fnIdx: 0, fnLive: true, fnModeOpen: () => true,
    fightLocked: (ev, f) => f.state !== "pre",
    _curRoom: () => (opts.room ? { id: "r1", name: "Room", members: ["u-me", "u-jp"] } : null),
    _refreshToken: () => Promise.reject(new Error("no")), _adoptSession() {}, _refreshSession: () => Promise.resolve(false),
    fetch: (url, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      calls.push({ url, body });
      const path = url.replace("https://sb.test", "");
      let r = (opts.replies || {})[path];
      if (typeof r === "function") r = r(body);
      if (!r) r = { status: 200, json: true };
      return Promise.resolve({ ok: r.status < 300, status: r.status, text: () => Promise.resolve(JSON.stringify(r.json)) });
    },
  });
  ctx.__calls = calls; ctx.__els = els; ctx.__inner = inner; ctx.__store = store;
  vm.runInContext(SCORING, ctx, { filename: "scoring.js" });
  for (const f of ["_psSurname", "_fnNameShort", "_roomApi", "_roomRpc"]) vm.runInContext(fn(f), ctx);
  vm.runInContext(block("round-score"), ctx, { filename: "index.html#round-score" });
  return ctx;
}
const texts = (n, out = []) => { if (n.textContent) out.push(n.textContent); (n.children || []).forEach((c) => texts(c, out)); return out; };
const all = (n, pred, out = []) => { if (pred(n)) out.push(n); (n.children || []).forEach((c) => all(c, pred, out)); return out; };
const btns = (ctx) => all(ctx.__els["fnl-score"], (n) => n.tag === "button");

{
  const ctx = makeCtx({ fights: [bout("Jon Jones", "Tom Aspinall")] });
  check("a tap gives the round 10-9, again 10-8, a third time clears it",
    JSON.stringify(ctx.rsNext(null, 0)) === "[10,9]" && JSON.stringify(ctx.rsNext([10, 9], 0)) === "[10,8]" && ctx.rsNext([10, 8], 0) === null &&
    JSON.stringify(ctx.rsNext([10, 9], 1)) === "[9,10]" && JSON.stringify(ctx.rsNext(null, 2)) === "[10,10]" && ctx.rsNext([10, 10], 2) === null);
  check("5 rounds for a main event or title fight, 3 otherwise",
    ctx.roundCount(bout("a b", "c d", { lbl: "Main Event" })) === 5 && ctx.roundCount(bout("a b", "c d", { title: true })) === 5 && ctx.roundCount(bout("a b", "c d")) === 3);
  check("a five-round co-main on the list gets 5, in either corner order",
    ctx.roundCount(bout("Ian Machado Garry", "Yaroslav Amosov", { lbl: "Co-Main" })) === 5 &&
    ctx.roundCount(bout("Yaroslav Amosov", "Ian Machado Garry")) === 5 &&
    ctx.roundCount(bout("Sergei Pavlovich", "Alex Pereira", { lbl: "Co-Main" })) === 5);
  ctx.fnRenderScore(ctx.fnFights[0]);
  check("before the bout starts there's no scorecard", ctx.__els["fnl-score"].hidden === true);
}
{
  const f = bout("Jon Jones", "Tom Aspinall", { state: "in", lbl: "Main Event" });
  const ctx = makeCtx({ fights: [f] });
  ctx.fnRenderScore(f);
  check("once it starts: a row per round, three buttons each", ctx.__els["fnl-score"].hidden === false && btns(ctx).length === 15);
  ctx.rsTap(1, 0); ctx.rsTap(2, 1); ctx.rsTap(2, 1); ctx.rsTap(3, 0); ctx.rsTap(4, 2); ctx.rsTap(5, 0); await settle();
  const card = ctx.rsCard("2026-12-05", f);
  check("taps make the card (Jones 10-9, Aspinall 10-8, Jones 10-9, even, Jones 10-9)",
    JSON.stringify(card) === JSON.stringify({ 1: [10, 9], 2: [8, 10], 3: [10, 9], 4: [10, 10], 5: [10, 9] }));
  check("the total reads 48-47 to Jones", texts(ctx.__els["fnl-score"]).includes("Jones 48-47"));
  const sent = ctx.__calls.filter((c) => /score_round/.test(c.url)).map((c) => c.body);
  check("each tap goes to score_round with the card date, the bout and the round",
    sent.length === 6 && sent[0].p_date === "2026-12-05" && sent[0].p_f1 === "Jon Jones" && sent[0].p_f2 === "Tom Aspinall" &&
    sent[0].p_round === 1 && sent[0].p_s1 === 10 && sent[0].p_s2 === 9);
  const r2 = sent.filter((b) => b.p_round === 2);
  check("two quick taps on one round: the second write waits for the first, and the last one sent is the latest score",
    r2.length === 2 && sent.indexOf(r2[1]) === 5 && r2[1].p_s1 === 8 && r2[1].p_s2 === 10);
  const flipped = bout("Tom Aspinall", "Jon Jones", { state: "in" });
  check("the card survives the scrape flipping the fighters' order", JSON.stringify(ctx.rsCard("2026-12-05", flipped)) === JSON.stringify({ 1: [9, 10], 2: [10, 8], 3: [9, 10], 4: [10, 10], 5: [9, 10] }));
  check("it is kept on the device", /2026-12-05/.test(ctx.__store.get("ufc_round_scores") || ""));
  f.winner = "Jon Jones"; f.method = "Decision (Split)"; f.round = 5; f.state = "post";
  ctx.rsTap(1, 1);
  check("once the result is in, the card is locked", JSON.stringify(ctx.rsCard("2026-12-05", f)[1]) === "[10,9]");
  ctx.fnRenderScore(f);
  check("…its buttons are disabled", btns(ctx).every((b) => b.disabled));
  check("…and it says what the judges said and that you agreed", texts(ctx.__els["fnl-score"]).some((t) => t === "Judges: Jones by split decision. You agreed."));
  check("with no room selected, no room is read", !ctx.__calls.some((c) => /room_round_scores/.test(c.url)));
}
{
  const ctx = makeCtx({ fights: [] });
  const f = (w, m, r) => bout("Jon Jones", "Tom Aspinall", { winner: w, method: m, round: r, state: "post" });
  const card = { 1: [10, 9], 2: [9, 10], 3: [9, 10] };
  const v1 = ctx.rsVerdict(f("Jon Jones", "Decision (Unanimous)", 3), card);
  check("a decision the other way: you disagreed, and had the other man", v1.kind === "decision" && v1.agree === false && v1.mine === "f2" &&
    ctx._rsVerdictText(f("Jon Jones", "Decision (Unanimous)", 3), v1) === "Judges: Jones by decision. You had Aspinall.");
  const v2 = ctx.rsVerdict(f("", "Draw", 3), { 1: [10, 9], 2: [9, 10], 3: [10, 10] });
  check("a draw agrees with an even card", v2.kind === "draw" && v2.agree === true);
  const v3 = ctx.rsVerdict(f("Tom Aspinall", "KO/TKO", 2), { 1: [10, 9] });
  check("a finish has no scorecards, and says who you had ahead",
    v3.kind === "finish" && v3.agree === null && ctx._rsVerdictText(f("Tom Aspinall", "KO/TKO", 2), v3) === "Ended by KO/TKO in round 2, so no scorecards. You had Jones ahead going in.");
  check("a result that went past the scheduled rounds counts them", ctx.roundCount(f("Jon Jones", "Decision (Unanimous)", 5)) === 5);
  const rc = ctx.rsRoomCards([
    { user_id: "u-me", nickname: "🥊 Me", f1: "Jon Jones", f2: "Tom Aspinall", round: 1, s1: 10, s2: 9 },
    { user_id: "u-jp", nickname: "🦂 JP", f1: "Tom Aspinall", f2: "Jon Jones", round: 1, s1: 9, s2: 10 },
    { user_id: "u-jp", nickname: "🦂 JP", f1: "Tom Aspinall", f2: "Jon Jones", round: 2, s1: 10, s2: 8 },
    { user_id: "u-jp", nickname: "🦂 JP", f1: "Other Guy", f2: "Jon Jones", round: 1, s1: 10, s2: 9 },
  ], f("Jon Jones", "Decision (Unanimous)", 3), "u-me");
  check("the room's cards leave me out, keep to this bout and read in its order",
    rc.length === 1 && rc[0].nick === "🦂 JP" && rc[0].t1 === 18 && rc[0].t2 === 19 && rc[0].scored === 2);
}
{
  const f = bout("Jon Jones", "Tom Aspinall", { state: "post", winner: "Tom Aspinall", method: "Decision (Unanimous)", round: 3 });
  const rows = [{ user_id: "u-jp", nickname: "<img src=x onerror=alert(1)>", f1: "Jon Jones", f2: "Tom Aspinall", round: 1, s1: 9, s2: 10 }];
  const ctx = makeCtx({ fights: [f], room: true, replies: { "/rest/v1/rpc/room_round_scores": { status: 200, json: rows } } });
  ctx.fnRenderScore(f); await settle();
  const call = ctx.__calls.find((c) => /room_round_scores/.test(c.url));
  check("with a room selected, its cards are read for this card date", call && call.body.p_room === "r1" && call.body.p_date === "2026-12-05");
  check("a member's name and card are on the page as text", texts(ctx.__els["fnl-score"]).includes("<img src=x onerror=alert(1)>") && texts(ctx.__els["fnl-score"]).includes("Aspinall 10-9"));
  check("nothing but clearing is written as HTML", ctx.__inner.every((v) => v === ""));
  check("a card you didn't keep says so", texts(ctx.__els["fnl-score"]).includes("You didn't score this one."));
}
{
  const f = bout("Jon Jones", "Tom Aspinall", { state: "post", winner: "Tom Aspinall", method: "Decision (Unanimous)", round: 3 });
  const ctx = makeCtx({ fights: [f], room: true, replies: { "/rest/v1/rpc/room_round_scores": (b) => ({ status: 200, json: b.p_room === "r1"
    ? [{ user_id: "u-jp", nickname: "Room One", f1: "Jon Jones", f2: "Tom Aspinall", round: 1, s1: 9, s2: 10 }]
    : [{ user_id: "u-zz", nickname: "Room Two", f1: "Jon Jones", f2: "Tom Aspinall", round: 1, s1: 10, s2: 9 }] }) } });
  ctx.fnRenderScore(f); await settle();
  ctx._curRoom = () => ({ id: "r2", name: "Other" });
  ctx.fnRenderScore(f); await settle();
  const t = texts(ctx.__els["fnl-score"]);
  check("switching rooms reads the new room's cards, never the old room's", t.includes("Room Two") && !t.includes("Room One") &&
    ctx.__calls.filter((c) => /room_round_scores/.test(c.url)).map((c) => c.body.p_room).join() === "r1,r2");
}
check("a member's card counts each round once, however the names were stored", (() => {
  const ctx = makeCtx({ fights: [] });
  const rc = ctx.rsRoomCards([
    { user_id: "u-jp", nickname: "JP", f1: "Jon Jones", f2: "Tom Aspinall", round: 1, s1: 10, s2: 9 },
    { user_id: "u-jp", nickname: "JP", f1: "Tom Aspinall", f2: "Jon Jones", round: 1, s1: 9, s2: 10 },
  ], bout("Jon Jones", "Tom Aspinall"), "u-me");
  return rc.length === 1 && rc[0].scored === 1 && rc[0].t1 === 10 && rc[0].t2 === 9;
})());
{
  const f = bout("Jon Jones", "Tom Aspinall", { state: "post", winner: "Tom Aspinall", method: "Decision (Unanimous)", round: 3 });
  const ctx = makeCtx({ fights: [f], room: true, replies: { "/rest/v1/rpc/room_round_scores": { status: 404, json: { message: "Could not find the function public.room_round_scores in the schema cache" } } } });
  ctx.fnRenderScore(f); await settle();
  check("before 0026 is applied the room comparison says it isn't on yet", texts(ctx.__els["fnl-score"]).some((t) => /isn't switched on yet/.test(t)));
}
{
  const f = bout("Jon Jones", "Tom Aspinall", { state: "in" });
  const ctx = makeCtx({ fights: [f], noEmail: true });
  ctx.fnRenderScore(f); ctx.rsTap(1, 0); await settle();
  check("without an email account the card stays on the device and nothing is sent",
    !ctx.__calls.length && JSON.stringify(ctx.rsCard("2026-12-05", f)[1]) === "[10,9]");
}
{
  const f = bout("Jon Jones", "Tom Aspinall", { state: "in" });
  const ctx = makeCtx({ fights: [f], replies: { "/rest/v1/rpc/score_round": { status: 404, json: { message: "Could not find the function public.score_round in the schema cache" } } } });
  ctx.rsTap(1, 0); await settle(); ctx.rsTap(2, 0); await settle();
  check("before 0026 is applied a tap is kept on the device and sending stops quietly",
    ctx.__calls.length === 1 && !ctx.__toasts.length && JSON.stringify(ctx.rsCard("2026-12-05", f)[2]) === "[10,9]");
}
{
  const store = { ufc_round_scores: JSON.stringify({ "2026-01-01": {}, "2026-02-01": {}, "2026-03-01": {}, "2026-04-01": {} }) };
  const f = bout("Jon Jones", "Tom Aspinall", { state: "in" });
  const ctx = makeCtx({ fights: [f], storage: store, noEmail: true });
  ctx.rsTap(1, 0);
  check("the device keeps the last few cards only", !Object.keys(JSON.parse(ctx.__store.get("ufc_round_scores"))).includes("2026-01-01"));
}
check("the live view renders the scorecard and a result re-reads the room",
  /fnRenderScore\(f\)/.test(fn("updateFNLive")) && /rsLoadRoom\(true\)/.test(fn("fnOnResult")) && /id="fnl-score"/.test(html));
check("the privacy policy lists scorecards", /scorecards/i.test(readFileSync(join(ROOT, "privacy.html"), "utf8")));

if (failures) { console.error(`\ncheck:rounds — ${failures} failure(s)`); process.exit(1); }
console.log("\ncheck:rounds — scorecards hold in the database, compare with the judges and the room, and fail closed.");
