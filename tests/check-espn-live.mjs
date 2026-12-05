// check:espnlive — ESPN's live round and clock on the Live tab.
//
// Guards the `// espn-live:start … :end` block: a bout in progress reads
// ESPN's "R2, 1:48", a bout ESPN has final reads "post", names match by surname
// with accents folded and either corner order, another bout or an empty feed
// reads "", the feed is fetched at most every 30 s and never while hidden, a
// reading goes stale after 90 s, a failed fetch drops it, and the page's CSP
// lets it reach ESPN.
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const a = html.indexOf("// espn-live:start"), b = html.indexOf("// espn-live:end");
if (a < 0 || b < 0) { console.error("  ✗ espn-live block not found"); process.exit(1); }
const src = html.slice(a, b);

function comp(x, y, state, detail) {
  return { competitors: [{ athlete: { displayName: x } }, { athlete: { displayName: y } }],
           status: { type: { state, shortDetail: detail } } };
}
function makeCtx({ hidden = false, fetchImpl } = {}) {
  const calls = [], renders = { n: 0 };
  let now = 1_000_000;
  const ctx = {
    document: { hidden }, Date: { now: () => now }, setInterval: () => 0,
    fnLive: true, fnFights: [], fnIdx: 0, fnEv: null,
    fnModeOpen: () => true, updateFNLive: () => { renders.n++; },
    boutDecided: () => false, fightLocked: () => true,
    fetch: (url, opts) => { calls.push(url); return fetchImpl(url, opts); },
    encodeURIComponent,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, calls, renders, tick: (ms) => { now += ms; } };
}
const ok = (json) => () => Promise.resolve({ ok: true, json: () => Promise.resolve(json) });
const flush = () => new Promise((r) => setTimeout(r, 0));
const FEED = { events: [{ competitions: [
  comp("Rafael Rebecki", "Elves Brener", "in", "R2, 1:48"),
  comp("Bruno Gustavo da Silva", "Mário Pinto", "post", "Final"),
] }] };
const ev = { date: "2026-12-05" };

{
  const t = makeCtx({ fetchImpl: ok(FEED) });
  t.ctx.espnLiveRefresh(ev);
  await flush(); await flush();
  check("fetches the scoreboard for the card's date", t.calls.length === 1 && t.calls[0].endsWith("?dates=20261205"));
  check("re-renders the Live tab once the feed arrives", t.renders.n === 1);
  const s = t.ctx.espnLiveStatus;
  check("a bout in progress reads ESPN's round and clock", s({ f1: { n: "Rafael Rebecki" }, f2: { n: "Elves Brener" } }) === "R2, 1:48");
  check("corners in either order still match", s({ f1: { n: "Elves Brener" }, f2: { n: "Rafael Rebecki" } }) === "R2, 1:48");
  check("accents fold and a bout ESPN has final reads post", s({ f1: { n: "Bruno Gustavo da Silva" }, f2: { n: "Mario Pinto" } }) === "post");
  check("a bout not on the feed reads empty", s({ f1: { n: "Israel Adesanya" }, f2: { n: "Roman Kopylov" } }) === "");
  t.ctx.espnLiveRefresh(ev);
  check("no second fetch inside 30 seconds", t.calls.length === 1);
  t.tick(31_000); t.ctx.espnLiveRefresh(ev);
  check("fetches again after 30 seconds", t.calls.length === 2);
}
{
  let fail = false;
  const t = makeCtx({ fetchImpl: () => fail ? Promise.reject(new Error("offline")) : ok(FEED)() });
  const bout = { f1: { n: "Rafael Rebecki" }, f2: { n: "Elves Brener" } };
  t.ctx.espnLiveRefresh(ev);
  await flush(); await flush();
  t.tick(100_000);
  check("a reading older than 90 seconds is not shown", t.ctx.espnLiveStatus(bout) === "");
  fail = true; const before = t.renders.n;
  t.ctx.espnLiveRefresh(ev);
  await flush(); await flush();
  check("a failed refresh drops the old reading and redraws the tab",
    t.renders.n === before + 1 && t.ctx.espnLiveStatus(bout) === "");
}
{
  const t = makeCtx({ hidden: true, fetchImpl: ok(FEED) });
  t.ctx.espnLiveRefresh(ev);
  check("nothing is fetched while the app is in the background", t.calls.length === 0);
}
{
  const t = makeCtx({ fetchImpl: () => Promise.reject(new Error("CORS")) });
  t.ctx.espnLiveRefresh(ev);
  await flush(); await flush();
  check("a failed fetch leaves the status empty",
     t.ctx.espnLiveStatus({ f1: { n: "Rafael Rebecki" }, f2: { n: "Elves Brener" } }) === "");
}
{
  const t = makeCtx({ fetchImpl: ok({ events: [{ competitions: [comp("A Alpha", "B Bravo", "in", "R1, <b>x</b>")] }] }) });
  t.ctx.espnLiveRefresh(ev);
  await flush(); await flush();
  const v = t.ctx.espnLiveStatus({ f1: { n: "A Alpha" }, f2: { n: "B Bravo" } });
  check("markup characters are stripped from ESPN's text", !/[<>]/.test(v));
}
{
  const csp = (/<meta http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html) || [])[1] || "";
  const connect = (/connect-src ([^;]*)/.exec(csp) || [])[1] || "";
  check("the page's CSP lets it reach ESPN's scoreboard", connect.split(/\s+/).includes("https://site.api.espn.com"));
  check("the Live tab shows the ESPN status in place of waiting on result",
    /lv==="post"\?"Fight over — result coming…":lv\?"Live · "\+lv:"In progress — waiting on result…"/.test(html));
}
if (failures) { console.error(`${failures} check(s) failed`); process.exit(1); }
console.log("check:espnlive passed");
