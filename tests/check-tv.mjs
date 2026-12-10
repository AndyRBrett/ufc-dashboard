// check:tv — TV party mode and its QR code (`// tv-qr:start … :end`,
// `// tv-mode:start … :end`).
//
// Guards: the QR encoder matches a reference encoder module for module (byte
// mode, level M, three masks, versions 4 and 8, hashes taken from the Python
// `qrcode` library), picks a mask on its own, refuses text that won't fit;
// the join panel shows the selected room's invite link (or the app's address
// with no room) as text only; leaving the live view leaves TV mode.
import vm from "node:vm";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const html = readFileSync(join(ROOT, "index.html"), "utf8");
let failures = 0;
const check = (name, ok) => { if (ok) console.log("  ✓ " + name); else { failures++; console.error("  ✗ " + name); } };
const block = name => {
  const a = html.indexOf("// " + name + ":start"), b = html.indexOf("// " + name + ":end");
  if (a < 0 || b < 0) { console.error("  ✗ block " + name + " not found"); process.exit(1); }
  return html.slice(a, b);
};
const qr = block("tv-qr"), tv = block("tv-mode");
check("text only (no innerHTML)", !/innerHTML/.test(qr + tv));
check("live view calls tvRender", /tvRender\(\)/.test(html.slice(html.indexOf("function updateFNLive"))));
check("closing the live view leaves TV mode", /function closeFN\(\)\{[^}]*?if\(typeof tvToggle==="function"\)tvToggle\(false\);/.test(html));
check("header has the 📺 button and the join panel", /id="fnl-tvbtn"/.test(html) && /id="fnl-tvjoin"/.test(html) && /id="fnl-tvqr"/.test(html));
check("?tv=1 is read at boot", /_tvBoot\(\);/.test(html));

const ctx = vm.createContext({ TextEncoder, Math, Array, String, JSON, location: { origin: "https://example.test", pathname: "/ufc/" } });
vm.runInContext(qr, ctx);
const hash = m => createHash("sha256").update(JSON.stringify(m)).digest("hex").slice(0, 16);
const JOIN = "https://andyrbrett.github.io/ufc-dashboard/?join=ABCD2345", HOME = "https://andyrbrett.github.io/ufc-dashboard/", LONG = "x".repeat(150);
const ref = [[JOIN, 0, 33, "de39dbaac4d37e9d"], [JOIN, 3, 33, "b330cac574f13a27"], [JOIN, 6, 33, "203095cbc6953aba"],
  [HOME, 0, 33, "26d228c3e4f0d7b5"], [HOME, 3, 33, "a2a8093ecfe6c2cb"], [HOME, 6, 33, "5c713b12cb7a1ddd"],
  [LONG, 0, 49, "4bc1e6f95a8305df"], [LONG, 3, 49, "c9041be9cfb7eed0"], [LONG, 6, 49, "4150f780eb404159"]];
for (const [text, mask, size, want] of ref) {
  const m = ctx.qrMatrix(text, mask);
  check("matches the reference: " + text.length + " bytes, mask " + mask, m && m.length === size && hash(m) === want);
}
const auto = ctx.qrMatrix(JOIN);
check("picks a mask by itself (a version 4 code)", auto && auto.length === 33);
check("too long for version 10 is refused", ctx.qrMatrix("z".repeat(300)) === null);

// The join panel: room invite link, or the app with no room.
const els = {};
const el = id => els[id] || (els[id] = { id, hidden: true, textContent: "", classList: { toggle() {} }, setAttribute() {}, open: false });
let drawn = null;
const tctx = vm.createContext({
  document: { getElementById: el, addEventListener() {}, visibilityState: "visible", fullscreenElement: null },
  navigator: {}, location: { origin: "https://example.test", pathname: "/ufc/", href: "https://example.test/ufc/" },
  history: { replaceState() {} }, URL, setTimeout, String, Math,
  qrDraw: (canvas, url) => { drawn = url; return true; },
  roomInviteUrl: r => "https://example.test/ufc/?join=" + r.code,
  _curRoom: () => tctx.__room, __room: null, toast() {}, openFN() {}, fnLive: true, fnFights: [], fnIdx: 0, fnRenderRoomLead() {}
});
vm.runInContext(tv, tctx);
tctx.tvToggle(true);
check("no room: scan to play along, the app's address", drawn === "https://example.test/ufc/" && el("fnl-tvjoin-hd").textContent === "Scan to play along" && !el("fnl-tvjoin").hidden);
tctx.__room = { code: "ABCD2345", name: "Jordan's <b>crew</b>" };
tctx.tvRender();
check("room: its invite link and name, as text", drawn === "https://example.test/ufc/?join=ABCD2345" && el("fnl-tvjoin-hd").textContent === "Scan to join Jordan's <b>crew</b>" && el("fnl-tvjoin-sub").textContent === "Room code ABCD2345");
tctx.tvToggle(false);
check("off: the join panel hides", el("fnl-tvjoin").hidden === true);

// CSS: the hidden panel stays hidden off the TV, and the ticker beats the folded-feed rule.
check("a hidden join panel is not shown", /\.fnl-tvjoin\[hidden\]\{display:none\}/.test(html));
check("TV ticker outranks the folded feed", html.includes(".fn-tv #fnLiveBody .fnl-ticker:not(:empty){display:block}"));

if (failures) { console.error("check:tv: " + failures + " failed"); process.exit(1); }
console.log("check:tv: ok");
