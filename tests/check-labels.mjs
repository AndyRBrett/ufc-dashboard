// Every text field, select and checkbox a person can reach has a name a
// screen reader can say: a <label> around it or pointing at it, or an
// aria-label / aria-labelledby / title. Placeholders don't count (they vanish
// once you type, and many readers skip them). Every button says what it does
// too: an icon-only button (x, ✕, an emoji) needs an aria-label or title, or
// a screen reader just says "button". An empty button with an id is fine,
// because the script fills in its words.
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8")
  .replace(/<script\b[\s\S]*?<\/script>/gi, m => m.replace(/[^\n]/g, " "))
  .replace(/<style\b[\s\S]*?<\/style>/gi, m => m.replace(/[^\n]/g, " "))
  .replace(/<!--[\s\S]*?-->/g, m => m.replace(/[^\n]/g, " "));
const labelled = new Set([...html.matchAll(/<label\b[^>]*\bfor="([^"]+)"/gi)].map(m => m[1]));
const problems = [];
let depth = 0;
for (const m of html.matchAll(/<(\/?)(label|input|select|textarea)\b([^>]*)>/gi)) {
  const [, close, tag, attrs] = m;
  if (tag.toLowerCase() === "label") { depth = Math.max(0, depth + (close ? -1 : 1)); continue; }
  if (close) continue;
  const type = (attrs.match(/\btype="([^"]+)"/i)?.[1] ?? "text").toLowerCase();
  if (["hidden", "submit", "button", "reset", "image"].includes(type)) continue;
  const id = attrs.match(/\bid="([^"]+)"/i)?.[1];
  if (depth || /\baria-label(ledby)?="[^"]+"/i.test(attrs) || /\btitle="[^"]+"/i.test(attrs) || (id && labelled.has(id))) continue;
  problems.push("line " + html.slice(0, m.index).split("\n").length + ": <" + tag + (id ? ' id="' + id + '"' : "") + "> has no label");
}
for (const m of html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/gi)) {
  const [, attrs, inner] = m;
  if (/\baria-label(ledby)?="[^"]+"/i.test(attrs) || /\btitle="[^"]+"/i.test(attrs)) continue;
  const text = inner.replace(/<[^>]*>/g, "").replace(/&[#\w]+;/g, " ").trim();
  if (/\p{L}{2}/u.test(text) || (!text && /\bid="[^"]+"/i.test(attrs))) continue;
  problems.push("line " + html.slice(0, m.index).split("\n").length + ": <button> " + JSON.stringify(text || inner.trim()).slice(0, 30) + " has no name a screen reader can say");
}
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log("check-labels: every field and button has a name");
