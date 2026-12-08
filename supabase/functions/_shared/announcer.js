// Ring-announcer intros: the words read before a bout, built only from the
// card (data.js) and the fighter stats (fighter-stats.js). index.html keeps a
// copy of anIntroLines in its `// announcer:start` block for the browser's own
// voice; check:announcer holds the two to the same output. The announcer-voice
// edge function voices these lines and nothing a caller sends.
//
// Blue corner first, red corner last, as in the Octagon. No round counts (a
// co-main booked for five isn't marked in the data) and no pronouns.

// eslint-disable-next-line no-control-regex
const clean = (s, max = 60) => String(s ?? "").replace(/[\u0000-\u001f\u007f<>]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// "37-11-0" -> "37 wins, 11 losses"; "24-10-2" adds ", 2 draws".
export function anRecord(r) {
  const m = /^(\d{1,3})-(\d{1,3})-(\d{1,3})/.exec(String(r || ""));
  if (!m) return "";
  const n = (x, one, many) => x + " " + (Number(x) === 1 ? one : many);
  return n(m[1], "win", "wins") + ", " + n(m[2], "loss", "losses") + (Number(m[3]) ? ", " + n(m[3], "draw", "draws") : "");
}
// `5' 10"` -> "5 feet 10 inches"; `6' 0"` -> "6 feet".
export function anHeight(ht) {
  const m = /^(\d)'\s*(\d{1,2})"?/.exec(String(ht || ""));
  if (!m) return "";
  return m[1] + " feet" + (Number(m[2]) ? " " + Number(m[2]) + (Number(m[2]) === 1 ? " inch" : " inches") : "");
}
// "Charles Oliveira" -> "Charles... Oliveira!"; one-word names stretch too.
export function anCallName(n) {
  const parts = clean(n).split(" ").filter(Boolean);
  if (!parts.length) return "";
  if (parts.length === 1) return parts[0] + "!";
  const last = parts.pop();
  return parts.join(" ") + "... " + last + "!";
}

// The intro as spoken lines. f is a data.js bout; stats(name) returns that
// fighter's FIGHTER_STATS entry or null; rankOf(name) their RANKINGS number.
export function anIntroLines(f, stats, rankOf) {
  if (!f || !f.f1 || !f.f2 || !clean(f.f1.n) || !clean(f.f2.n)) return [];
  const wc = clean(f.wc, 40);
  const div = wc.toLowerCase();
  const lbl = String(f.lbl || "");
  const lines = [];
  if (/^main event/i.test(lbl)) lines.push("Ladies and gentlemen... this is the main event of the evening!");
  else if (/^co-main/i.test(lbl)) lines.push("Ladies and gentlemen... it is time for the co-main event!");
  else lines.push("Ladies and gentlemen... our next bout" + (div ? " is a " + div + " contest" : "") + "!");
  // A non-UFC belt on the line (the BMF title) is named as itself, never as
  // the division's championship.
  const belt = clean(f.belt, 20);
  if (belt) lines.push("And it is for the " + belt + " title!");
  else if (f.title && div) lines.push("And it is for the UFC " + div + " championship of the world!");
  const corner = (side, first) => {
    const x = f[side], st = (typeof stats === "function" && stats(clean(x.n))) || null;
    const bits = [];
    bits.push(first ? "Introducing first... fighting out of the blue corner." : "And across the Octagon... fighting out of the red corner.");
    const rk = String(x.rk || "").trim();
    const rn = Number(/^\d{1,2}$/.test(rk) ? rk : (typeof rankOf === "function" && rankOf(clean(x.n))) || 0);
    if (/^c$/i.test(rk)) bits.push(belt ? "The reigning, defending " + belt + " champion." : f.title ? "The reigning, defending UFC " + (div ? div + " " : "") + "champion of the world." : "The UFC champion.");
    else if (rn >= 1 && rn <= 15) bits.push("Ranked number " + rn + " in the division.");
    const h = anHeight(st && st.ht);
    if (h) bits.push("Standing " + h + " tall.");
    const rec = anRecord(x.r || (st && st.rec));
    if (rec) bits.push("With a professional record of " + rec + ".");
    bits.push(anCallName(x.n));
    return bits;
  };
  lines.push(...corner("f2", true));
  lines.push(...corner("f1", false));
  return lines;
}
