#!/usr/bin/env python3
"""
Data-quality gate for data.js.

The scraper is built to degrade gracefully: every source has a fallback, so a
failed Wikipedia parse keeps the old card, a failed UFCStats lookup keeps the old
record, and an empty odds payload keeps the old lines. That keeps the site up,
but it also means a broken pull and a good pull produce the same exit code — the
commit lands either way and nobody finds out until someone opens the app and
sees a withdrawn fighter or a blank record on tonight's card.

This module is the missing half: it reads the built data.js and reports what is
actually wrong with it, weighted by how close the affected card is.

Two severities, and the split matters:

  BLOCK  Structural breakage — data.js unparseable, EVENTS empty, or the next
         card COLLAPSING (losing most of the bouts it already had). Publishing
         this is strictly worse than keeping what is already live, so the gate
         fails and the workflow stops before committing. A card that loses a bout
         or two is a withdrawal, not breakage — see believable_shrink.

  WARN   Data gaps — a blank record, a missing line, a TBD fighter. These are
         reported and alerted on but never block, because during a live card a
         blocked commit also blocks the results everyone is watching. A gap is
         worth waking someone up for; it is not worth freezing the card.

Usage:
    python health.py                 # report to stdout + health-report.json
    python health.py --gate          # same, but exit 1 on any BLOCK finding
    python health.py --baseline FILE # compare against a previous data.js
"""
import argparse
import json
import os
import re
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

DATA_PATH   = Path("data.js")
REPORT_PATH = Path("health-report.json")
# Pre-rendered markdown so CI never has to format findings inline — embedding a
# formatter in a workflow's shell block is how you break the YAML.
REPORT_MD_PATH = Path("health-report.md")

# A card this close is one users are actively picking — gaps on it are alertable.
IMMINENT_DAYS = 7
# Inside this window a TBD fighter or a missing card is no longer "not announced
# yet", it is broken.
CRITICAL_DAYS = 2
# Odds coverage is judged over a WIDER window than the other data gaps (#66).
#
# This used to reuse IMMINENT_DAYS, which left a silent 7-to-14-day blind spot:
# write_status.classify_event flags an unpriced announced card as "parse-failure"
# from 14 days out, but health.py stopped looking at 7 — so an event in that band
# was written into overseer-status.json's `errors` while health.py produced no
# finding at all. No WARN, no tracking issue, green run. That is exactly how
# 2026-08-22 Hernandez vs Rodrigues (9 days out, 8 announced bouts, zero odds)
# stayed invisible behind a 100% run success rate. Keep this in step with
# write_status.ODDS_EXPECTED_WITHIN_DAYS — the env var is shared on purpose.
ODDS_EXPECTED_WITHIN_DAYS = int(os.environ.get("ODDS_EXPECTED_WITHIN_DAYS", "14"))
# Odds older than this on an imminent card mean the odds pipeline has stalled.
ODDS_STALE_HOURS = 36
# Below this the Odds API quota is about to run out and lines will silently freeze.
ODDS_QUOTA_WARN = 50
# Fighters do compete into their late 40s, so age alone condemns nothing. What no
# real roster member can produce is a long career PLUS an empty UFC history: a
# 47-year-old veteran carries dozens of UFC opponents, a scraped namesake carries
# one. Both tells are required together (see profile_mismatch).
PROFILE_MAX_AGE  = 44
PROFILE_MAX_OPPS = 1

# How much of a card is allowed to disappear between two builds.
#
# A card losing bouts used to be treated as impossible — scrape.py's regression
# guard reverted to the fuller card and this module BLOCKed the publish — because
# the failure mode it was written for produces exactly that shape: once an event
# is over Wikipedia rewrites the page into a results table parse_upcoming_card
# can't read, the parse collapses to nothing, and the title-regex fallback
# synthesises a one-bout stub that would wipe a full card and its injected
# results.
#
# But a withdrawal produces the same shape at a much smaller scale, and
# withdrawals are routine: Ortega/Moicano came off UFC 331 four days out,
# Wikipedia dropped the bout, every run re-parsed the correct 12-bout card, and
# both layers put the stale 13th bout back — for the rest of fight week, on the
# card people were actively picking. "Fewer bouts than last time" cannot be the
# test, because it cannot tell a collapsed parse from a cancelled fight.
#
# These two bounds are that test. A drop inside BOTH of them is believable as
# real roster churn and is allowed through (WARN, so it still gets reported);
# anything bigger is a collapse and stays BLOCK. They are deliberately tight:
# the most bouts a UFC card has ever lost in a week is low single digits, while
# the failure they guard against drops a card to one bout or zero.
CARD_SHRINK_MAX_DROP  = 3     # at most this many bouts may vanish at once...
CARD_SHRINK_MIN_RATIO = 0.6   # ...and never more than this fraction of the card

