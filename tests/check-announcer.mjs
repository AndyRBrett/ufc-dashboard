// check:announcer — ring-announcer intros (`// announcer:start … :end`,
// supabase/functions/announcer-voice, migration 0031).
//
// Guards: the browser's copy of anIntroLines reads exactly what the server's
// (_shared/announcer.js) reads, on every bout in data.js; the browser voice is
// the default and the pro voice needs the host's switch, an email account and
// a room they own; a pro failure falls back to the browser; TV mode announces
// each bout once after the first tap; and the edge function voices only the
// card's words, for hosts, from a kept clip when it has one, inside its caps.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transform } from "esbuild";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const an = block("announcer");
check("text only (no innerHTML)", !/innerHTML/.test(an));
check("live header has the 🎤 button", /id="fnl-anbtn" onclick="anTap\(\)"/.test(html));
check("live view calls anAuto", /anAuto\(\)/.test(html.slice(html.indexOf("function updateFNLive"), html.indexOf("function fnLiveNav"))));
check("leaving TV mode disarms auto intros", /_an\.armed=false;anStop\(\)/.test(html.slice(html.indexOf("function tvToggle"), html.indexOf("function tvRender"))));
check("the pro switch is in the owner's room actions", /r\.owner_id===USER_ID&&typeof anSetPro==="function"/.test(html));

const shared = await import(pathToFileURL(join(ROOT, "supabase/functions/_shared/announcer.js")).href);
const { parseDataJs } = await import(pathToFileURL(join(ROOT, "supabase/functions/_shared/datajs.js")).href);

// The browser block in a sandbox.
const els = {}, toasts = [], spoken = [], played = [], fetches = [];
let fetchNext = () => Promise.resolve(new Response(JSON.stringify({ audio: "QUJD" }), { status: 200 }));
const mkEl = id => ({ id, attrs: {}, title: "", setAttribute(k, v) { this.attrs[k] = v; } });
const store = {};
class Utt { constructor(t) { this.text = t; } }
let playMode = "ok", consent = true;
class FakeAudio { constructor(src) { this.src = src; played.push(src); } play() { return playMode === "ok" ? Promise.resolve() : Promise.reject(new Error("NotAllowedError")); } pause() { this.paused = true; } }
const ctx = vm.createContext({
  SUPABASE_URL: "https://sb.test", localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } },
  document: { getElementById: id => els[id] || (els[id] = mkEl(id)) },
  speechSynthesis: { cancel() { spoken.length = 0; }, speak(u) { spoken.push(u); }, getVoices: () => [{ lang: "en-US", name: "Test" }] },
  SpeechSynthesisUtterance: Utt, Audio: FakeAudio,
  fetch: (url, init) => { fetches.push({ url, body: JSON.parse(init.body) }); return fetchNext(); },
  _authReady: Promise.resolve(), _ensureFreshToken: () => Promise.resolve(), _authBearer: () => "Bearer tok",
  _sessEmail: () => null, _rooms: [], USER_ID: "me", toast: m => toasts.push(m), _aiConsented: () => consent,
  FIGHTER_STATS: {}, RANKINGS: {}, fnEv: { date: "2026-12-12" }, fnFights: [], fnIdx: 0, fnLive: true,
  _tv: { on: false }, boutDecided: f => !!(f && f.winner),
  _liveFightIdx: fs => { let i = fs.length; while (i > 0 && !fs[i - 1].winner) i--; return i < fs.length ? i : -1; },
  Response, Promise, JSON, Number, String, Object, Array, Math, Date
});
vm.runInContext(an, ctx);

