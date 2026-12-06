#!/usr/bin/env python3
"""
Official card times, read from ESPN's per-bout start times.

Every wrong clock this app has shipped came from the same place. scrape.py does
not read a card's start time anywhere; it guesses one from a table (a numbered
event is 21:00 ET, a Fight Night 20:00, Abu Dhabi 14:00 ...), takes ESPN's
event `date` for international cards (which means the main card on some events
and the first prelim on others), and patches each miss with a hand-written
_TIME_OVERRIDES entry. UFC 332 went to CBS at 20:00 ET, the table said 21:00,
and every segment would have stayed pickable for an hour of its own fights.

This used to read each card's UFC.com event page. UFC.com's terms forbid
automated reads (Andy, 2026-12-05: "We should avoid scraping ufc if it's not
allowed"), so it now reads ESPN's scoreboard instead, which scrape.py already
uses for headshots and as a results backup. ESPN gives every bout its own
start time; the bouts of one segment share it (UFC 335, read 2026-12-06: three
at 17:00 ET, two at 19:00, five at 21:00, the same three clocks and split
UFC.com published). The latest group is the main card, the one before it the
prelims, the one before that the early prelims.

ESPN's per-bout times are less careful than UFC.com's page was: a card weeks
out can carry a placeholder bout at its own time, and the Adesanya vs. Kopylov
prelims read 14:50 UTC against UFC.com's 15:00. So a reading is only kept when
it looks like a card: three segments at most, at least three named bouts in
the main card, the main card within a day of the card's date. Anything else
is no reading, and scrape.py falls back to its guesses exactly as it does when
this has never run.

This file writes official-times.json. scrape.py takes each card's clocks and
segment split from it when the reading is fresh (apply_official_times), and
falls back to its guesses when it isn't; health.py compares the result with
the reading and files any disagreement as a WARN on the data-health issue
("time-mismatch", "segment-mismatch", "time-unconfirmed", "time-stale").

REMOVE BEFORE ANY APP STORE LAUNCH. ESPN's feed is public but undocumented and
unlicensed (docs/MODERNIZATION.md, App Store checklist). It is fine for the
friends-only web app; a paid or store build must drop it. TIMES_ESPN=0 turns
this off without a code change: readings then age out (OFFICIAL_MAX_AGE_H) and
the guesses stand.

Same rules as intel.py: free (no key, no quota), cadence-gated, never fatal,
and a failed fetch keeps the last good reading instead of erasing it.

Run: python official_times.py                 (respects the cadence gate)
     OFFICIAL_TIMES_FORCE=1 python official_times.py
"""

import json
import os
import re
import sys
import unicodedata
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

import health

ROOT = Path(__file__).resolve().parent
DATA_JS = ROOT / "data.js"
OUT_JSON = ROOT / "official-times.json"

ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard"
SOURCE = "ESPN"
ET = ZoneInfo("America/New_York")
TIMES_ESPN = os.environ.get("TIMES_ESPN", "1") != "0"

# Cards further out than this rarely have a final schedule, and reading them
# only churns the file.
WINDOW_DAYS = int(os.environ.get("OFFICIAL_TIMES_WINDOW_DAYS", "21"))
# How often each card is re-read. Tight near the card, because a late network
# move (CBS taking a main card) lands in fight week.
INTERVAL_H = ((2, 1), (7, 3), (WINDOW_DAYS, 12))   # (within days, every hours)
HTTP_TIMEOUT = 20
UA = {
    "User-Agent": (
        "UFC-Dashboard/1.0 "
        "(https://github.com/AndyRBrett/ufc-dashboard; andyrbrett@gmail.com)"
    ),
    "Accept": "application/json",
}

SEGMENTS = ("early", "prelim", "main")
# A main card is five or six bouts; fewer named bouts at the last start time is
# a card ESPN hasn't filled in yet, not a short main card.
MIN_MAIN_BOUTS = 3
_PLACEHOLDER = {"tba", "tbd"}
_NO_EVENT = "ESPN lists no event for this card"