EVENT_RE = re.compile(r'name:"([^"]+)",\s*\n\s*date:"(\d{4}-\d{2}-\d{2})"')
# The clock fields, read per-event segment. Optional by design: an event that
# predates them, or one written without a prelim slot, must still parse.
LOC_RE        = re.compile(r'\n\s*loc:"([^"]*)"')
# Venue is JSON-escaped on write, so markup that leaked into it (the reason this
# field is read at all) arrives with \" inside — match escapes, not just [^"].
VENUE_RE      = re.compile(r'\n\s*venue:"((?:[^"\\]|\\.)*)"')
# Wikitext that must never reach the event card's venue line.
VENUE_MARKUP_RE = re.compile(r'=|\||\{\{|\}\}|\[\[|\\"')
TIME_RE       = re.compile(r'\n\s*time:"([^"]*)"')
PRELIM_TIME_RE = re.compile(r'\n\s*prelimTime:"([^"]*)"')
EARLY_PRELIM_TIME_RE = re.compile(r'\n\s*earlyPrelimTime:"([^"]*)"')
# One serialised bout, as written by events_js.
FIGHT_RE = re.compile(
    r'\{lbl:"(?P<lbl>[^"]*)",wc:"(?P<wc>[^"]*)".*?'
    r'odds:(?P<odds>\{f1:-?\d+,f2:-?\d+\}|null),'
    r'winner:"(?P<winner>[^"]*)".*?'
    r'f1:\{n:"(?P<f1>[^"]*)",r:"(?P<f1r>[^"]*)".*?'
    r'f2:\{n:"(?P<f2>[^"]*)",r:"(?P<f2r>[^"]*)"'
)


def parse_data(text):
    """Slice data.js into [{name, date, fights:[...]}], scoped to the EVENTS block.

    Scoped deliberately: RESULTS_ARCHIVE holds the same shapes and would
    otherwise be counted as live cards.
    """
    i = text.find("var EVENTS=")
    if i == -1:
        return []
    block = text[i:]
    heads = list(EVENT_RE.finditer(block))
    events = []
    for n, m in enumerate(heads):
        end = heads[n + 1].start() if n + 1 < len(heads) else len(block)
        seg = block[m.start():end]
        fights = [
            {
                "lbl": g["lbl"], "wc": g["wc"],
                "odds": None if g["odds"] == "null" else g["odds"],
                "winner": g["winner"],
                "f1": g["f1"], "f1r": g["f1r"],
                "f2": g["f2"], "f2r": g["f2r"],
            }
            for g in (mm.groupdict() for mm in FIGHT_RE.finditer(seg))
        ]
        def field(rx, seg=seg):
            mm = rx.search(seg)
            return mm.group(1) if mm else ""

        events.append({
            "name": m.group(1), "date": m.group(2), "fights": fights,
            "venue": field(VENUE_RE),
            "loc": field(LOC_RE),
            "time": field(TIME_RE),
            "prelimTime": field(PRELIM_TIME_RE),
            "earlyPrelimTime": field(EARLY_PRELIM_TIME_RE),
        })
    return events


def _ts(value):
    """An ISO timestamp as an aware datetime, or None when unreadable."""
    try:
        t = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def parse_stats_cache(text):
    m = re.search(r"var FIGHTER_STATS=(\{.*?\});", text, re.DOTALL)
    if not m:
        return {}
    try:
        return json.loads(m.group(1))
    except json.JSONDecodeError:
        return {}


def with_split_stats(text, data_path):
    """data.js text, plus the FIGHTER_STATS that now live beside it
    (datafile.STATS_FILE, with stats-state.json's bookkeeping merged back:
    the stats-fetch-failed check reads fetch_failed), appended as one
    `var FIGHTER_STATS=…;` line, so parse_stats_cache reads exactly what the old
    single file gave it. A data.js that still carries its stats is returned
    unchanged; an unreadable stats file adds nothing (the stats checks then
    report the gap, as they would for a data.js that lost its stats)."""
    if not text or "var FIGHTER_STATS=" in text:
        return text
    import datafile  # local: health.py is also imported by scrape.py
    try:
        doc = datafile.read_files(Path(data_path).parent)
    except (OSError, datafile.DataError):
        return text
    if "FIGHTER_STATS" not in doc:
        return text
    return text + "var FIGHTER_STATS=" + json.dumps(doc["FIGHTER_STATS"], ensure_ascii=False) + ";\n"


def parse_rankings(text):
    m = re.search(r"var RANKINGS=(\{.*?\});", text, re.DOTALL)
    if not m:
        return {}
    try:
        return json.loads(m.group(1))
    except json.JSONDecodeError:
        return {}


def profile_age(dob, today):
    """Age in years from a UFCStats DOB ("Oct 08, 1977"), or None if unreadable."""
    try:
        born = datetime.strptime(dob, "%b %d, %Y").date()
    except (TypeError, ValueError):
        return None
    return (today - born).days / 365.25


