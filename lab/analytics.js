// Fight Lab analytics — everything here is deterministic arithmetic over what
// the app already stores: resolved picks (PickEngine.resolvePicks), the odds
// history (odds-series.json), fighter stats and Fight Week Intel. No model
// call, no metered API, nothing written anywhere.
//
// Two rules keep the numbers honest:
//   * Every insight carries its sample size, and nothing is claimed below
//     MIN_SAMPLE decided picks. "You're 2–0 on heavyweights" isn't a trait.
//   * Market numbers are de-vigged (both sides, margin divided out) before
//     anything is compared to them, the same way the app's fight model does.
(function (root) {
  "use strict";
  var PE = root.PickEngine;
  var MIN_SAMPLE = 5;
  var STEAM_PP = 4;            // a ≥4-point move inside 24h reads as steam
  var DAY = 86400000;

  function pct(n, d) { return d ? Math.round(n / d * 1000) / 10 : null; }
  function rec(list) {
    var w = 0, l = 0;
    list.forEach(function (p) { if (p.correct === true) w++; else if (p.correct === false) l++; });
    return { w: w, l: l, n: w + l, pct: pct(w, w + l) };
  }
  function round1(x) { return Math.round(x * 10) / 10; }
  function fmtRec(r) { return r.w + "W–" + r.l + "L"; }   // labelled: "7–16" read as a fighter record was taken backwards

  // ---------------------------------------------------------- odds history --
  // odds-series.json keys events as "YYYY-MM-DD:slug" in UTC, and sometimes
  // names a fighter by surname alone, so a bout is matched by name pair (full
  // or surname) within two days of the card — never by exact id.
  function oddsIndex(series) {
    var byPair = {}, bySur = {};
    ((series && series.events) || []).forEach(function (ev) {
      var date = String(ev.event_id || "").slice(0, 10);
      (ev.bouts || []).forEach(function (b) {
        var entry = { date: date, eventId: ev.event_id, concluded: !!ev.concluded, bout: b };
        var pk = PE.pairKey(b.f1, b.f2), sk = [PE.surname(b.f1), PE.surname(b.f2)].sort().join("|");
        (byPair[pk] = byPair[pk] || []).push(entry);
        (bySur[sk] = bySur[sk] || []).push(entry);
      });
    });
    function near(list, date) {
      if (!list) return null;
      var t = Date.parse(date + "T00:00:00Z"), best = null;
      list.forEach(function (e) {
        var gap = Math.abs(Date.parse(e.date + "T00:00:00Z") - t);
        if (gap > 2 * DAY) return;
        var pts = (e.bout.series || []).length;
        if (!best || pts > best.pts || (pts === best.pts && gap < best.gap)) best = { e: e, pts: pts, gap: gap };
      });
      return best ? best.e : null;
    }
    return {
      // → { series:[{at,a,b}], open:{a,b}, close:{a,b}|null, current:{a,b} } oriented to (a, b)
      lookup: function (date, a, b) {
        var e = near(byPair[PE.pairKey(a, b)], date) || near(bySur[[PE.surname(a), PE.surname(b)].sort().join("|")], date);
        if (!e) return null;
        var bt = e.bout;
        var flip = !(PE.simpleEq(bt.f1, a) || PE.surname(bt.f1) === PE.surname(a));
        var o = function (pt) { return pt ? (flip ? { a: pt.f2_odds, b: pt.f1_odds, at: pt.at } : { a: pt.f1_odds, b: pt.f2_odds, at: pt.at }) : null; };
        var s = (bt.series || []).map(o);
        return { series: s, open: o(bt.open) || s[0] || null, close: o(bt.close), current: s[s.length - 1] || o(bt.open), concluded: e.concluded };
      }
    };
  }
  function probOf(line, side) { var d = line && PE.deVig(line.a, line.b); return d ? (side === 0 ? d.a : d.b) : null; }
  // The line a pick was made against: the last point at or before the pick's
  // updated_at (an edited pick is judged from its final edit), else the open.
  function lineAt(hist, iso) {
    if (!hist) return null;
    var t = iso ? Date.parse(iso) : NaN, hit = null;
    if (isFinite(t)) hist.series.forEach(function (p) { if (Date.parse(p.at) <= t) hit = p; });
    return hit || hist.open;
  }
  // A picked side's price: the card's own frozen line first, then history.
  function pickedOdds(p, idx) {
    if (!p.bout || p.side === null) return null;
    var c = p.bout.competitors[p.side];
    if (typeof c.odds === "number") return c.odds;
    var h = idx && idx.lookup(p.date, p.bout.competitors[0].name, p.bout.competitors[1].name);
    var line = h && (h.close || h.current);
    return line ? (p.side === 0 ? line.a : line.b) : null;
  }
  function pickCLV(p, idx) {
    if (!p.bout || p.side === null || !idx) return null;
    var h = idx.lookup(p.date, p.bout.competitors[0].name, p.bout.competitors[1].name);
    if (!h) return null;
    var close = h.close || (p.decided ? h.current : null);
    // The pick's timestamp stands in for when it was made, so it has to come
    // before the close. A row stamped at or after it (rewritten after the
    // fight, e.g. by a nickname rename or a restore) says nothing about when
    // the pick was made; lineAt would hand back the closing line itself and
    // report a flat 0 that reads as "moves with the market". Every priced
    // pick in the 2026-09-24 backup was stamped that way.
    if (!p.updatedAt || !close || Date.parse(p.updatedAt) >= Date.parse(close.at)) return null;
    var at = lineAt(h, p.updatedAt);
    var pa = probOf(at, p.side), pc = probOf(close, p.side);
    if (pa === null || pc === null) return null;
    return { atPick: p.side === 0 ? at.a : at.b, close: p.side === 0 ? close.a : close.b, pp: round1((pc - pa) * 100) };
  }

  // ---------------------------------------------------------------- styles --
  function styleOf(st) {
    if (!st || !(st.slpm > 0 || st.td > 0)) return null;
    if (st.td >= 2 || (st.td >= 1.2 && st.sub > st.ko)) return "grappler";
    if (st.slpm >= 3.5 || st.ko >= st.sub) return "striker";
    return null;
  }
  // Was the fighter on a 3-fight win streak GOING INTO this bout? The stats
  // cache is today's, so its form already includes the bout being judged (and
  // everything after it). Read only the fights before it, found by opponent;
  // if the bout isn't in the list we can't place it, so we don't guess.
  function streakBefore(st, opponent) {
    var f = st && st.form, opp = st && st.opp;
    if (!f || !opp) return null;
    for (var i = 0; i < opp.length; i++) {
      if (PE.simpleEq(opp[i], opponent)) {
        var prior = f.slice(i + 1, i + 4);
        return prior.length === 3 && prior.every(function (x) { return x.r === "W"; });
      }
    }
    return null;
  }

  // --------------------------------------------------------------- Fight IQ --
  // ctx: { odds: oddsIndex, stats: FIGHTER_STATS, group: all resolved picks }
  function fightIQ(mine, ctx) {
    ctx = ctx || {};
    var stats = ctx.stats || {}, idx = ctx.odds || null;
    var decided = mine.filter(function (p) { return p.decided && p.side !== null; });
    var all = rec(decided);
    var pts = 0; mine.forEach(function (p) { pts += p.points || 0; });
    // Card bonus (Fight of the Night), once per card, the way _lbScoreUsers
    // adds it: the player's bonus_pick for that date against the event's fotn.
    // Rows come in the board's order and the last one seen for a date wins,
    // exactly as the board's bonusPicks[date] assignment does.
    var bonusBy = {}, evBy = {};
    mine.forEach(function (p) { if (p.raw && p.raw.bonus_pick) { bonusBy[p.date] = p.raw.bonus_pick; if (p.event) evBy[p.date] = p.event; } });
    var fotn = 0;
    Object.keys(bonusBy).forEach(function (d) { var ev = evBy[d]; if (ev && ev.fotn && bonusBy[d] === ev.fotn) fotn++; });
    pts += fotn;
    var splits = [];
    function split(kind, key, list) { var r = rec(list); if (r.n) splits.push({ kind: kind, key: key, rec: r }); }
    function groupBy(fn) {
      var m = {}; decided.forEach(function (p) { var k = fn(p); if (k) (m[k] = m[k] || []).push(p); }); return m;
    }

    var byDiv = groupBy(function (p) { return PE.divisionGroup(p.bout.division); });
    Object.keys(byDiv).forEach(function (k) { if (k !== "Unknown") split("division", k, byDiv[k]); });
    var bySeg = groupBy(function (p) { return p.bout.segment === "main" ? "Main card" : "Prelims"; });
    Object.keys(bySeg).forEach(function (k) { split("segment", k, bySeg[k]); });

    // Market role of the fighter picked.
    var priced = decided.map(function (p) { return { p: p, o: pickedOdds(p, idx) }; }).filter(function (x) { return typeof x.o === "number"; });
    var favs = priced.filter(function (x) { return x.o < 0; }).map(function (x) { return x.p; });
    var dogs = priced.filter(function (x) { return x.o > 0; }).map(function (x) { return x.p; });
    var bigDogs = priced.filter(function (x) { return x.o >= 200; }).map(function (x) { return x.p; });
    split("market", "Favorites", favs); split("market", "Underdogs", dogs); split("market", "+200 or longer", bigDogs);

    // Style of the fighter picked against the style of the opponent.
    var byStyle = groupBy(function (p) {
      var me = styleOf(stats[p.bout.competitors[p.side].name]), op = styleOf(stats[p.bout.competitors[1 - p.side].name]);
      return me && op && me !== op ? (me === "grappler" ? "Grapplers over strikers" : "Strikers over grapplers") : null;
    });
    Object.keys(byStyle).forEach(function (k) { split("style", k, byStyle[k]); });
    split("form", "Fighters on a 3+ win streak", decided.filter(function (p) {
      return streakBefore(stats[p.bout.competitors[p.side].name], p.bout.competitors[1 - p.side].name) === true;
    }));

    // Method calls: a method is only "right" when the winner was too.
    var meth = decided.filter(function (p) { return p.method; });
    var methHit = meth.filter(function (p) { return p.correct && PE.methodGroup(p.bout.result.method) === p.method; }).length;

    var locks = decided.filter(function (p) { return p.locked; });
    split("locks", "Locks", locks);

    // Against the group: contrarian picks, and head-to-head disagreements.
    var group = ctx.group || [], tally = {}, byBoutPlayer = {};
    group.forEach(function (g) {
      if (!g.bout || g.side === null) return;
      var t = tally[g.bout.id] = tally[g.bout.id] || [0, 0]; t[g.side]++;
      (byBoutPlayer[g.bout.id] = byBoutPlayer[g.bout.id] || []).push(g);
    });
    var contrarian = decided.filter(function (p) {
      var t = tally[p.bout.id]; return t && t[0] + t[1] >= 3 && t[p.side] < t[1 - p.side];
    });
    split("crowd", "Against the group", contrarian);
    var rivals = {};
    decided.forEach(function (p) {
      (byBoutPlayer[p.bout.id] || []).forEach(function (g) {
        if (g.player === p.player || g.side === p.side) return;
        var r = rivals[g.player] = rivals[g.player] || { nickname: g.nickname, list: [] };
        if (g.nickname) r.nickname = g.nickname;
        r.list.push(p);
      });
    });
    var rivalry = Object.keys(rivals).map(function (k) { return { player: k, nickname: rivals[k].nickname, rec: rec(rivals[k].list) }; })
      .filter(function (r) { return r.rec.n >= MIN_SAMPLE; })
      .sort(function (a, b) { return b.rec.n - a.rec.n; });

    // Closing-line value across every pick we can price at both ends.
    var clvs = mine.map(function (p) { return pickCLV(p, idx); }).filter(Boolean);
    var avgClv = clvs.length ? round1(clvs.reduce(function (s, c) { return s + c.pp; }, 0) / clvs.length) : null;

    // Worst active lock skid.
    var lockSkid = 0;
    // Newest first: by card date, then — for two locks on one card — by when
    // the result landed. Results arrive prelims first, main event last, so a
    // lower bout order is the later result.
    locks.slice().sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return a.bout.order - b.bout.order;
    }).some(function (p) { if (p.correct) return true; lockSkid++; return false; });

    // Insights: splits that differ from the player's own baseline, by enough
    // and on enough picks to be worth a sentence.
    var base = all.pct || 0, insights = [];
    splits.forEach(function (s) {
      if (s.rec.n < MIN_SAMPLE || s.kind === "segment") return;
      var gap = s.rec.pct - base;
      if (Math.abs(gap) < 8 && s.kind !== "market") return;
      insights.push({ kind: s.kind, weight: Math.abs(gap) * Math.sqrt(s.rec.n), good: gap >= 0,
        text: describe(s, gap) });
    });
    rivalry.slice(0, 3).forEach(function (r) {
      insights.push({ kind: "rival", weight: Math.abs(r.rec.pct - 50) * Math.sqrt(r.rec.n) / 2, good: r.rec.w >= r.rec.l,
        text: "When you and " + r.nickname + " disagree, you're " + fmtRec(r.rec) + "." });
    });
    if (lockSkid >= 3) insights.push({ kind: "locks", weight: lockSkid * 10, good: false, text: "Your last " + lockSkid + " locks all missed. 🔒💀" });
    if (avgClv !== null && clvs.length >= MIN_SAMPLE)
      insights.push({ kind: "clv", weight: Math.abs(avgClv) * 3, good: avgClv >= 0,
        text: "The market moved " + (avgClv >= 0 ? "toward" : "away from") + " your picks by " + Math.abs(avgClv) + " points on average after you made them (" + clvs.length + " picks)." });
    insights.sort(function (a, b) { return b.weight - a.weight; });

    var shares = {
      dog: priced.length ? dogs.length / priced.length : 0,
      fav: priced.length ? favs.length / priced.length : 0,
      contrarian: decided.length ? contrarian.length / decided.length : 0,
      finish: meth.length ? meth.filter(function (p) { return p.method !== "Dec"; }).length / meth.length : 0,
      grappler: decided.length ? decided.filter(function (p) { return styleOf(stats[p.bout.competitors[p.side].name]) === "grappler"; }).length / decided.length : 0
    };
    return {
      record: all, points: Math.round(pts * 10) / 10, fotn: fotn, picks: mine.length, splits: splits,
      methods: { called: meth.length, hit: methHit, pct: pct(methHit, meth.length) },
      locks: rec(locks), lockSkid: lockSkid, clv: { avg: avgClv, n: clvs.length },
      rivals: rivalry, shares: shares, insights: insights.slice(0, 8),
      archetype: archetype(all, shares, rec(locks), meth.length, pct(methHit, meth.length))
    };
  }
  function describe(s, gap) {
    var r = s.rec, tail = " (" + fmtRec(r) + ", " + r.pct + "%)";
    var dir = gap >= 0 ? "better" : "worse";
    switch (s.kind) {
      case "division": return "You're " + Math.abs(Math.round(gap)) + " points " + dir + " than usual picking " + s.key + tail + ".";
      case "market": return s.key === "Favorites" ? "Backing the favorite: " + r.pct + "%" + tail.replace(/, [\d.]+%/, "") + "."
        : "Picking " + s.key.toLowerCase() + ": you hit " + r.pct + "% of them" + tail.replace(/, [\d.]+%/, "") + ".";
      case "style": return s.key + ": " + r.pct + "%" + tail.replace(/, [\d.]+%/, "") + " — " + (gap >= 0 ? "a real edge." : "a blind spot.");
      case "form": return gap >= 0 ? "Riding hot streaks works for you" + tail + "." : "You overrate fighters on winning streaks" + tail + ".";
      case "crowd": return gap >= 0 ? "Going against the group pays off" + tail + "." : "When you fade the group, the group is usually right" + tail + ".";
      case "locks": return "Your locks: " + fmtRec(r) + " (" + r.pct + "%).";
      default: return s.key + tail;
    }
  }
  var ARCHETYPES = {
    casual: { emoji: "🍿", name: "Casual", blurb: "Not enough decided picks to read you yet." },
    oracle: { emoji: "🔮", name: "Oracle", blurb: "Picks at a rate the market would respect." },
    lock: { emoji: "🔒", name: "Lock Merchant", blurb: "When you say it's a lock, it usually is." },
    dog: { emoji: "🐶", name: "Dog Hunter", blurb: "Lives on the plus side of the line." },
    chalk: { emoji: "🧱", name: "Chalk Eater", blurb: "Takes the favorite and dares anyone to argue." },
    contrarian: { emoji: "🙃", name: "Contrarian", blurb: "If the group likes it, you don't." },
    grappling: { emoji: "🤼", name: "Grappling Nerd", blurb: "Trusts the wrestler, every time." },
    chaos: { emoji: "💥", name: "Chaos Merchant", blurb: "Expects every fight to end early." },
    solid: { emoji: "🥋", name: "Student of the Game", blurb: "Balanced picker — no single tell." },
    method: { emoji: "🎯", name: "Method Sniper", blurb: "Calls how it ends, not just who wins." }
  };
  function archetype(all, s, locks, methodsCalled, methodPct) {
    var key;
    if (all.n < 10) key = "casual";
    else if (all.pct >= 65 && all.n >= 20) key = "oracle";
    else if (locks.n >= 4 && locks.pct >= 70) key = "lock";
    else if (methodsCalled >= 15 && methodPct >= 40) key = "method";
    else if (s.dog >= 0.35) key = "dog";
    else if (s.contrarian >= 0.35) key = "contrarian";
    else if (s.fav >= 0.85) key = "chalk";
    else if (s.grappler >= 0.5) key = "grappling";
    else if (methodsCalled >= 10 && s.finish >= 0.75) key = "chaos";
    else key = "solid";
    var a = ARCHETYPES[key];
    return { key: key, emoji: a.emoji, name: a.name, blurb: a.blurb };
  }

  // ------------------------------------------------------- Fight IQ card --
  // A picker as a collectible card. Deterministic, like everything here: each
  // line is computed from the same resolved picks, odds history and Belt the
  // rest of the Lab uses, and anything under MIN_SAMPLE shows as "—" rather
  // than a number that sounds like it means something.
  //
  // Trait ratings are 1-99 with 50 as the honest baseline, never an invented
  // "skill": Picking Underdogs and Picking Favorites compare wins to what the odds said
  // (the market's expected wins = 50), Method Calling and Lock Accuracy
  // compare to the group's own hit rate (the group = 50), Market Timing is
  // closing-line value, and Consistency is how little a player's per-card hit
  // rate swings.
  var CARD_QUIPS = {
    casual: "Still warming up. The card fills in as the picks do.",
    oracle: "Quietly right more often than is polite.",
    lock: "Says 'lock' like it's a legal term.",
    method: "Doesn't just pick the winner. Picks how, and when.",
    dog: "Will absolutely convince themselves a +240 underdog has value.",
    contrarian: "Sees the group chat agree and immediately gets suspicious.",
    chalk: "Has never met a -400 favorite they didn't trust.",
    grappling: "Believes every fight ends up on the mat eventually.",
    chaos: "Nobody is making it to the judges on their watch.",
    solid: "No tells. Very annoying to play poker against."
  };
  var CARD_TIERS = [[150, "Legend"], [75, "Veteran"], [30, "Contender"], [10, "Prospect"], [0, "Rookie"]];

  // Fight Night XP: game progression, never scoring. It is read off the same
  // decided picks as the card, only ever goes up (no penalty for a miss or a
  // lost lock), and changes no standing, belt or rating anywhere.
  var XP = { win: 10, dog: 10, bigDog: 20, method: 15, lock: 10, card: 25, perfect: 50, reign: 100, defense: 40 };
  // XP needed to REACH a level: 0, 100, 300, 600, 1000, … (50·L·(L−1)).
  function xpForLevel(L) { return 50 * L * (L - 1); }
  function levelFor(xp) { var L = 1; while (xpForLevel(L + 1) <= xp) L++; return L; }
  // Card frames by level: rarity tiers, purely cosmetic.
  var FRAMES = [[30, "diamond", "Diamond"], [20, "gold", "Gold"], [10, "silver", "Silver"], [5, "bronze", "Bronze"], [1, "plain", "Standard"]];
  // Milestone badges, each earned once. `need` reads the tallies below.
  var BADGES = [
    { key: "first-blood", emoji: "🩸", name: "First Blood", desc: "Your first correct pick", need: function (t) { return t.wins >= 1; } },
    { key: "perfect", emoji: "💯", name: "Perfect Night", desc: "Every pick right on a card of 3+", need: function (t) { return t.perfect >= 1; } },
    { key: "odds", emoji: "🎲", name: "Never Tell Me The Odds", desc: "Won a pick at +400 or longer", need: function (t) { return t.longest >= 400; } },
    { key: "dogs", emoji: "💥", name: "Upset Artist", desc: "10 wins at +150 or longer", need: function (t) { return t.bigDogs >= 10; } },
    { key: "sniper", emoji: "🎯", name: "Sniper", desc: "10 methods called right", need: function (t) { return t.methods >= 10; } },
    { key: "locks", emoji: "🔒", name: "Lock Master", desc: "10 locks landed", need: function (t) { return t.locks >= 10; } },
    { key: "streak", emoji: "🔥", name: "On Fire", desc: "10 correct picks in a row", need: function (t) { return t.streak >= 10; } },
    { key: "ironman", emoji: "🗓️", name: "Ironman", desc: "Picked 20 cards", need: function (t) { return t.cards >= 20; } },
    { key: "champ", emoji: "🏆", name: "Title Holder", desc: "Held the belt", need: function (t) { return t.reigns >= 1; } },
    { key: "defender", emoji: "🛡️", name: "Defender", desc: "3 title defenses", need: function (t) { return t.defenses >= 3; } }
  ];
  // `all` is every pick the player has (decided or not), so a card still
  // being fought can't award Perfect Night off its first few wins and then
  // take it back: that would make XP go down. A card counts once none of its
  // picks is pending, or once it is 2 days old (the app's own _eventFinished
  // rule), so a cancelled bout with no result can't block it forever.
  function fightXP(decided, idx, belt, all, now) {
    var t = { wins: 0, dogs: 0, bigDogs: 0, longest: 0, methods: 0, locks: 0, cards: 0, perfect: 0, streak: 0,
              reigns: belt ? belt.reigns : 0, defenses: belt ? belt.defenses : 0 };
    var byCard = {};
    decided.forEach(function (p) {
      var c = byCard[p.date] = byCard[p.date] || { w: 0, n: 0 }; c.n++;
      if (!p.correct) return;
      c.w++; t.wins++;
      var o = pickedOdds(p, idx);
      if (typeof o === "number" && o > 0) { if (o >= 150) t.bigDogs++; else t.dogs++; if (o > t.longest) t.longest = o; }
      if (p.method && p.bout.result && PE.methodGroup(p.bout.result.method) === p.method) t.methods++;
      if (p.locked) t.locks++;
    });
    var pending = Object.create(null), nowMs = now instanceof Date ? now.getTime() : (typeof now === "number" ? now : Date.now());
    (all || []).forEach(function (p) {
      if (p.bout && !p.decided && Date.parse(p.date) >= nowMs - 2 * DAY) pending[p.date] = true;
    });
    Object.keys(byCard).forEach(function (d) { t.cards++; if (!pending[d] && byCard[d].n >= 3 && byCard[d].w === byCard[d].n) t.perfect++; });
    var cur = 0;
    // Oldest first: by card date, then by when the result landed. Results
    // arrive prelims first, main event last, so a HIGHER bout order is the
    // earlier result (the lock skid's convention, reversed).
    decided.slice().sort(function (a, b) {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      return ((b.bout && b.bout.order) || 0) - ((a.bout && a.bout.order) || 0);
    })
      .forEach(function (p) { cur = p.correct ? cur + 1 : 0; if (cur > t.streak) t.streak = cur; });
    var parts = [
      ["Correct picks", t.wins * XP.win], ["Underdog wins", t.dogs * XP.dog + t.bigDogs * XP.bigDog],
      ["Methods", t.methods * XP.method], ["Locks landed", t.locks * XP.lock], ["Cards played", t.cards * XP.card],
      ["Perfect cards", t.perfect * XP.perfect], ["Title reigns", t.reigns * XP.reign], ["Title defenses", t.defenses * XP.defense]
    ].filter(function (x) { return x[1] > 0; }).map(function (x) { return { label: x[0], xp: x[1] }; });
    var total = parts.reduce(function (a, x) { return a + x.xp; }, 0);
    var level = levelFor(total), from = xpForLevel(level), to = xpForLevel(level + 1);
    var frame = FRAMES.filter(function (f) { return level >= f[0]; })[0];
    return {
      total: total, level: level, into: total - from, need: to - total, pct: Math.floor(100 * (total - from) / (to - from)),
      frame: { key: frame[1], name: frame[2] }, parts: parts, tallies: t,
      badges: BADGES.filter(function (b) { return b.need(t); }).map(function (b) { return { key: b.key, emoji: b.emoji, name: b.name, desc: b.desc }; }),
      locked: BADGES.filter(function (b) { return !b.need(t); }).map(function (b) { return { key: b.key, emoji: b.emoji, name: b.name, desc: b.desc }; })
    };
  }
  function impliedProb(o) { return typeof o !== "number" || !o ? null : o > 0 ? 100 / (o + 100) : -o / (-o + 100); }
  function clamp99(x) { return Math.max(1, Math.min(99, Math.round(x))); }
  // The picked side's fair probability: both sides of the same line, with the
  // bookmaker's margin taken out. A single side's implied price overstates it
  // (-110/-110 reads 52.4% each), which would pull a perfectly average picker
  // below 50. One side only (no opposite price on record) falls back to its
  // raw implied probability.
  function pickedFairProb(p, idx) {
    if (!p.bout || p.side === null) return null;
    var cs = p.bout.competitors, mine = cs[p.side].odds, other = cs[1 - p.side].odds;
    if (typeof mine !== "number" || typeof other !== "number") {
      var h = idx && idx.lookup(p.date, cs[0].name, cs[1].name), line = h && (h.close || h.current);
      if (typeof mine !== "number" && line) { mine = p.side === 0 ? line.a : line.b; other = p.side === 0 ? line.b : line.a; }
      else if (line && typeof other !== "number") other = p.side === 0 ? line.b : line.a;
    }
    var a = impliedProb(mine), b = impliedProb(other);
    if (a === null) return null;
    return b === null ? a : a / (a + b);
  }
  function vsExpected(list, idx) {
    // Wins against the wins the odds expected; 50 = exactly what the market said.
    var w = 0, exp = 0, n = 0;
    list.forEach(function (p) { var q = pickedFairProb(p, idx); if (q === null) return; n++; exp += q; if (p.correct) w++; });
    return n >= MIN_SAMPLE && exp > 0 ? { rating: clamp99(50 * w / exp), n: n, w: w, l: n - w, exp: exp } : { rating: null, n: n, w: w, l: n - w, exp: exp };
  }
  // Plain-English reading of a 1–99 rating, where 50 is exactly what was expected.
  function parWord(r) {
    return r == null ? null : r >= 70 ? "Well above par" : r >= 58 ? "Above par" : r >= 43 ? "On par" : r >= 31 ? "Below par" : "Well below par";
  }
  function expWins(x) { return "odds expected ~" + (x < 10 ? Math.round(x * 10) / 10 : Math.round(x)) + " win" + (Math.round(x * 10) / 10 === 1 ? "" : "s"); }
  function fightCard(mine, iq, ctx) {
    ctx = ctx || {};
    var idx = ctx.odds || null, group = ctx.group || [];
    var decided = mine.filter(function (p) { return p.decided && p.side !== null && p.bout; });
    var key = iq.archetype.key, traits = [];
    var priced = decided.map(function (p) { return { p: p, o: pickedOdds(p, idx) }; }).filter(function (x) { return typeof x.o === "number"; });
    var dogs = vsExpected(priced.filter(function (x) { return x.o > 0; }).map(function (x) { return x.p; }), idx);
    var favs = vsExpected(priced.filter(function (x) { return x.o < 0; }).map(function (x) { return x.p; }), idx);
    // Each trait: detail = what you did, vs = what it was compared with,
    // verdict = the rating in words (50 = par, exactly what was expected).
    traits.push({ key: "upset", emoji: "💥", label: "Picking Underdogs", rating: dogs.rating, detail: dogs.n ? dogs.w + "W–" + dogs.l + "L on underdogs" : "no priced underdog picks",
      vs: dogs.rating != null ? expWins(dogs.exp) : null });
    traits.push({ key: "chalk", emoji: "🧱", label: "Picking Favorites", rating: favs.rating, detail: favs.n ? favs.w + "W–" + favs.l + "L on favorites" : "no priced favorite picks",
      vs: favs.rating != null ? expWins(favs.exp) : null });
    // Group baselines: every decided pick in the Lab, all players.
    var gDec = group.filter(function (g) { return g.decided && g.side !== null && g.bout; });
    var gMeth = gDec.filter(function (g) { return g.method; });
    var gMethPct = gMeth.length ? gMeth.filter(function (g) { return g.correct && PE.methodGroup(g.bout.result.method) === g.method; }).length / gMeth.length : null;
    var m = iq.methods;
    traits.push({ key: "method", emoji: "🎯", label: "Method Calling",
      rating: m.called >= MIN_SAMPLE && gMethPct ? clamp99(50 * (m.hit / m.called) / gMethPct) : null,
      detail: m.called ? m.hit + " of " + m.called + " methods right" : "no methods called",
      vs: m.called >= MIN_SAMPLE && gMethPct ? Math.round(100 * m.hit / m.called) + "% vs the group's " + Math.round(100 * gMethPct) + "%" : null });
    var gLocks = rec(gDec.filter(function (g) { return g.locked; }));
    traits.push({ key: "lock", emoji: "🔒", label: "Lock Accuracy",
      rating: iq.locks.n >= MIN_SAMPLE && gLocks.pct ? clamp99(50 * iq.locks.pct / gLocks.pct) : null,
      detail: iq.locks.n ? iq.locks.w + "W–" + iq.locks.l + "L on locks" : "no locks yet",
      vs: iq.locks.n >= MIN_SAMPLE && gLocks.pct ? Math.round(iq.locks.pct) + "% vs the group's " + Math.round(gLocks.pct) + "%" : null });
    traits.push({ key: "market", emoji: "📈", label: "Market Timing",
      rating: iq.clv.n >= MIN_SAMPLE ? clamp99(50 + 5 * iq.clv.avg) : null,
      detail: iq.clv.n ? "lines moved " + (iq.clv.avg > 0 ? "+" : "") + iq.clv.avg + " pts your way after " + iq.clv.n + " picks" : "can't measure yet: needs picks saved before the lines close",
      vs: null });
    // Consistency: spread of per-card hit rate over cards with 3+ decided picks.
    var byCard = {};
    decided.forEach(function (p) { var c = byCard[p.date] = byCard[p.date] || { w: 0, n: 0 }; c.n++; if (p.correct) c.w++; });
    var cards = Object.keys(byCard).sort();
    var rates = cards.filter(function (d) { return byCard[d].n >= 3; }).map(function (d) { return 100 * byCard[d].w / byCard[d].n; });
    var sd = null;
    if (rates.length >= 3) { var mu = rates.reduce(function (a, b) { return a + b; }, 0) / rates.length;
      sd = Math.sqrt(rates.reduce(function (a, r) { return a + (r - mu) * (r - mu); }, 0) / rates.length); }
    traits.push({ key: "consistency", emoji: "📊", label: "Consistency", rating: sd === null ? null : clamp99(100 - 2.5 * sd),
      detail: rates.length ? "across " + rates.length + " card" + (rates.length === 1 ? "" : "s") : "needs 3 cards of 3+ picks",
      vs: sd === null ? null : "hit rate swings ±" + Math.round(sd) + " pts card to card" });
    traits.forEach(function (t) { t.verdict = parWord(t.rating); });

    // Signature stat and weakness: the splits furthest from the player's own
    // baseline, on enough picks. Segment splits are too broad to be a tell.
    var base = iq.record.pct || 0;
    var scored = iq.splits.filter(function (s) { return s.rec.n >= MIN_SAMPLE && s.kind !== "segment"; })
      .map(function (s) { return { s: s, w: (s.rec.pct - base) * Math.sqrt(s.rec.n) }; });
    var best = scored.slice().sort(function (a, b) { return b.w - a.w; })[0];
    var worst = scored.slice().sort(function (a, b) { return a.w - b.w; })[0];
    var signature = best && best.w > 0 ? { text: fmtRec(best.s.rec) + " — " + best.s.key, pct: best.s.rec.pct } : null;
    var weakness = worst && worst.w < 0 && (!best || worst.s !== best.s) ? { text: fmtRec(worst.s.rec) + " — " + worst.s.key, pct: worst.s.rec.pct } : null;

    // Nemesis: the fighter who has cost the most picks, backed or faded.
    var burned = {};
    decided.forEach(function (p) {
      if (p.correct) return;
      [p.bout.competitors[p.side].name, p.bout.competitors[1 - p.side].name].forEach(function (n) { burned[n] = (burned[n] || 0) + 1; });
    });
    var nemName = Object.keys(burned).sort(function (a, b) { return burned[b] - burned[a] || (a < b ? -1 : 1); })[0];
    var nemesis = nemName && burned[nemName] >= 2 ? { name: nemName, n: burned[nemName] } : null;

    var rival = iq.rivals[0] ? { nickname: iq.rivals[0].nickname, you: iq.rivals[0].rec.w, them: iq.rivals[0].rec.l } : null;
    // Longest-priced winner and shortest-priced loser, from every priced pick:
    // a picker who only ever wins on favorites still has a best call.
    var hits = priced.filter(function (x) { return x.p.correct; }).sort(function (a, b) { return b.o - a.o; });
    var misses = priced.filter(function (x) { return !x.p.correct; }).sort(function (a, b) { return a.o - b.o; });
    var callOf = function (x) { return { pick: x.p.bout.competitors[x.p.side].name, over: x.p.bout.competitors[1 - x.p.side].name, odds: x.o, date: x.p.date, event: x.p.event ? x.p.event.name : "" }; };
    var bestCall = hits[0] ? callOf(hits[0]) : null;
    var worstMiss = misses[0] ? callOf(misses[0]) : null;

    var market = null;
    if (iq.clv.n >= MIN_SAMPLE) market = iq.clv.avg >= 1 ? { label: "Beats the close", detail: "Lines move toward their picks after they make them." }
      : iq.clv.avg <= -1 ? { label: "Late to the move", detail: "Lines tend to drift away from their picks." }
      : { label: "Moves with the market", detail: "Picks land about where the line settles." };

    var belt = null;
    if (ctx.belt && ctx.belt.reigns && ctx.baseName) {
      var mineR = ctx.belt.reigns.filter(function (r) { return r.base === ctx.baseName; });
      if (mineR.length) belt = { reigns: mineR.length, defenses: mineR.reduce(function (a, r) { return a + r.defenses; }, 0),
        longest: Math.max.apply(null, mineR.map(function (r) { return r.defenses + 1; })), holding: ctx.belt.holderBase === ctx.baseName };
    }

    // Recent form: the last five cards, W when they hit at least half.
    var form = cards.slice(-5).map(function (d) { var c = byCard[d]; return { date: d, r: c.w * 2 >= c.n ? "W" : "L", w: c.w, n: c.n }; });
    var n = iq.record.n, tier = CARD_TIERS.filter(function (t) { return n >= t[0]; })[0][1];
    return {
      archetype: iq.archetype, quip: CARD_QUIPS[key] || "", tier: tier, decided: n, record: iq.record,
      traits: traits, signature: signature, weakness: weakness, nemesis: nemesis, rival: rival,
      bestCall: bestCall, worstMiss: worstMiss, market: market, belt: belt, form: form,
      xp: fightXP(decided, idx, belt, mine, ctx.now)
    };
  }

  // ------------------------------------------------------------ Fight Market --
  function marketMovers(events, idx, now) {
    var out = [], t = (now || new Date()).getTime();
    events.forEach(function (ev) {
      ev.bouts.forEach(function (b) {
        if (b.result) return;
        var a = b.competitors[0], c = b.competitors[1];
        var h = idx.lookup(ev.date, a.name, c.name);
        if (!h || !h.open || !h.current) return;
        var p0 = probOf(h.open, 0), p1 = probOf(h.current, 0);
        if (p0 === null || p1 === null) return;
        var move = round1((p1 - p0) * 100);
        // Steam: the biggest 24h swing anywhere in the series.
        var steam = 0;
        for (var i = 0; i < h.series.length; i++) for (var j = i + 1; j < h.series.length; j++) {
          if (Date.parse(h.series[j].at) - Date.parse(h.series[i].at) > DAY) break;
          var d = (probOf(h.series[j], 0) - probOf(h.series[i], 0)) * 100;
          if (Math.abs(d) > Math.abs(steam)) steam = d;
        }
        var recent = h.series.filter(function (p) { return t - Date.parse(p.at) <= DAY; }).length;
        out.push({
          event: ev, bout: b, open: h.open, current: h.current, points: h.series.length,
          move: move, toward: move >= 0 ? a.name : c.name, steam: Math.abs(steam) >= STEAM_PP ? round1(Math.abs(steam)) : 0,
          dogGaining: (h.open.a > 0 && move > 0) || (h.open.b > 0 && move < 0), fresh: recent > 0
        });
      });
    });
    return out.sort(function (x, y) { return Math.abs(y.move) - Math.abs(x.move); });
  }
  // You vs the market: how often you won against how often the closing market
  // said the side you took would win.
  function versusMarket(mine, idx) {
    var rows = [];
    mine.forEach(function (p) {
      if (!p.decided || p.side === null) return;
      var h = idx && idx.lookup(p.date, p.bout.competitors[0].name, p.bout.competitors[1].name);
      var close = h && (h.close || h.current);
      var line = close || (typeof p.bout.competitors[0].odds === "number" ? { a: p.bout.competitors[0].odds, b: p.bout.competitors[1].odds } : null);
      var prob = probOf(line, p.side);
      if (prob === null) return;
      var moveAgainst = h && h.open ? probOf(h.open, p.side) - prob > 0.02 : false;
      rows.push({ p: p, prob: prob, fav: prob > 0.5, against: moveAgainst, clv: pickCLV(p, idx) });
    });
    var hits = rows.filter(function (r) { return r.p.correct; }).length;
    var exp = rows.reduce(function (s, r) { return s + r.prob; }, 0);
    var dogs = rows.filter(function (r) { return !r.fav; });
    var dogExp = dogs.reduce(function (s, r) { return s + r.prob; }, 0);
    var against = rows.filter(function (r) { return r.against; });
    var clvs = rows.map(function (r) { return r.clv; }).filter(Boolean);
    return {
      n: rows.length, accuracy: pct(hits, rows.length), expected: pct(exp, rows.length),
      edge: rows.length ? round1((hits - exp) / rows.length * 100) : null,
      favRate: pct(rows.filter(function (r) { return r.fav; }).length, rows.length),
      dogs: { n: dogs.length, hit: pct(dogs.filter(function (r) { return r.p.correct; }).length, dogs.length),
              vsExpected: dogs.length ? round1((dogs.filter(function (r) { return r.p.correct; }).length - dogExp) / dogs.length * 100) : null },
      againstMove: rec(against.map(function (r) { return r.p; })),
      avgClv: clvs.length ? round1(clvs.reduce(function (s, c) { return s + c.pp; }, 0) / clvs.length) : null,
      clvRows: rows.filter(function (r) { return r.clv; }).sort(function (a, b) { return Math.abs(b.clv.pp) - Math.abs(a.clv.pp); }).slice(0, 8)
    };
  }
  // Upcoming bouts where the group's majority is on the market's underdog.
  function crowdVsMarket(events, group, idx) {
    var out = [];
    events.forEach(function (ev) {
      ev.bouts.forEach(function (b) {
        if (b.result) return;
        var t = [0, 0];
        group.forEach(function (g) { if (g.bout === b && g.side !== null) t[g.side]++; });
        if (t[0] + t[1] < 2 || t[0] === t[1]) return;
        var h = idx.lookup(ev.date, b.competitors[0].name, b.competitors[1].name);
        var line = (h && h.current) || (typeof b.competitors[0].odds === "number" ? { a: b.competitors[0].odds, b: b.competitors[1].odds } : null);
        var p = probOf(line, 0);
        if (p === null) return;
        var crowd = t[0] > t[1] ? 0 : 1, mktFav = p >= 0.5 ? 0 : 1;
        if (crowd !== mktFav) out.push({ event: ev, bout: b, crowd: b.competitors[crowd].name, share: Math.round(Math.max(t[0], t[1]) / (t[0] + t[1]) * 100),
          market: b.competitors[mktFav].name, marketProb: Math.round((mktFav === 0 ? p : 1 - p) * 100) });
      });
    });
    return out;
  }

  // -------------------------------------------------------------- Fight Week --
  // ctx: { odds, intel, group, mine, edgeFor(bout)→{edge,side,model,market}|null, now }
  function fightWeekBrief(ev, ctx) {
    if (!ev) return null;
    var now = ctx.now || new Date();
    var days = Math.round((Date.parse(ev.date + "T00:00:00") - new Date(PE.isoDate(now) + "T00:00:00").getTime()) / DAY);
    var items = [];
    var movers = ctx.odds ? marketMovers([ev], ctx.odds, now) : [];
    var unpriced = ev.bouts.filter(function (b) { return typeof b.competitors[0].odds !== "number"; }).length;
    if (movers[0] && Math.abs(movers[0].move) >= 2) {
      var m = movers[0];
      var side = m.move >= 0 ? "a" : "b";
      items.push({ icon: "📉", text: "Biggest line move: " + m.toward + " " + fmtOdds(m.open[side]) + " → " + fmtOdds(m.current[side]) +
        " (" + Math.abs(m.move) + " pts" + (m.steam ? ", steam" : "") + ")" });
    }
    var steam = movers.filter(function (m) { return m.steam; }).length;
    if (steam > 1) items.push({ icon: "♨️", text: steam + " bouts have seen a 24-hour steam move." });
    if (unpriced) items.push({ icon: "⏳", text: unpriced + " of " + ev.bouts.length + " bouts have no line yet." });
    var intel = ctx.intel || [];
    if (intel.length) items.push({ icon: "📰", text: intel.length + " fight-week piece" + (intel.length === 1 ? "" : "s") + " curated for this card." });

    // The most disputed fight among the group.
    var disputed = null;
    ev.bouts.forEach(function (b) {
      var t = [0, 0];
      (ctx.group || []).forEach(function (g) { if (g.bout === b && g.side !== null) t[g.side]++; });
      var n = t[0] + t[1];
      if (n < 3) return;
      var split = Math.abs(t[0] - t[1]) / n;
      if (!disputed || split < disputed.split || (split === disputed.split && n > disputed.n)) disputed = { bout: b, t: t, n: n, split: split };
    });
    if (disputed) items.push({ icon: "🔥", text: "Most disputed: " + disputed.bout.competitors[0].name + " (" + disputed.t[0] + ") vs " +
      disputed.bout.competitors[1].name + " (" + disputed.t[1] + ")." });

    // The fights worth studying: where the app's own model and the market disagree most.
    var study = [];
    if (ctx.edgeFor) ev.bouts.forEach(function (b) {
      if (b.result) return;
      var e = ctx.edgeFor(b);
      if (e && e.market && e.edge >= 5) study.push({ bout: b, edge: e.edge, side: e.side, model: e.model, market: e.market });
    });
    study.sort(function (a, b) { return b.edge - a.edge; });

    var mine = (ctx.mine || []).filter(function (p) { return p.event === ev; });
    var open = ev.bouts.filter(function (b) { return !b.result; }).length;
    var picked = {};
    mine.forEach(function (p) { if (p.bout) picked[p.bout.id] = true; });
    var pickedN = Object.keys(picked).length;
    items.push({ icon: "🎯", text: "You've picked " + pickedN + " of " + ev.bouts.length + " bouts" +
      (open && pickedN < ev.bouts.length ? " — " + (ev.bouts.length - pickedN) + " to go." : ".") });
    return { event: ev, days: days, items: items, study: study.slice(0, 3), movers: movers.slice(0, 5), intel: intel.slice(0, 6) };
  }
  function fmtOdds(n) { return typeof n !== "number" ? "—" : n > 0 ? "+" + n : String(n); }

  // ---------------------------------------------------------- Matchup Lab --
  function parseInches(s) { var m = /(\d+)'\s*(\d+)?/.exec(String(s || "")); if (m) return +m[1] * 12 + (+m[2] || 0); var r = /(\d+(?:\.\d+)?)/.exec(String(s || "")); return r ? +r[1] : null; }
  function ageOf(dob, now) { var t = Date.parse(dob); if (!isFinite(t)) return null; return Math.floor(((now || new Date()) - t) / (365.25 * DAY)); }
  function matchup(a, b, ctx) {
    var S = ctx.stats || {}, sa = S[a], sb = S[b];
    if (!sa || !sb) return { a: a, b: b, missing: [!sa ? a : null, !sb ? b : null].filter(Boolean) };
    var now = ctx.now || new Date();
    var rows = [
      ["Record", sa.rec || "—", sb.rec || "—", null],
      ["Rank", ctx.rankings && ctx.rankings[a] ? "#" + ctx.rankings[a] : "—", ctx.rankings && ctx.rankings[b] ? "#" + ctx.rankings[b] : "—", null],
      ["Age", ageOf(sa.dob, now), ageOf(sb.dob, now), "lower"],
      ["Height", sa.ht || "—", sb.ht || "—", null, parseInches(sa.ht), parseInches(sb.ht)],
      ["Reach", sa.rch || "—", sb.rch || "—", "higher", parseInches(sa.rch), parseInches(sb.rch)],
      ["Stance", sa.stn || "—", sb.stn || "—", null],
      ["Strikes landed / min", sa.slpm, sb.slpm, "higher"],
      ["Striking accuracy %", sa.acc, sb.acc, "higher"],
      ["Takedowns / 15 min", sa.td, sb.td, "higher"],
      ["Takedown defense %", sa.tdd, sb.tdd, "higher"],
      ["KO wins", sa.ko, sb.ko, "higher"],
      ["Submission wins", sa.sub, sb.sub, "higher"]
    ].map(function (r) {
      var va = r.length > 4 ? r[4] : r[1], vb = r.length > 4 ? r[5] : r[2], edge = 0;
      if (r[3] && typeof va === "number" && typeof vb === "number" && va !== vb)
        edge = (r[3] === "higher" ? va > vb : va < vb) ? 1 : 2;
      return { label: r[0], a: r[1] == null ? "—" : r[1], b: r[2] == null ? "—" : r[2], edge: edge };
    });
    var form = function (st) { return (st.form || []).slice(0, 5).map(function (f) { return f.r; }).join(""); };
    var model = ctx.kernel ? ctx.kernel.modelProb(a, b, S, ctx.rankings || {}, ctx.archive || {}) : null;
    var notes = [];
    var sty = [styleOf(sa), styleOf(sb)];
    if (sty[0] && sty[1] && sty[0] !== sty[1]) notes.push("Classic style clash: " + (sty[0] === "grappler" ? a : b) + " wants it on the mat, " + (sty[0] === "striker" ? a : b) + " wants it standing.");
    var tdEdge = (sa.td || 0) - (sb.tdd || 0) / 30 - ((sb.td || 0) - (sa.tdd || 0) / 30);
    if (Math.abs(tdEdge) >= 1.5) notes.push((tdEdge > 0 ? a : b) + " has the cleaner path to takedowns.");
    var reach = [parseInches(sa.rch), parseInches(sb.rch)];
    if (reach[0] && reach[1] && Math.abs(reach[0] - reach[1]) >= 3) notes.push((reach[0] > reach[1] ? a : b) + " has a " + Math.abs(reach[0] - reach[1]) + "\" reach advantage.");
    var fin = function (st) { var r = /^(\d+)-(\d+)/.exec(st.rec || ""); var w = r ? +r[1] : 0; return w ? Math.round(((st.ko || 0) + (st.sub || 0)) / w * 100) : null; };
    var fa = fin(sa), fb = fin(sb);
    if (fa !== null && fb !== null && Math.abs(fa - fb) >= 25) notes.push((fa > fb ? a : b) + " finishes far more often (" + Math.max(fa, fb) + "% of wins vs " + Math.min(fa, fb) + "%).");
    if (model && model.factors) model.factors.slice(0, 3).forEach(function (f) { if (f && f.label) notes.push("Model factor: " + f.label + "."); });
    return { a: a, b: b, rows: rows, formA: form(sa), formB: form(sb), model: model, notes: notes,
      history: { a: (ctx.fighterOdds && ctx.fighterOdds[a]) || [], b: (ctx.fighterOdds && ctx.fighterOdds[b]) || [] } };
  }
  // ---------------------------------------------------------- Dream match --
  // Any two fighters in the stats cache, played out round by round. The
  // winner is drawn against the app's own fight model (the same modelProb the
  // cards and the Matchup tab use), the way it ends from the winner's own
  // finish record, and the play-by-play from each fighter's style. Seeded, so
  // the same two names and seed always tell the same story on every screen;
  // "run it back" is a new seed. Make-believe on real numbers: nothing is
  // stored, nothing is scored, no model call.
  function dreamRng(key) {
    var h = 2166136261;
    for (var i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
    return function () {
      h = (h + 0x6D2B79F5) | 0;
      var t = Math.imul(h ^ (h >>> 15), 1 | h);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function surname(n) { var p = String(n || "").trim().split(/\s+/); return p[p.length - 1] || String(n || ""); }
  var DREAM_LINES = {
    striker: ["{w} snaps the jab and finds a home for it.", "{w} chops at the lead leg; {l} is feeling it.",
      "{w} lands a crisp one-two down the middle.", "{w} slips a punch and counters over the top.",
      "{w} cracks a body kick that echoes round the arena.", "{w} backs {l} to the fence with a long combination."],
    grappler: ["{w} changes levels and dumps {l} to the canvas.", "{w} takes the back and hunts for the neck.",
      "{w} grinds {l} against the cage and drags it down.", "{w} passes to mount and the crowd rises.",
      "{w} chains a single leg into a trip and lands on top.", "{w} rides out the round on top, landing short elbows."],
    any: ["{w} wins the exchanges in the pocket.", "{w} beats {l} to the punch again and again.",
      "{w} stuffs a takedown and makes {l} pay for it.", "{w} edges a scrappy, back-and-forth round."],
    reply: ["{l} answers with a hard right hand.", "{l} shoots for a takedown but can't keep it there.",
      "{l} lands a big leg kick of their own.", "{l} has a moment late, but the round is gone."]
  };
  var DREAM_FINISH = {
    "KO/TKO": ["{w} lands a left hook flush and {l} goes down. The referee waves it off!",
      "{w} buries a knee to the body, then pours it on until the referee steps in!",
      "{w} drops {l} with a counter right and finishes it on the ground!"],
    "Submission": ["{w} sinks in a rear-naked choke and {l} taps!",
      "{w} locks up an arm-triangle from side control. {l} taps!",
      "{w} catches a guillotine in the scramble and squeezes until the tap!"]
  };
  function dreamLine(t, w, l) { return t.replace(/\{w\}/g, surname(w)).replace(/\{l\}/g, surname(l)); }
  // How often the winner finishes. ko and sub count UFC wins only (scrape.py's
  // wiki_fight_history), so the denominator is UFC wins too: every "W" in res
  // (the full UFC history), else in form when it's short enough to be all of it.
  // With no UFC history at all, career wins stand in, and with no wins either,
  // an even-ish 0.45.
  function dreamFinishRate(s, fins) {
    var w = function (list, get) { return list.filter(function (x) { return /^W/.test(String(get(x) || "")); }).length; };
    var ufc = null;
    if (Array.isArray(s.res) && s.res.length) ufc = w(s.res, function (x) { return x; });
    else if (Array.isArray(s.form) && s.form.length && s.form.length < 5) ufc = w(s.form, function (x) { return x && x.r; });
    var wins = ufc !== null ? ufc : (/^(\d+)-/.exec(s.rec || "") || [0, 0])[1] * 1;
    return wins ? Math.min(0.85, Math.max(0.15, Math.min(fins, wins) / wins)) : 0.45;
  }
  function dreamMatch(a, b, ctx) {
    ctx = ctx || {};
    var S = ctx.stats || {}, sa = S[a], sb = S[b];
    if (!sa || !sb) return { a: a, b: b, missing: [!sa ? a : null, !sb ? b : null].filter(Boolean) };
    if (a === b) return { a: a, b: b, same: true };
    var rounds = ctx.rounds === 5 ? 5 : 3, seed = Math.max(0, Math.floor(Number(ctx.seed) || 0));
    var model = ctx.kernel ? ctx.kernel.modelProb(a, b, S, ctx.rankings || {}, ctx.archive || {}) : null;
    var p1 = model ? model.p1 : 0.5;
    var rnd = dreamRng(a + "|" + b + "|" + rounds + "|" + seed);
    var aWins = rnd() < p1, W = aWins ? a : b, Lz = aWins ? b : a, sw = aWins ? sa : sb, sl = aWins ? sb : sa;
    var fins = (sw.ko || 0) + (sw.sub || 0);
    var finRate = dreamFinishRate(sw, fins);
    var finish = rnd() < finRate;
    var method, endRound, time = null, cards = null;
    if (finish) {
      var koShare = fins ? (sw.ko || 0) / fins : (styleOf(sw) === "grappler" ? 0.3 : 0.7);
      method = rnd() < koShare ? "KO/TKO" : "Submission";
      var wts = [0.4, 0.3, 0.2, 0.06, 0.04].slice(0, rounds), tot = wts.reduce(function (x, y) { return x + y; }, 0), r = rnd() * tot;
      endRound = 1;
      for (var i = 0; i < wts.length; i++) { if (r < wts[i]) { endRound = i + 1; break; } r -= wts[i]; endRound = i + 2; }
      endRound = Math.min(endRound, rounds);
      var secs = 10 + Math.floor(rnd() * 290);
      time = Math.floor(secs / 60) + ":" + ("0" + (secs % 60)).slice(-2);
    } else {
      endRound = rounds;
      var clear = Math.abs(p1 - 0.5) >= 0.15;
      method = clear || rnd() < 0.7 ? "Decision (Unanimous)" : "Decision (Split)";
    }
    // Who takes each round. A finish round always goes to the winner; on the
    // cards the winner must take a majority, so rounds are flipped until they do.
    var q = 0.55 + Math.min(0.3, Math.abs((aWins ? p1 : 1 - p1) - 0.5)), takes = [];
    for (var n = 1; n <= endRound; n++) takes.push(n === endRound && finish ? true : rnd() < q);
    if (!finish) {
      var need = Math.floor(rounds / 2) + 1;
      for (var k = 0; k < takes.length && takes.filter(Boolean).length < need; k++) if (!takes[k]) takes[k] = true;
      if (method === "Decision (Split)" && takes.filter(Boolean).length === rounds && rounds > 1) takes[0] = false;
      var won = takes.filter(Boolean).length, lost = rounds - won, hi = 10 * rounds - lost, lo = 10 * rounds - won;
      var card = hi + "-" + lo;
      cards = method === "Decision (Split)" ? [card, card, lo + "-" + hi] : [card, card, card];
    }
    var log = [];
    takes.forEach(function (wonIt, idx) {
      var who = wonIt ? W : Lz, other = wonIt ? Lz : W, st = wonIt ? sw : sl;
      var pool = DREAM_LINES[styleOf(st) || "any"].concat(DREAM_LINES.any);
      var lines = [], used = {};
      for (var j = 0; j < 2; j++) { var t = pool[Math.floor(rnd() * pool.length)]; if (used[t]) continue; used[t] = 1; lines.push(dreamLine(t, who, other)); }
      lines.push(dreamLine(DREAM_LINES.reply[Math.floor(rnd() * DREAM_LINES.reply.length)], who, other));
      var last = idx === takes.length - 1 && finish;
      if (last) lines = lines.slice(0, 1).concat(dreamLine(DREAM_FINISH[method][Math.floor(rnd() * DREAM_FINISH[method].length)], W, Lz));
      log.push({ round: idx + 1, winner: who, lines: lines, end: last });
    });
    var headline = W + " def. " + Lz + " by " + method + (finish ? ", round " + endRound + " (" + time + ")" : " (" + cards.join(", ") + ")");
    return { a: a, b: b, p1: p1, model: model, rounds: rounds, seed: seed, winner: W, loser: Lz, method: method,
      round: endRound, time: time, cards: cards, log: log, headline: headline };
  }
  // How the app's model would have done on every archived result it can rate.
  // Walk-forward on results: each card is rated from an archive that stops
  // the day before it (the model replays results into its ratings, so handing
  // it the whole archive would let it read the answer). Fighter stats are
  // only usable when they were fetched before the bout (see below), so the
  // sample is small today and grows as cards pass after a stats refresh.
  function backtest(ctx) {
    var S = ctx.stats || {}, k = ctx.kernel, rows = [];
    if (!k) return null;
    var dates = Object.keys(ctx.archive || {}).sort(), leaked = 0;
    dates.forEach(function (date, di) {
      var prior = {};
      dates.slice(0, di).forEach(function (d) { prior[d] = ctx.archive[d]; });
      (ctx.archive[date].fights || []).forEach(function (f) {
        if (!f.winner || !S[f.f1] || !S[f.f2]) return;
        // Only bouts both fighters' stats were fetched BEFORE — otherwise the
        // record and form the model reads already contain this result, and the
        // hit rate is the model reading the answer back (it scored 87% that way).
        var t = Date.parse(date + "T00:00:00Z");
        if (!(Date.parse(S[f.f1].fetched_at) < t && Date.parse(S[f.f2].fetched_at) < t)) { leaked++; return; }
        // No rankings: today's rankings can already reflect this very result.
        var m = k.modelProb(f.f1, f.f2, S, {}, prior, new Date(t));
        if (!m || m.p1 === 0.5) return;
        var fav = m.p1 > 0.5 ? f.f1 : f.f2;
        var h = ctx.odds && ctx.odds.lookup(date, f.f1, f.f2), line = h && (h.close || h.current);
        var mk = probOf(line, 0);
        rows.push({ date: date, hit: PE.simpleEq(fav, f.winner), conf: Math.max(m.p1, m.p2),
          mktHit: mk === null || mk === 0.5 ? null : PE.simpleEq(mk > 0.5 ? f.f1 : f.f2, f.winner) });
      });
    });
    var hits = rows.filter(function (r) { return r.hit; }).length;
    var withMkt = rows.filter(function (r) { return r.mktHit !== null; });
    var brier = rows.length ? rows.reduce(function (s, r) { var p = r.conf; return s + Math.pow((r.hit ? 1 : 0) - p, 2); }, 0) / rows.length : null;
    return { n: rows.length, excluded: leaked, pct: pct(hits, rows.length), brier: brier === null ? null : Math.round(brier * 1000) / 1000,
      vsMarket: { n: withMkt.length, model: pct(withMkt.filter(function (r) { return r.hit; }).length, withMkt.length),
                  market: pct(withMkt.filter(function (r) { return r.mktHit; }).length, withMkt.length) } };
  }

  // ------------------------------------------------------------- Watch Party --
  // Replays one card's results in the order they land (prelims first, main
  // event last) and emits what a friend group would want on a second screen.
  function activityTicker(ev, group) {
    if (!ev) return [];
    var players = {}, feed = [];
    group.forEach(function (g) {
      if (g.event !== ev) return;
      var pl = players[g.player] = players[g.player] || { player: g.player, nickname: g.nickname, pts: 0 };
      if (g.nickname) pl.nickname = g.nickname;
    });
    var ids = Object.keys(players);
    if (!ids.length) return [];
    function order() {
      return ids.slice().sort(function (a, b) { return players[b].pts - players[a].pts || (players[a].nickname < players[b].nickname ? -1 : 1); });
    }
    var leader = null, before = order();
    ev.bouts.slice().reverse().forEach(function (b) {
      if (!b.result || !b.result.winner) return;
      var onBout = group.filter(function (g) { return g.bout === b; });
      var t = [0, 0]; onBout.forEach(function (g) { if (g.side !== null) t[g.side]++; });
      var win = PE.simpleEq(b.competitors[0].name, b.result.winner) ? 0 : 1;
      feed.push({ icon: "🥊", bout: b, text: b.result.winner + " def. " + b.competitors[1 - win].name + (b.result.method ? " — " + b.result.method : "") +
        (t[0] + t[1] ? " · " + t[win] + "/" + (t[0] + t[1]) + " called it" : "") });
      var upset = [], odds = b.competitors[win].odds;
      onBout.forEach(function (g) {
        players[g.player].pts += g.points || 0;
        if (g.locked) feed.push({ icon: g.correct ? "🎯" : "💥", bout: b, text: g.nickname + "'s lock " + (g.correct ? "hit" : "missed") + "." });
        if (g.correct && typeof odds === "number" && odds >= 150) upset.push(g.nickname);
      });
      if (upset.length) feed.push({ icon: "🐶", bout: b, text: listNames(upset) + " called the +" + odds + " upset." });
      if (t[0] + t[1] >= 3 && t[win] === 1) {
        var lone = onBout.filter(function (g) { return g.correct; })[0];
        if (lone) feed.push({ icon: "🧠", bout: b, text: lone.nickname + " was the only one who had it." });
      }
      var after = order();
      var top = after[0];
      if (players[top].pts > 0 && top !== leader && (after.length < 2 || players[top].pts > players[after[1]].pts)) {
        feed.push({ icon: "🏆", bout: b, text: players[top].nickname + (leader ? " has taken the lead." : " leads the card.") });
        leader = top;
      }
      after.forEach(function (id, i) {
        var was = before.indexOf(id);
        if (i === after.length - 1 && was < i && after.length >= 3) feed.push({ icon: "💀", bout: b, text: players[id].nickname + " dropped to last." });
      });
      before = after;
    });
    // Newest bout first, but each bout's own lines stay in reading order
    // (the result, then what it did to people).
    var groups = [];
    feed.forEach(function (x) { var g = groups[groups.length - 1]; if (!g || g.bout !== x.bout) groups.push(g = { bout: x.bout, items: [] }); g.items.push(x); });
    return groups.reverse().reduce(function (out, g) { return out.concat(g.items); }, []);
  }

  function listNames(n) { return n.length < 3 ? n.join(" and ") : n.slice(0, -1).join(", ") + " and " + n[n.length - 1]; }

  root.FightLab = {
    MIN_SAMPLE: MIN_SAMPLE, oddsIndex: oddsIndex, pickCLV: pickCLV, lineAt: lineAt, probOf: probOf,
    styleOf: styleOf, streakBefore: streakBefore, fmtOdds: fmtOdds, fightIQ: fightIQ, archetype: archetype, ARCHETYPES: ARCHETYPES,
    fightCard: fightCard, CARD_QUIPS: CARD_QUIPS, fightXP: fightXP, levelFor: levelFor, xpForLevel: xpForLevel, XP: XP, BADGES: BADGES,
    marketMovers: marketMovers, versusMarket: versusMarket, crowdVsMarket: crowdVsMarket,
    fightWeekBrief: fightWeekBrief, matchup: matchup, backtest: backtest, activityTicker: activityTicker,
    dreamMatch: dreamMatch,
    dreamFinishRate: dreamFinishRate
  };
})(typeof globalThis !== "undefined" ? globalThis : this);