def fold(s):
    """Lowercase, accents stripped, punctuation to spaces, whitespace collapsed."""
    s = unicodedata.normalize("NFD", str(s or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn").lower()
    s = re.sub(r"[^a-z0-9 ]+", " ", s.replace("'", "").replace("\u2019", ""))
    return " ".join(s.split())


def _instant(iso):
    """A UTC datetime from ESPN's "2026-12-13T02:00Z", or None."""
    try:
        at = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return at.astimezone(timezone.utc) if at.tzinfo else None


def headliners(ev_name):
    """Folded surnames of the two headliners in 'UFC 332: Silva vs. Wang'."""
    tail = ev_name.split(":", 1)[-1]
    m = re.search(r"(.+?)\s+vs\.?\s+(.+)", tail, re.I)
    if not m:
        return ()
    out = []
    for side in m.groups():
        toks = fold(re.sub(r"\b(jr|sr|ii|iii)\b\.?", "", side, flags=re.I)).split()
        if toks:
            out.append(toks[-1])
    return tuple(out)


def _card_day(ev):
    try:
        return datetime.strptime(ev["date"], "%Y-%m-%d").date()
    except (KeyError, TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# Parsing (pure)
# ---------------------------------------------------------------------------

def _names(comp):
    """The two corner names of an ESPN competition, or None for a bout that
    isn't booked yet (a missing or "TBA" corner)."""
    out = []
    for c in (comp or {}).get("competitors") or []:
        a = (c or {}).get("athlete") or {}
        n = " ".join(str(a.get("displayName") or a.get("fullName") or "").split())
        if not n or set(fold(n).split()) & _PLACEHOLDER:
            return None
        out.append(n)
    return out if len(out) == 2 else None


def _is_card(event, ev):
    """Whether an ESPN event is this card: both headliners' surnames are named
    in it (event name or corners) and it starts within a day of the card's
    date (ET)."""
    want, day = headliners(ev["name"]), _card_day(ev)
    if not want or day is None:
        return False
    text = [event.get("name") or "", event.get("shortName") or ""]
    for comp in event.get("competitions") or []:
        text.extend(_names(comp) or [])
    words = set(fold(" ".join(text)).split())
    if not all(w in words for w in want):
        return False
    at = _instant(event.get("date"))
    return at is not None and abs((at.astimezone(ET).date() - day).days) <= 1


def parse_espn_card(payload, ev):
    """Segment start times (ET) and bouts for *ev* from an ESPN scoreboard.

    Returns {"segments": {seg: {"et": "HH:MM", "date": "YYYY-MM-DD",
    "utc": iso}}, "bouts": {seg: [[a, b], ...]}}, or {"error": why} when the
    payload has no event for this card or its times don't read as a card.
    """
    events = (payload or {}).get("events") or []
    event = next((e for e in events if _is_card(e, ev)), None)
    if not event:
        return {"error": _NO_EVENT}
    groups = {}
    for comp in event.get("competitions") or []:
        names, at = _names(comp), _instant(comp.get("date"))
        if names and at:
            groups.setdefault(at, []).append(names)
    times = sorted(groups)
    if not times:
        return {"error": "ESPN lists no booked bouts with a start time"}
    if len(times) > len(SEGMENTS):
        return {"error": "ESPN's bout times don't split into card segments "
                         "(%d start times)" % len(times)}
    if len(groups[times[-1]]) < MIN_MAIN_BOUTS:
        return {"error": "ESPN lists %d main-card bout(s), too few to trust"
                % len(groups[times[-1]])}
    main_et = times[-1].astimezone(ET)
    if abs((main_et.date() - _card_day(ev)).days) > 1:
        return {"error": "ESPN's main card is not within a day of the card"}
    segments, bouts = {}, {}
    for seg, at in zip(("main", "prelim", "early")[:len(times)], reversed(times), strict=True):
        et = at.astimezone(ET)
        segments[seg] = {"et": et.strftime("%H:%M"), "date": et.strftime("%Y-%m-%d"),
                         "utc": at.strftime("%Y-%m-%dT%H:%M:%SZ")}
        bouts[seg] = groups[at]
    return {"segments": segments, "bouts": bouts}


def scoreboard_days(ev):
    """ESPN scoreboard date keys worth trying for a card, most likely first:
    its own date, then the next day (a late ET card is the next day in UTC),
    then the day before."""
    day = _card_day(ev)
    if day is None:
        return []
    return [(day + timedelta(days=k)).strftime("%Y%m%d") for k in (0, 1, -1)]


# ---------------------------------------------------------------------------
# Network
# ---------------------------------------------------------------------------

def _get(url):
    """(status, parsed JSON or None). Status 0 on a transport or parse error;
    never raises."""
    try:
        r = requests.get(url, headers=UA, timeout=HTTP_TIMEOUT)
        if r.status_code != 200:
            return r.status_code, None
        return 200, r.json()
    except Exception as e:  # noqa: BLE001 — a dead source is reported, not fatal
        print("official_times: %s: %s" % (url, e), file=sys.stderr)
        return 0, None


def read_card(ev, get=_get, cache=None):
    """Find and parse *ev* on ESPN's scoreboard. Returns (reading, cache).

    reading is {"url", "status", "segments", "bouts"} on success, or
    {"status", "error", "tried"} when no day's scoreboard gave a reading.
    *cache* maps a scoreboard URL to its (status, payload), so cards a day
    apart fetch each scoreboard once per run.
    """
    cache = {} if cache is None else cache
    tried, last_status, why = [], None, _NO_EVENT
    for key in scoreboard_days(ev):
        url = "%s?dates=%s" % (ESPN_SCOREBOARD, key)
        tried.append(url)
        if url not in cache:
            cache[url] = get(url)
        status, payload = cache[url]
        last_status = status
        if status != 200 or not payload:
            continue
        parsed = parse_espn_card(payload, ev)
        if "error" not in parsed:
            return {"url": url, "status": 200, **parsed}, cache
        if parsed["error"] != _NO_EVENT:
            why = parsed["error"]
            break     # found the card; its times just don't read as one
    return {"status": last_status, "tried": tried, "error": why}, cache


# ---------------------------------------------------------------------------
# Cadence and the state file
# ---------------------------------------------------------------------------

def card_key(ev):
    return "%s|%s" % (ev["name"], ev["date"])


def days_out(ev, now):
    try:
        return (datetime.strptime(ev["date"], "%Y-%m-%d").date() - now.date()).days
    except ValueError:
        return None


def due(ev, prev, now, force=False):
    """Whether *ev* should be read this run."""
    d = days_out(ev, now)
    if d is None or d < -1 or d > WINDOW_DAYS:
        return False
    if force or not prev:
        return True
    try:
        last = datetime.fromisoformat(prev["checked_at"].replace("Z", "+00:00"))
    except (KeyError, ValueError, AttributeError):
        return True
    hours = next(h for within, h in INTERVAL_H if d <= within)
    return now - last >= timedelta(hours=hours)


def update(events, state, now, get=_get, force=False):
    """New state dict. A failed read keeps the last good segments and records
    the failure beside them; a card that left the window is dropped."""
    stamp = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    prev_cards = (state or {}).get("cards", {})
    cards, cache, read = {}, {}, 0
    for ev in events:
        key = card_key(ev)
        prev = prev_cards.get(key)
        d = days_out(ev, now)
        if d is None or d < -1 or d > WINDOW_DAYS:
            continue
        if not due(ev, prev, now, force):
            cards[key] = prev
            continue
        reading, cache = read_card(ev, get=get, cache=cache)
        read += 1
        entry = {"name": ev["name"], "date": ev["date"], "checked_at": stamp}
        if reading.get("segments"):
            entry.update(reading, confirmed_at=stamp)
        else:
            if prev and prev.get("segments"):
                keep = {k: prev[k] for k in ("url", "segments", "bouts", "confirmed_at")
                        if k in prev}
                entry.update(keep)
            entry.update(status=reading.get("status"), error=reading.get("error"),
                         tried=reading.get("tried", []))
        cards[key] = entry
    changed = read > 0 or set(cards) != set(prev_cards)
    return {"generated_at": stamp if changed else (state or {}).get("generated_at", stamp),
            "source": SOURCE, "cards": cards}, changed, read


def main(now=None):
    if not TIMES_ESPN:
        print("official_times: TIMES_ESPN=0, not reading ESPN; the guesses stand once readings age out")
        return 0
    if not DATA_JS.exists():
        print("official_times: no data.js — nothing to check")
        return 0
    events = health.parse_data(DATA_JS.read_text(encoding="utf-8"))
    if not events:
        print("official_times: EVENTS did not parse — leaving the file as it is")
        return 0
    state = {}
    if OUT_JSON.exists():
        try:
            state = json.loads(OUT_JSON.read_text(encoding="utf-8"))
        except ValueError:
            state = {}
    now = now or datetime.now(timezone.utc)
    new, changed, read = update(events, state, now,
                                force=bool(os.environ.get("OFFICIAL_TIMES_FORCE")))
    if changed:
        OUT_JSON.write_text(json.dumps(new, indent=1, ensure_ascii=False) + "\n",
                            encoding="utf-8")
    for key, c in new["cards"].items():
        if c.get("error") and c.get("checked_at") == new["generated_at"]:
            print("::warning::official_times: %s — %s (HTTP %s)"
                  % (key, c["error"], c.get("status")))
        elif c.get("checked_at") == new["generated_at"]:
            segs = ", ".join("%s %s" % (s, c["segments"][s]["et"])
                             for s in SEGMENTS if s in c.get("segments", {}))
            print("official_times: %s — %s ET (%s)" % (key, segs, c.get("url")))
    print("official_times: read %d card(s), %d tracked" % (read, len(new["cards"])))
    return 0


if __name__ == "__main__":
    sys.exit(main())