def profile_mismatch(name, st, rank, today):
    """Why this cached profile looks like a DIFFERENT fighter, or "".

    UFCStats files several fighters under the same name, and the scraper has to
    pick one. When it picks wrong nothing errors: the card shows a plausible
    record, the stats modal shows plausible numbers, and they belong to somebody
    else. Petr Yan sat on a live card as 11-13-0 born 1980, and Jean Silva as a
    48-year-old with one UFC bout — both ranked, both fighting that month.

    So test the profile against what we independently know about the fighter, and
    keep the tests to ones a real roster member cannot fail:

      * a career long enough to put them past PROFILE_MAX_AGE, yet with no UFC
        history to show for it. Neither half is damning alone — fighters do
        compete into their late 40s, and a debutant legitimately has no UFC
        opponents — but together they describe a namesake;
      * a fighter the UFC RANKS in their own division whose profile shows no UFC
        bouts at all. Ranking is the part a newcomer cannot fake; one bout is
        enough to be ranked, so only an empty history counts here.

    Empty profiles are left to stats-missing/stats-fetch-failed.
    """
    if not st or not (_has_fight_data(st) or st.get("rec")):
        return ""
    age  = profile_age(st.get("dob", ""), today)
    opps = len(st.get("opp") or [])
    if age is not None and age >= PROFILE_MAX_AGE and opps <= PROFILE_MAX_OPPS:
        return (f"profile is {age:.0f} years old (DOB {st.get('dob')}) with "
                f"{opps} UFC opponent(s) — a career that long leaves a UFC "
                f"record; this is probably a different {name}")
    if rank and opps == 0:
        return (f"ranked #{rank} but the profile lists no UFC opponents — a "
                f"ranked fighter has fought in the UFC, so this is probably a "
                f"different {name}")
    return ""


def days_out(date_str, today):
    try:
        d = datetime.strptime(date_str, "%Y-%m-%d").date()
    except ValueError:
        return None
    return (d - today).days


def believable_shrink(prev_count, new_count):
    """True when a card going prev_count → new_count bouts reads as roster churn.

    Shared with scrape.py's regression guard so the two layers agree on what a
    withdrawal looks like. If they disagree the strict one wins by construction
    and the change simply never publishes, which is the bug this pair replaces.

    A card that lost EVERY bout is never believable however small it was: that is
    the collapsed parse, not a cancellation.
    """
    if not prev_count or new_count >= prev_count:
        return False          # nothing shrank — not this check's business
    if new_count <= 0:
        return False
    if prev_count - new_count > CARD_SHRINK_MAX_DROP:
        return False
    return new_count >= CARD_SHRINK_MIN_RATIO * prev_count


_REGION_FN = "unset"


def _region_of(loc):
    """Slot family for *loc* via scrape.classify_region: "us", a region label,
    or "" when the venue is anchored to nothing.

    Returns None — which every caller treats as "no opinion" — when scrape.py
    cannot be imported. health.py is otherwise dependency-free and is run
    standalone in places scrape's third-party deps aren't installed; a missing
    import must degrade this one check, not crash the whole gate.
    """
    global _REGION_FN
    if _REGION_FN == "unset":
        try:
            from scrape import classify_region
            _REGION_FN = classify_region
        except Exception:
            _REGION_FN = None
    if _REGION_FN is None:
        return None
    try:
        return _REGION_FN(loc)
    except Exception:
        return None


def _has_fight_data(st):
    """Mirror of the app's noFightData(): a debutant's zeros are not measurements."""
    if not st:
        return False
    if st.get("form"):
        return True
    return any(float(st.get(k) or 0) for k in ("slpm", "acc", "td", "tdd"))


# --- official card times (official_times.py) --------------------------------
#
# scrape.py guesses each card's clock from a slot table; official_times.py reads
# ESPN's per-bout start times (it read UFC.com's event pages until 2026-12-06,
# when UFC.com's no-scraping terms ruled that out). It only reports here, and
# only as WARN: a wrong clock is a data gap the tracking issue should shout
# about, never a reason to hold back live results.

# Who the reading comes from, as the findings name it.
OFFICIAL_SOURCE = "ESPN"
# data.js clock field for each segment of the reading.
_SEG_FIELD = (("main", "time", "main card"), ("prelim", "prelimTime", "prelims"),
              ("early", "earlyPrelimTime", "early prelims"))
