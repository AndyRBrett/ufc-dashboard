// Every text field, select and checkbox a person can reach has a name a
// screen reader can say: a <label> around it or pointing at it, or an
// aria-label / aria-labelledby / title. Placeholders don't count (they vanish
// once you type, and many readers skip them).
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
if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
console.log("check-labels: every field has a name");
