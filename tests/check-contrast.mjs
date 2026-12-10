// Every colour theme's words are readable on its own surfaces (WCAG AA):
// body text, the muted greys, and the gold/green accents used as text need
// 4.5:1 against --bg, --card and --card2. Red and loss mostly mark accents,
// badges and big numbers, so they need 3:1 (AA for large text and UI parts).
// A theme that sets a colour as rgba() or leaves it out is skipped for it.
// Fight Night keeps a near-black stage (#0a000a to #000) on every theme, so
// each theme's colours there (with its `.fn-mode` overrides) are checked
// against black too.
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const lum = hex => {
  const h = hex.length === 4 ? [...hex.slice(1)].map(c => c + c).join("") : hex.slice(1);
  const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
const NEEDS = { text: 4.5, muted: 4.5, muted2: 4.5, gold: 4.5, green: 4.5, red: 3, loss: 3 };
const base = {};
const failures = [];
let themes = 0;
for (const [, selector, body] of html.matchAll(/([^{}\n]*)\{([^{}]*--bg:#[^{}]*)\}/g)) {
  const own = Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/g)].map(m => [m[1], m[2]]));
  const name = selector.trim();
  if (name === ":root") Object.assign(base, own);
  const vars = { ...base, ...own };
  themes++;
  for (const [fg, need] of Object.entries(NEEDS)) {
    for (const bg of ["bg", "card", "card2"]) {
      if (!vars[fg] || !vars[bg]) continue;
      const got = ratio(vars[fg], vars[bg]);
      if (got + 1e-9 < need) failures.push(`${name}: --${fg} ${vars[fg]} on --${bg} ${vars[bg]} is ${got.toFixed(2)}:1, needs ${need}:1`);
    }
  }
}
const FN_STAGE = ["#000000", "#0a000a"];
const FN_NEEDS = { text: 4.5, muted2: 4.5, gold: 4.5, red: 3 };
for (const [, selector, body] of html.matchAll(/([^{}\n]*)\{([^{}]*--bg:#[^{}]*)\}/g)) {
  const name = selector.trim();
  const own = Object.fromEntries([...body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/g)].map(m => [m[1], m[2]]));
  const theme = name.match(/data-theme="([^"]+)"/)?.[1];
  const fnBlock = theme ? html.match(new RegExp('body\\[data-theme="' + theme + '"\\] \\.fn-mode\\{([^}]*)\\}'))?.[1] ?? "" : "";
  const fn = Object.fromEntries([...fnBlock.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/g)].map(m => [m[1], m[2]]));
  const vars = { ...base, ...own, ...fn };
  for (const [fg, need] of Object.entries(FN_NEEDS)) {
    for (const stage of FN_STAGE) {
      if (!vars[fg]) continue;
      const got = ratio(vars[fg], stage);
      if (got + 1e-9 < need) failures.push(`${name} in Fight Night: --${fg} ${vars[fg]} on ${stage} is ${got.toFixed(2)}:1, needs ${need}:1`);
    }
  }
}
if (themes < 2) { console.error("check:contrast found no themes to check"); process.exit(1); }
if (failures.length) {
  console.error("Colours too faint to read:\n  " + failures.join("\n  "));
  process.exit(1);
}
console.log(`check:contrast: ${themes} themes readable`);