# A card this close with no reading is worth a warning.
OFFICIAL_CONFIRM_DAYS = IMMINENT_DAYS
# A reading older than this, for a card within CRITICAL_DAYS, may have missed a
# late move.
OFFICIAL_STALE_HOURS = 24
# No fighter's stats refreshed in this long, with a card coming up, means the
# stats source has stopped answering. UFCStats' block went unseen for a week
# (2026-11-27 to 12-05) because the record fallback kept every record filled,
# so the per-fighter gap checks never fired.
STATS_SOURCE_STALE_HOURS = 48
STATS_SOURCE_FAILURES = 2      # failed reads of known articles before it's the source


def _seg_of(lbl):
    return {"Early Prelim": "early", "Prelim": "prelim"}.get(lbl, "main")


def _fold(s):
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn").lower()
    return " ".join(re.sub(r"[^a-z0-9 ]+", " ", s.replace("'", "")).split())


_NAME_SUFFIXES = {"jr", "sr", "ii", "iii", "iv"}


def _name_tokens(n):
    """A fighter's name as a set of words, suffixes dropped: word order and
    "Jr." differ between sources ("Wang Cong" / "Cong Wang")."""
    return frozenset(t for t in _fold(n).split() if t not in _NAME_SUFFIXES)


def _bout_keys(a, b):
    """Full-name and surname keys for a bout, either corner order. The full
    key compares each fighter's set of name words, so reordered names and a
    dropped suffix still match; the surname key is the last such word."""
    ta, tb = _name_tokens(a), _name_tokens(b)

    def last(n):
        toks = [t for t in _fold(n).split() if t not in _NAME_SUFFIXES]
        return toks[-1] if toks else ""
    return frozenset((ta, tb)), frozenset((last(a), last(b)))


def bout_segments(reading):
    """{bout key: segment} from an official-times.json card reading. Shared
    with scrape.py, so the check and the fix match bouts the same way."""
    out, surnames = {}, {}
    for seg, pairs in ((reading or {}).get("bouts") or {}).items():
        for pair in pairs or []:
            if len(pair) == 2:
                full, sur = _bout_keys(*pair)
                out[full] = seg
                surnames.setdefault(sur, []).append(seg)
    # A surname pair is a fallback for respellings ("Wang Cong" / "Cong Wang",
    # "Dos Anjos"). It only counts when it is two different surnames naming
    # one bout: two Silvas on a card, or one fighter's surname twice, would
    # otherwise move a bout into the wrong segment.
    for sur, segs in surnames.items():
        if len(sur) == 2 and len(segs) == 1 and sur not in out:
            out[sur] = segs[0]
    return out


def segment_of(segments, a, b):
    """The reading's segment for the bout a vs. b, or None: full names first,
    then surnames ("Wang Cong" / "Cong Wang" match either way round)."""
    full, sur = _bout_keys(a, b)
    return segments.get(full) or segments.get(sur)


def _minutes(hhmm):
    try:
        h, m = (int(x) for x in hhmm.split(":")[:2])
        return h * 60 + m
    except (ValueError, AttributeError):
        return None


def _instant_diff(our_date, our_hhmm, their_date, their_hhmm):
    """Minutes our clock sits after theirs, both read as ET wall time on their
    own dates, or None if either won't parse."""
    a, b = _minutes(our_hhmm), _minutes(their_hhmm)
    if a is None or b is None:
        return None
    try:
        days = (datetime.strptime(our_date, "%Y-%m-%d")
                - datetime.strptime(their_date, "%Y-%m-%d")).days
    except ValueError:
        return None
    return days * 1440 + a - b


