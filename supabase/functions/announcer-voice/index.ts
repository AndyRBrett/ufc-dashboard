// Ring-announcer intros in a pro voice (OpenAI text-to-speech) for the 🎤
// button in the live view. The app's default is the browser's own voice,
// which costs nothing and never calls this. A room owner can switch the pro
// voice on for their own device; this function then voices one bout's intro.
//
// POST { date, f1, f2 } with the caller's Supabase access token. Nothing the
// caller sends is read aloud: the words are built here from the committed
// data.js and fighter-stats.js with _shared/announcer.js (the same lines the
// browser voice reads), so the function can't be made to say anything else.
// The caller must be signed in with an account and own a room.
//
// Spend: about 30 seconds of audio a bout, so a 13-bout card is roughly 10¢
// with gpt-4o-mini-tts. Every clip is kept in announcer_clips (0031) and
// served again for free; only a new clip calls OpenAI, and new clips are
// capped through ai_quota_take (0009): ANNOUNCER_USER_DAILY_CAP a day per
// account (default 30), three times that per network, ANNOUNCER_DAILY_CAP a
// day across the app (default 120), inside AI_GLOBAL_DAILY_CAP.
//
// The key is ANNOUNCER_OPENAI_API_KEY, else the project's DND_OPENAI_API_KEY
// (the DnD app's voice key in the same Supabase project). With neither, every
// call answers 503 {error:"voice-off"} and the app keeps the browser's voice.
import { parseDataJs } from "../_shared/datajs.js";
import { anIntroLines } from "../_shared/announcer.js";

const MODEL = Deno.env.get("ANNOUNCER_TTS_MODEL") ?? "gpt-4o-mini-tts";
const VOICE = Deno.env.get("ANNOUNCER_VOICE") ?? "onyx";
const SPEECH_URL = "https://api.openai.com/v1/audio/speech";
const RAW = Deno.env.get("ANNOUNCER_RAW_BASE") ?? "https://raw.githubusercontent.com/AndyRBrett/ufc-dashboard/main/";
const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "https://andyrbrett.github.io")
  .split(",").map((o) => o.trim()).filter(Boolean);
export const INSTRUCTIONS = "You are a legendary combat sports ring announcer introducing fighters in a packed arena. "
  + "Booming, theatrical and building to a roar, with long pauses at each ellipsis and the fighter's surname stretched out "
  + "on the final word. Read the text exactly; never add or skip words.";