// Same words in both voices, on every bout in data.js.
const env = parseDataJs(readFileSync(join(ROOT, "data.js"), "utf8"));
const stats = parseDataJs(readFileSync(join(ROOT, "fighter-stats.js"), "utf8")).FIGHTER_STATS || {};
ctx.FIGHTER_STATS = stats; ctx.RANKINGS = env.RANKINGS || {};
let bouts = 0, same = 0;
for (const ev of env.EVENTS || []) for (const f of ev.fights || []) {
  bouts++;
  const a = JSON.stringify(ctx._anLinesFor(f));
  const b = JSON.stringify(shared.anIntroLines(f, n => stats[n] || null, n => (env.RANKINGS || {})[n] || 0));
  if (a === b) same++; else if (same + 1 === bouts) console.error("    first drift: " + f.f1.n + " vs " + f.f2.n + "\n    " + a + "\n    " + b);
}
check(`browser and server read the same words (${same} of ${bouts} bouts in data.js)`, bouts > 0 && same === bouts);
const odd = [
  { lbl: "Main Event", wc: "Lightweight", title: true, f1: { n: "Charles Oliveira", r: "37-11-0", rk: "C" }, f2: { n: "Diego Lopes", r: "28-8-0", rk: "" } },
  { lbl: "Prelim", wc: "Women's Flyweight", f1: { n: "Ana Ruiz", r: "10-1-1", rk: "7" }, f2: { n: "Bea <b>Cole</b>", r: "", rk: "" } },
  { lbl: "Co-Main", wc: "", f1: { n: "Mononym", r: "1-0-0" }, f2: { n: "Two Words", r: "junk" } },
  { lbl: "Main Card", f1: { n: "" }, f2: { n: "X" } },
  { lbl: "Main Event", wc: "Lightweight", title: true, belt: "BMF", f1: { n: "Charles Oliveira", r: "37-11-0", rk: "C" }, f2: { n: "Diego Lopes", r: "28-8-0", rk: "" } }
];
for (const f of odd) check("same words: " + (f.f1.n || "(empty)") + " vs " + f.f2.n,
  JSON.stringify(ctx.anIntroLines(f, () => ({ ht: `6' 1"` }), () => 4)) === JSON.stringify(shared.anIntroLines(f, () => ({ ht: `6' 1"` }), () => 4)));

// What it says.
const main = shared.anIntroLines(odd[0], n => ({ ht: n === "Diego Lopes" ? `5' 11"` : `6' 0"` }));
check("main event billing and title line", main[0] === "Ladies and gentlemen... this is the main event of the evening!" && main[1] === "And it is for the UFC lightweight championship of the world!");
check("blue corner first, red corner last", main.indexOf("Diego... Lopes!") < main.indexOf("Charles... Oliveira!") && main[main.length - 1] === "Charles... Oliveira!");
check("the champion is introduced as one", main.includes("The reigning, defending UFC lightweight champion of the world."));
check("heights and records read naturally", main.includes("Standing 5 feet 11 inches tall.") && main.includes("Standing 6 feet tall.") && main.includes("With a professional record of 37 wins, 11 losses."));
check("draws and a single loss", shared.anRecord("10-1-1") === "10 wins, 1 loss, 1 draw" && shared.anRecord("bad") === "");
check("a rank from RANKINGS", shared.anIntroLines(odd[1], () => null, n => n === "Ana Ruiz" ? 7 : 0).includes("Ranked number 7 in the division."));
check("no round counts and no pronouns", !main.some(l => /round|\bhis\b|\bher\b|\bhe\b|\bshe\b/i.test(l)));
check("markup in a name is dropped", !shared.anIntroLines(odd[1]).some(l => /[<>]/.test(l)));
check("an empty bout says nothing", shared.anIntroLines(odd[3]).length === 0);
const bmf = shared.anIntroLines(odd[4], () => null);
check("a BMF bout is called the BMF title, never the division's championship", bmf[1] === "And it is for the BMF title!" && bmf.includes("The reigning, defending BMF champion.") && !bmf.some(l => /championship|lightweight champion/i.test(l)));
const card335 = (env.EVENTS || []).find(e => e.date === "2026-12-12");
const main335 = card335 && card335.fights.find(f => /Oliveira/.test(f.f1.n + f.f2.n));
// Only while UFC 335 is still in data.js (the scraper drops events after 30
// days); the BMF case above keeps covering the lines after that.
if (main335) check("UFC 335's main event is on the card as the BMF title", main335.belt === "BMF" && shared.anIntroLines(main335, () => null)[1] === "And it is for the BMF title!");

// The browser voice is the default.
const bout = odd[0];
ctx.fnFights = [bout]; ctx.fnIdx = 0;
await ctx.anAnnounce(bout);
check("no switch: the browser reads every line", spoken.length === ctx._anLinesFor(bout).length && fetches.length === 0 && ctx._an.playing);
check("the 🎤 button shows it's talking", els["fnl-anbtn"].attrs["aria-pressed"] === "true");
ctx.anTap();
check("a second tap stops it", !ctx._an.playing && spoken.length === 0);
ctx.anSetPro(true);
check("switch on but not signed in: no pro voice", ctx.anCanPro() === false);
ctx._sessEmail = () => "a@b.c";
ctx._rooms = [{ id: "r1", owner_id: "someone" }];
check("switch on, signed in, not a host: no pro voice", ctx.anCanPro() === false);
ctx._rooms = [{ id: "r1", owner_id: "me" }];
check("switch on, signed in, a host: pro voice", ctx.anCanPro() === true);
await ctx.anAnnounce(bout);
check("pro voice asks for the bout by date and names only", fetches.length === 1 && fetches[0].url === "https://sb.test/functions/v1/announcer-voice" && JSON.stringify(Object.keys(fetches[0].body)) === '["date","f1","f2"]' && fetches[0].body.f2 === "Diego Lopes");
check("…and plays the clip", played.length === 1 && played[0] === "data:audio/mpeg;base64,QUJD");
await ctx.anAnnounce(bout);
check("a clip already fetched plays again without a call", fetches.length === 1 && played.length === 2);
ctx._an.clips = {};
fetchNext = () => Promise.resolve(new Response(JSON.stringify({ error: "daily-cap" }), { status: 429 }));
spoken.length = 0; toasts.length = 0;
await ctx.anAnnounce(bout);
check("pro voice out for the day: the browser takes over and says why", spoken.length === ctx._anLinesFor(bout).length && /out for today/.test(toasts[0]));