def official_findings(upcoming, official, now):
    """WARN findings comparing data.js's clocks and segment split with the
    ESPN reading in official-times.json (official_times.py)."""
    out = []
    cards = (official or {}).get("cards", {}) or {}
    today = now.date()
    for ev in upcoming:
        d = days_out(ev["date"], today)
        if d is None:
            continue
        tag = {"event": ev["name"], "date": ev["date"], "days_out": d}
        rd = cards.get("%s|%s" % (ev["name"], ev["date"])) or {}
        segs = rd.get("segments") or {}
        if not segs:
            if d <= OFFICIAL_CONFIRM_DAYS:
                why = rd.get("error") or "not read yet"
                out.append({"check": "time-unconfirmed", **tag, "message":
                            f"{ev['name']} ({d}d out): start times not confirmed "
                            f"against {OFFICIAL_SOURCE} ({why})"})
            continue
        # The segments this card runs. A reading that lacks one of them has
        # checked nothing about that clock, which is not the same as agreeing.
        lbls = {f["lbl"] for f in ev["fights"]}
        expected = {"main"}
        if "Prelim" in lbls or ev.get("prelimTime") not in ("", "TBD", None):
            expected.add("prelim")
        if "Early Prelim" in lbls:
            expected.add("early")
        for seg, field, label in _SEG_FIELD:
            want = (segs.get(seg) or {}).get("et")
            if not want:
                if seg in expected:
                    out.append({"check": "time-unconfirmed", **tag, "segment": seg,
                                "message": f"{ev['name']} ({d}d out): {OFFICIAL_SOURCE} reading "
                                           f"has no {label} time, so it is unchecked"})
                continue
            have = ev.get(field) or ""
            if have in ("", "TBD"):
                if seg == "early" and "Early Prelim" not in lbls:
                    continue
                out.append({"check": "time-mismatch", **tag, "segment": seg,
                            "message": f"{ev['name']} ({d}d out): {label} has no "
                                       f"time here, {OFFICIAL_SOURCE} says {want} ET"})
                continue
            # The app pins every clock to the card's own date, so compare whole
            # instants: an identical HH:MM a day apart is a 24h lock error.
            diff = _instant_diff(ev["date"], have,
                                 (segs.get(seg) or {}).get("date") or ev["date"], want)
            if diff is None or diff == 0:
                continue
            when = (f"picks lock {diff} min AFTER the bell" if diff > 0
                    else f"picks lock {-diff} min early")
            theirs_day = (segs.get(seg) or {}).get("date") or ev["date"]
            ours, them = ((f" on {ev['date']}", f" on {theirs_day}")
                          if theirs_day != ev["date"] else ("", ""))
            out.append({"check": "time-mismatch", **tag, "segment": seg,
                        "message": f"{ev['name']} ({d}d out): {label} is {have} ET"
                                   f"{ours} here, {OFFICIAL_SOURCE} says {want} ET{them} "
                                   f"({when})"})
        # Which segment each bout sits in decides when it locks, and scrape.py
        # infers that from bout order. Compare it with the reading's own split.
        theirs = bout_segments(rd)
        if theirs:
            for f in ev["fights"]:
                seg = segment_of(theirs, f["f1"], f["f2"])
                if seg and seg != _seg_of(f["lbl"]):
                    out.append({"check": "segment-mismatch", **tag,
                                "message": f"{ev['name']} ({d}d out): {f['f1']} vs. "
                                           f"{f['f2']} is labelled {f['lbl']} here, "
                                           f"{OFFICIAL_SOURCE} lists it under "
                                           f"{dict((s, l) for s, _, l in _SEG_FIELD)[seg]}"})
        if d <= CRITICAL_DAYS and rd.get("confirmed_at"):
            try:
                age = (now - datetime.fromisoformat(
                    rd["confirmed_at"].replace("Z", "+00:00"))).total_seconds() / 3600
            except ValueError:
                age = 0
            if age > OFFICIAL_STALE_HOURS:
                out.append({"check": "time-stale", **tag, "message":
                            f"{ev['name']} ({d}d out): last confirmed against "
                            f"{OFFICIAL_SOURCE} {age:.0f}h ago"
                            + (f" ({rd['error']})" if rd.get("error") else "")})
    return out