// Bump when INSTRUCTIONS change, so kept clips aren't served in the old style.
const STYLE_VERSION = "v1";
const MAX_CHARS = 1200;
const KEEP_DAYS = 30;
const num = (k: string, d: number) => {
  const n = Number(Deno.env.get(k) ?? "");
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : d;
};

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("Origin") ?? "";
  const allowOrigin = ALLOWED_ORIGINS.includes("*") ? "*" : ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Content-Type": "application/json",
  };
}
function clientIp(req: Request): string {
  const parts = (req.headers.get("x-forwarded-for") ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "unknown";
}
async function verifyUser(sb: string, anonKey: string, token: string): Promise<{ id: string; anon: boolean } | null> {
  if (!sb || !token) return null;
  try {
    const r = await fetch(`${sb}/auth/v1/user`, { headers: { "apikey": anonKey, "Authorization": `Bearer ${token}` } });
    if (!r.ok) return null;
    const u = await r.json();
    return u && typeof u.id === "string" && u.id ? { id: u.id, anon: u.is_anonymous === true || !u.email } : null;
  } catch {
    return null;
  }
}
async function quotaTake(sb: string, svc: string, user: string, bucket: string, cap: number): Promise<"taken" | "over" | "unavailable"> {
  try {
    const r = await fetch(`${sb}/rest/v1/rpc/ai_quota_take`, {
      method: "POST",
      headers: { "apikey": svc, "Authorization": `Bearer ${svc}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_user: user, p_bucket: bucket, p_cap: cap }),
    });
    if (!r.ok) return "unavailable";
    return (await r.json()) === true ? "taken" : "over";
  } catch {
    return "unavailable";
  }
}
const _memUses = new Map<string, { day: string; n: number }>();
function memCapReached(key: string, cap: number, now = Date.now()): boolean {
  const day = new Date(now).toISOString().slice(0, 10);
  const u = _memUses.get(key);
  if (!u || u.day !== day) { _memUses.set(key, { day, n: 1 }); return false; }
  if (u.n >= cap) return true;
  u.n++;
  return false;
}
async function fingerprint(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].slice(0, 12).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function toBase64(bytes: Uint8Array): string {
  let s = "";
  for (let at = 0; at < bytes.length; at += 0x8000) s += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(s);
}
const nameKey = (n: unknown) => String(n ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// The bout on the card for that date, either fighter order.
export function findBout(env: Record<string, any>, date: string, a: string, b: string): any | null {
  const ev = (env.EVENTS || []).find((e: any) => e && e.date === date);
  if (!ev) return null;
  const want = [nameKey(a), nameKey(b)].sort().join("|");
  return (ev.fights || []).find((f: any) => f && f.f1 && f.f2 && [nameKey(f.f1.n), nameKey(f.f2.n)].sort().join("|") === want) || null;
}
// The words for that bout: the browser voice's lines, joined.
export function introText(f: any, stats: Record<string, any>, ranks: Record<string, number>): string {
  const lines = anIntroLines(f, (n: string) => (stats && stats[n]) || null, (n: string) => (ranks && ranks[n]) || 0);
  return lines.join(" ").slice(0, MAX_CHARS);
}

const json = (body: unknown, status: number, h: Record<string, string>) => new Response(JSON.stringify(body), { status, headers: h });

Deno.serve(async (req) => {
  const CORS = corsHeaders(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405, CORS);

  const key = Deno.env.get("ANNOUNCER_OPENAI_API_KEY") || Deno.env.get("DND_OPENAI_API_KEY") || "";
  if (!key) return json({ error: "voice-off" }, 503, CORS);
  const SB = Deno.env.get("SUPABASE_URL") ?? "";
  const ANON = Deno.env.get("SB_ANON_KEY") ?? "";
  const SVC = Deno.env.get("SB_SERVICE_ROLE_KEY") ?? "";
  if (!SB || !SVC) return json({ error: "Server misconfigured" }, 500, CORS);

  const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "").trim();
  if (!bearer || bearer === ANON) return json({ error: "sign-in-required" }, 401, CORS);
  const who = await verifyUser(SB, ANON, bearer);
  if (!who || who.anon) return json({ error: "sign-in-required" }, 401, CORS);

  let body: { date?: string; f1?: string; f2?: string };
  try { body = await req.json(); } catch { return json({ error: "Invalid JSON" }, 400, CORS); }
  const date = String(body.date ?? ""), f1 = String(body.f1 ?? "").slice(0, 80), f2 = String(body.f2 ?? "").slice(0, 80);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !f1.trim() || !f2.trim()) return json({ error: "Bad bout" }, 400, CORS);

  const svcH = { "apikey": SVC, "Authorization": `Bearer ${SVC}` };
  try {
    const owns = await fetch(`${SB}/rest/v1/rooms?select=id&owner_id=eq.${encodeURIComponent(who.id)}&limit=1`, { headers: svcH });
    if (!owns.ok) throw new Error(`rooms HTTP ${owns.status}`);
    if (!((await owns.json()) || []).length) return json({ error: "hosts-only" }, 403, CORS);

    const [dataRes, statsRes] = await Promise.all([
      fetch(`${RAW}data.js?t=${Date.now()}`),
      fetch(`${RAW}fighter-stats.js?t=${Date.now()}`).catch(() => null),
    ]);
    if (!dataRes.ok) throw new Error(`data.js HTTP ${dataRes.status}`);
    const env = parseDataJs(await dataRes.text());
    let stats: Record<string, any> = {};
    if (statsRes && statsRes.ok) { try { stats = parseDataJs(await statsRes.text()).FIGHTER_STATS || {}; } catch { stats = {}; } }
    const bout = findBout(env, date, f1, f2);
    if (!bout) return json({ error: "no-such-bout" }, 404, CORS);
    const text = introText(bout, stats, env.RANKINGS || {});
    if (!text) return json({ error: "no-such-bout" }, 404, CORS);

    const clipKey = await fingerprint([MODEL, VOICE, STYLE_VERSION, text].join("|"));
    const kept = await fetch(`${SB}/rest/v1/announcer_clips?select=audio&key=eq.${clipKey}`, { headers: svcH }).catch(() => null);
    if (kept && kept.ok) {
      const rows = await kept.json().catch(() => []);
      if (Array.isArray(rows) && rows[0] && rows[0].audio) return json({ audio: rows[0].audio, cached: true }, 200, CORS);
    }

    // Budgets, narrowest first, only for a clip that has to be made.
    const cap = num("ANNOUNCER_USER_DAILY_CAP", 30);
    const budgets: [string, string, number, string][] = [
      [who.id, "announcer", cap, "daily-cap"],
      ["ip:" + clientIp(req), "announcer", cap * 3, "daily-cap"],
      ["*", "announcer", num("ANNOUNCER_DAILY_CAP", 120), "busy"],
      ["*", "global", num("AI_GLOBAL_DAILY_CAP", 1500), "busy"],
    ];
    for (const [u, bucket, c, err] of budgets) {
      const took = await quotaTake(SB, SVC, u, bucket, c);
      if (took === "over" || (took === "unavailable" && memCapReached(u + "|" + bucket, c))) return json({ error: err }, 429, CORS);
    }

    const speech = await fetch(SPEECH_URL, {
      method: "POST",
      headers: { "Authorization": `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: MODEL, voice: VOICE, input: text, instructions: INSTRUCTIONS, response_format: "mp3" }),
    });
    if (!speech.ok) { console.error(`openai speech HTTP ${speech.status}`); return json({ error: "voice-failed" }, 502, CORS); }
    const audio = toBase64(new Uint8Array(await speech.arrayBuffer()));
    if (!audio) return json({ error: "voice-failed" }, 502, CORS);

    // Keep it (first write wins) and prune old clips; neither can fail the reply.
    await fetch(`${SB}/rest/v1/announcer_clips`, {
      method: "POST",
      headers: { ...svcH, "Content-Type": "application/json", Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify({ key: clipKey, audio }),
    }).catch(() => null);
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
    await fetch(`${SB}/rest/v1/announcer_clips?created_at=lt.${encodeURIComponent(cutoff)}`, { method: "DELETE", headers: svcH }).catch(() => null);
    return json({ audio, cached: false }, 200, CORS);
  } catch (e) {
    console.error(`announcer-voice: ${String(e).slice(0, 200)}`);
    return json({ error: "voice-failed" }, 502, CORS);
  }
});