// A clip the browser won't play hands over to the browser voice.
ctx.anStop(); ctx._an.clips = {}; spoken.length = 0; toasts.length = 0; ctx._an.done = {};
fetchNext = () => Promise.resolve(new Response(JSON.stringify({ audio: "QUJD" }), { status: 200 }));
playMode = "blocked";
const blocked = await ctx.anAnnounce(bout);
check("a clip that won't play: the browser reads it instead and says why", blocked === true && spoken.length === ctx._anLinesFor(bout).length && /couldn't play/.test(toasts[0]) && ctx._an.audio === null);
playMode = "ok"; ctx.anStop();

// Stopping while the clip loads means nothing speaks when it arrives.
let release; const before = fetches.length, playedBefore = played.length;
ctx._an.clips = {}; spoken.length = 0;
fetchNext = () => new Promise(r => { release = () => r(new Response(JSON.stringify({ audio: "REVG" }), { status: 200 })); });
const pending = ctx.anAnnounce(bout);
await new Promise(r => setTimeout(r, 0));
check("while loading, the 🎤 button shows it's busy", ctx._an.busy && els["fnl-anbtn"].attrs["aria-pressed"] === "true");
ctx.anTap();
check("a tap while loading stops it and starts no second call", !ctx._an.busy && fetches.length === before + 1);
release();
check("…and the clip that arrives later stays silent", (await pending) === false && played.length === playedBefore && spoken.length === 0 && !ctx._an.playing);
ctx._an.clips = {};
fetchNext = () => new Promise(r => { release = () => r(new Response(JSON.stringify({ error: "busy" }), { status: 429 })); });
const pending2 = ctx.anAnnounce(bout);
await new Promise(r => setTimeout(r, 0));
ctx.anStop(); release();
check("stopped while loading, a failed call doesn't fall back to the browser either", (await pending2) === false && spoken.length === 0);

// AI features off in Privacy & Safety: the pro switch stays quiet.
consent = false; ctx._an.clips = {};
const callsBefore = fetches.length;
await ctx.anAnnounce(bout);
check("AI features off: no pro call, the browser reads it", ctx.anCanPro() === false && fetches.length === callsBefore && spoken.length === ctx._anLinesFor(bout).length);
check("turning the pro voice on goes through the AI consent sheet", /_aiConsentGate\(\)\.then\(function\(\)\{anSetPro\(true\)/.test(html) && /var anOn=anProOn\(\)&&_aiConsented\(\)/.test(html));
consent = true;
ctx.anSetPro(false); ctx.anStop();

// TV mode: armed by the first tap, each bout once.
const next = { lbl: "Main Card", wc: "Flyweight", f1: { n: "Brandon Moreno", r: "24-10-2" }, f2: { n: "Charles Johnson", r: "20-9-0" } };
const done = Object.assign({}, odd[2], { winner: "Mononym" });
ctx.fnFights = [done, next]; ctx.fnIdx = 1; ctx._tv.on = true; spoken.length = 0;
ctx.anAuto();
check("TV mode: nothing until the first tap", spoken.length === 0);
ctx.anTap(); ctx.anStop();
check("the first tap in TV mode arms auto intros", ctx._an.armed && /announced as it comes up/.test(toasts[toasts.length - 1]));
ctx.anAuto();
check("…and a bout it already read isn't read again", spoken.length === 0);
const third = { lbl: "Prelim", wc: "Bantamweight", f1: { n: "Kyler Phillips", r: "12-5-0" }, f2: { n: "Ethyn Ewing", r: "10-2-0" } };
ctx.fnFights = [done, Object.assign({}, next, { winner: "Brandon Moreno" }), third];
ctx.anAuto();
check("the next bout is announced as it comes up", spoken.length > 0 && spoken[spoken.length - 1].text === "Kyler... Phillips!");
ctx.anStop(); spoken.length = 0; ctx.anAuto();
check("…once", spoken.length === 0);

// The edge function.
const SB = "https://sb.test", RAW = "https://raw.githubusercontent.com/AndyRBrett/ufc-dashboard/main/";
const DATE = "2099-02-02";
const dataJs = "var RANKINGS={\"Ana Ruiz\":7};\nvar EVENTS=" + JSON.stringify([{ name: "UFC 999", date: DATE, fights: [
  { lbl: "Main Event", wc: "Lightweight", title: true, f1: { n: "Charles Oliveira", r: "37-11-0", rk: "C" }, f2: { n: "Diego Lopes", r: "28-8-0", rk: "" } },
  { lbl: "Prelim", wc: "Women's Flyweight", title: false, f1: { n: "Ana Ruiz", r: "10-1-1", rk: "" }, f2: { n: "Bea Cole", r: "9-2-0", rk: "" } }
] }]) + ";\n";
const statsJs = "var FIGHTER_STATS=" + JSON.stringify({ "Diego Lopes": { ht: `5' 11"` }, "Charles Oliveira": { ht: `5' 10"` } }) + ";\n";
const HOST = "11111111-1111-1111-1111-111111111111", GUEST = "22222222-2222-2222-2222-222222222222", ANONU = "33333333-3333-3333-3333-333333333333";
let ENV = {}, calls = [], clips = new Map(), quota = new Map(), speechBodies = [], speechKeys = [];
const reset = (e = {}) => { ENV = { SUPABASE_URL: SB, SB_ANON_KEY: "anon", SB_SERVICE_ROLE_KEY: "svc", DND_OPENAI_API_KEY: "sk-dnd", ...e }; calls = []; quota = new Map(); speechBodies = []; speechKeys = []; };
const ok = (v, status = 200) => new Response(JSON.stringify(v), { status });
globalThis.fetch = async (url, init = {}) => {
  url = String(url); calls.push(url);
  if (url === SB + "/auth/v1/user") {
    const tok = (init.headers?.Authorization || "").replace("Bearer ", "");
    if (tok === "tok-" + ANONU) return ok({ id: ANONU, is_anonymous: true });
    return tok.startsWith("tok-") ? ok({ id: tok.slice(4), email: "x@y.z", is_anonymous: false }) : ok({}, 401);
  }
  if (url.startsWith(SB + "/rest/v1/rooms")) return ok(url.includes("owner_id=eq." + HOST) ? [{ id: "r1" }] : []);
  if (url.startsWith(SB + "/rest/v1/announcer_clips?select")) { const k = url.match(/key=eq\.([0-9a-f]+)/)[1]; return ok(clips.has(k) ? [{ audio: clips.get(k) }] : []); }
  if (url === SB + "/rest/v1/announcer_clips" && init.method === "POST") { const b = JSON.parse(init.body); if (!clips.has(b.key)) clips.set(b.key, b.audio); return new Response("", { status: 201 }); }
  if (url.startsWith(SB + "/rest/v1/announcer_clips?created_at")) return new Response("", { status: 204 });
  if (url === SB + "/rest/v1/rpc/ai_quota_take") {
    const b = JSON.parse(init.body), k = b.p_user + "|" + b.p_bucket, n = (quota.get(k) || 0) + 1;
    if (n > b.p_cap) return ok(false);
    quota.set(k, n); return ok(true);
  }
  if (url.startsWith(RAW + "data.js")) return new Response(dataJs, { status: 200 });
  if (url.startsWith(RAW + "fighter-stats.js")) return new Response(statsJs, { status: 200 });
  if (url === "https://api.openai.com/v1/audio/speech") {
    speechBodies.push(JSON.parse(init.body)); speechKeys.push(init.headers.Authorization);
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  }
  return new Response("unexpected " + url, { status: 500 });
};
let handler = null;
globalThis.Deno = { env: { get: k => ENV[k] }, serve: h => { handler = h; } };
const src = readFileSync(join(ROOT, "supabase/functions/announcer-voice/index.ts"), "utf8");
const { code } = await transform(src, { loader: "ts", format: "esm" });
const linked = code.replace(/from "\.\.\/_shared\/([\w-]+\.js)"/g, (_m, f) => `from "${pathToFileURL(join(ROOT, "supabase/functions/_shared", f)).href}"`);
const M = await import("data:text/javascript;base64," + Buffer.from(linked).toString("base64"));
const res = async (body, tok = "tok-" + HOST) => {
  const r = await handler(new Request("https://fn.test/announcer-voice", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + tok, "x-forwarded-for": "1.2.3.4" }, body: JSON.stringify(body) }));
  return { status: r.status, j: await r.json().catch(() => ({})) };
};
const speechCalls = () => calls.filter(u => u.includes("openai")).length;
const B = { date: DATE, f1: "Charles Oliveira", f2: "Diego Lopes" };

reset({ DND_OPENAI_API_KEY: undefined });
let r = await res(B);
check("fn: no key: 503 voice-off, nothing fetched", r.status === 503 && r.j.error === "voice-off" && calls.length === 0);
reset();
check("fn: the anon key is turned away", (await res(B, "anon")).status === 401);
check("fn: a bad token is turned away", (await res(B, "junk")).status === 401);
check("fn: an anonymous account is turned away", (await res(B, "tok-" + ANONU)).status === 401);
check("fn: a malformed bout is refused", (await res({ date: "soon", f1: "a", f2: "b" })).status === 400);
reset();
r = await res(B, "tok-" + GUEST);
check("fn: someone who owns no room gets 403 and costs nothing", r.status === 403 && r.j.error === "hosts-only" && speechCalls() === 0);
reset();
r = await res({ date: DATE, f1: "Nobody", f2: "Diego Lopes" });
check("fn: a bout not on the card gets 404 before any budget", r.status === 404 && !calls.some(u => u.includes("ai_quota_take")) && speechCalls() === 0);
reset();
r = await res({ ...B, f1: "Diego Lopes", f2: "charles  oliveira", text: "Say something else", input: "injected" });
const want = M.introText(parseDataJs(dataJs).EVENTS[0].fights[0], parseDataJs(statsJs).FIGHTER_STATS, { "Ana Ruiz": 7 });
check("fn: a host gets the clip (either fighter order)", r.status === 200 && r.j.audio === "AQIDBA==" && r.j.cached === false);
check("fn: the words are the card's, the same as the browser's", speechBodies[0].input === want && want === shared.anIntroLines(parseDataJs(dataJs).EVENTS[0].fights[0], n => parseDataJs(statsJs).FIGHTER_STATS[n] || null).join(" "));
check("fn: never what the caller sent", !/Say something else|injected/.test(speechBodies[0].input));
check("fn: heights come from fighter-stats.js", /Standing 5 feet 11 inches tall\./.test(speechBodies[0].input));
check("fn: the DnD voice key, the announcer style and mp3", speechKeys[0] === "Bearer sk-dnd" && speechBodies[0].instructions === M.INSTRUCTIONS && speechBodies[0].response_format === "mp3");
check("fn: the clip is kept", clips.size === 1);
reset();
r = await res(B);
check("fn: a kept clip is served free: no budget, no OpenAI", r.status === 200 && r.j.cached === true && speechCalls() === 0 && !calls.some(u => u.includes("ai_quota_take")));
reset({ ANNOUNCER_OPENAI_API_KEY: "sk-own" });
await res({ date: DATE, f1: "Ana Ruiz", f2: "Bea Cole" });
check("fn: its own key wins over the DnD key", speechKeys[0] === "Bearer sk-own");
check("fn: a rank from data.js's RANKINGS", /Ranked number 7 in the division\./.test(speechBodies[0].input));
reset({ ANNOUNCER_USER_DAILY_CAP: "1" });
clips = new Map();
check("fn: first new clip inside the cap", (await res(B)).status === 200);
r = await res({ date: DATE, f1: "Ana Ruiz", f2: "Bea Cole" });
check("fn: a new clip past the account's cap: 429, no OpenAI", r.status === 429 && r.j.error === "daily-cap" && speechCalls() === 1);
check("fn: …but a kept clip still plays", (await res(B)).j.cached === true);
reset({ ANNOUNCER_DAILY_CAP: "1" });
clips = new Map(); quota.set("*|announcer", 1);
r = await res(B);
check("fn: the app-wide cap answers busy", r.status === 429 && r.j.error === "busy" && speechCalls() === 0);

// The migration.
const sql = readFileSync(join(ROOT, "supabase/migrations/0031_announcer_clips.sql"), "utf8");
check("clips: no client access", /revoke all on public\.announcer_clips from anon, authenticated;/.test(sql) && /enable row level security/.test(sql));
check("deploy line and JWT check for the function", /supabase functions deploy announcer-voice --use-api/.test(readFileSync(join(ROOT, ".github/workflows/deploy-functions.yml"), "utf8")) && /\[functions\.announcer-voice\]\nverify_jwt = true/.test(readFileSync(join(ROOT, "supabase/config.toml"), "utf8")));

if (failures) { console.error("check:announcer: " + failures + " failed"); process.exit(1); }
console.log("check:announcer: ok");