def check(text, baseline_text=None, now=None, odds_state=None, official=None):
    """Run every check. Returns (findings, summary)."""
    now      = now or datetime.now(timezone.utc)
    today    = now.date()
    findings = []

    def add(sev, kind, msg, **extra):
        findings.append({"severity": sev, "check": kind, "message": msg, **extra})

    # --- structural -------------------------------------------------------
    if not text or len(text) < 20000:
        add("BLOCK", "data-size",
            f"data.js is {len(text)} bytes — far below the ~20KB floor a real build produces")
        return findings, _summarise(findings, 0)

    events = parse_data(text)
    if not events:
        add("BLOCK", "events-empty", "data.js parsed to zero events")
        return findings, _summarise(findings, 0)

    # `days_out(...) or -1` would be wrong here: a card happening TODAY is 0 days
    # out, 0 is falsy, and the gate would go blind on the one day it matters most.
    upcoming = []
    for e in events:
        d = days_out(e["date"], today)
        if d is not None and d >= 0:
            upcoming.append(e)
    if not upcoming:
        add("BLOCK", "no-upcoming", "data.js lists no future event")

    # Card regression against the currently-published data.js.
    base = {}
    if baseline_text:
        base = {(e["name"], e["date"]): e for e in parse_data(baseline_text)}
        for ev in upcoming:
            prev = base.get((ev["name"], ev["date"]))
            if prev and len(ev["fights"]) < len(prev["fights"]):
                before, after_ = len(prev["fights"]), len(ev["fights"])
                # A bounded drop is a withdrawal, and a withdrawn bout that stays
                # on the card is a fight people are picking that will not happen —
                # worse than the gap this WARN reports. Only a collapse blocks.
                if believable_shrink(before, after_):
                    add("WARN", "card-shrink",
                        f"{ev['name']} dropped from {before} bouts to {after_} — "
                        f"publishing it as a withdrawal; confirm the bout really "
                        f"came off the card",
                        event=ev["name"], date=ev["date"])
                else:
                    add("BLOCK", "card-regression",
                        f"{ev['name']} dropped from {before} bouts to "
                        f"{after_} — refusing to publish a shrunken card",
                        event=ev["name"], date=ev["date"])

    # --- venue text -------------------------------------------------------
    #
    # The Nov 7 card shipped with venue 'rowspan="2"' and its real venue shoved
    # into loc: the wikitable cell attribute was parsed as a cell. Users saw the
    # markup on the card, and the shifted loc also left the start time
    # unanchored. WARN — it is a display gap, not a reason to hold results.
    for ev in upcoming:
        bad = [f"{k} {ev[k]!r}" for k in ("venue", "loc")
               if VENUE_MARKUP_RE.search(ev.get(k) or "")]
        if bad:
            add("WARN", "venue-markup",
                f"{ev['name']}: wikitext leaked into the location line "
                f"({', '.join(bad)}) — users see it on the event card",
                event=ev["name"], date=ev["date"])

    # --- start times ------------------------------------------------------
    #
    # The clock had no gate at all until UFC 331 shipped four hours early and
    # Paris three hours early on the same weekend. Both were silent: every other
    # check was green because the bouts, odds and records were all fine. These
    # are WARN, never BLOCK — a wrong time is bad, but refusing to publish
    # during a card also blocks the live results everyone is watching.
    for ev in upcoming:
        d = days_out(ev["date"], today)
        label = f"{ev['name']} ({d}d out)"

        if not ev["time"] or ev["time"] == "TBD":
            if d is not None and d <= IMMINENT_DAYS:
                add("WARN", "start-time-missing",
                    f"{label}: no main-card start time — the card shows TBD to users",
                    event=ev["name"], date=ev["date"])
        elif _region_of(ev["loc"]) == "":
            # No slot anchors this venue, so nothing cross-checks whatever ESPN
            # returned. This is the UFC 331 hole: a host city missing from
            # _US_REGIONS is invisible until someone reads the clock by hand.
            add("WARN", "start-time-unanchored",
                f"{label}: venue {ev['loc']!r} matches no known region, so its "
                f"{ev['time']} ET start is unverified — add it to _US_REGIONS "
                f"or _INTL_REGION_SLOTS",
                event=ev["name"], date=ev["date"])

        # A start time that MOVED between runs is either a real reschedule or
        # the scraper changing its mind; both are worth a human look, and a
        # silent shift is exactly how the wrong clock reached users.
        if baseline_text:
            prev = base.get((ev["name"], ev["date"]))
            if prev and prev.get("time") and ev["time"] != prev["time"]:
                add("WARN", "start-time-changed",
                    f"{label}: main-card start moved {prev['time']} → {ev['time']} ET",
                    event=ev["name"], date=ev["date"])
            if prev and prev.get("prelimTime") and ev["prelimTime"] != prev["prelimTime"]:
                add("WARN", "start-time-changed",
                    f"{label}: prelim start moved {prev['prelimTime']} → "
                    f"{ev['prelimTime']} ET",
                    event=ev["name"], date=ev["date"])

    # --- odds coverage, over the wider odds-expected window (#66) ----------
    # Separate from the imminent-card loop below because odds are expected to
    # exist well before the other gaps become alertable. Books price a card
    # roughly two weeks out, so an announced card still carrying no lines inside
    # that window is a real gap — and it must be reported at 9 days out, not
    # first noticed at 7.
    for ev in upcoming:
        d = days_out(ev["date"], today)
        if d is None or d > ODDS_EXPECTED_WITHIN_DAYS or not ev["fights"]:
            continue
        tag = {"event": ev["name"], "date": ev["date"], "days_out": d}
        priced = sum(1 for f in ev["fights"] if f["odds"])
        if priced == 0:
            add("WARN", "odds-missing-all",
                f"{ev['name']} ({d}d out) has no odds on any of its "
                f"{len(ev['fights'])} bouts", **tag)
        elif priced < len(ev["fights"]):
            add("WARN", "odds-missing-some",
                f"{ev['name']} ({d}d out): {len(ev['fights']) - priced} of "
                f"{len(ev['fights'])} bouts have no odds", **tag)

    # --- data gaps on imminent cards --------------------------------------
    stats = parse_stats_cache(text)
    for ev in upcoming:
        d = days_out(ev["date"], today)
        if d is None or d > IMMINENT_DAYS:
            continue
        tag = {"event": ev["name"], "date": ev["date"], "days_out": d}
        if not ev["fights"]:
            add("BLOCK", "card-empty",
                f"{ev['name']} is {d}d out with zero bouts parsed", **tag)
            continue

        for f in ev["fights"]:
            for side in ("f1", "f2"):
                name, rec = f[side], f[side + "r"]
                if not name or name == "TBD":
                    sev = "BLOCK" if d <= CRITICAL_DAYS else "WARN"
                    add(sev, "fighter-tbd",
                        f"{ev['name']} ({d}d out): {f['lbl']} still has a TBD fighter",
                        **tag)
                    continue
                if not rec:
                    add("WARN", "record-blank",
                        f"{ev['name']} ({d}d out): {name} has no record", fighter=name, **tag)
                st = stats.get(name)
                if st is None:
                    add("WARN", "stats-missing",
                        f"{ev['name']} ({d}d out): {name} has no stats entry",
                        fighter=name, **tag)
                elif st.get("fetch_failed") and not st.get("rec"):
                    add("WARN", "stats-fetch-failed",
                        f"{ev['name']} ({d}d out): {name} stats lookup failed "
                        f"({st['fetch_failed'][:10]})", fighter=name, **tag)

    # --- the stats source itself has gone quiet ----------------------------
    # Judged from failed lookups, not from how old the stamps are: healthy
    # entries are only re-read every STATS_REFRESH_DAYS, so an old stamp alone
    # is normal (Codex on #369). Only fighters whose article we've read before
    # count, since a fighter with no article fails every time by design. The
    # source is failing when several of them failed within the window and
    # nothing has been read successfully since the first of those failures.
    imminent = [ev for ev in upcoming
                if (days_out(ev["date"], today) is not None
                    and days_out(ev["date"], today) <= IMMINENT_DAYS and ev["fights"])]
    if imminent and stats:
        card_names = {f[side] for ev in imminent for f in ev["fights"] for side in ("f1", "f2")}
        failures = []
        for name in card_names:
            st = stats.get(name)
            if not isinstance(st, dict) or "wikipedia.org/wiki/" not in (st.get("url") or ""):
                continue
            failed, ok = _ts(st.get("fetch_failed")), _ts(st.get("fetched_at"))
            if failed and (ok is None or failed > ok) and \
                    (now - failed).total_seconds() / 3600 <= STATS_SOURCE_STALE_HOURS:
                failures.append(failed)
        newest_ok = max((t for t in (_ts(st.get("fetched_at")) for st in stats.values()
                                     if isinstance(st, dict)) if t), default=None)
        if len(failures) >= STATS_SOURCE_FAILURES and (newest_ok is None or newest_ok < min(failures)):
            add("WARN", "stats-source-stale",
                f"{len(failures)} stats lookups for {imminent[0]['name']} fighters failed"
                f" and none has succeeded since: the stats source is failing",
                event=imminent[0]["name"], date=imminent[0]["date"])

    # --- cached profiles that belong to somebody else ----------------------
    # Not restricted to imminent cards, and not a gap check: a wrong profile is
    # wrong the day it is cached, it shows the user a confident false record, and
    # it feeds the fight model. Catching it early is the whole point.
    rankings = parse_rankings(text)
    seen_fighters = set()
    for ev in upcoming:
        d = days_out(ev["date"], today)
        for f in ev["fights"]:
            for side in ("f1", "f2"):
                name = f[side]
                if not name or name == "TBD" or name in seen_fighters:
                    continue
                seen_fighters.add(name)
                why = profile_mismatch(name, stats.get(name), rankings.get(name), today)
                if why:
                    add("WARN", "profile-mismatch",
                        f"{ev['name']} ({d}d out): {name} — {why}",
                        fighter=name, event=ev["name"], date=ev["date"], days_out=d)

    # --- odds pipeline health ---------------------------------------------
    if odds_state:
        last = odds_state.get("last_fetch_at")
        soonest = min((days_out(e["date"], today) for e in upcoming), default=None)
        if last and soonest is not None and soonest <= IMMINENT_DAYS:
            try:
                age_h = (now - datetime.fromisoformat(last)).total_seconds() / 3600
                if age_h > ODDS_STALE_HOURS:
                    add("WARN", "odds-stale",
                        f"last Odds API pull was {age_h:.0f}h ago with a card "
                        f"{soonest}d out")
            except ValueError:
                pass
        status = odds_state.get("last_status")
        rem = odds_state.get("requests_remaining")
        covering = _odds_backup_covering(odds_state)
        primary_down = ((status is not None and status != 200)
                        or (rem is not None and rem <= ODDS_QUOTA_WARN))
        if primary_down and covering:
            # The top-level fields are the primary key's. While another key in
            # the same pull answered with bouts and budget to spare, the lines are
            # NOT frozen, and saying so sent someone looking for a backup that
            # was already running (Prochazka vs. Stirling, 2026-11-21: primary
            # 401 at quota 0, backup 200 with 377 left and the card priced).
            name, left = covering
            left_txt = f", {left} requests left" if left is not None else ""
            add("WARN", "odds-primary-spent",
                f"primary Odds API key is down (HTTP {status}, remaining {rem}) — "
                f"backup {name} is pricing cards{left_txt}")
            status = rem = None
        if status is not None and status != 200:
            add("WARN", "odds-api-error",
                f"last Odds API call returned HTTP {status} — lines are frozen "
                f"at their previous values")
        if rem is not None and rem <= ODDS_QUOTA_WARN:
            # WARN, never BLOCK. An exhausted quota is an ops problem, not a
            # reason to withhold the build: the data being published is not made
            # worse by it — it still carries fresh results — and blocking mid-card
            # stops those results reaching anyone. This shipped as a BLOCK and
            # promptly froze the live card's results, which is precisely the
            # failure the severity split exists to prevent.
            tail = ("lines are frozen until the quota resets" if rem <= 0
                    else "lines will freeze silently when it hits zero")
            add("WARN", "odds-quota",
                f"Odds API quota down to {rem} requests — {tail}")

    # --- the clock against ESPN's per-bout times (official_times.py) -------
    if official is not None:
        for f in official_findings(upcoming, official, now):
            add("WARN", f.pop("check"), f.pop("message"), **f)

    return findings, _summarise(findings, len(events))


def _odds_backup_covering(odds_state):
    """(quota name, requests left) of another key that priced bouts in the latest
    pull with budget above ODDS_QUOTA_WARN, or None.

    "Latest pull" means its last_fetch_at equals the top-level one: a backup that
    answered last week says nothing about whether tonight's lines are moving.
    """
    last = odds_state.get("last_fetch_at")
    for name, p in (odds_state.get("providers") or {}).items():
        if not isinstance(p, dict) or not last:
            continue
        left = p.get("requests_remaining")
        if (p.get("last_fetch_at") == last and p.get("last_status") == 200
                and p.get("bouts") and (left is None or left > ODDS_QUOTA_WARN)):
            return name, left
    return None


def _summarise(findings, n_events):
    return {
        "events": n_events,
        "block": sum(1 for f in findings if f["severity"] == "BLOCK"),
        "warn": sum(1 for f in findings if f["severity"] == "WARN"),
    }


def render(findings, summary):
    """Human-readable report — also used as the GitHub Actions job summary."""
    if not findings:
        return f"✅ data health OK — {summary['events']} events, no findings.\n"
    lines = [
        f"### Data health: {summary['block']} blocking, {summary['warn']} warning "
        f"({summary['events']} events)\n"
    ]
    for sev in ("BLOCK", "WARN"):
        rows = [f for f in findings if f["severity"] == sev]
        if not rows:
            continue
        lines.append(f"\n**{sev}** ({len(rows)})\n")
        for f in rows:
            lines.append(f"- `{f['check']}` — {f['message']}")
    return "\n".join(lines) + "\n"


def render_issue(findings):
    """Body for the tracking issue — rewritten in place on every run."""
    run = os.environ.get("GITHUB_RUN_ID")
    repo = os.environ.get("GITHUB_REPOSITORY", "")
    server = os.environ.get("GITHUB_SERVER_URL", "https://github.com")
    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    out = ["Automated report from the `update` workflow — rewritten on every run.", ""]
    link = f" · [run log]({server}/{repo}/actions/runs/{run})" if run else ""
    out.append(f"Last run: {stamp}{link}")
    out.append("")
    if not findings:
        out.append("No findings.")
    for f in findings:
        out.append(f"- **{f['severity']}** `{f['check']}` — {f['message']}")
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--gate", action="store_true",
                    help="exit 1 when a BLOCK finding is present")
    ap.add_argument("--baseline", help="previous data.js to diff card sizes against")
    ap.add_argument("--data", default=str(DATA_PATH))
    args = ap.parse_args()

    text = Path(args.data).read_text(encoding="utf-8") if Path(args.data).exists() else ""
    text = with_split_stats(text, Path(args.data))
    baseline = None
    if args.baseline and Path(args.baseline).exists():
        baseline = Path(args.baseline).read_text(encoding="utf-8")

    odds_state = {}
    p = Path("odds-state.json")
    if p.exists():
        try:
            odds_state = json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            pass

    # Absent until official_times.py has run once: no file is "not checking
    # yet", not "every card unconfirmed".
    official = None
    p = Path("official-times.json")
    if p.exists():
        try:
            official = json.loads(p.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            official = None

    findings, summary = check(text, baseline, odds_state=odds_state,
                              official=official)
    report = render(findings, summary)
    print(report)

    REPORT_PATH.write_text(json.dumps({
        "generated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "summary": summary,
        "findings": findings,
    }, indent=2) + "\n", encoding="utf-8")
    REPORT_MD_PATH.write_text(render_issue(findings), encoding="utf-8")

    # Surface it in the Actions run without anyone opening logs.
    step_summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if step_summary:
        with open(step_summary, "a", encoding="utf-8") as fh:
            fh.write(report)

    if args.gate and summary["block"]:
        print(f"health: {summary['block']} blocking finding(s) — refusing to publish.",
              file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
