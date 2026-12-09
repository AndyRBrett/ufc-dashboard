#!/usr/bin/env python3
"""
UFC scraper — rebuilds data.js (fight cards, odds, stats, results) consumed by
the static index.html. App code and data are deliberately separate files so a
bad data write can never corrupt the app itself.

Data sources:
  Wikipedia  — event cards, fight results, fighter rankings
  Odds API   — live moneylines
  Wikipedia  — fighter records, bios and UFC fight history (stats)
  Supabase   — pick data for push notifications
"""

import copy
import hashlib
import json
import os
import re
import sys
import time
import unicodedata
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

# The publish gate owns the "how much of a card may disappear at once" policy,
# and this module has to apply the same answer: a card the scraper shortens but
# the gate rejects is a change that can never land, which is the failure mode
# believable_shrink exists to end. health.py is stdlib-only, so importing it here
# costs nothing and keeps one definition instead of two that can drift.
import datafile
from datafile import events_js, fight_js  # noqa: F401  (re-exported: tests and tools build cards with them)
from health import believable_shrink, bout_segments, segment_of

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

ODDS_API_KEY = os.environ.get("ODDS_API_KEY", "")
ODDS_API_URL = "https://api.the-odds-api.com/v4/sports/mma_mixed_martial_arts/odds"
# Odds are pulled through an ordered chain of source adapters (see fetch_odds).
# The primary covers US books; the secondary covers a different set of books so
# that when the primary parses zero bouts for a freshly-announced card — the
# empty-payload failure behind #14/#18 — the chain still fills the lines and we
# gain cross-book coverage. Either region set can be overridden (or the secondary
# disabled with an empty string) via the environment.
ODDS_API_REGIONS_PRIMARY   = os.environ.get("ODDS_API_REGIONS_PRIMARY", "us")
ODDS_API_REGIONS_SECONDARY = os.environ.get("ODDS_API_REGIONS_SECONDARY", "us2,uk,eu,au")
# Both of the above spend the SAME monthly quota, so neither survives budget
# exhaustion (#94). ODDS_API_KEY_SECONDARY does: a second Odds API account's key
# is the same coverage on an independent monthly budget, so an exhausted primary
# falls through to it instead of leaving announced cards unpriced for days.
#
# An unmetered ESPN provider was tried here first and removed: the MMA scoreboard
# returns events and bouts but carries no odds block at all (a live run measured
# 16 events / 113 bouts / 0 with odds), so there was nothing to parse. Any future
# free source should be added the same way — as a provider in ODDS_PROVIDERS —
# and proven with one live run before it is trusted.
ODDS_API_KEY_SECONDARY = os.environ.get("ODDS_API_KEY_SECONDARY", "")
WIKI_API     = "https://en.wikipedia.org/w/api.php"
WIKI_HDR     = {
    "User-Agent": (
        "UFC-Dashboard/1.0 "
        "(https://github.com/AndyRBrett/ufc-dashboard; andyrbrett@gmail.com)"
    )
}
SUPABASE_URL  = os.environ.get("SUPABASE_URL", "https://gkccophrdqtqcowmblre.supabase.co")
# Supplied via the SUPABASE_ANON env var (set as a GitHub Actions secret). The anon
# key is public by design — it ships in index.html for the browser — but we read it
# from the environment rather than hardcoding a fallback so there's a single source
# of truth to rotate. Reads/writes are governed by Supabase Row-Level Security.
SUPABASE_ANON = os.environ.get("SUPABASE_ANON", "")

MONTH_MAP = {
    m.lower(): i + 1
    for i, m in enumerate([
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
    ])
}
# Add 3-letter abbreviations (Jan, Feb, … Dec) used by {{dts|YYYY|Mon|DD}}
MONTH_MAP.update({
    m[:3].lower(): i + 1
    for i, m in enumerate([
        "January", "February", "March", "April", "May", "June",
        "July", "August", "September", "October", "November", "December",
    ])
})

# ---------------------------------------------------------------------------
# Compiled regex patterns (hoisted to module scope so they compile once)
# ---------------------------------------------------------------------------

# Wikipedia rankings table: "! <rank>\n|...flagicon...\n|[[Fighter Name]]"
RANKINGS_RE = re.compile(
    r"^!\s*(\d{1,2})(?:\s*\([^)]*\))?\s*\n\|[^\n]*flagicon[^\n]*\n\|\s*\[\[(?:[^\]|]+\|)?([^\]]+)\]\]",
    re.MULTILINE,
)

# ---------------------------------------------------------------------------
# Text utilities
# ---------------------------------------------------------------------------

# Canonical ASCII form. NFKD splits an accent off its base letter ("é" → "e" +
# a combining mark) and everything still non-ASCII afterwards is dropped: that
# includes the combining marks AND the Latin letters NFKD does not decompose at
# all, because their diacritic is baked into the codepoint ("ł", "ø", "đ").
#
# The dropping is what makes "Syguła" come out as "Sygua". That spelling is
# load-bearing: it is what data.js ships and therefore what every stored pick is
# keyed on (`date|f1|f2`), so this is the canonical form the whole system agrees
# on — NOT something to "fix" to "Sygula" without migrating those keys.
#
# Keep this byte-identical to _fold() in index.html and in
# supabase/functions/check-results/index.ts. When the JS senders skipped the
# drop and kept the "ł", one bout produced two different `result:<fight_key>`
# dedup keys, so notif_log let both through and everyone who picked that fight
# was notified twice.
def _fold(s):
    return "".join(
        c for c in unicodedata.normalize("NFKD", s) if ord(c) < 128
    )


def asc(text):
    """Transliterate accented characters to ASCII (e.g. É→E, í→i)."""
    if not text:
        return ""
    return _fold(str(text)).strip()


def clean(name):
    """Strip accented characters and trailing parentheticals from a name."""
    s = re.sub(r"\s*\([^)]+\)\s*$", "", str(name or "")).strip()
    return _fold(s).strip()


def clean_wiki(text):
    """Remove wikitext markup and return plain ASCII text."""
    if not text:
        return ""
    text = re.sub(r"\[\[([^\]|]+\|)?([^\]]+)\]\]", r"\2", text)
    text = re.sub(r"\{\{[^}]+\}\}", "", text)
    # A template split across lines reaches us as an UNCLOSED "{{nowrap|Name"
    # (the closing braces sit on a later line, which the caller never passes in),
    # so the rule above cannot see it. Left alone, those braces travel all the way
    # into a fighter name in data.js and unbalance the brace scan that
    # inject_results uses to find a fight's extent — see #97. Drop the opener,
    # keep the argument after the last pipe, then clear any orphaned braces.
    text = re.sub(r"\{\{\s*(?:[^|{}]*\|)*", "", text)
    text = text.replace("}}", "").replace("{", "").replace("}", "")
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\[\d+\]", "", text)
    return asc(text).strip().strip(",").strip()


def last_name(name):
    parts = clean(name).strip().split()
    return parts[-1].lower() if parts else ""


def names_match(a, b):
    """Fuzzy fighter name matching by last name or substring."""
    a2 = re.sub(r"[^a-z]", "", a.lower())
    b2 = re.sub(r"[^a-z]", "", b.lower())
    return (
        last_name(a) == last_name(b)
        or (len(a2) > 3 and a2 in b2)
        or (len(b2) > 3 and b2 in a2)
    )


def norm_method(m):
    """Normalise a fight finish description to a canonical form."""
    ml = (m or "").lower()
    # Before the decision checks: "Draw (majority)" would read as a majority decision.
    if "draw" in ml:
        return "Draw"
    if "no contest" in ml or ml.strip() in ("nc", "overturned"):
        return "NC"
    if "ko" in ml or "tko" in ml:
        return "KO/TKO"
    if "submission" in ml or "sub" in ml:
        return "Submission"
    if "unanimous" in ml:
        return "Decision (Unanimous)"
    if "split" in ml:
        return "Decision (Split)"
    if "majority" in ml:
        return "Decision (Majority)"
    if "decision" in ml:
        return "Decision"
    if "dq" in ml:
        return "DQ"
    return asc(m).strip()


def norm_wc(raw):
    """Normalise a raw weight-class string to its canonical display name."""
    r = (raw or "").lower().strip()
    if "heavyweight" in r and "light" not in r:
        return "Heavyweight"
    if "light heavyweight" in r:
        return "Light Heavyweight"
    if "middleweight" in r:
        return "Middleweight"
    if "welterweight" in r:
        return "Welterweight"
    if "lightweight" in r:
        return "Lightweight"
    if "featherweight" in r and "women" not in r:
        return "Featherweight"
    if "bantamweight" in r and "women" not in r:
        return "Bantamweight"
    if "flyweight" in r and "women" not in r:
        return "Flyweight"
    if "women" in r and "featherweight" in r:
        return "Women's Featherweight"
    if "women" in r and "bantamweight" in r:
        return "Women's Bantamweight"
    if "women" in r and "flyweight" in r:
        return "Women's Flyweight"
    if "strawweight" in r:
        return "Women's Strawweight"
    if "super atomweight" in r:     # RIZIN's 49 kg class: not the 48 kg atomweight
        return "Women's Super Atomweight"
    if "atomweight" in r:
        return "Women's Atomweight"
    return r.title() if r else "TBD"


def fmt_update(dt):
    """Format a UTC datetime as the GENERATED_AT timestamp string."""
    h  = dt.hour % 12 or 12
    ap = "AM" if dt.hour < 12 else "PM"
    return f"{dt.day} {dt.strftime('%b')} {dt.year} {h}:{dt.minute:02d} {ap} UTC"


def parse_date_wiki(s):
    """Extract a YYYY-MM-DD date from a snippet of wikitext."""
    # Numeric month: {{dts|2026|8|15}}
    m = re.search(r"\{\{dts\|(\d{4})\|(\d{1,2})\|(\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    # Abbreviated month: {{dts|2026|Aug|15}}
    m = re.search(
        r"\{\{dts\|(\d{4})\|([A-Za-z]{3,9})\|(\d{1,2})",
        s,
    )
    if m:
        month_num = MONTH_MAP.get(m.group(2).lower(), 0)
        if month_num:
            return f"{int(m.group(1)):04d}-{month_num:02d}-{int(m.group(3)):02d}"
    m = re.search(r"\{\{[Ss]tart date(?:\s+and\s+age)?\|(\d{4})\|(\d{1,2})\|(\d{1,2})", s)
    if m:
        return f"{int(m.group(1)):04d}-{int(m.group(2)):02d}-{int(m.group(3)):02d}"
    m = re.search(
        r"(January|February|March|April|May|June|July|August"
        r"|September|October|November|December)\s+(\d{1,2}),?\s*(\d{4})",
        s,
        re.IGNORECASE,
    )
    if m:
        return (
            f"{int(m.group(3)):04d}"
            f"-{MONTH_MAP[m.group(1).lower()]:02d}"
            f"-{int(m.group(2)):02d}"
        )
    return ""

# ---------------------------------------------------------------------------
# data.js, as a document
#
# A run reads data.js once (datafile.loads), every step below edits the values
# that gives, and main() writes the file once from them (datafile.checked_dumps).
# Nothing in this module matches or edits data.js text: see datafile.py for why.
# `doc` everywhere below is that {var name: value} dict; doc["EVENTS"] holds
# cards in the shape step_build_events builds them (label / name / record /
# ranking), in file order.
# ---------------------------------------------------------------------------

def _doc_events(doc):
    evs = doc.get("EVENTS")
    return evs if isinstance(evs, list) else []


def _doc_fights(doc):
    """Every bout in the document, in file order."""
    for ev in _doc_events(doc):
        yield from ev.get("fights", [])

# ---------------------------------------------------------------------------
# Supabase
# ---------------------------------------------------------------------------

def get_with_retry(url, *, label="", retries=3, backoff=2, **kwargs):
    """requests.get with exponential-backoff retry on transient failures.

    A single transient blip — a connection reset, a timeout, a 429/5xx from
    Wikipedia or the Odds API — is the documented cause of the "successfully
    fetched but empty" runs behind #14: the request appears to complete, the page
    parses to zero bouts, and the empty payload gets written as if it were real.
    Retrying these reads (sleeping backoff * 2**attempt seconds between attempts)
    turns most of those one-off blips into a successful fetch instead of a silent
    empty.

    Retries on any request exception and on retryable HTTP statuses (429 and 5xx).
    Returns the final Response — which may still be non-2xx, so callers keep their
    own status checks — or None when every attempt raised.
    """
    last = None
    for attempt in range(retries):
        try:
            r = requests.get(url, **kwargs)
        except Exception as e:
            print(f"  request error [{label}] {attempt + 1}/{retries}: {e}", file=sys.stderr)
        else:
            if r.status_code != 429 and r.status_code < 500:
                return r
            last = r
            print(
                f"  retryable status [{label}] {r.status_code} "
                f"{attempt + 1}/{retries}",
                file=sys.stderr,
            )
        if attempt < retries - 1:
            time.sleep(backoff * (2 ** attempt))
    return last


def sb_get(path):
    """GET a Supabase REST API endpoint. Returns a list, or [] on error."""
    if not SUPABASE_ANON:
        print("Supabase GET skipped: SUPABASE_ANON not set", file=sys.stderr)
        return []
    headers = {
        "apikey": SUPABASE_ANON,
        "Authorization": f"Bearer {SUPABASE_ANON}",
    }
    try:
        r = requests.get(SUPABASE_URL + path, headers=headers, timeout=10)
        r.raise_for_status()
        return r.json()
    except Exception as e:
        print(f"Supabase GET error: {e}", file=sys.stderr)
        return []

# ---------------------------------------------------------------------------
# Wikipedia
# ---------------------------------------------------------------------------

# Slugs the API has said outright do not exist this run. A miss is definite, not
# a network failure, so callers may cache it (see _rematch_layer4).
_WIKI_MISSING = set()


def fetch_wikitext(slug, follow_redirects=False):
    """Fetch raw wikitext for a Wikipedia page, trying the API then a raw fallback.

    The API answers a page that does not exist with HTTP 200 and error code
    `missingtitle`. That is final: the raw URL for the same title only 404s, so
    falling through to it cost a second request and two 1-second sleeps for every
    fighter without a page, ~2.3s each, 51 of them (116s) in one 2026-10-04
    rebuild. Any other API failure still falls back to raw.

    follow_redirects (the rematch check's fighter lookups only): a name that is a
    redirect ("Jiri Prochazka" -> "Jiří Procházka") otherwise comes back as a
    "#REDIRECT" stub under 200 chars from both the API and raw (which never
    follows redirects), so the page was never read and, being indeterminate, was
    re-fetched every run: 13 fighters, ~30s of a 54s warm rebuild. With it the API
    returns the target page, and an answer the API parsed is final either way
    (a page still too short is recorded in _WIKI_MISSING as having nothing to
    read). Event, list, rankings and record fetches keep the old behaviour.
    """
    api_params = {"action": "parse", "page": slug, "prop": "wikitext", "format": "json"}
    if follow_redirects:
        api_params["redirects"] = "1"
    sources = [
        ("API", WIKI_API, api_params),
        ("raw", "https://en.wikipedia.org/w/index.php", {"title": slug, "action": "raw"}),
    ]
    for method, url, params in sources:
        try:
            r = get_with_retry(
                url, label=f"wiki {method}", headers=WIKI_HDR, params=params, timeout=15)
            if r is None:
                continue
            print(f"  Wiki {method} [{slug[:40]}]: {r.status_code}", file=sys.stderr)
            if r.status_code == 200 and method == "API":
                body = r.json()
                if (body.get("error") or {}).get("code") == "missingtitle":
                    print(f"  Wiki page missing [{slug[:40]}]", file=sys.stderr)
                    _WIKI_MISSING.add(slug)
                    return ""
            if r.status_code == 200:
                wt = (
                    body.get("parse", {}).get("wikitext", {}).get("*", "")
                    if method == "API"
                    else r.text
                )
                if wt and len(wt) > 200:
                    print(f"  Got {len(wt)} chars", file=sys.stderr)
                    return wt
                if follow_redirects and method == "API" and "parse" in body:
                    print(f"  Wiki page too short to use [{slug[:40]}]", file=sys.stderr)
                    _WIKI_MISSING.add(slug)
                    return ""
        except Exception as e:
            print(f"  Wiki error: {e}", file=sys.stderr)
        time.sleep(1)
    return ""


_event_slug_cache = {}


def _fold_title(s):
    """Case/diacritic/punctuation-insensitive key for comparing article titles."""
    return re.sub(r"[^a-z0-9]", "", asc(s).lower())


def _pick_search_title(ev_name, titles):
    """Return the search-result title that is the same event as ev_name."""
    want = _fold_title(ev_name)
    for t in titles:
        if _fold_title(t) == want:
            return t
    return ""


def search_event_slug(ev_name):
    """Resolve an event's true article slug via the Wikipedia search API.

    Event names stored in data.js are ASCII-folded (Medić → Medic), so a slug
    rebuilt from a stored name can point at a title that doesn't exist even as
    a redirect. Wikipedia's search is diacritic-insensitive, so it finds the
    real title; _pick_search_title then guards against grabbing a different
    event. Cached per run (empty string = search already failed).
    """
    if ev_name in _event_slug_cache:
        return _event_slug_cache[ev_name]
    slug = ""
    attempts = [
        ("opensearch",
         {"action": "opensearch", "search": ev_name, "limit": "5",
          "namespace": "0", "format": "json"},
         lambda j: j[1]),
        # Full-text search as a backstop — opensearch is prefix-based and can
        # miss when the stored name and article title diverge mid-string.
        ("srsearch",
         {"action": "query", "list": "search", "srsearch": ev_name,
          "srlimit": "5", "format": "json"},
         lambda j: [h["title"] for h in j.get("query", {}).get("search", [])]),
    ]
    for label, params, extract in attempts:
        try:
            r = get_with_retry(WIKI_API, label=f"wiki {label}",
                               headers=WIKI_HDR, params=params, timeout=15)
            if r is None or r.status_code != 200:
                continue
            title = _pick_search_title(ev_name, extract(r.json()))
            if title:
                slug = title.replace(" ", "_")
                print(f"  Wiki {label} resolved [{ev_name[:40]}] -> {slug}",
                      file=sys.stderr)
                break
        except Exception as e:
            print(f"  Wiki {label} error [{ev_name[:40]}]: {e}", file=sys.stderr)
        time.sleep(1)
    _event_slug_cache[ev_name] = slug
    return slug


def _event_slug_map(doc):
    """Map (event name, date) -> the Wikipedia slug stored with the event.

    Events written before slug persistence existed simply won't appear.
    """
    return {(ev["name"], ev["date"]): ev["slug"]
            for ev in _doc_events(doc) if ev.get("slug")}


def fetch_event_wikitext(ev_name, slug):
    """Fetch an event page's wikitext, falling back to a title search.

    The direct slug works while it comes from a wiki link (discovery keeps
    diacritics intact), but slugs rebuilt from ASCII-folded stored names miss
    articles with accented titles — exactly when an event drops off the
    Scheduled list on fight day and live results need injecting.
    """
    wt = fetch_wikitext(slug)
    if wt:
        return wt
    alt = search_event_slug(ev_name)
    if alt and alt != slug:
        return fetch_wikitext(alt)
    return ""


_US_REGIONS = re.compile(
    r"\b(United States|USA|"
    # States that host UFC cards
    r"Nevada|Texas|Florida|New York|New Jersey|Arizona|California|Washington|"
    r"Oklahoma|Pennsylvania|Georgia|Colorado|Illinois|Tennessee|Utah|Ohio|"
    r"North Carolina|Massachusetts|Michigan|Minnesota|Louisiana|Missouri|"
    r"Kansas|Virginia|Connecticut|"
    # Notable host cities not implied by a state name above
    r"Las Vegas|Houston|Newark|Inglewood|Sacramento|Oklahoma City|Philadelphia|"
    r"Atlanta|Denver|Chicago|Nashville|Salt Lake City|Charlotte|Anaheim|"
    r"Kansas City|Boston|Detroit|Minneapolis|New Orleans|St\.? Louis|"
    r"Glendale|Phoenix|Tucson|Austin|San Antonio|Miami|Tampa|Orlando|"
    r"Jacksonville|Brooklyn|Buffalo|Baltimore|Pittsburgh|Columbus|Cincinnati|"
    r"Cleveland|Milwaukee|Des Moines|Louisville|Memphis|Albuquerque|Portland|"
    r"Seattle|San Diego|San Jose|San Francisco|Oakland|Fresno|Long Beach|"
    r"Rosemont|Elmont|Uniondale|Sioux Falls|Omaha|Boise|Honolulu|"
    # Added after UFC 331 (Crypto.com Arena) shipped 4h early: "Los Angeles"
    # was absent, and because data.js stores a BARE city ("Los Angeles", not
    # "Los Angeles, California") the "California" alternative above never
    # matched. The card fell through to ESPN unclamped. Any host city missing
    # from this list is silently unanchored, so health.py now WARNs on a venue
    # that matches no region at all rather than waiting for someone to notice.
    r"Los Angeles|Dallas|Fort Worth|Arlington|Atlantic City|Uncasville|"
    r"Lincoln|Raleigh|Greenville|Norfolk|Rochester|Wichita|Tulsa|Spokane|"
    r"Stockton|Sunrise|Bakersfield|Fairfax|Broomfield|Cedar Park|"
    # The UFC's own Las Vegas studio, under both names. The venue parser's old
    # cell-attribute bug shifted "Meta Apex" into loc; anchoring the venue name
    # means that shape still reads as Las Vegas instead of unverified.
    r"Meta Apex|UFC Apex|"
    # Canada uses the same fixed-ET broadcast slots
    r"Canada|Vancouver|Toronto|Montreal|Edmonton|Calgary|Ottawa|Winnipeg|"
    r"Quebec City|Halifax|Saskatoon|Ontario)\b",
    re.IGNORECASE,
)

# Numbered pay-per-view events ("UFC 329: ...") run later than Fight Nights:
# US PPV main cards start at 9pm ET with prelims at 7pm ET, versus 8pm/5pm ET
# for a standard Fight Night.
_PPV_RE = re.compile(r"^UFC\s+\d+\b")


def _is_ppv(ev_name):
    return bool(_PPV_RE.match(ev_name or ""))


def _default_main_time(loc, ev_name=""):
    if not _US_REGIONS.search(loc or ""):
        return "TBD"
    return "21:00" if _is_ppv(ev_name) else "20:00"


def _default_prelim_time(loc, ev_name=""):
    if not _US_REGIONS.search(loc or ""):
        return "TBD"
    return "19:00" if _is_ppv(ev_name) else "17:00"


# A numbered PPV runs THREE segments (early prelims 5pm / prelims 7pm / main
# card 9pm ET); a Fight Night runs two. Only the PPV needs a third clock, and
# it sits a fixed two hours ahead of the prelim slot on every published card,
# so it is derived from whatever prelim time survived ESPN/override resolution
# rather than hardcoded — a card whose prelims move takes its early prelims
# along with it.
#
# This is a LOCK time, not decoration: index.html locks a bout when its own
# segment starts, so before this existed the three early-prelim bouts of every
# PPV stayed pickable until the 7pm prelim clock — i.e. while they were being
# fought, until their result landed. UFC 331 shipped that way.
_EARLY_PRELIM_LEAD_H = 2


def _early_prelim_time(ev_name, prelim_time):
    """Early-prelim ET start for *ev_name*, or "" when the card has no such segment."""
    if not _is_ppv(ev_name) or not prelim_time or prelim_time == "TBD":
        return ""
    m = re.match(r"^(\d{1,2}):(\d{2})$", prelim_time)
    if not m:
        return ""
    hour = int(m.group(1)) - _EARLY_PRELIM_LEAD_H
    if hour < 0:                      # would cross back over midnight — don't guess
        return ""
    return f"{hour:02d}:{m.group(2)}"


# STRUCTURAL time overrides only — for cards where the broadcast format is
# unusual (e.g. no prelims, atypical slot). DO NOT add entries here just to
# "correct" a time: if ESPN has the wrong time, fix the ESPN fetch or wait for
# ESPN to update. Hardcoded ET values here bypass ESPN entirely and are the
# #1 source of wrong times on the dashboard.
#
# Format: event name -> (main_time, prelim_time) in 24h ET.
# Always include the UTC equivalent in the comment so it can be verified.
# An empty prelim_time means no preliminary bouts.
_TIME_OVERRIDES = {
    # White House: single seven-fight main card at 8pm ET (00:00 UTC next day), no prelims.
    "UFC Freedom 250": ("20:00", ""),
    # International cards where ESPN's scoreboard 'date' is not the main-card start
    # (its meaning is inconsistent across these events), so pin the published
    # Paramount+ times. UTC/local equivalents given for verification.
    # Baku (UTC+4): main 12:00 ET = 16:00 UTC = 20:00 local; prelims 09:00 ET.
    "UFC Fight Night: Fiziev vs. Torres": ("12:00", "09:00"),
    # Abu Dhabi (UTC+4): main 15:00 ET = 19:00 UTC = 23:00 local; prelims 12:00 ET.
    "UFC Fight Night: Ankalaev vs. Rountree Jr.": ("15:00", "12:00"),
    # Shanghai (UTC+8): main 06:00 ET = 10:00 UTC = 18:00 local; prelims 03:00 ET
    # = 07:00 UTC = 15:00 local. Same failure as the two above: the scraped time
    # landed on 03:00 ET, which is the STREAM start (i.e. the prelims), and the
    # prelim slot was then derived three hours earlier still, so both were wrong
    # by three hours in the same direction. Published Paramount+ times confirmed
    # by four independent previews.
    "UFC Fight Night: Nurmagomedov vs. Song": ("06:00", "03:00"),
    # Paris (UTC+2, CEST): main 15:00 ET = 19:00 UTC = 21:00 local; prelims
    # 12:00 ET = 16:00 UTC = 18:00 local. Same ESPN failure as the three above
    # — the scoreboard 'date' was the PRELIM start (12:00 ET), which got stored
    # as the main-card time and pushed the prelim slot three hours earlier
    # still, so both were three hours early. Published Paramount+ times.
    "UFC Fight Night: Hooker vs. Parnasse": ("15:00", "12:00"),
    # Glendale, AZ (MST, UTC-7 year-round — no DST): main 17:00 ET = 21:00 UTC
    # = 14:00 local; prelims 14:00 ET = 18:00 UTC = 11:00 local. STRUCTURAL, not
    # a correction: Noche UFC 4 runs an afternoon broadcast slot rather than the
    # standard US Fight Night 20:00/17:00 ET, because it shares the day with the
    # Garcia vs. Benn boxing card. Nothing else can catch this — the location
    # default stamps 20:00/17:00 for any _US_REGIONS venue, resolve_event_times
    # treats that fixed slot as authoritative for US cards, and the odds feed's
    # earlier start is discarded with a stderr-only warning by
    # reconcile_times_with_odds precisely because the venue IS anchored. So an
    # anchored-but-wrong US time has no gate at all; only this pin fixes it.
    # Published Paramount+ times (prelims 2pm ET / main card 5pm ET).
    "UFC Fight Night: Silva vs. Delgado": ("17:00", "14:00"),
    # Salt Lake City (MDT, UTC-6): main 20:00 ET = 00:00 UTC Sun = 18:00 local;
    # prelims 18:00 ET = 22:00 UTC; early prelims (derived, -2h) 16:00 ET =
    # 20:00 UTC. STRUCTURAL: the main card airs on CBS, which puts this numbered
    # card an hour ahead of the 21:00/19:00 PPV slot. The slot default shipped
    # it with every segment locking an hour after its first bell. Published
    # times (Yahoo/MMA Mania/CBS previews: 4pm / 6pm / 8pm ET).
    "UFC 332: Silva vs. Wang": ("20:00", "18:00"),
    # Abu Dhabi (UTC+4): main 14:00 ET = 18:00 UTC = 22:00 local; prelims
    # 12:00 ET = 16:00 UTC; early prelims 10:00 ET. The mideast slot's 3h
    # Fight Night gap put prelims at 11:00, an hour early; a PPV runs a 2h gap.
    # Published Paramount+ times (10am / 12pm / 2pm ET).
    "UFC 333: Volkanovski vs. Evloev": ("14:00", "12:00"),
    # Doha (UTC+3): main 13:00 ET = 17:00 UTC = 20:00 local; prelims 10:00 ET =
    # 14:00 UTC. The venue is listed as Al Rayyan, which no regional slot
    # matches, so the card sat at TBD. Published Paramount+ times (10am / 1pm ET).
    "UFC Fight Night: Prochazka vs. Stirling": ("13:00", "10:00"),
}

# Cards with no preliminary bouts -- every fight is treated as a main-card fight
# regardless of its position on the card.
_NO_PRELIM_CARDS = {
    "UFC Freedom 250",
}

# How many bouts sit on the main card, for cards that don't use the usual five.
#
# parse_upcoming_card reads every {{MMAevent bout}} template in the article
# without recording which section heading it fell under, so the main/prelim
# split is inferred purely from bout order (_MAIN_CARD_DEFAULT below). A card
# that broadcasts six main-card bouts therefore has its sixth silently labelled
# "Prelim", which is not just a cosmetic label: index.html locks a bout when its
# OWN segment starts, so a main-card bout tagged "Prelim" locks at prelimTime
# (hours early) and gets swept into the prelim push notification.
#
# The real fix is to parse the section headings; until the parser carries that
# through, pin the exceptions here.
_MAIN_CARD_DEFAULT = 5
_MAIN_CARD_SIZE = {
    # Noche UFC 4: six-bout main card, opening with David Martinez vs. Dan Ige.
    "UFC Fight Night: Silva vs. Delgado": 6,
    # UFC Vegas 124: six-bout main card opening with Raposo vs. Degli (weigh-in
    # and live-results coverage, 2026-11-07); UFC.com's page didn't match, so
    # official_times couldn't correct the split.
    "UFC Fight Night: Cortes-Acosta vs. Walker": 6,
}


def _main_card_size(ev_name):
    """Number of bouts on *ev_name*'s main card, counting the main event."""
    return _MAIN_CARD_SIZE.get(ev_name, _MAIN_CARD_DEFAULT)


# How many bouts sit in the PPV prelim segment, between the main card and the
# early prelims. Same inference problem as _MAIN_CARD_SIZE above and the same
# stopgap: the parser doesn't carry section headings, so the boundary comes
# from bout order. Four is the standard PPV shape (5 main / 4 prelim / rest
# early) and matched UFC 331 exactly; pin the exceptions here until the parser
# learns to read the headings, at which point BOTH tables retire together.
_PRELIM_CARD_DEFAULT = 4
_PRELIM_CARD_SIZE = {}


def _prelim_card_size(ev_name):
    """Number of bouts in *ev_name*'s (non-early) prelim segment."""
    return _PRELIM_CARD_SIZE.get(ev_name, _PRELIM_CARD_DEFAULT)

# Regional fallback broadcast slots for international cards, used only when
# ESPN has no time for the event (so a card can never sit at "TBD" just
# because ESPN hasn't listed it yet). Values are 24h ET, picked so the local
# main-card start lands in the venue's typical UFC window: evening prime time
# for Europe / Middle East / Latin America, and the Sunday morning/noon local
# starts Asia-Pacific cards use so they air Saturday night in the US. These
# are estimates by design — ESPN (exact, DST-correct) always wins when it has
# the event, and true outliers still belong in _TIME_OVERRIDES.
_INTL_REGION_SLOTS = [
    # (label, location regex, (main_et, prelim_et))
    ("europe", re.compile(
        r"\b(England|London|Manchester|Scotland|Glasgow|Ireland|Dublin|"
        r"France|Paris|Germany|Berlin|Hamburg|Cologne|Spain|Madrid|Barcelona|"
        r"Italy|Rome|Milan|Poland|Warsaw|Gdansk|Krakow|Sweden|Stockholm|"
        r"Norway|Oslo|Denmark|Copenhagen|Netherlands|Amsterdam|Rotterdam|"
        r"Belgium|Brussels|Austria|Vienna|Czech|Prague|Serbia|Belgrade|"
        r"Croatia|Zagreb|Hungary|Budapest|Romania|Bucharest|Bulgaria|Sofia|"
        r"Greece|Athens|Portugal|Lisbon|Finland|Helsinki|Slovakia|Bratislava|"
        r"Tbilisi)\b", re.IGNORECASE),
     ("15:00", "12:00")),   # main 19:00 UTC (DST) → ~21:00 CEST
    ("mideast", re.compile(
        r"\b(Abu Dhabi|UAE|United Arab Emirates|Dubai|Qatar|Doha|"
        r"Saudi Arabia|Riyadh|Jeddah|Bahrain|Manama|Kuwait|Baku|Azerbaijan|"
        r"Istanbul|Turkey)\b", re.IGNORECASE),
     ("14:00", "11:00")),   # main 18:00 UTC → 22:00 GST
    ("asia", re.compile(
        r"\b(China|Shanghai|Beijing|Macau|Japan|Tokyo|Saitama|Osaka|"
        r"Singapore|South Korea|Seoul|India|Mumbai|Delhi|Thailand|Bangkok|"
        r"Philippines|Manila|Hong Kong|Indonesia|Jakarta|Malaysia|"
        r"Kuala Lumpur|Kazakhstan|Almaty|Astana|Uzbekistan|Tashkent)\b",
        re.IGNORECASE),
     ("06:00", "03:00")),   # main 10:00 UTC → 18:00 CST (Sunday-evening local)
    ("oceania", re.compile(
        r"\b(Australia|Perth|Sydney|Melbourne|Brisbane|Adelaide|"
        r"New Zealand|Auckland)\b", re.IGNORECASE),
     ("22:00", "19:00")),   # Sat 22:00 ET → Sun ~10:00 AWST / ~12:00 AEST
    ("latam", re.compile(
        r"\b(Mexico|Guadalajara|Monterrey|Brazil|Rio de Janeiro|Sao Paulo|"
        r"Curitiba|Fortaleza|Brasilia|Argentina|Buenos Aires|Chile|Santiago|"
        r"Peru|Lima|Colombia|Bogota)\b", re.IGNORECASE),
     ("20:00", "17:00")),   # same-hemisphere cards use the US-style evening slot
]


def classify_region(loc):
    """Which broadcast-slot family a location belongs to.

    Returns "us" for US/Canada (fixed ET slot), an _INTL_REGION_SLOTS label for
    a known international region, or "" when the venue is anchored to nothing.

    That last case is the dangerous one: with no slot to compare against there
    is no way to tell a good ESPN time from one describing the wrong segment,
    which is exactly how UFC 331 shipped four hours early. Callers are expected
    to treat "" as "this time is unverified".
    """
    if _US_REGIONS.search(loc or ""):
        return "us"
    for label, rx, _ in _INTL_REGION_SLOTS:
        if rx.search(loc or ""):
            return label
    return ""


def _regional_default_times(loc):
    """(region_label, main_et, prelim_et) for an international location, or
    ("", "TBD", "TBD") when the location matches no known region."""
    for label, rx, (main, prelim) in _INTL_REGION_SLOTS:
        if rx.search(loc or ""):
            return label, main, prelim
    return "", "TBD", "TBD"


def _event_times(ev_name, loc):
    """Published times for known outlier cards, else location-based defaults."""
    if ev_name in _TIME_OVERRIDES:
        return _TIME_OVERRIDES[ev_name]
    return _default_main_time(loc, ev_name), _default_prelim_time(loc, ev_name)


# ---------------------------------------------------------------------------
# ESPN start times
#
# The location-based defaults above only know US/Canada cards (anchored to a
# fixed ET broadcast slot); everything else fell back to "TBD". ESPN's MMA
# scoreboard publishes each event's broadcast start as an absolute UTC instant,
# so the ET wall-clock is an exact, DST-correct conversion — no venue-timezone
# guesswork — and it covers international cards (Baku, Abu Dhabi, Perth, ...)
# that have no clean ET rule. ESPN is preferred when it returns a confident
# match; any miss or parse failure falls back to the location default, so a
# bad/empty ESPN response can never regress the cards that already work.
# ---------------------------------------------------------------------------

ESPN_SCOREBOARD = "https://site.api.espn.com/apis/site/v2/sports/mma/ufc/scoreboard"
_ET = ZoneInfo("America/New_York")
_espn_cache = {}


def _prelim_offset_hours(ev_name):
    """Prelims precede the main card by 2h for a numbered PPV, else 3h —
    matching the spread between the location-based main/prelim defaults."""
    return 2 if _is_ppv(ev_name) else 3


def _event_surnames(ev_name):
    """Lowercase surnames of the two headliners parsed from 'X vs. Y', or None."""
    tail = ev_name.split(":", 1)[-1]
    m = re.search(r"(.+?)\s+vs\.?\s+(.+)", tail, re.IGNORECASE)
    if not m:
        return None
    a, b = last_name(m.group(1)), last_name(m.group(2))
    return (a, b) if a and b else None


def _utc_iso_to_et(iso):
    """Parse an ISO-8601 UTC timestamp into a timezone-aware ET datetime, or None."""
    if not iso:
        return None
    try:
        dt = datetime.fromisoformat(iso.replace("Z", "+00:00"))
    except (ValueError, TypeError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(_ET)


def parse_espn_times(payload, ev_name, ev_date):
    """
    Pure: resolve (main_time, prelim_time) in 24h ET for the event matching
    *ev_name* on *ev_date* from an ESPN scoreboard payload, or (None, None).

    Matches on the event's ET calendar date plus both headliner surnames — a
    late US card crosses midnight UTC but is still "tonight" in ET, which is why
    the date check is done after converting to ET. The prelim start is derived
    from the published main-card start by the standard offset.
    """
    want = _event_surnames(ev_name)
    if not want:
        return None, None
    for ev in payload.get("events", []):
        et = _utc_iso_to_et(ev.get("date"))
        if et is None or et.strftime("%Y-%m-%d") != ev_date:
            continue
        names = (ev.get("name", "") + " " + ev.get("shortName", "")).lower()
        if not (want[0] in names and want[1] in names):
            continue
        prelim = et - timedelta(hours=_prelim_offset_hours(ev_name))
        return et.strftime("%H:%M"), prelim.strftime("%H:%M")
    return None, None


def _espn_scoreboard(ev_date):
    """Network: the ESPN scoreboard for *ev_date*, fetched once per run.
    Returns {} on any network/parse failure."""
    key = ev_date.replace("-", "")
    if key not in _espn_cache:
        payload = {}
        try:
            r = requests.get(ESPN_SCOREBOARD, params={"dates": key},
                             headers=WIKI_HDR, timeout=15)
            if r.status_code == 200:
                payload = r.json()
            else:
                print(f"  ESPN scoreboard [{key}]: HTTP {r.status_code}", file=sys.stderr)
        except Exception as e:
            print(f"  ESPN error: {e}", file=sys.stderr)
        _espn_cache[key] = payload
    return _espn_cache[key]


def fetch_espn_times(ev_name, ev_date):
    """Network: fetch the ESPN scoreboard for *ev_date* (cached) and resolve ET
    times. Returns (None, None) on any network/parse failure."""
    return parse_espn_times(_espn_scoreboard(ev_date), ev_name, ev_date)


# ---------------------------------------------------------------------------
# ESPN live results (backup to Wikipedia)
# ---------------------------------------------------------------------------
#
# Wikipedia stays the source of record for results. During a card its editors
# can lag a bout by 10 to 40 minutes, so the Live tab sat behind (Dec 5, 2026:
# no result landed for 45 minutes while the scraper ran every 5). ESPN's
# scoreboard, already fetched above for start times and headshots, marks a bout
# STATUS_FINAL with a winner within a minute or two of the decision. This fills
# a bout only when Wikipedia hasn't finished it yet; Wikipedia's reading runs
# first every pass, and correct_results later brings ESPN's method and round up
# to Wikipedia's. A bout ESPN has no winner for (draw, no contest) is left to
# Wikipedia.
#
# REMOVE BEFORE ANY APP STORE LAUNCH. ESPN's feed is public but undocumented and
# unlicensed (see docs/MODERNIZATION.md, App Store checklist). It is fine as a
# backup for the friends-only web app; a paid or store build must drop it. Set
# RESULTS_ESPN=0 to switch it off without a code change.
RESULTS_ESPN = os.environ.get("RESULTS_ESPN", "1") != "0"

_ESPN_METHODS = {"KO/TKO", "Submission", "Decision", "Decision (Unanimous)",
                 "Decision (Split)", "Decision (Majority)", "DQ"}


def _espn_result_method(comp):
    """The finish method ESPN gives a competition, normalised, or "".

    ESPN carries it only as a `details` entry such as "Unofficial Winner
    Decision"; anything that doesn't normalise to a known method is dropped
    rather than shown as free text."""
    for d in comp.get("details", []) or []:
        text = str(((d or {}).get("type") or {}).get("text") or "")
        if "winner" not in text.lower():
            continue
        m = norm_method(re.sub(r"(?i)\bunofficial\b|\bwinner\b", " ", text))
        if m in _ESPN_METHODS:
            return m
    return ""


def parse_espn_results(payload, ev_name, ev_date, fights):
    """Pure: Wikipedia-shaped results for bouts of one card that ESPN has final.

    Only the ESPN event whose name carries both headliner surnames, dated within
    a day of *ev_date* in ET, is read, so a namesake on another card can't be
    finished by it. Each result names the fighters as the card spells them
    (`fights` are the card's bouts), so its push key matches Wikipedia's. A bout
    needs STATUS_FINAL and exactly one competitor marked the winner.
    """
    want = _event_surnames(ev_name)
    if not want:
        return []
    try:
        day = datetime.strptime(ev_date, "%Y-%m-%d").date()
    except (ValueError, TypeError):
        return []
    out = []
    for ev in (payload or {}).get("events", []) or []:
        et = _utc_iso_to_et(ev.get("date"))
        if et is None or abs((et.date() - day).days) > 1:
            continue
        names = (str(ev.get("name", "")) + " " + str(ev.get("shortName", ""))).lower()
        if not (want[0] in names and want[1] in names):
            continue
        for comp in ev.get("competitions", []) or []:
            st = (comp.get("status") or {})
            typ = st.get("type") or {}
            if not (typ.get("completed") and typ.get("state") == "post"
                    and typ.get("name") == "STATUS_FINAL"):
                continue
            sides = []
            for c in comp.get("competitors", []) or []:
                a = c.get("athlete") or {}
                n = a.get("displayName") or a.get("fullName") or ""
                sides.append((n, c.get("winner") is True))
            if len(sides) != 2 or not all(n for n, _ in sides):
                continue
            if [w for _, w in sides].count(True) != 1:
                continue
            (wn, _), (ln, _) = sorted(sides, key=lambda s: not s[1])
            for f in fights:
                f1n = (f.get("f1") or {}).get("name", "")
                f2n = (f.get("f2") or {}).get("name", "")
                if names_match(f1n, wn) and names_match(f2n, ln):
                    w, lo = f1n, f2n
                elif names_match(f2n, wn) and names_match(f1n, ln):
                    w, lo = f2n, f1n
                else:
                    continue
                try:
                    rnd = int(st.get("period"))
                except (TypeError, ValueError):
                    rnd = None
                out.append({"winner": w, "loser": lo,
                            "method": _espn_result_method(comp),
                            "round": rnd if rnd and 1 <= rnd <= 5 else None,
                            "source": "espn"})
                break
    return out


# ---------------------------------------------------------------------------
# Fighter headshots (ESPN)
#
# Most UFC fighters' Wikipedia articles carry no photo at all (probed
# 2026-10-01: 16 of 76 fighters on the next three cards had one, and Wikidata
# added none), so the app's Wikipedia lookup left most cards as initials.
# ESPN's scoreboard, already fetched above and free of any quota, names every
# competitor with an athlete id, and ESPN hosts a headshot for most of them
# (44 of the same 76; the rest were bouts ESPN hadn't listed yet). The app
# shows ESPN's headshot when FIGHTER_ESPN has the fighter, else falls back to
# Wikipedia.
#
# FIGHTER_ESPN only ever grows: an id is the fighter's for good, and a card
# ESPN stops listing (or a failed fetch) must not take faces away. An id is
# stored only once its headshot has answered 200 with an image, because a
# missing one is a 404 the browser shows as nothing at all, which would also
# stop the Wikipedia fallback. A name is matched to OUR card's exact name
# (case, accents and punctuation folded: ESPN writes "Rafael Dos Anjos"), and
# only among the competitors ESPN lists on that card's own date.
# ---------------------------------------------------------------------------

ESPN_HEADSHOT = "https://a.espncdn.com/i/headshots/mma/players/full/{}.png"
ESPN_PHOTO_WINDOW_DAYS = 21


def _espn_name_key(n):
    return _norm_full(re.sub(r"[.'\u2019]", "", str(n or "")).replace("-", " "))


def parse_espn_bouts(payload):
    """Pure: [((key, id), (key, id))] for every two-competitor bout on a
    scoreboard, keys folded as parse_espn_athletes folds them."""
    out = []
    for ev in (payload or {}).get("events", []) or []:
        for comp in ev.get("competitions", []) or []:
            sides = []
            for c in comp.get("competitors", []) or []:
                a = c.get("athlete") or {}
                aid = str(c.get("id") or "")
                name = a.get("displayName") or a.get("fullName")
                if name and aid.isdigit():
                    sides.append((_espn_name_key(name), aid))
            if len(sides) == 2:
                out.append((sides[0], sides[1]))
    return out


def parse_espn_athletes(payload):
    """Pure: {folded full name: athlete id} for every competitor on a scoreboard."""
    out = {}
    for ev in (payload or {}).get("events", []) or []:
        for comp in ev.get("competitions", []) or []:
            for c in comp.get("competitors", []) or []:
                a = c.get("athlete") or {}
                aid = str(c.get("id") or "")
                name = a.get("displayName") or a.get("fullName")
                if name and aid.isdigit():
                    out[_espn_name_key(name)] = aid
    return out


def extract_espn_ids(doc):
    """The FIGHTER_ESPN map already in data.js ({} when absent or unusable)."""
    got = doc.get("FIGHTER_ESPN")
    if not isinstance(got, dict):
        return {}
    return {k: v for k, v in got.items()
            if isinstance(k, str) and isinstance(v, str) and v.isdigit()}


# ---------------------------------------------------------------------------
# Fighter respellings (FIGHTER_ALIASES)
#
# Picks are stored by fighter name, and the app's nmKey only folds case,
# accents, punctuation and suffixes. A respelling beyond that ("Nicole
# Caliari" → "Nicolle Caliari", UFC 333 the day before the card) left every
# pick made under the old spelling matching no bout, and send-reminders sent
# no fight-change alert because the change reads as a rename. So when a bout
# comes back with its other corner unchanged and one name respelled (the same
# test as send-reminders' looksLikeRename), the old spelling is recorded here
# and the app keys it as the new one. The map only ever grows: old picks keep
# the old spelling for good.
# ---------------------------------------------------------------------------

_NM_SUFFIX_RE = re.compile(r"\b(?:jr|sr|ii|iii|iv)\b")
# Respellings seen before this map existed.
_SEED_FIGHTER_ALIASES = {"Nicole Caliari": "Nicolle Caliari"}


def _nm_fold(n):
    """scoring.js's _nmFold: the fold every name compare in the app goes through."""
    s = unicodedata.normalize("NFD", str(n or ""))
    s = "".join(c for c in s if unicodedata.category(c) != "Mn").lower()
    s = re.sub(r"[.,'\u2019`\u2018\-]", " ", s)
    s = _NM_SUFFIX_RE.sub(" ", s)
    return " ".join(s.split())


def looks_like_rename(a, b):
    """send-reminders' looksLikeRename: one name inside the other with two or
    more tokens in common, or the same surname and first initial."""
    ta, tb = _nm_fold(a).split(), _nm_fold(b).split()
    if not ta or not tb:
        return False
    short, long_ = (ta, tb) if len(ta) <= len(tb) else (tb, ta)
    if len(short) >= 2 and all(t in long_ for t in short):
        return True
    return len(ta) >= 2 and len(tb) >= 2 and ta[-1] == tb[-1] and ta[0][0] == tb[0][0]


def extract_fighter_aliases(doc):
    """The FIGHTER_ALIASES map already in data.js ({} when absent or unusable)."""
    got = doc.get("FIGHTER_ALIASES")
    if not isinstance(got, dict):
        return {}
    return {k: v for k, v in got.items() if isinstance(k, str) and isinstance(v, str)}


def update_fighter_aliases(aliases, old_cards, new_events):
    """aliases plus every respelling between a card as data.js had it
    (old_cards, _extract_existing_cards' shape) and as rebuilt (new_events).

    Only a bout that vanished counts, matched to a new bout on the same date
    whose other corner is the same fighter; a name still on the new card is
    never aliased away, and neither is a real replacement (looks_like_rename).
    """
    out = dict(aliases or {})
    # A seed whose target has since been respelled again is history, not a
    # loop to put back.
    for k, v in _SEED_FIGHTER_ALIASES.items():
        if v not in out:
            out.setdefault(k, v)
    old_by_date = {}
    for (_name, ev_date), fights in (old_cards or {}).items():
        old_by_date.setdefault(ev_date, []).extend(fights)
    for ev in new_events or []:
        old = old_by_date.get(ev.get("date"))
        if not old:
            continue
        new_pairs = []
        on_card = set()
        for f in ev.get("fights", []):
            a, b = f["f1"]["name"], f["f2"]["name"]
            new_pairs.append((a, b))
            on_card.update((_nm_fold(a), _nm_fold(b)))
        new_keys = {frozenset((_nm_fold(a), _nm_fold(b))) for a, b in new_pairs}
        for of in old:
            oa, ob = of["f1"]["name"], of["f2"]["name"]
            if frozenset((_nm_fold(oa), _nm_fold(ob))) in new_keys:
                continue
            for na, nb in new_pairs:
                for keep_o, gone, keep_n, came in ((oa, ob, na, nb), (ob, oa, na, nb),
                                                   (oa, ob, nb, na), (ob, oa, nb, na)):
                    if (_nm_fold(keep_o) == _nm_fold(keep_n)
                            and _nm_fold(gone) != _nm_fold(came)
                            and _nm_fold(gone) not in on_card
                            and looks_like_rename(gone, came)):
                        if out.get(gone) != came:
                            print(f"  Respelled: {gone} -> {came}", file=sys.stderr)
                        # The card's spelling is the end of every chain: a
                        # change back (A → B → A) drops B's old entry rather
                        # than leave a loop that keys A and B apart.
                        out.pop(came, None)
                        out[gone] = came
    return out


def _espn_headshot_exists(aid):
    try:
        r = requests.head(ESPN_HEADSHOT.format(aid), headers=WIKI_HDR, timeout=10,
                          allow_redirects=True)
        return r.status_code == 200 and r.headers.get("content-type", "").startswith("image/")
    except Exception:
        return False


def update_espn_ids(ids, events, now, scoreboard=None, exists=None):
    """Add ESPN ids for fighters on cards within ESPN_PHOTO_WINDOW_DAYS.
    Never removes or changes a stored id. *scoreboard* / *exists* are
    injectable for tests."""
    scoreboard = scoreboard or _espn_scoreboard
    exists = exists or _espn_headshot_exists
    ids = dict(ids)
    today = now.date()
    for ev in events:
        try:
            d = datetime.strptime(ev["date"], "%Y-%m-%d").date()
        except (ValueError, KeyError):
            continue
        if not (-2 <= (d - today).days <= ESPN_PHOTO_WINDOW_DAYS):
            continue
        names = [side.get("name") for f in ev.get("fights", [])
                 for side in (f.get("f1") or {}, f.get("f2") or {})]
        names = [n for n in names if n and n != "TBD" and n not in ids]
        if not names:
            continue
        payload = scoreboard(ev["date"])
        athletes = parse_espn_athletes(payload)
        for n in names:
            aid = athletes.get(_espn_name_key(n))
            if aid and exists(aid):
                ids[n] = aid
        # A name ESPN spells differently ("Zach Reese", a family name moved to
        # the end) still sits in the same bout as an opponent who matched
        # exactly, so ESPN's other corner of THAT bout is ours. Taken only when
        # the two spellings plainly name one person (_espn_same_person): ESPN
        # can trail a late replacement, and a stale corner is someone else's
        # face. Lee Jeong-yeong, Zachary Reese and Joseph Kropschot drew
        # initials on Moicano vs. Nolan (2026-10-31) beside opponents who had
        # photos.
        bouts = parse_espn_bouts(payload)
        on_card = {_espn_name_key(n) for n in names} | {_espn_name_key(n) for n in ids}
        for f in ev.get("fights", []):
            a = (f.get("f1") or {}).get("name")
            b = (f.get("f2") or {}).get("name")
            for known, missing in ((a, b), (b, a)):
                if not known or not missing or missing == "TBD" or missing in ids:
                    continue
                kk = _espn_name_key(known)
                for (k1, i1), (k2, i2) in bouts:
                    okey, oid = (k2, i2) if k1 == kk else (k1, i1) if k2 == kk else (None, None)
                    if (okey and okey != kk and okey not in on_card - {_espn_name_key(missing)}
                            and _espn_same_person(missing, okey) and exists(oid)):
                        ids[missing] = oid
                        break
    return ids


def _espn_same_person(card_name, espn_key):
    """True when *card_name* and an ESPN spelling plainly name one fighter: a
    rename by send-reminders' rule (same surname + first initial, "Zachary
    Reese" / "Zach Reese"), or the same letters with the tokens reordered or
    glued ("Lee Jeong-yeong" / "JeongYeong Lee"). A shared surname alone is
    not enough: that is how a stale replacement would look."""
    ck = _espn_name_key(card_name)
    if looks_like_rename(ck, espn_key):
        return True
    ct, et = ck.split(), espn_key.split()
    return (len(ct) >= 2 and len(et) >= 2 and ct != et
            and sorted(ck.replace(" ", "")) == sorted(espn_key.replace(" ", "")))


def _warn_if_implausible_time(ev_name, loc, main_et):
    """Warn when a resolved ET start time implies a local start past midnight.

    International cards (non-US) that show up with an ET start time later than
    17:00 almost certainly have a data error: 17:00 ET = 21:00 UTC, and with
    any eastward UTC offset the local time would be after midnight.
    """
    if not main_et or main_et == "TBD":
        return
    if _US_REGIONS.search(loc or ""):
        return
    # Oceania cards legitimately start late ET (Sunday morning/noon local),
    # and Latin America shares the US evening slot — a late ET time there is
    # expected, not evidence of a bad conversion.
    region, _, _ = _regional_default_times(loc)
    if region in ("oceania", "latam"):
        return
    try:
        h = int(main_et.split(":")[0])
    except (ValueError, IndexError):
        return
    if h >= 17:
        print(
            f"WARNING: {ev_name} (loc={loc!r}) resolved to {main_et} ET — "
            f"that implies a local start time past midnight. Check ESPN or "
            f"add a _TIME_OVERRIDES entry with the correct ET time (and its "
            f"UTC equivalent in the comment).",
            file=sys.stderr,
        )


# How far ESPN's main-card time may sit from the venue's regional broadcast slot
# before it is treated as the wrong segment rather than a real schedule quirk.
# The four cards that needed a manual _TIME_OVERRIDES rescue all landed exactly
# 3h early (ESPN published the prelim/stream start as the event `date`), while
# the regional slot was never worse than 2h from the published main card:
#
#   card                 published main   regional slot   ESPN
#   Paris (europe)       15:00 ET         15:00  (0h)     12:00  (-3h)
#   Shanghai (asia)      06:00 ET         06:00  (0h)     03:00  (-3h)
#   Abu Dhabi (mideast)  15:00 ET         14:00  (1h)     wrong segment
#   Baku (mideast)       12:00 ET         14:00  (2h)     wrong segment
#
# So a 2h window cleanly separates "ESPN is describing the main card" from
# "ESPN is describing some earlier segment".
_ESPN_REGION_TOLERANCE_H = 2


def _hours_apart(a_hhmm, b_hhmm):
    """Circular distance in hours between two 24h "HH:MM" times, or None.

    Circular so a card either side of midnight (23:00 vs 01:00) reads as 2h
    apart rather than 22h.
    """
    try:
        ah, am = (int(x) for x in a_hhmm.split(":")[:2])
        bh, bm = (int(x) for x in b_hhmm.split(":")[:2])
    except (ValueError, AttributeError, IndexError):
        return None
    diff = abs((ah * 60 + am) - (bh * 60 + bm)) / 60.0
    return min(diff, 24.0 - diff)


def espn_agrees_with_region(espn_main, region_main):
    """True when ESPN's main-card time is close enough to the regional slot to
    be believed. Unknown region (no slot) → believe ESPN, since the alternative
    is "TBD"."""
    if not region_main or region_main == "TBD":
        return True
    apart = _hours_apart(espn_main, region_main)
    return apart is None or apart <= _ESPN_REGION_TOLERANCE_H


def resolve_event_times(ev_name, ev_date, default_main, default_prelim, loc=""):
    """Resolve (main, prelim) ET times for an event.

    Manual _TIME_OVERRIDES win outright. For US/Canada cards the location
    default is a fixed, known broadcast slot (PPV 21:00/19:00, Fight Night
    20:00/17:00 ET) and is authoritative — ESPN's scoreboard ``date`` is the
    event's first-segment (early-prelim) start rather than the main-card start,
    so preferring it made every US main-card time hours too early.

    For international cards ESPN is consulted first, but is no longer trusted
    blind: its ``date`` has the same inconsistent meaning abroad, and when it
    lands on the prelim/stream start the derived prelim slot is pushed three
    hours earlier still — so BOTH times ship three hours early (Paris, Shanghai).
    A resolved main card more than `_ESPN_REGION_TOLERANCE_H` from the venue's
    regional slot is therefore rejected in favour of that slot, which is the
    conservative choice: the slot was within 2h of the published time on every
    card that has needed a manual rescue, while ESPN was a full segment out.
    """
    if ev_name in _TIME_OVERRIDES:
        return default_main, default_prelim
    if default_main != "TBD":            # US/Canada card → fixed ET slot is authoritative
        return default_main, default_prelim
    region, rmain, rprelim = _regional_default_times(loc)
    main, prelim = fetch_espn_times(ev_name, ev_date)
    if main and espn_agrees_with_region(main, rmain):
        print(f"  ESPN times for {ev_name}: main {main} ET / prelim {prelim} ET",
              file=sys.stderr)
        return main, prelim
    if main:
        print(
            f"WARNING: {ev_name} (loc={loc!r}) — ESPN says main {main} ET but the "
            f"{region} slot is {rmain} ET ({_hours_apart(main, rmain):.0f}h apart). "
            f"ESPN is almost certainly reporting an earlier segment (prelims or "
            f"early prelims); using the regional slot instead. If {main} is in "
            f"fact correct, pin the card in _TIME_OVERRIDES.",
            file=sys.stderr,
        )
    if rmain != "TBD":
        print(f"  Regional default times for {ev_name} ({region}): "
              f"main {rmain} ET / prelim {rprelim} ET", file=sys.stderr)
        return rmain, rprelim
    return default_main, default_prelim


_CELL_ATTR_RE = re.compile(
    r"\b(?:rowspan|colspan|style|class|align|valign|width|bgcolor|scope|"
    r"data-sort-value)\s*=\s*(?:\"[^\"]*\"|'[^']*'|[^\s|]+)",
    re.IGNORECASE,
)
_ROWSPAN_RE = re.compile(r"\browspan\s*=\s*[\"']?(\d+)", re.IGNORECASE)


def _infer_venue_loc_from_row(row, after_pos):
    """
    Extract venue and location from the row text after the event link position.
    Strips wikitext markup and tries to find a 'Venue, City' pattern.
    """
    tail = clean_wiki(row[after_pos:])
    # Wikitable cell attributes (`rowspan="2" | Meta Apex`, `style="..." |`)
    # survive clean_wiki as their own cell. Left in, the attribute became the
    # venue and pushed the venue into loc — the Nov 7 card shipped as
    # 'rowspan="2", Meta Apex', which also left its start time unanchored.
    tail = _CELL_ATTR_RE.sub("", tail)
    # Remove date-like strings, standalone numbers, and TBD
    tail = re.sub(r"\b(TBD|N/A|\d{4,})\b", "", tail)
    tail = re.sub(r"\s+", " ", tail).strip().strip("|").strip()
    if not tail:
        return "TBD", "TBD"
    # Split on pipe chars (cell boundaries that survived clean_wiki) or commas
    parts = [p.strip() for p in re.split(r"[|,]", tail) if p.strip()]
    venue = parts[0] if parts else "TBD"
    loc   = parts[1] if len(parts) > 1 else "TBD"
    return venue or "TBD", loc or "TBD"


def _parse_event_table_rows(wt, now, seen):
    """
    Parse UFC events from wikitext table rows.

    Splits on row separators (|-) and searches each entire row for a date
    and a UFC event link. Scanning the full row avoids cell-splitting
    edge cases from inline styles, sort templates, and mixed formats.
    Returns list of (date, slug, name, venue, location) tuples.
    """
    results = []
    all_rows = re.split(r"^\s*\|-", wt, flags=re.MULTILINE)
    carry = None   # (venue, loc, rows still covered) from a rowspan venue cell
    for row in all_rows:
        # Every table row consumes one row of an open rowspan, including rows
        # skipped below (out of window, already seen) — count it up front.
        inherit = carry if carry and carry[2] > 0 else None
        carry = (carry[0], carry[1], carry[2] - 1) if inherit else None
        # Search the whole row for a date and a UFC link — no cell splitting needed
        ev_date = parse_date_wiki(row)
        if not ev_date:
            continue

        # Prefer a wikilinked event name; fall back to plain-text cell value
        lm = re.search(r"\[\[(UFC[^\]\|#]+?)(?:\|([^\]]+))?\]\]", row)
        if lm:
            slug_raw  = lm.group(1).strip()
            display   = (lm.group(2) or slug_raw).strip()
            after_pos = lm.end()
        else:
            # Match a plain (unlinked) UFC event name at the start of a cell
            pm = re.search(
                r"(?:^|\|)\s*(UFC\s+(?:Fight\s+Night|[A-Z][a-z]*(?:\s+[A-Z][a-z]*)*\s*)?\d+[^\n|]*)",
                row, re.MULTILINE
            )
            if not pm:
                continue
            slug_raw  = pm.group(1).strip()
            display   = slug_raw
            after_pos = pm.end()

        if ":" not in slug_raw and not re.search(r"\d", slug_raw):
            continue

        slug    = slug_raw.replace(" ", "_")
        ev_name = clean_wiki(display)
        if not ev_name.startswith("UFC"):
            ev_name = slug_raw.replace("_", " ")

        if slug in seen:
            continue
        try:
            ed = datetime.strptime(ev_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if ed < now - timedelta(days=2) or ed > now + timedelta(days=120):
            continue

        # Best-effort venue/location: strip wikitext from the row and split on commas
        venue, loc = _infer_venue_loc_from_row(row, after_pos)
        # A venue cell with rowspan=N covers the next N-1 rows too, and those
        # rows carry no venue cells of their own — inherit it instead of TBD.
        span = _ROWSPAN_RE.search(row[after_pos:])
        if venue == "TBD" and inherit:
            venue, loc = inherit[0], inherit[1]
        elif span and venue != "TBD":
            carry = (venue, loc, int(span.group(1)) - 1)

        seen.add(slug)
        results.append((ev_date, slug, asc(ev_name), venue, loc))
        print(f"  Discovered: {ev_name} ({ev_date})", file=sys.stderr)
    return results


def discover_upcoming_events(now):
    """
    Discover upcoming UFC events from Wikipedia.

    Primary source: List_of_UFC_events (has a dedicated Upcoming section).
    Fallback: YYYY_in_UFC pages for the current year and next year (handles
    year-boundary when the 90-day window crosses into January).

    Returns list of (date, slug, name, venue, location) tuples sorted by date.
    """
    seen   = set()
    events = []

    # Primary: canonical events list — isolate the Upcoming section
    wt = fetch_wikitext("List_of_UFC_events")
    if wt:
        m = re.search(r"==+\s*(?:Upcoming|Scheduled)\s+events?\s*==+", wt, re.IGNORECASE)
        if m:
            tail    = wt[m.end():]
            end_m   = re.search(r"==+[^=]", tail)
            section = tail[:end_m.start()] if end_m else tail
        else:
            section = wt
        events.extend(_parse_event_table_rows(section, now, seen))

    # Fallback: year pages only if primary source found nothing.
    # Note: YYYY_in_UFC pages use {{Year in UFC}} template-based layout which
    # stores event data as named parameters, not as parseable table rows.
    # Only attempt if the primary source failed entirely.
    if not events:
        years = {now.year}
        if (now + timedelta(days=90)).year != now.year:
            years.add(now.year + 1)
        for year in sorted(years):
            wt = fetch_wikitext(f"{year}_in_UFC")
            if wt:
                events.extend(_parse_event_table_rows(wt, now, seen))
            time.sleep(1)

    if not events:
        print("Auto-discovery: no events found from Wikipedia", file=sys.stderr)

    events.sort(key=lambda x: x[0])
    return events


def fetch_rankings():
    """Fetch current UFC rankings from Wikipedia. Returns {fighter_name: rank_int}."""
    wt = fetch_wikitext("UFC_rankings")
    if not wt:
        print("Rankings: could not fetch", file=sys.stderr)
        return {}
    rankings = {}
    for m in RANKINGS_RE.finditer(wt):
        rank = int(m.group(1))
        name = re.sub(r"\s*\([^)]*\)\s*", "", clean_wiki(m.group(2).strip())).strip()
        key  = asc(name)
        if key and 1 <= rank <= 15 and key not in rankings:
            rankings[key] = rank
    print(f"Rankings: {len(rankings)} fighters indexed", file=sys.stderr)
    return rankings


def parse_upcoming_card(wikitext):
    """Parse {{MMAevent bout}} templates from Wikipedia wikitext into fight dicts."""
    fights = []
    for block in re.finditer(
        r"\{\{MMAevent bout\s*\n(.*?)\}\}", wikitext, re.DOTALL | re.IGNORECASE
    ):
        lines = [
            line.strip().lstrip("|").strip()
            for line in block.group(1).split("\n")
            if line.strip().lstrip("|").strip()
        ]
        if len(lines) < 3:
            continue
        vs_idx  = next((i for i, l in enumerate(lines) if l.lower().strip() in ("vs.", "vs", "v.")),  -1)
        def_idx = next((i for i, l in enumerate(lines) if l.lower().strip() in ("def.", "def", "d.")), -1)
        if vs_idx > 0:
            wc_raw = lines[0]
            raw1 = lines[vs_idx - 1]
            raw2 = lines[vs_idx + 1] if vs_idx + 1 < len(lines) else ""
            f1 = clean_wiki(raw1)
            f2 = clean_wiki(raw2) if raw2 else "TBD"
        elif def_idx > 0:
            wc_raw = lines[0]
            raw1 = lines[def_idx - 1]
            raw2 = lines[def_idx + 1] if def_idx + 1 < len(lines) else ""
            f1 = clean_wiki(raw1)
            f2 = clean_wiki(raw2) if raw2 else ""
        else:
            continue
        def _extract_rank(name):
            if re.search(r"\(ic\)", name, re.IGNORECASE):
                return "IC"
            if re.search(r"\(c\)", name, re.IGNORECASE):
                return "C"
            return ""
        f1_rk = _extract_rank(f1)
        f2_rk = _extract_rank(f2)
        f1 = re.sub(r"\s*\((ic|c)\)\s*", "", f1, flags=re.IGNORECASE).strip()
        f2 = re.sub(r"\s*\((ic|c)\)\s*", "", f2, flags=re.IGNORECASE).strip()
        if not f1 or len(f1) < 2:
            continue
        # The article each name links to, for the stats lookup (fetch_fighter_stats).
        remember_card_wiki_title(f1, raw1)
        remember_card_wiki_title(f2, raw2)
        fights.append({
            "f1":      f1,
            "f1_rk":   f1_rk,
            "f2":      f2 or "TBD",
            "f2_rk":   f2_rk,
            "wc":      norm_wc(clean_wiki(wc_raw)),
            "title":   "(c)" in block.group(1).lower(),
            "belt":    _belt_in_block(block.group(1)),
            "rematch": bool(re.search(r"\brematch\b", block.group(1), re.I)),
        })
    return fights


# Symbolic belts that aren't a UFC championship: Wikipedia still marks the
# holder "(c)", so the bout reads as a title fight, and the app would call
# Oliveira vs. Lopes (UFC 335) the lightweight championship when it's the BMF
# title. A bout carries "belt" when its block or the article's prose names one.
_BELT_RE = re.compile(r"\bBMF\b")


def _belt_in_block(text):
    """"BMF" when a bout's own template block names the BMF title, else ""."""
    return "BMF" if _BELT_RE.search(text or "") else ""


def belt_from_prose(wikitext, f1, f2):
    """"BMF" when the article's prose ties the BMF title to this bout.

    The prose says it ("Charles Oliveira is scheduled to defend his symbolic
    "BMF" title against ... Diego Lopes"); the bout block itself often
    doesn't. Both surnames must sit in the same sentence as the mention:
    a wider window caught the paragraphs after it, so every main-card bout
    the article describes next was tagged BMF too (UFC 335, Dec 2026).
    """
    if not wikitext or not f1 or not f2:
        return ""
    last = lambda n: re.escape(n.split()[-1]) if n.split() else ""
    a, b = last(f1), last(f2)
    if not a or not b:
        return ""
    for sentence in _prose_sentences(wikitext):
        if (_BELT_RE.search(sentence) and re.search(rf"\b{a}\b", sentence)
                and re.search(rf"\b{b}\b", sentence)):
            return "BMF"
    return ""


_REF_RE = re.compile(r"<ref[^>/]*/>|<ref[^>]*>.*?</ref>", re.DOTALL | re.IGNORECASE)


def _prose_sentences(wikitext):
    """The article's sentences, with <ref> citations taken out first, so a
    source's title can't join one sentence to the next."""
    text = _REF_RE.sub(" ", wikitext)
    return [s for s in re.split(r"(?<=[.!?])\s+(?=[A-Z\[\"'])|\n+", text) if s.strip()]


# Bouts checked by hand where the article doesn't name the belt yet:
# frozenset of both names -> (belt, last UTC date the pin holds).
_BELT_PINS = {
    # UFC 335 (2026-12-12): Oliveira defends the BMF title, not a UFC belt
    # (Wikipedia's UFC 335 article and its "BMF is back" source).
    frozenset(["charles oliveira", "diego lopes"]): ("BMF", "2026-12-13"),
}


def belt_for(wf, wikitext, f1, f2, now=None, pins=None):
    """The symbolic belt on this bout ("BMF"), or ""."""
    belt = wf.get("belt") or belt_from_prose(wikitext, f1, f2)
    if belt:
        return belt
    pin = (_BELT_PINS if pins is None else pins).get(frozenset([str(f1).lower(), str(f2).lower()]))
    today = (now or datetime.now(timezone.utc)).strftime("%Y-%m-%d")
    return pin[0] if pin and today <= pin[1] else ""


def one_belt_per_card(card):
    """Keep each symbolic belt on one bout of a card.

    Only one bout on a card can be for a given belt. When more than one
    carries it, keep it on the bout Wikipedia marks with the holder ("(c)",
    so title is True), else the first in card order (the main event), and
    clear the rest. Returns the bouts it cleared.
    """
    cleared = []
    for belt in {f.get("belt") for f in card if f.get("belt")}:
        holders = [f for f in card if f.get("belt") == belt]
        if len(holders) < 2:
            continue
        keep = next((f for f in holders if f.get("title")), holders[0])
        for f in holders:
            if f is not keep:
                f["belt"] = ""
                cleared.append(f)
    return cleared


def parse_results(wikitext):
    """Parse fight results from Wikipedia wikitext. Tries MMAevent bout first, then wikitable."""
    results = _parse_results_mma_template(wikitext)
    return results or _parse_results_wikitable(wikitext)


_UNDECIDED_RE = re.compile(r"\b(draw|no contest)\b|^nc\b|overturned", re.IGNORECASE)


def _undecided_result(a, b, rest):
    """A draw or no contest, listed as "A vs. B" with no winner, or None.

    A bout with no "def." cell is otherwise dropped, so it stayed `state:"pre"`
    for good and the live view sat on it as the bout in progress (a draw opened
    Allen vs. Duncan on 2026-10-10). The result carries both names and an empty
    winner; inject_results marks the bout over without one.
    """
    a = re.sub(r"\s*\(c\)\s*", "", clean_wiki(a)).strip()
    b = re.sub(r"\s*\(c\)\s*", "", clean_wiki(b)).strip()
    if len(a) < 2 or len(b) < 2:
        return None
    method = next((c for c in rest if _UNDECIDED_RE.search(c or "")), "")
    if not method:
        return None
    rnd = next((int(c.strip()) for c in rest if re.fullmatch(r"\s*\d\s*", c or "")), None)
    return {"winner": "", "loser": "", "f1": a, "f2": b,
            "method": norm_method(method), "round": rnd, "undecided": True}


def _parse_results_mma_template(wikitext):
    results = []
    for block in re.finditer(
        r"\{\{MMAevent bout\s*\n(.*?)\}\}", wikitext, re.DOTALL | re.IGNORECASE
    ):
        lines = [
            line.strip().lstrip("|").strip()
            for line in block.group(1).split("\n")
            if line.strip().lstrip("|").strip()
        ]
        if len(lines) < 5:
            continue
        di = next((i for i, l in enumerate(lines) if l.lower().strip() in ("def.", "def", "d.")), -1)
        if di < 1:
            vi = next((i for i, l in enumerate(lines) if l.lower().strip() in ("vs.", "vs")), -1)
            if 1 <= vi < len(lines) - 1:
                und = _undecided_result(lines[vi - 1], lines[vi + 1], lines[vi + 2:])
                if und:
                    results.append(und)
            continue
        winner = re.sub(r"\s*\(c\)\s*", "", clean_wiki(lines[di - 1])).strip()
        loser  = (
            re.sub(r"\s*\(c\)\s*", "", clean_wiki(lines[di + 1])).strip()
            if di + 1 < len(lines)
            else ""
        )
        method = lines[di + 2] if di + 2 < len(lines) else ""
        rnd_s  = lines[di + 3] if di + 3 < len(lines) else ""
        if not winner or not method:
            continue
        try:
            rnd = int(rnd_s.strip())
        except ValueError:
            rnd = None
        results.append({
            "winner": winner,
            "loser":  loser,
            "method": norm_method(method),
            "round":  rnd,
        })
    return results


def _parse_results_wikitable(wikitext):
    results  = []
    in_table = False
    row      = []
    for line in wikitext.split("\n"):
        s = line.strip()
        if "{|" in s and "wikitable" in s.lower():
            in_table = True
            row = []
            continue
        if s.startswith("|}"):
            if row:
                res = _flush_wikitable_row(row)
                if res:
                    results.append(res)
            in_table = False
            row = []
            continue
        if not in_table:
            continue
        if s.startswith("|-"):
            if row:
                res = _flush_wikitable_row(row)
                if res:
                    results.append(res)
            row = []
            continue
        if s.startswith("!"):
            row = []
            continue
        if s.startswith("|"):
            content = s.lstrip("|")
            if "||" in content:
                row.extend(clean_wiki(p.strip()) for p in content.split("||"))
            else:
                row.append(clean_wiki(content))
    return results


def _flush_wikitable_row(row):
    """Convert a raw wikitable row into a result dict, or None if invalid."""
    row = [cleaned for cleaned in (clean_wiki(c) for c in row) if cleaned]
    if len(row) < 3:
        return None
    skip_headers = [
        "weight class", "winner", "method", "round",
        "main card", "preliminary", "early prelim",
    ]
    if any(h in " ".join(row).lower() for h in skip_headers):
        return None
    winner = loser = method = ""
    rnd = None
    di = next((i for i, c in enumerate(row) if c.strip().lower() in ("def.", "def", "d.")), -1)
    if di > 0:
        winner = re.sub(r"\s*\(c\)\s*", "", row[di - 1]).strip()
        loser  = re.sub(r"\s*\(c\)\s*", "", row[di + 1]).strip() if di + 1 < len(row) else ""
        rest   = row[di + 2:]
    else:
        vi = next((i for i, c in enumerate(row) if c.strip().lower() in ("vs.", "vs")), -1)
        if 1 <= vi < len(row) - 1:
            return _undecided_result(row[vi - 1], row[vi + 1], row[vi + 2:])
        if len(row) < 4:
            return None
        winner, loser, rest = row[1], row[2], row[3:]
    if not winner or len(winner) < 2:
        return None
    for cell in rest:
        cl = cell.lower()
        if any(k in cl for k in ["ko", "tko", "decision", "submission", "sub", "dq"]):
            if not method:
                method = cell
        elif rnd is None and re.match(r"^\d$", cell.strip()):
            # The FIRST lone digit is the round: the column order is method,
            # round, time, notes, and a bare digit in the notes cell used to
            # overwrite it ("TKO | 1 | 5:00 | 2" read as round 2). results.js
            # takes the same one; tests/fixtures/results holds both.
            rnd = int(cell.strip())
    if not method and winner and loser and rnd:
        method = "Decision"
    if not method:
        return None
    return {
        "winner": winner,
        "loser":  loser,
        "method": norm_method(method),
        "round":  rnd,
    }

# ---------------------------------------------------------------------------
# Odds API
# ---------------------------------------------------------------------------

def _implied_prob(o):
    """Implied win probability for an American moneyline integer."""
    if o < 0:
        return abs(o) / (abs(o) + 100)
    else:
        return 100 / (o + 100)


def _valid_odds(f1_odds, f2_odds):
    """Return True iff the moneyline pair is mathematically sane.

    A valid sportsbook line always has a total implied probability >= 100% (the
    house edge). Any pair that sums below 100% is a corrupt or malformed price —
    typically a small-magnitude negative value from a non-US book that the Odds
    API didn't convert cleanly to American format.

    Additionally, no legitimate book posts |odds| < 100 in American format.
    Values like +29 or -36 are the "drop leading digit" corruption class.
    """
    if abs(f1_odds) < 100 or abs(f2_odds) < 100:
        return False
    return _implied_prob(f1_odds) + _implied_prob(f2_odds) >= 1.0


# The books' spelling -> the card's, for a fighter the feed files under a name
# no token rule can reach. A genuinely different name, never a variant spelling. Keys are clean()ed +
# lowercased.
_ODDS_NAME_ALIASES = {
    # Fights as Cerminara since her marriage; the books still list her maiden
    # name, so Cerminara vs. Stiller sat at odds:null on Buckley vs. Malott
    # (2026-10-17) with its line in the feed the whole week.
    "katlyn chookagian": "Katlyn Cerminara",
    # The books romanise him "Jeongyoung Lee" (given name first); Wikipedia has
    # "Lee Jeong-yeong". "young" vs "yeong" is past what the token rule glues,
    # so Erosa vs. Lee sat at odds:null on Moicano vs. Nolan (2026-10-31) with
    # Lee -153 / Erosa +127 in the feed, and an Erosa win scored no dog bonus.
    "jeongyoung lee": "Lee Jeong-yeong",
    # Same shape on Cortes-Acosta vs. Walker (2026-11-07): the books file him
    # "Seok Hyun Ko", Wikipedia "Ko Seok-hyeon"; Ko -713 / Turman +485 sat in
    # the feed with the bout at odds:null.
    "seok hyun ko": "Ko Seok-hyeon",
    # Same card: the books spell him "Gabriel Lourenco", the card "Gabriel
    # Lorenco" (one letter the token rule doesn't forgive), so Petersen -174 /
    # Lorenco +141 never reached the bout and a Lorenco win scored no dog bonus.
    "gabriel lourenco": "Gabriel Lorenco",
    # Prochazka vs. Stirling (2026-11-21): the books transliterate him "Asu
    # Almabaev", the card "Asu Almabayev" (an inserted letter the token rule
    # doesn't forgive), so Horiguchi -187 / Almabayev +158 sat in the feed
    # with the flyweight main-card bout at odds:null.
    "asu almabaev": "Asu Almabayev",
    # Adesanya vs. Kopylov (2026-12-05): the books spell him "Elves Brenner",
    # the card and UFC.com "Elves Brener" (a doubled letter the token rule
    # doesn't forgive), so Rebecki -135 / Brenner +111 sat in the feed with the
    # prelim at odds:null.
    "elves brenner": "Elves Brener",
}


def _odds_name(name):
    name = clean(name or "")
    return _ODDS_NAME_ALIASES.get(name.lower(), name)


def _index_odds_api(data, source):
    """Turn one Odds API payload into a fighter-pair index tagged with `source`.

    Pure (no network), so the parsing is unit-testable independent of the request.
    """
    preferred  = ["fanduel", "draftkings", "betrivers", "bovada", "betonlineag", "betus"]
    odds_index = {}
    for fight in data:
        h = _odds_name(fight.get("home_team", ""))
        a = _odds_name(fight.get("away_team", ""))
        if not h or not a:
            continue
        books = sorted(
            fight.get("bookmakers", []),
            key=lambda b: preferred.index(b["key"]) if b["key"] in preferred else 99,
        )
        hl, al = h.lower(), a.lower()
        p1, p2 = [], []
        for bm in books[:3]:
            for mkt in bm.get("markets", []):
                if mkt["key"] != "h2h":
                    continue
                sides = [o for o in mkt["outcomes"]
                         if isinstance(o.get("price"), (int, float))
                         and clean(o.get("name", "")).lower() != "draw"]
                got1, got2, loose = [], [], []
                for o in sides:
                    nl = _odds_name(o["name"]).lower()
                    if hl in nl or nl in hl:
                        got1.append(o["price"])
                    elif al in nl or nl in al:
                        got2.append(o["price"])
                    else:
                        loose.append(o["price"])
                # A two-way market whose outcome spells one fighter unlike the
                # event's own home/away ("Christian" for "Cristian") still names
                # both sides: the price left over is the other fighter's. Only
                # when the rest is unambiguous, one matched and one left.
                if len(sides) == 2 and len(loose) == 1:
                    if len(got1) == 1 and not got2:
                        got2 = loose
                    elif len(got2) == 1 and not got1:
                        got1 = loose
                p1 += got1
                p2 += got2
        if not (p1 and p2):
            if _raw_h2h_priced(fight):
                # Priced upstream, unreadable here: say so with the book's own
                # spellings, or the bout just sits at odds:null with no trace.
                names = sorted({o.get("name", "") for bm in fight.get("bookmakers") or []
                                for m in bm.get("markets") or [] if m.get("key") == "h2h"
                                for o in m.get("outcomes") or []})
                print(f"::warning::Odds for {h} vs {a} ({source}) are priced but "
                      f"their outcomes {names} name neither fighter; skipped",
                      file=sys.stderr)
            continue
        if p1 and p2:
            f1_odds = round(sum(p1) / len(p1))
            f2_odds = round(sum(p2) / len(p2))
            if not _valid_odds(f1_odds, f2_odds):
                print(
                    f"Odds rejected ({h} vs {a}): f1={f1_odds} f2={f2_odds} "
                    f"implied={_implied_prob(f1_odds)+_implied_prob(f2_odds):.1%} — "
                    f"source={source}",
                    file=sys.stderr,
                )
                continue
            pair = tuple(sorted([h.lower(), a.lower()]))
            odds_index[pair] = {
                "f1_name": h,
                "f2_name": a,
                "f1_odds": f1_odds,
                "f2_odds": f2_odds,
                "source":  source,
                # Bookmakers publish each bout's scheduled start as an absolute
                # UTC instant. It rides along in the payload we already pay for,
                # so it is a free second opinion on the card's start time —
                # wholly independent of ESPN, which is the source that has
                # silently shipped a wrong time four times now. Kept as the raw
                # ISO string; see odds_card_start_et().
                "commence_time": fight.get("commence_time", ""),
            }
    return odds_index


def odds_card_start_et(odds_index, card, ev_date):
    """Earliest bookmaker start time across *card*, as a 24h ET "HH:MM", or "".

    The earliest bout on a card is the first prelim, so this approximates the
    PRELIM start — the same thing ev.prelimTime holds. Bouts whose start falls
    on another ET date are ignored so a mis-keyed pair from a neighbouring card
    can't drag the answer.

    This costs no API quota: commence_time arrives inside the odds payload the
    scraper already fetches, so it is a free cross-check rather than a source.
    Treated as advisory only — bookmakers sometimes stamp a whole card with one
    nominal start — so it warns, it never overwrites a resolved time.
    """
    best = None
    for fight in card:
        # Reuse the same fuzzy matcher the odds lookup uses, rather than
        # rebuilding the index key — the key is sorted/cleaned and a rebuilt one
        # silently misses the bouts whose names needed fuzzy matching.
        entry, _ = _match_odds(odds_index, fight["f1"]["name"], fight["f2"]["name"])
        if not entry:
            continue
        et = _utc_iso_to_et(entry.get("commence_time"))
        if et is None or et.strftime("%Y-%m-%d") != ev_date:
            continue
        if best is None or et < best:
            best = et
    return best.strftime("%H:%M") if best else ""


# How far the published prelim time may sit from the bookmakers' earliest start
# before it is worth flagging. Generous, because commence_time is a nominal
# start: only a whole-segment error (the 3h class of bug) should trip it.
_ODDS_TIME_TOLERANCE_H = 2


# ---------------------------------------------------------------------------
# Official card times (official_times.py → official-times.json)
#
# Everything above guesses a card's clock: a slot table, ESPN's ambiguous event
# `date`, the bookmakers' nominal starts, hand pins. official_times.py reads
# ESPN's per-bout start times before every scrape (the bouts of one segment
# share a start; it read UFC.com's event pages until 2026-12-06, when UFC.com's
# no-scraping terms ruled that out). When the reading is fresh it wins: its
# clocks replace the guess and its segment split relabels any bout the
# bout-order rule (_MAIN_CARD_SIZE / _PRELIM_CARD_SIZE) put in the wrong
# segment. When it is missing or old, the guess stands exactly as before, and
# health.py says so (time-unconfirmed / time-stale). The UFC.com reader's first
# live read (2026-10-02) matched UFC 332 exactly and found two Fight Nights
# whose six-bout main cards the guess had cut to five, locking a main-card bout
# at the 5pm prelim bell; ESPN's first comparison (UFC 335, 2026-12-06) matched
# UFC.com's three clocks and split exactly.
# ---------------------------------------------------------------------------

OFFICIAL_TIMES_PATH = Path("official-times.json")
# A reading older than this is not trusted to override anything. The reader
# re-reads hourly within 2 days of a card and every 3h within a week, so a
# healthy pipeline never gets near it; a dead one falls back to the guess.
OFFICIAL_MAX_AGE_H = 48
# Share of our card's bouts the reading must name before its segment split is
# used. Below this the rosters disagree too much (a parse that caught half the
# page, a card mid-shuffle) for the split to be trusted; the clocks still are,
# since page_is_card already tied the page to this card.
OFFICIAL_MIN_MATCH = 0.6
_SEG_LABEL = {"main": "Main Card", "prelim": "Prelim", "early": "Early Prelim"}


def load_official_times(path=OFFICIAL_TIMES_PATH):
    """official-times.json's `cards`, or {} if it is missing or unreadable."""
    try:
        return json.loads(Path(path).read_text(encoding="utf-8")).get("cards") or {}
    except (OSError, ValueError, AttributeError):
        return {}


def official_reading(cards, ev_name, ev_date, now):
    """The fresh official-times reading for a card, or None."""
    rd = cards.get(f"{ev_name}|{ev_date}") or {}
    if not (rd.get("segments") or {}).get("main"):
        return None
    try:
        at = datetime.fromisoformat(rd["confirmed_at"].replace("Z", "+00:00"))
    except (KeyError, ValueError, AttributeError):
        return None
    if now - at > timedelta(hours=OFFICIAL_MAX_AGE_H):
        return None
    return rd


def _label_segment(lbl):
    return {"Early Prelim": "early", "Prelim": "prelim"}.get(lbl, "main")


def apply_official_times(ev_name, ev_date, card, main, prelim, reading):
    """Apply an official-times reading (official_times.py) to a built card.

    Returns (main, prelim, early) clocks, where early is None when the reading
    has no early-prelim clock for this card's date (the caller then derives it
    as before). Relabels bouts in *card* in place. A clock is taken only when
    its ET date is the card's own date: the app pins every clock to ev.date, so
    a segment that falls on the next day can't be written as one.
    """
    if not reading:
        return main, prelim, None
    segs = reading.get("segments") or {}

    def clock(seg):
        s = segs.get(seg) or {}
        return s.get("et") if s.get("et") and s.get("date") == ev_date else None

    theirs = bout_segments(reading)
    hits = [(f, segment_of(theirs, f["f1"]["name"], f["f2"]["name"])) for f in card]
    named = sum(1 for _, seg in hits if seg)
    moved = []
    if card and named / len(card) >= OFFICIAL_MIN_MATCH:
        for f, seg in hits:
            # The headliner and co-main are main card by definition; a reading
            # that says otherwise has mismatched names, not found a demotion.
            if not seg or f["label"] in ("Main Event", "Co-Main"):
                continue
            if _label_segment(f["label"]) != seg:
                moved.append(f"{f['f1']['name']} vs. {f['f2']['name']}: "
                             f"{f['label']} → {_SEG_LABEL[seg]}")
                f["label"] = _SEG_LABEL[seg]
    elif card:
        print(f"  Official times name {named}/{len(card)} bouts of {ev_name}; "
              f"keeping the bout-order segment split", file=sys.stderr)

    new_main = clock("main") or main
    new_prelim = clock("prelim") or prelim
    early = clock("early")
    if (new_main, new_prelim) != (main, prelim) or moved:
        print(f"  Official times for {ev_name}: main {main}→{new_main}, prelims "
              f"{prelim}→{new_prelim}" + (f", early {early}" if early else ""),
              file=sys.stderr)
        for m in moved:
            print(f"    relabelled {m}", file=sys.stderr)
    return new_main, new_prelim, early


def reconcile_times_with_odds(ev_name, loc, main, prelim, odds_start):
    """Reconcile resolved ET times against the bookmakers' card start.

    Returns the (main, prelim) to publish.

    What happens on a disagreement depends on whether the venue is anchored to
    a known broadcast slot:

    * Anchored (US/Canada or a mapped international region) — WARN only. The
      slot is a deterministic expectation and commence_time is a nominal start
      that bookmakers sometimes stamp across a whole card, so it is not allowed
      to overrule a real anchor.
    * Unanchored (``classify_region`` returns "") — CORRECT to the odds feed.
      Here the published time came from ESPN with nothing to check it against,
      which is precisely the UFC 331 failure. A second independent source
      beats an unverified one, so the odds start becomes the prelim time and
      the main card is derived from it by the standard segment offset.

    Correcting only the unanchored case keeps the deterministic paths fully
    deterministic: a run where the odds pull was skipped resolves those cards
    identically to one where it ran.
    """
    if not odds_start or not prelim or prelim == "TBD":
        return main, prelim
    apart = _hours_apart(prelim, odds_start)
    if apart is None or apart <= _ODDS_TIME_TOLERANCE_H:
        return main, prelim
    region = classify_region(loc)
    if region:
        print(
            f"WARNING: {ev_name} — prelims resolved to {prelim} ET but the odds "
            f"feed has the card starting {odds_start} ET ({apart:.0f}h apart). "
            f"Keeping {prelim} because the {region} slot anchors it; check the "
            f"published start, and pin _TIME_OVERRIDES if the feed is right.",
            file=sys.stderr,
        )
        return main, prelim
    new_main = _shift_hhmm(odds_start, _prelim_offset_hours(ev_name))
    print(
        f"WARNING: {ev_name} (loc={loc!r}) — prelims resolved to {prelim} ET "
        f"with no regional slot to verify it, and the odds feed disagrees by "
        f"{apart:.0f}h. Correcting to the odds feed: prelims {odds_start} ET, "
        f"main {new_main} ET. Add {loc!r} to _US_REGIONS or _INTL_REGION_SLOTS "
        f"so this card is anchored rather than inferred.",
        file=sys.stderr,
    )
    return new_main, odds_start


def _shift_hhmm(hhmm, hours):
    """"HH:MM" shifted by *hours*, wrapping at midnight."""
    h, m = (int(x) for x in hhmm.split(":")[:2])
    return f"{(h + hours) % 24:02d}:{m:02d}"


_odds_requests_remaining = None   # last x-requests-remaining seen from the Odds API
_odds_last_status = None          # last HTTP status seen from the Odds API

# What each odds provider did this run, keyed by quota bucket (#94). Persisted
# into odds-state.json so the NEXT run can skip a provider whose budget is spent
# instead of spending a call to rediscover that.
_provider_stats = {}


def note_provider_result(quota, source, status=..., remaining=..., bouts=...):
    """Record one provider's outcome for this run (#94).

    Called more than once per provider (once for the response, once for the
    parsed bout count), so only the fields explicitly passed are overwritten —
    a later call must never blank the status the earlier one recorded.
    """
    entry = _provider_stats.setdefault(quota, {"provider": source})
    entry["provider"] = source
    if status is not ...:
        entry["last_status"] = status
    if remaining is not ...:
        entry["requests_remaining"] = remaining
    if bouts is not ...:
        entry["bouts"] = bouts
    return entry


# What the odds feed actually LISTED this run, keyed by the card's ET date.
# Persisted into odds-state.json so write_status.py can tell "the book has posted
# no market for this card yet" from "it posted one and we failed to parse it" —
# two states the day-threshold heuristic (ODDS_EXPECTED_WITHIN_DAYS) could only
# guess at, which is why a card that crossed the threshold unpriced turned every
# run red on 2026-09-12 until the threshold itself was narrowed as a stopgap.
_market_dates = {}
# True once any provider this run failed, errored or was skipped. A partial view
# of the feed must not be published as a complete one — see record_market_state.
_market_partial = False


def _et_card_date(iso):
    """The ET calendar date ("YYYY-MM-DD") of a feed bout's start, or None.

    ET, not UTC: a Saturday-night US card commences after UTC midnight, so a UTC
    date would file half the season's main cards under the following day and
    never match the event dates data.js carries.
    """
    dt = _utc_iso_to_et(iso)
    return dt.strftime("%Y-%m-%d") if dt else None


def _raw_h2h_priced(fight):
    """True when the RAW payload carries a usable h2h price for this bout.

    Deliberately independent of _index_odds_api and _valid_odds. The whole point
    of this signal is to catch our own parser failing on a market that exists,
    so deriving it from the parser's output would make it blind to exactly that:
    a shape change upstream, or every line rejected as corrupt, would read as
    "no market posted" and excuse the parse failure it is meant to expose.
    """
    for bm in fight.get("bookmakers") or []:
        for mkt in bm.get("markets") or []:
            if mkt.get("key") != "h2h":
                continue
            prices = [o for o in (mkt.get("outcomes") or [])
                      if isinstance(o.get("price"), (int, float))]
            if len(prices) >= 2:
                return True
    return False


def note_market_dates(data, dates=None):
    """Record what the feed held for each ET card date, straight from the payload.

    Per date: `listed` bouts, `priced` bouts (a bookmaker has posted an h2h
    line), and the surnames of the priced ones. The names matter because the
    endpoint is the umbrella `mma_mixed_martial_arts` feed: a priced PFL bout on
    the same Saturday as an unpriced UFC card would otherwise read as evidence
    that our card had lines, and turn the run red for a market that was never
    posted. write_status intersects them with the card's own roster.

    Providers are merged by max rather than summed — the chain queries
    overlapping book sets, so two sources covering the same eleven bouts is
    eleven, not twenty-two.
    """
    dates = _market_dates if dates is None else dates
    for fight in data or []:
        d = _et_card_date(fight.get("commence_time"))
        if not d:
            continue
        cur = dates.setdefault(d, {"listed": 0, "priced": 0, "fighters": []})
        cur["_listed"] = cur.get("_listed", 0) + 1
        if _raw_h2h_priced(fight):
            cur["_priced"] = cur.get("_priced", 0) + 1
            for name in (fight.get("home_team", ""), fight.get("away_team", "")):
                ln = last_name(clean(name)) if name else ""
                if ln and ln not in cur["fighters"]:
                    cur["fighters"].append(ln)
    # Fold this provider's tallies in by max, then clear them for the next one.
    for counts in dates.values():
        counts["listed"] = max(counts["listed"], counts.pop("_listed", 0))
        counts["priced"] = max(counts["priced"], counts.pop("_priced", 0))
    return dates


def note_market_incomplete(why):
    """Mark this run's view of the feed as partial (a provider failed or was skipped)."""
    global _market_partial
    _market_partial = True
    print(f"Odds market snapshot: incomplete — {why}", file=sys.stderr)


def record_market_state(state, now, dates=None, partial=None):
    """Fold this run's market observations into the persisted odds state.

    Two runs are refused, both for the same reason — a snapshot downstream reads
    as the whole truth about what the books have posted, and a missing date is
    taken as "no market", so anything less than a complete view can excuse a
    real parse failure for as long as the snapshot stays fresh:

    - nothing observed at all (every provider failed, or all were skipped on a
      spent budget). Keeping the last good snapshot is safe; write_status ages
      it out and falls back to the day threshold.
    - a PARTIAL view. The providers cover deliberately different book sets, so
      a card priced only in the regions the failed provider covers would be
      absent from the surviving one's payload and read as unpriced. Timestamping
      that as fresh would hide the gap for the full staleness window.

    A partial view is still kept — as `markets_partial`, never as `markets`.
    It cannot say a card is UNpriced (the failed provider's regions are
    missing), but it is the only evidence left while the primary key's monthly
    quota is spent: that failure lasts until the reset, so the complete snapshot
    ages out after MARKET_SIGNAL_MAX_AGE_H and write_status would otherwise be
    back to guessing by date. It did exactly that on 2026-09-27 — primary spent
    since 09-24, backup pricing every run, and a lone announced bout 13 days out
    failed the run every 5 minutes. write_status reads the partial view only
    for that case; see partial_market_priced.
    """
    dates = _market_dates if dates is None else dates
    partial = _market_partial if partial is None else partial
    if not dates:
        return state
    snap = {d: dict(c) for d, c in sorted(dates.items())}
    if partial:
        print("Odds market snapshot: partial provider view — kept as "
              "markets_partial, not published as complete", file=sys.stderr)
        state["markets_partial"] = snap
        state["markets_partial_at"] = now.isoformat()
        return state
    state["markets"] = snap
    state["markets_at"] = now.isoformat()
    # A complete view supersedes any partial one.
    state.pop("markets_partial", None)
    state.pop("markets_partial_at", None)
    return state


def _fetch_odds_api(regions, source, api_key=None, quota="the-odds-api"):
    """One Odds API source adapter: fetch `regions` and return a tagged index.

    Returns an empty dict on a missing key, a non-200, a request error, or an
    empty payload — all of which the fallback chain treats the same way (the next
    source gets a chance to cover the bout).
    """
    api_key = ODDS_API_KEY if api_key is None else api_key
    if not api_key or not regions:
        return {}
    try:
        r = get_with_retry(
            ODDS_API_URL,
            label=f"odds {source}",
            params={
                "apiKey": api_key,
                "regions": regions,
                "markets": "h2h",
                "oddsFormat": "american",
            },
            timeout=15,
        )
        if r is None:
            return {}
        remaining = r.headers.get("x-requests-remaining")
        print(
            f"Odds API [{source}]: {r.status_code} | remaining: {remaining or '?'}",
            file=sys.stderr,
        )
        # Surface the quota so exhaustion is visible in the health report instead
        # of silently degrading into stale lines for weeks.
        global _odds_requests_remaining, _odds_last_status
        try:
            remaining_n = int(remaining) if remaining is not None else None
        except ValueError:
            remaining_n = None
        # The top-level odds-state fields describe the PRIMARY key's budget —
        # health.py and write_status.odds_budget_exhausted read them and must not
        # start seeing a backup key's quota. Per-provider detail goes to
        # _provider_stats instead (#94).
        if quota == "the-odds-api":
            _odds_last_status = r.status_code
            if remaining_n is not None:
                _odds_requests_remaining = remaining_n
        note_provider_result(quota, source,
                             status=r.status_code, remaining=remaining_n)
        if r.status_code != 200:
            note_market_incomplete(f"{source} returned {r.status_code}")
            return {}
        data = r.json()
    except Exception as e:
        print(f"Odds API [{source}] error: {e}", file=sys.stderr)
        note_provider_result(quota, source, status=None, remaining=None)
        note_market_incomplete(f"{source} errored")
        return {}
    idx = _index_odds_api(data, source)
    note_provider_result(quota, source, bouts=len(idx))
    # Read straight from the payload, not from idx — see _raw_h2h_priced.
    note_market_dates(data)
    return idx


# --- Odds API budget -------------------------------------------------------
#
# The Odds API is quota-metered per month. The scraper runs every 5 minutes
# during fight windows (see update.yml) and every run that injects no result
# falls through to a full rebuild, which called fetch_odds() unconditionally —
# ~144 fall-through runs per event weekend, two sources each. That is ~1,200
# calls/month against a 500/month tier: the quota died mid-July, every call
# after it returned non-200, and get_odds_with_fallback quietly reused the last
# good lines. That is how the Aug 8 card ended up showing Aug 1 odds for six
# days with four bouts never priced at all.
#
# Odds only need refreshing as a card approaches, and not at all once it starts
# (lines close; those runs only exist to pull results). Gate the pull on elapsed
# time instead of firing on every invocation.
ODDS_STATE_PATH = Path("odds-state.json")
# (days until the next card, minimum hours between pulls). First match wins.
ODDS_PULL_INTERVALS = (
    (0,   3),    # card is today      → lines all but closed, 3h is plenty
    (2,   2),    # card within 2 days → tightest cadence, replacements land here
    (7,   6),
    (30, 24),
)
ODDS_PULL_MAX_DAYS_OUT = 30   # nothing beyond this is priced yet — don't spend a call

# Proximity alone still overspends on a DORMANT card. #73: the quota died with
# five events sat at awaiting-card, because a card 2 days out is polled every 2h
# whether or not a single book has moved a number. Those calls buy nothing — the
# payload comes back byte-identical.
#
# So the cadence is proximity backed off by observed activity: each consecutive
# pull that returns lines identical to the previous one doubles the wait, capped.
# One moved number resets it to the tight proximity cadence immediately, which is
# the property that matters — backing off must never cost freshness on a card
# whose lines are actually live.
#
# The cap is deliberately low. This throttles a QUIET market, and a quiet market
# is exactly when a late line move is most worth catching; stretching a 2h
# cadence past 8h to save a handful of calls would trade the feature for the
# quota.
ODDS_IDLE_BACKOFF_MAX = 4


def odds_min_interval_hours(days_out):
    """Minimum hours between Odds API pulls given the next card's distance.

    None means "don't pull at all": no card in range to price.
    """
    if days_out is None or days_out < 0 or days_out > ODDS_PULL_MAX_DAYS_OUT:
        return None
    for limit, hours in ODDS_PULL_INTERVALS:
        if days_out <= limit:
            return hours
    return None


def odds_activity_multiplier(idle_pulls):
    """How far to stretch the proximity interval after `idle_pulls` dead pulls.

    Doubles per consecutive unchanged pull (1, 2, 4, ...) and stops at
    ODDS_IDLE_BACKOFF_MAX. Junk (None, negative, non-int) reads as "no idle
    history" and costs nothing: the multiplier is 1 and the proximity cadence
    stands unchanged.
    """
    try:
        n = int(idle_pulls)
    except (TypeError, ValueError):
        return 1
    if n <= 0:
        return 1
    return min(2 ** n, ODDS_IDLE_BACKOFF_MAX)


def odds_lines_digest(odds_index):
    """Fingerprint of the lines in a fetched odds index, or None if it is empty.

    Compared against the previous pull's digest to answer "did the market move?"
    without re-deriving the fighter-pair matching that get_odds_with_fallback
    already does. Only the pair and the two prices go in — `source` is excluded
    on purpose, so the fallback chain covering a bout from a different book (the
    same numbers, a different sportsbook) does not read as line movement.

    None for an empty index is load-bearing: a failed pull must never be recorded
    as "nothing moved", or a dead API key backs the cadence off to its maximum and
    the outage gets quieter the longer it lasts.
    """
    if not odds_index:
        return None
    parts = []
    for pair in sorted(odds_index):
        o = odds_index[pair]
        parts.append(f"{'|'.join(pair)}={o['f1_odds']}/{o['f2_odds']}")
    return hashlib.sha1(";".join(parts).encode("utf-8")).hexdigest()


def next_idle_pulls(previous_idle, prev_digest, new_digest):
    """The idle-pull count to persist after a pull.

    Unchanged lines increment it (a longer wait next time); any movement, or a
    first-ever pull, resets to 0. A pull that returned nothing (new_digest None)
    leaves the count untouched — see odds_lines_digest.
    """
    try:
        n = max(0, int(previous_idle))
    except (TypeError, ValueError):
        n = 0
    if new_digest is None:
        return n
    if prev_digest and new_digest == prev_digest:
        return n + 1
    return 0


def should_fetch_odds(now, last_at, days_out, idle_pulls=0):
    """True when enough time has passed to spend another Odds API call.

    A skipped pull is safe by construction: fetch_odds returns an empty index and
    get_odds_with_fallback keeps the lines already in data.js.
    """
    if os.environ.get("ODDS_FORCE") == "1":
        return True
    interval = odds_min_interval_hours(days_out)
    if interval is None:
        return False
    interval *= odds_activity_multiplier(idle_pulls)
    if not last_at:
        return True
    prev = _parse_ts(last_at)
    if not prev:
        return True
    return (now - prev) >= timedelta(hours=interval)


def _next_event_days_out(doc, now):
    """Whole days from today until the soonest event in data.js that isn't past.

    None when data.js lists no future event.
    """
    today = now.date()
    best  = None
    for ds in (ev.get("date", "") for ev in _doc_events(doc)):
        try:
            d = datetime.strptime(ds, "%Y-%m-%d").date()
        except ValueError:
            continue
        if d < today:
            continue
        if best is None or d < best:
            best = d
    return None if best is None else (best - today).days


def apply_pull_status(state, status, remaining):
    """Fold one pull's primary-key outcome into the odds state.

    Only a run that actually CALLED the primary may rewrite its status. Once the
    budget-aware skip (#94) exists an exhausted primary is never called again, so
    an unguarded write set last_status back to null while requests_remaining
    stayed 0 — and odds_budget_exhausted(), which needs 401/403 AND 0, then read
    "not exhausted". Every unpriced card would be filed as a parse failure and the
    workflow would go red every five minutes for a condition that self-heals at
    the monthly reset: exactly the August outage this repo already fixed once.

    Split out of step_build_events so the guard can be tested by driving the real
    write rather than by a test that restates it.
    """
    if status is not None:
        state["last_status"] = status
    if remaining is not None:
        state["requests_remaining"] = remaining
    return state


def load_odds_state():
    try:
        return json.loads(ODDS_STATE_PATH.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_odds_state(state):
    try:
        ODDS_STATE_PATH.write_text(
            json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    except Exception as e:
        print(f"Could not write {ODDS_STATE_PATH}: {e}", file=sys.stderr)


# --- odds lines for the other promotions ------------------------------------------
# The Odds API's umbrella MMA feed is one payload for every promotion it prices,
# and _index_odds_api already turns all of it into an index, but only the UFC
# cards' own bouts are ever read back out of it. extra.py (PFL, RIZIN, DWCS) can
# score the underdog bonus if it is handed the lines for ITS bouts, so every pull
# also leaves the whole index here: no extra call, no extra quota. As of
# 2026-09-29 the books list essentially only UFC (odds-state.json's markets
# block has no PFL / RIZIN / DWCS date), so today this file carries UFC lines
# and extra.py finds nothing to attach; the bonus switches itself on if that
# changes. Never fatal, never empties itself: a pull that returns nothing (a
# spent key) leaves the file alone.
ODDS_LINES_PATH = Path("odds-lines.json")
ODDS_LINES_KEEP_DAYS = 3


def _parse_iso_utc(s):
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(timezone.utc)
    except (TypeError, ValueError):
        return None


def record_odds_lines(odds_index, now, path=None):
    """Merge this pull's priced bouts into odds-lines.json. Returns the count kept.

    Lines already on file for a bout the pull didn't return are KEPT: providers
    cover different book sets, so a partial pull is missing bouts, not withdrawing
    them. A line is dropped only ODDS_LINES_KEEP_DAYS after its bout began (or,
    with no start time, after it was first seen). An unchanged line keeps its
    `seen_at`, so a pull that moved nothing writes nothing.
    """
    path = path or ODDS_LINES_PATH
    if not odds_index:
        return 0
    have = {}
    try:
        for line in json.loads(path.read_text(encoding="utf-8")).get("lines", []):
            have[tuple(sorted([str(line["a"]).lower(), str(line["b"]).lower()]))] = line
    except Exception:
        have = {}
    stamp = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    for pair, o in odds_index.items():
        new = {"a": o["f1_name"], "b": o["f2_name"], "a_odds": o["f1_odds"], "b_odds": o["f2_odds"],
               "commence_time": o.get("commence_time", "")}
        old = have.get(pair)
        if old and all(old.get(k) == new[k] for k in new):
            continue
        have[pair] = dict(new, seen_at=stamp)
    cutoff = now - timedelta(days=ODDS_LINES_KEEP_DAYS)
    kept = []
    for line in have.values():
        t = _parse_iso_utc(line.get("commence_time")) or _parse_iso_utc(line.get("seen_at"))
        if t is None or t >= cutoff:
            kept.append(line)
    kept.sort(key=lambda l: (l.get("commence_time") or "", l["a"], l["b"]))
    body = json.dumps({
        "about": "Priced bouts from the Odds API pull scrape.py already makes (all promotions it lists). "
                 "Read by extra.py to give PFL/RIZIN/DWCS bouts a line for the underdog bonus.",
        "lines": kept}, indent=1, ensure_ascii=False) + "\n"
    try:
        if not path.exists() or path.read_text(encoding="utf-8") != body:
            path.write_text(body, encoding="utf-8")
    except Exception as e:
        print(f"Could not write {path}: {e}", file=sys.stderr)
    return len(kept)


def fetch_odds_primary():
    """Primary source: US sportsbooks via The Odds API."""
    return _fetch_odds_api(ODDS_API_REGIONS_PRIMARY, f"the-odds-api:{ODDS_API_REGIONS_PRIMARY}")


def fetch_odds_secondary():
    """Secondary source: a different book set (us2/uk/eu/au) via The Odds API.

    Distinct coverage from the primary, so it both backstops an empty primary
    payload and adds cross-book lines for fights the US books haven't posted yet.
    Note this spends the SAME quota as the primary — see fetch_odds_backup_key
    and fetch_odds_espn for the sources that survive budget exhaustion.
    """
    return _fetch_odds_api(
        ODDS_API_REGIONS_SECONDARY, f"the-odds-api:{ODDS_API_REGIONS_SECONDARY}"
    )


def fetch_odds_backup_key():
    """Same API, a second account's key — an independent monthly quota (#94).

    Costs nothing when ODDS_API_KEY_SECONDARY is unset (the usual case): the
    provider returns an empty index and the chain moves on.
    """
    if not ODDS_API_KEY_SECONDARY:
        return {}
    return _fetch_odds_api(
        ODDS_API_REGIONS_PRIMARY,
        f"the-odds-api-backup:{ODDS_API_REGIONS_PRIMARY}",
        api_key=ODDS_API_KEY_SECONDARY,
        quota="the-odds-api-backup",
    )


# --- Provider registry and quota-aware selection (#94) ---------------------

class OddsProvider:
    """One source in the odds fallback chain.

    `quota` names the budget the provider spends, so providers sharing a key
    share an exhaustion state; `metered` marks whether it has a budget at all.
    """

    def __init__(self, name, fetch, quota=None, metered=True):
        self.name    = name
        self.fetch   = fetch
        self.quota   = quota or name
        self.metered = metered

    @property
    def __name__(self):          # keeps the existing "Odds source X" logging
        return self.name

    def __call__(self):
        return self.fetch()


# Ordered fallback chain. Higher-priority sources win; later ones only fill the
# fighter-pairs nobody above them covered (see fetch_odds). Append a provider
# here to register a new sportsbook/API.
ODDS_PROVIDERS = [
    OddsProvider("the-odds-api:primary",   fetch_odds_primary,    quota="the-odds-api"),
    OddsProvider("the-odds-api:secondary", fetch_odds_secondary,  quota="the-odds-api"),
    OddsProvider("the-odds-api:backup-key", fetch_odds_backup_key,
                 quota="the-odds-api-backup"),
]
# Back-compat alias: the chain used to be a plain list of callables.
ODDS_SOURCES = ODDS_PROVIDERS

# How long a spent quota bucket is skipped before it is probed again. The Odds
# API resets monthly, so the month rollover unblocks it too — the timer only
# exists so a plan upgrade or an early reset isn't ignored for weeks.
ODDS_QUOTA_RETRY_HOURS = 12


def provider_quota_state(state, quota):
    """The persisted record for one quota bucket ({} when there is none)."""
    providers = (state or {}).get("providers") or {}
    entry = providers.get(quota)
    return entry if isinstance(entry, dict) else {}


def quota_exhausted(pstate):
    """True when a bucket's last call reported a spent budget.

    The Odds API answers 401 for both a rejected key and a spent quota;
    x-requests-remaining tells them apart (0 = spent). A rejected key is a
    different failure and must keep being retried — it never self-heals, and
    quietly skipping it would hide the outage.
    """
    if not pstate:
        return False
    if pstate.get("last_status") == 429:
        return True
    rem = pstate.get("requests_remaining")
    return rem is not None and rem <= 0


def quota_blocked(pstate, now, retry_hours=ODDS_QUOTA_RETRY_HOURS):
    """True when a spent bucket is still inside its cooldown.

    Never blocks forever: a UTC month rollover (when the quota resets) or
    `retry_hours` since exhaustion, whichever comes first, re-opens it. An
    exhaustion with no recorded timestamp is probed rather than skipped, so a
    state file written by an older version can't mute a provider.
    """
    if not quota_exhausted(pstate):
        return False
    at = _parse_ts(pstate.get("exhausted_at"))
    if at is None:
        return False
    if (now.year, now.month) != (at.year, at.month):
        return False
    return (now - at) < timedelta(hours=retry_hours)


def select_odds_providers(providers, state, now):
    """The providers worth calling this run, in priority order (#94).

    Skipping a spent metered provider is the point: it stops the run burning
    time on calls that can only 401, and it is what lets the unmetered ESPN
    fallback actually price a card while the primary budget is gone.
    """
    picked = []
    for p in providers:
        pstate = provider_quota_state(state, getattr(p, "quota", getattr(p, "name", "")))
        if getattr(p, "metered", True) and quota_blocked(pstate, now):
            print(
                f"Odds provider {getattr(p, 'name', p)}: skipped — budget spent "
                f"(remaining {pstate.get('requests_remaining')}, since "
                f"{pstate.get('exhausted_at')})",
                file=sys.stderr,
            )
            continue
        picked.append(p)
    return picked


def record_provider_state(state, now, stats=None):
    """Fold this run's per-provider results into the persisted odds state (#94).

    Sets `exhausted_at` the first time a bucket reports a spent budget and
    clears it as soon as the bucket answers with quota again, which is what
    makes the skip in select_odds_providers self-healing.
    """
    stats = _provider_stats if stats is None else stats
    providers = dict((state or {}).get("providers") or {})
    # Forget buckets no provider spends any more. A retired provider's last
    # result would otherwise sit in the state file for good, reading exactly like
    # a live provider stuck at zero bouts — which is how the removed ESPN entry
    # looked the day after it was deleted.
    live = {p.quota for p in ODDS_PROVIDERS} | set(stats)
    for quota in list(providers):
        if quota not in live:
            print(f"Odds state: dropping retired provider {quota!r}", file=sys.stderr)
            providers.pop(quota)
    for quota, result in stats.items():
        prev  = providers.get(quota) if isinstance(providers.get(quota), dict) else {}
        entry = dict(prev)
        entry.update(result)
        entry["last_fetch_at"] = now.isoformat()
        if result.get("bouts"):
            entry["last_ok_at"] = now.isoformat()
        if quota_exhausted(entry):
            entry.setdefault("exhausted_at", now.isoformat())
        else:
            entry.pop("exhausted_at", None)
        providers[quota] = entry
    # Assign even when empty: pruning the last retired bucket with nothing to
    # record this run (a deployment with no keys configured) would otherwise
    # leave the stale map on disk and defeat the cleanup in the one case that
    # needs it. Only skip the write when there was nothing there to begin with.
    if providers or "providers" in (state or {}):
        state["providers"] = providers
    return state


def fetch_odds(sources=None, state=None, now=None):
    """Build the combined fighter-pair odds index by querying each source in
    priority order.

    Each source returns its own tagged index; entries are merged so the first
    source to cover a fighter-pair wins and later sources only fill the gaps. A
    source that fails or parses zero bouts contributes nothing, so the chain
    degrades gracefully instead of leaving a card with no lines (#14/#18). Every
    entry keeps a `source` attribution (see odds_source).

    Passing `state` (the persisted odds state) additionally skips providers whose
    budget is known to be spent, so the unmetered fallback gets its turn instead
    of the run stalling on a dead quota (#94).
    """
    sources = ODDS_PROVIDERS if sources is None else sources
    if state is not None:
        picked = select_odds_providers(sources, state, now or datetime.now(timezone.utc))
        if len(picked) < len(sources):
            note_market_incomplete(
                f"{len(sources) - len(picked)} provider(s) skipped on a spent budget")
        sources = picked
    combined = {}
    for src in sources:
        label = getattr(src, "__name__", str(src))
        try:
            idx = src()
        except Exception as e:
            print(f"Odds source {label} error: {e}", file=sys.stderr)
            note_market_incomplete(f"{label} raised")
            continue
        added = 0
        for pair, o in idx.items():
            if pair not in combined:
                combined[pair] = o
                added += 1
        print(
            f"Odds source {label}: +{added} new fights ({len(combined)} total)",
            file=sys.stderr,
        )
    if not combined:
        print("No odds from any source", file=sys.stderr)
    return combined


def _match_odds(odds_index, f1_name, f2_name):
    """Find the index entry for a bout by fuzzy name matching.

    Returns (entry, swapped) or (None, False). `swapped` is True when the entry's
    f1/f2 are reversed relative to the queried order.

    Orientation must come from the stored home/away names (f1_name aligns with
    f1_odds, f2_name with f2_odds) — NOT from the index key, which is sorted
    alphabetically. Using the sorted key swapped odds whenever alphabetical order
    differed from home/away order (e.g. "Sean O'Malley" sorts after "Aiemann
    Zahabi", flipping their moneylines).
    """
    f1l    = f1_name.lower()
    f2l    = f2_name.lower()
    f1last = last_name(f1_name)
    f2last = last_name(f2_name)

    def same(card_name, card_last, card_lower, feed_lower, feed_name):
        # last_name() is the last WHITESPACE token, so for a card that writes the
        # family name first it returns the given name — and keeps the hyphen.
        # "Choi Doo-ho" yields "doo-ho", which is a substring of no spelling the
        # feed uses ("Doo Ho Choi", "Dooho Choi"), so both his bout and Yoo
        # Joo-sang's sat at odds:null on UFC 331 while the ten bouts around them
        # priced fine — including Osman Diaz, a debutant, so the feed plainly
        # carried the card. The token comparison is order-independent and glues
        # split syllables, which is exactly the gap the substring rules leave.
        return (
            card_last in feed_lower
            or feed_lower in card_lower
            or card_lower in feed_lower
            or _names_denote_same_fighter(card_name, feed_name)
        )

    for o in odds_index.values():
        n1, n2 = o["f1_name"].lower(), o["f2_name"].lower()
        match_f1    = same(f1_name, f1last, f1l, n1, o["f1_name"])
        match_f2    = same(f2_name, f2last, f2l, n2, o["f2_name"])
        match_swap1 = same(f1_name, f1last, f1l, n2, o["f2_name"])
        match_swap2 = same(f2_name, f2last, f2l, n1, o["f1_name"])
        if match_f1 and match_f2:
            return o, False
        if match_swap1 and match_swap2:
            return o, True
    return None, False


def get_odds(odds_index, f1_name, f2_name):
    """Look up odds for a fight by fuzzy name matching. Returns {f1, f2} or None."""
    o, swapped = _match_odds(odds_index, f1_name, f2_name)
    if not o:
        return None
    if swapped:
        return {"f1": o["f2_odds"], "f2": o["f1_odds"]}
    return {"f1": o["f1_odds"], "f2": o["f2_odds"]}


def odds_source(odds_index, f1_name, f2_name):
    """Which registered source supplied this bout's odds, for per-event attribution."""
    o, _ = _match_odds(odds_index, f1_name, f2_name)
    return o.get("source") if o else None


def extract_existing_odds(doc):
    """The lines already on the published cards, kept for when the API has none."""
    existing = {}
    for f in _doc_fights(doc):
        odds = f.get("odds")
        if not odds or not all(type(odds.get(k)) is int for k in ("f1", "f2")):
            continue
        f1n, f2n = f["f1"]["name"], f["f2"]["name"]
        key = frozenset([last_name(f1n), last_name(f2n)])
        existing[key] = {"f1_name": f1n, "f2_name": f2n,
                         "f1_odds": odds["f1"], "f2_odds": odds["f2"]}
    print(f"Existing odds preserved: {len(existing)} fights", file=sys.stderr)
    return existing


def extract_recent_past_events(doc, now, seen):
    """
    Events already in data.js that fall within the last 30 days but are NOT yet
    in `seen` (already discovered from Wikipedia).

    Returns a list of 5-tuples (date, slug, name, venue, location) so that
    step_build_events can re-scrape them and preserve their results.
    """
    results = []
    cutoff  = now - timedelta(days=30)
    for ev in _doc_events(doc):
        ev_name, ev_date = ev["name"], ev["date"]
        # Prefer the slug persisted at discovery time (keeps diacritics the
        # ASCII-folded name has lost); fall back to deriving it from the name.
        slug = ev.get("slug") or ev_name.replace(" ", "_")
        if slug in seen:
            continue
        try:
            ed = datetime.strptime(ev_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        # Preserve recent past events through today. (The upcoming-events scraper
        # only sees events still on Wikipedia's "Scheduled" list, which drops them
        # the moment they finish — so just-completed cards must be preserved here,
        # or they vanish into a gap and their picks can no longer be scored.)
        if ed < cutoff or ed > now:
            continue
        seen.add(slug)
        results.append((ev_date, slug, ev_name, ev.get("venue", ""), ev.get("loc", "")))
        print(f"  Preserving past event: {ev_name} ({ev_date})", file=sys.stderr)
    return results


def update_results_archive(doc, now):
    """
    Maintain the permanent RESULTS_ARCHIVE var. EVENTS only keeps the last 30
    days, so finished events (and their results) eventually vanish — which
    silently breaks all-time scoring and any belt/title lineage in the
    frontend. While a past event is still in EVENTS its archive entry is
    re-snapshotted (so late result injections land), and entries are never
    deleted once the event ages out. Edits `doc` in place.
    """
    archive = doc.get("RESULTS_ARCHIVE")
    if archive is None:
        archive = {}
    elif not isinstance(archive, dict):
        print("Warning: RESULTS_ARCHIVE unusable — keeping current snapshot only", file=sys.stderr)
        archive = {}

    today   = now.strftime("%Y-%m-%d")
    changed = 0
    for ev in _doc_events(doc):
        if ev["date"] >= today:
            continue
        # `lbl` says which segment a bout belonged to. EVENTS only holds 30
        # days, so once a card ages out the archive is the only record of it —
        # and without the label the frontend cannot tell a main-card pick from
        # a prelim, which is what the leaderboard's main-card scope needs.
        # Older entries predate this and fall back to bout order (see
        # _pickInScope). A draw / no contest has no winner and is not archived.
        fights = [
            {"f1": f["f1"]["name"], "f2": f["f2"]["name"], "winner": f["winner"],
             "method": f.get("method", ""), "lbl": f.get("label", "")}
            for f in ev.get("fights", [])
            if f.get("state") == "post" and f.get("winner")
        ]
        if not fights:
            continue
        entry = {"name": ev["name"], "fights": fights}
        if archive.get(ev["date"]) != entry:
            changed += 1
        archive[ev["date"]] = entry

    if not archive:
        return
    if changed:
        print(f"Results archive: {changed} event(s) added/updated ({len(archive)} total)", file=sys.stderr)
    doc["RESULTS_ARCHIVE"] = archive


def report_unmatched_odds(odds_index, events):
    """Warn about priced bouts in the feed that matched no bout on any card.

    A bout showing odds:null has two very different causes — the bookmakers
    never posted a line, or they did and our name matching missed it — and the
    published data looks identical either way. That ambiguity cost a full
    debugging cycle on UFC 331's Choi Doo-ho and Yoo Joo-sang bouts, where
    nothing in the repo could distinguish the two. Reporting the leftovers makes
    the second case self-evident: an unmatched feed entry naming a fighter who
    IS on a card is a matcher bug, and the warning carries the feed's own
    spelling, which is the one thing the committed data never records.

    Advisory only, in the spirit of the WARN/BLOCK split — an unmatched entry is
    a data gap, and a card is routinely missing from the feed for honest reasons
    (a bout added after the last pull, a promotion the book doesn't cover).
    """
    if not odds_index:
        return
    matched = set()
    for ev in events:
        for fight in ev.get("fights", []):
            o, _ = _match_odds(
                odds_index, fight["f1"]["name"], fight["f2"]["name"])
            if o:
                matched.add((o["f1_name"], o["f2_name"]))
    leftover = [
        o for o in odds_index.values()
        if (o["f1_name"], o["f2_name"]) not in matched
    ]
    for o in leftover:
        print(
            f"::warning::Odds feed has a line for {o['f1_name']} vs "
            f"{o['f2_name']} ({o['source']}) that matched no bout on any card",
            file=sys.stderr,
        )
    if leftover:
        print(
            f"Odds: {len(leftover)} of {len(odds_index)} feed bout(s) matched "
            f"no card — see the warnings above",
            file=sys.stderr,
        )


def get_odds_with_fallback(odds_index, existing_odds, f1_name, f2_name):
    """Return live odds, falling back to the odds already embedded in the HTML.

    Both the live and fallback result are validated through _valid_odds before
    being returned — a corrupted value already in data.js must not survive into
    the next write just because the live API also returned bad data.
    """
    result = get_odds(odds_index, f1_name, f2_name)
    if result and _valid_odds(result["f1"], result["f2"]):
        return result
    key = frozenset([last_name(f1_name), last_name(f2_name)])
    o   = existing_odds.get(key)
    if not o:
        return None
    if last_name(f1_name) == last_name(o["f1_name"]):
        candidate = {"f1": o["f1_odds"], "f2": o["f2_odds"]}
    else:
        candidate = {"f1": o["f2_odds"], "f2": o["f1_odds"]}
    return candidate if _valid_odds(candidate["f1"], candidate["f2"]) else None

def _shrink_is_a_withdrawal(prev, card, parse_collapsed):
    """True when a card coming back shorter is roster churn, not a bad parse.

    Three things have to hold, and each one rules out a different way the old
    unconditional guard was right:

      * the parse produced something. An empty parse means the article flipped to
        a results table (or the fetch failed) and `card` is the one-bout
        title-regex stub — never a real card.
      * nothing on the existing card has been decided. Once results are injected
        the event is over or underway, which is exactly when Wikipedia rewrites
        the page; a shorter card then is the rewrite, not a cancellation.
      * the drop is small enough to be believable (health.believable_shrink,
        shared so the scraper and the publish gate cannot disagree about it).
    """
    if parse_collapsed:
        return False
    if any(f.get("winner") for f in prev):
        return False
    return believable_shrink(len(prev), len(card))


def reprice_card(card, odds_index, existing_odds):
    """Refresh the odds on an existing card in place; returns how many changed.

    Used when the regression guard keeps a previously-built card: the bouts are
    worth keeping, the prices on them are not. get_odds_with_fallback returns the
    line already in data.js when the feed has nothing for a bout, so a bout the
    guard saved never loses the price it already had.
    """
    repriced = 0
    for fight in card:
        fresh = get_odds_with_fallback(
            odds_index, existing_odds, fight["f1"]["name"], fight["f2"]["name"])
        if not fresh:
            continue
        if fresh != fight.get("odds"):
            repriced += 1
        fight["odds"] = fresh
    return repriced


# ---------------------------------------------------------------------------
# Fighter stats  (Wikipedia)
# ---------------------------------------------------------------------------
#
# UFCStats has answered every request with a JavaScript "Checking your
# browser" page since 2026-11-27, and it is the site's own block: the scraper
# no longer reads it at all (no solver, no browser-like headers). Record, bio
# and UFC fight history now come from the fighter's Wikipedia page, read
# through the MediaWiki API with WIKI_HDR, which is what Wikimedia's API rules
# ask for. Wikipedia carries no per-minute striking or grappling rates, so
# slpm/acc/td/tdd are carried over from the last good fetch, with
# ``rates_at`` saying when they were read and ``rates_stale`` set once the
# fighter has fought since (the app shows both). A fighter first seen after the
# switch has no rates until a licensed source is added.

# The Wikipedia page each card fighter links to, captured when a card is parsed
# ({{MMAevent bout}} lines link "[[Bruno Silva (fighter, born 1990)|Bruno
# Silva]]"). It is the strongest identity signal there is: the event page's
# editors already chose the right namesake. Keyed by the card name.
_CARD_WIKI_TITLES = {}

_WIKI_LINK_RE = re.compile(r"\[\[\s*([^\]|#]+?)\s*(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]")
_WIKI_BASE = "https://en.wikipedia.org/wiki/"

# The rate stats Wikipedia doesn't carry, kept from the last source that did.
STATS_RATE_KEYS = ("slpm", "acc", "td", "tdd")


def card_wiki_title(raw_line):
    """The article a card line links to ("[[Target|Shown]]" → "Target"), or ""."""
    m = _WIKI_LINK_RE.search(raw_line or "")
    if not m:
        return ""
    title = m.group(1).strip()
    # A red link to a page that would be a fighter's is still a title worth
    # trying; links into other namespaces (File:, Category:) are not.
    return "" if ":" in title else title


def remember_card_wiki_title(name, raw_line):
    """Note the article the card links *name* to; "" when the card names them
    without a link, which on Wikipedia means they have no article of their own."""
    if name:
        title = card_wiki_title(raw_line)
        if title or not _CARD_WIKI_TITLES.get(name):
            _CARD_WIKI_TITLES[name] = title


def wiki_title_from_url(url):
    """The article title in a Wikipedia URL we wrote, or ""."""
    url = url or ""
    if not url.startswith(_WIKI_BASE):
        return ""
    return requests.utils.unquote(url[len(_WIKI_BASE):]).replace("_", " ")


def wiki_url(title):
    return _WIKI_BASE + requests.utils.quote(title.replace(" ", "_"), safe="()_,'.-")


def is_wiki_fighter_page(wikitext):
    """True for an MMA fighter's article, False for a disambiguation page, a
    namesake who isn't a fighter, or a redirect stub."""
    if not wikitext or len(wikitext) < 200:
        return False
    head = wikitext[:4000].lower()
    if "{{disambiguation" in head or "{{hndis" in head or "{{dab" in head:
        return False
    low = wikitext.lower()
    return "{{mma record start" in low or (
        "infobox martial artist" in low
        and re.search(r"\|\s*(?:mma_?(?:[a-z]+_)?)?wins?\s*=\s*\d", low) is not None)


def _is_wiki_disambiguation(wikitext):
    head = (wikitext or "")[:4000].lower()
    return ("{{disambiguation" in head or "{{hndis" in head or "{{dab" in head
            or "may refer to" in head)


def wiki_fighter_link_from_disambiguation(name, wikitext):
    """The entry for *name* the fighter on a disambiguation page, or None.

    "Marco Tulio" is a list of footballers and one fighter; the fighter's line
    says so ("mixed martial artist", "(fighter)"), and its title must be the
    same name once accents and the bracketed qualifier are set aside.
    """
    want = _fold(name).lower().strip()
    for line in (wikitext or "").splitlines():
        ll = line.lower()
        if "mixed martial" not in ll and "fighter" not in ll and "mma" not in ll:
            continue
        for m in _WIKI_LINK_RE.finditer(line):
            title = m.group(1).strip()
            base = re.sub(r"\s*\([^)]*\)\s*$", "", title)
            if _fold(base).lower().strip() == want:
                return title
    return None


def _split_top(text, sep):
    """Split *text* on *sep* outside [[...]] and {{...}}."""
    out, cur, depth, i = [], [], 0, 0
    while i < len(text):
        two = text[i:i + 2]
        if two in ("[[", "{{"):
            depth += 1
            cur.append(two)
            i += 2
            continue
        if two in ("]]", "}}"):
            depth = max(0, depth - 1)
            cur.append(two)
            i += 2
            continue
        if depth == 0 and text.startswith(sep, i):
            out.append("".join(cur))
            cur = []
            i += len(sep)
            continue
        cur.append(text[i])
        i += 1
    out.append("".join(cur))
    return out


def _strip_refs(text):
    text = re.sub(r"<ref[^>]*/>", " ", text, flags=re.S)
    text = re.sub(r"<ref[^>]*>.*?</ref>", " ", text, flags=re.S)
    return re.sub(r"<!--.*?-->", " ", text, flags=re.S)


def _wiki_cell(raw):
    """One table cell: drop a 'style=... |' attribute prefix, keep the content."""
    parts = _split_top(raw, "|")
    if len(parts) > 1 and "=" in parts[0] and "[[" not in parts[0] and "{{" not in parts[0]:
        raw = "|".join(parts[1:])
    return raw.strip()


def _wiki_record_rows(wikitext):
    """The bouts in a fighter's MMA record table, newest first, as cell lists.

    Handles both layouts Wikipedia uses: one cell per line ("|Win") and inline
    ("| Win || 37–11 || ..."). Header rows ("! Res.") are skipped.
    """
    low = wikitext.lower()
    start = low.find("{{mma record start")
    if start < 0:
        return []
    end_m = re.search(r"\{\{\s*end\s*\}\}|\n\|\}", wikitext[start:], re.IGNORECASE)
    table = wikitext[start: start + end_m.start()] if end_m else wikitext[start:]
    table = _strip_refs(re.sub(r"<!--.*?-->", "", table, flags=re.S))
    rows = []
    chunks = re.split(r"\n\|-[^\n]*", table)
    # Some tables skip the "|-" before the first bout, so the first chunk holds
    # the template line and then that bout; keep what follows the template.
    chunks[0] = chunks[0].partition("\n")[2]
    for chunk in chunks:
        cells = []
        for line in chunk.split("\n"):
            s = line.strip()
            if not s or s.startswith("!"):
                cells = None if s.startswith("!") else cells
                if cells is None:
                    break
                continue
            if not s.startswith("|") or s.startswith("|}"):
                if cells:
                    cells[-1] += " " + s     # a cell wrapped onto the next line
                continue
            for part in _split_top(s[1:], "||"):
                cells.append(_wiki_cell(part))
        if cells and len(cells) >= 6:
            rows.append(cells)
    return rows


def _wiki_text(cell):
    return clean_wiki(cell or "").strip()


def _wiki_result(cell):
    t = _wiki_text(cell).lower()
    if not t:
        # The word can sit inside the marker template ("{{no2|Loss}}"), which
        # the cleaner drops along with the template.
        m = re.search(r"\b(win|loss|draw|nc|no contest)\b", (cell or "").lower())
        t = m.group(1) if m else ""
    if t.startswith("win"):
        return "win"
    if t.startswith("loss"):
        return "loss"
    if t.startswith("draw"):
        return "draw"
    if t.startswith("nc") or t.startswith("no contest"):
        return "nc"
    return ""


def _method_tags(method):
    """("KO/TKO", "TKO") — the res-tag method and the form-letter method."""
    m = method.upper()
    if "TKO" in m:
        return "KO/TKO", "TKO"
    if "KO" in m:
        return "KO/TKO", "KO"
    if "SUB" in m:
        return "Sub", "Sub"
    if "DEC" in m or "DRAW" in m:
        # A drawn bout reads "Draw (unanimous)" on Wikipedia; UFCStats tagged it
        # by its decision ("D M-Dec R3"), so it gets the same tag here.
        kind = ("U-Dec" if "UNANIMOUS" in m else "S-Dec" if "SPLIT" in m
                else "M-Dec" if "MAJORITY" in m else "Dec")
        return kind, "Dec"
    if "DQ" in m or "DISQUALIF" in m:
        return "DQ", "DQ"
    if "OVERTURNED" in m or "NO CONTEST" in m or m.startswith("NC"):
        return "NC", "NC"
    short = method.strip()[:8]
    return short, method.strip()[:3]


def _is_ufc_event(event_cell):
    t = _wiki_text(event_cell).upper()
    return "UFC" in t or "ULTIMATE FIGHTER" in t


WIKI_HISTORY_KEYS = ("form", "opp", "res", "ko", "sub")


def record_bouts(rec):
    """Bouts counted in a 'W-L-D' record (0 when it can't be read)."""
    nums = re.findall(r"\d+", rec or "")
    return sum(int(n) for n in nums[:3])


def merge_with_cached_record(name, s, prev):
    """*s* (a fresh Wikipedia read) checked against the cached entry *prev*.

    A read without a record keeps the cached one. A read whose record counts
    fewer bouts than the cached one comes from an article that hasn't caught
    up with this fighter's latest bouts (Yair Rodríguez's page read 20-5
    against 21-6 on 2026-12-05): the record and fight history we have are
    kept and only the bio fields are taken from it.
    """
    prev_rec = prev.get("rec", "")
    if not s.get("rec"):
        s["rec"] = prev_rec
    elif record_bouts(s["rec"]) < record_bouts(prev_rec):
        print(f"  Wiki page behind [{name}]: {s['rec']} < {prev_rec}", file=sys.stderr)
        for k in WIKI_HISTORY_KEYS:
            if k in prev:
                s[k] = prev[k]
        s["rec"] = prev_rec
    elif prev_rec and s["rec"] != prev_rec:
        print(f"  Record change [{name}]: {prev_rec} -> {s['rec']}", file=sys.stderr)
    return s


def wiki_table_record(wikitext):
    """'W-L-D' from the record column of the newest bout in the table, or ''.

    The table is edited with each result, while the infobox totals often lag a
    fight behind (Yair Rodríguez's read 20-5 against the table's 21-6 on
    2026-12-05), so this comes first. A no-contest count in brackets is left
    out, as the card's record does.
    """
    for cells in _wiki_record_rows(wikitext):
        if not _wiki_result(cells[0]):
            continue
        m = re.search(r"(\d+)\s*[–-]\s*(\d+)(?:\s*[–-]\s*(\d+))?", _fold_dashes(cells[1]))
        return f"{m.group(1)}-{m.group(2)}-{m.group(3) or 0}" if m else ""
    return ""


def _fold_dashes(cell):
    return re.sub(r"\{\{\s*nowrap\s*\|([^{}]*)\}\}", r"\1", cell or "", flags=re.I).replace("&ndash;", "–")


def wiki_fight_history(wikitext):
    """UFC bouts from a fighter's record table, in the shape UFCStats gave.

    Returns dict(form, opp, res, ko, sub, last_ufc) with the same meaning as the
    old UFCStats fields: only completed UFC bouts (W/L/D) are listed, newest
    first; ko/sub count UFC wins by that method; form keeps the last five.
    last_ufc is the newest UFC bout's date (or None). Bouts in other
    promotions are in the record ("rec"), not here, as before.
    """
    form, opp, res = [], [], []
    ko = sub = 0
    last_ufc = None
    for cells in _wiki_record_rows(wikitext):
        result = _wiki_result(cells[0])
        if result not in ("win", "loss", "draw"):
            continue
        if len(cells) < 6 or not _is_ufc_event(cells[4]):
            continue
        opp_name = re.sub(r"\s*\([^)]*\)\s*$", "", _wiki_text(cells[2])).strip()
        if not opp_name:
            continue
        method = _wiki_text(cells[3])
        tag_m, form_m = _method_tags(method)
        when = _record_row_date(_fold(cells[5]).lower()) if len(cells) > 5 else None
        rnd = _wiki_text(cells[6]) if len(cells) > 6 else ""
        letter = {"win": "W", "loss": "L", "draw": "D"}[result]
        bits = [letter]
        if tag_m:
            bits.append(tag_m)
        if rnd.isdigit():
            bits.append("R" + rnd)
        if when:
            bits.append(str(when.year))
            last_ufc = max(last_ufc, when) if last_ufc else when
        opp.append(opp_name)
        res.append(" ".join(bits))
        if len(form) < 5:
            form.append({"r": letter, "m": form_m})
        if result == "win":
            if tag_m == "KO/TKO":
                ko += 1
            elif tag_m == "Sub":
                sub += 1
    return {"form": form, "opp": opp, "res": res, "ko": ko, "sub": sub, "last_ufc": last_ufc}


def _infobox_value(wikitext, key):
    """A {{Infobox martial artist}} field's raw value on its own line, or ""."""
    m = re.search(r"^\s*\|\s*" + key + r"\s*=\s*(.*?)\s*$", wikitext, re.IGNORECASE | re.MULTILINE)
    return _strip_refs(m.group(1)).strip() if m else ""


def wiki_dob(wikitext):
    """'Oct 17, 1989' (UFCStats' format) from birth_date, or ""."""
    raw = _infobox_value(wikitext, "birth_date")
    m = re.search(r"\{\{\s*birth[ _]date(?:[ _]and[ _]age)?\s*((?:\|[^|}]*)+)\}\}", raw, re.IGNORECASE)
    if m:
        nums = [p.strip() for p in m.group(1).split("|") if re.fullmatch(r"\s*\d{1,4}\s*", p)]
        if len(nums) >= 3:
            try:
                return date(int(nums[0]), int(nums[1]), int(nums[2])).strftime("%b %d, %Y")
            except ValueError:
                return ""
    txt = clean_wiki(raw)
    for fmt_re, order in ((r"([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})", "mdy"),
                          (r"(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})", "dmy")):
        mm = re.search(fmt_re, txt)
        if mm:
            mon, d, y = (mm.group(1), mm.group(2), mm.group(3)) if order == "mdy" else (
                mm.group(2), mm.group(1), mm.group(3))
            mo = MONTH_MAP.get(mon.lower()[:3]) or MONTH_MAP.get(mon.lower())
            if mo:
                try:
                    return date(int(y), mo, int(d)).strftime("%b %d, %Y")
                except ValueError:
                    return ""
    return ""


def _convert_args(raw):
    m = re.search(r"\{\{\s*(?:convert|cvt)\s*\|([^}]*)\}\}", raw, re.IGNORECASE)
    return [p.strip() for p in m.group(1).split("|")] if m else []


def wiki_height(wikitext):
    """'5\\' 10"' (UFCStats' format) from height, or ""."""
    raw = _infobox_value(wikitext, "height")
    if not raw:
        return ""
    inches = None
    m = re.search(r"\{\{\s*height\s*\|([^}]*)\}\}", raw, re.IGNORECASE)
    if m:
        kv = dict(p.split("=", 1) for p in m.group(1).split("|") if "=" in p)
        kv = {k.strip().lower(): v.strip() for k, v in kv.items()}
        try:
            if "ft" in kv:
                inches = float(kv["ft"]) * 12 + float(kv.get("in") or 0)
            elif "m" in kv:
                inches = float(kv["m"]) * 100 / 2.54
            elif "cm" in kv:
                inches = float(kv["cm"]) / 2.54
        except ValueError:
            inches = None
    else:
        a = _convert_args(raw)
        try:
            if len(a) >= 4 and a[1] == "ft" and a[3] == "in":
                inches = float(a[0]) * 12 + float(a[2])
            elif len(a) >= 2 and a[1] == "ft":
                inches = float(a[0]) * 12
            elif len(a) >= 2 and a[1] == "cm":
                inches = float(a[0]) / 2.54
            elif len(a) >= 2 and a[1] == "m":
                inches = float(a[0]) * 100 / 2.54
        except ValueError:
            inches = None
        if inches is None:
            mm = re.search(r"(\d)\s*(?:ft|′|')\s*(\d{1,2}(?:\.\d)?)?", clean_wiki(raw))
            if mm:
                inches = int(mm.group(1)) * 12 + float(mm.group(2) or 0)
    if not inches or not 48 <= inches <= 90:
        return ""
    total = int(round(inches))
    return f"{total // 12}' {total % 12}\""


def wiki_reach(wikitext):
    """'74"' (UFCStats' format) from reach, or ""."""
    raw = _infobox_value(wikitext, "reach")
    if not raw:
        return ""
    inches = None
    a = _convert_args(raw)
    try:
        if len(a) >= 2 and a[1] == "in":
            inches = float(a[0])
        elif len(a) >= 2 and a[1] == "cm":
            inches = float(a[0]) / 2.54
    except ValueError:
        inches = None
    if inches is None:
        mm = re.search(r"(\d{2}(?:\.\d)?)\s*(?:in\b|inches|″|\")", clean_wiki(raw))
        if mm:
            inches = float(mm.group(1))
    if not inches or not 50 <= inches <= 95:
        return ""
    return f"{int(round(inches))}\""


def wiki_stance(wikitext):
    raw = clean_wiki(_infobox_value(wikitext, "stance"))
    raw = re.sub(r"\s*\(.*?\)\s*", " ", raw).strip()
    for known in ("Orthodox", "Southpaw", "Switch", "Open Stance", "Sideways"):
        if known.lower() in raw.lower():
            return known
    return ""


def resolve_fighter_wiki_page(name, cached_url=None, force=False):
    """(title, wikitext) of *name*'s Wikipedia article, or (None, "").

    Tried in order: the page the card links to, the page cached last time
    (skipped on ``force``), the bare name, then "Name (fighter)". The last two
    are guesses, so they're skipped when a card names the fighter without a
    link: Wikipedia links every fighter who has an article, so a page found at
    that name would be a namesake's. Only an MMA fighter's article is accepted,
    and a disambiguation page is followed only to its fighter entry.
    """
    tried = []
    guesses = () if name in _CARD_WIKI_TITLES and not _CARD_WIKI_TITLES[name] else (
        name, f"{name} (fighter)")
    for title in (_CARD_WIKI_TITLES.get(name),
                  None if force else wiki_title_from_url(cached_url), *guesses):
        if not title or title in tried:
            continue
        tried.append(title)
        wt = fetch_wikitext(title.replace(" ", "_"), follow_redirects=True)
        if is_wiki_fighter_page(wt):
            return title, wt
        if _is_wiki_disambiguation(wt):
            pick = wiki_fighter_link_from_disambiguation(name, wt)
            if pick and pick not in tried:
                tried.append(pick)
                wt = fetch_wikitext(pick.replace(" ", "_"), follow_redirects=True)
                if is_wiki_fighter_page(wt):
                    return pick, wt
    return None, ""


def fetch_fighter_stats(name, cached_url=None, prev=None, force=False):
    """Stats for one fighter from Wikipedia, shaped like the old UFCStats entry.

    *prev* is the cached entry: its striking/grappling rates are carried over
    (Wikipedia has none) with ``rates_at`` naming when they were read. Returns a
    dict, or None when no fighter article was found or it couldn't be read, in
    which case the caller keeps what it had.
    """
    prev = prev or {}
    try:
        print(f"  Wiki stats [{name}]", file=sys.stderr)
        title, wt = resolve_fighter_wiki_page(name, cached_url=cached_url, force=force)
        if not title:
            print(f"  Wiki stats: no fighter article for {name}", file=sys.stderr)
            return None
        hist = wiki_fight_history(wt)
        out = {
            "rec": wiki_table_record(wt) or _wiki_record(wt),
            "ht": wiki_height(wt), "rch": wiki_reach(wt),
            "stn": wiki_stance(wt), "dob": wiki_dob(wt),
            "ko": hist["ko"], "sub": hist["sub"],
            "form": hist["form"], "opp": hist["opp"], "res": hist["res"],
            "url": wiki_url(title),
        }
    except Exception as e:  # a parse bug must never cost the run its commit
        print(f"  Wiki stats error for {name}: {e}", file=sys.stderr)
        return None
    if not out["rec"] and not out["opp"]:
        print(f"  Wiki stats: {title!r} has no readable record; keeping cached stats",
              file=sys.stderr)
        return None
    # Never trade a known bio field for a blank one: an infobox can omit a
    # field UFCStats had (stance, mostly).
    for k in ("ht", "rch", "stn", "dob"):
        if not out[k] and prev.get(k):
            out[k] = prev[k]
    carry_rates(out, prev, hist["last_ufc"])
    print(
        f"  Stats {name}: rec={out['rec']} ht={out['ht']!r} rch={out['rch']!r} "
        f"form={len(out['form'])} opp={len(out['opp'])} rates={'slpm' in out}",
        file=sys.stderr,
    )
    return out


def carry_rates(out, prev, last_ufc):
    """Copy slpm/acc/td/tdd from *prev* into *out*, dated by ``rates_at``.

    The date is the one already on the rates, or for a UFCStats-era entry the
    day it was fetched. ``rates_stale`` is set once the fighter has had a UFC
    bout after that date, since the career averages no longer include it.
    """
    if not any(k in prev for k in STATS_RATE_KEYS):
        return
    for k in STATS_RATE_KEYS:
        if k in prev:
            out[k] = prev[k]
    at = prev.get("rates_at") or (
        (prev.get("fetched_at") or "")[:10] if "ufcstats.com" in (prev.get("url") or "") else "")
    if at:
        out["rates_at"] = at
        try:
            if last_ufc and last_ufc > date.fromisoformat(at):
                out["rates_stale"] = True
        except ValueError:
            pass


_NAME_SUFFIXES = {"jr", "sr", "ii", "iii", "iv", "v"}


def _name_tokens(name):
    """Clean → accent-fold → split on spaces/hyphens/dots → drop generational
    suffixes. The normalised token list used to align card names with UFCStats."""
    s = clean(name).lower().replace(".", " ").replace("-", " ")
    return [t for t in s.split() if t and t not in _NAME_SUFFIXES]


def _name_token_variants(tokens):
    """*tokens*, plus every variant with one adjacent pair glued together.

    An East Asian given name is written three ways for the same fighter —
    "Doo-ho", "Doo Ho", "Dooho" — and UFCStats files them under the glued one.
    Splitting on the hyphen (or the space) leaves two tokens where the row has
    one, and that breaks the surname check below rather than merely loosening
    it: the card's "Choi Doo-ho" reduces to {choi, doo, ho} and his UFCStats row
    "Dooho Choi" to {dooho, choi}, so the two share no surname to pin identity
    on and he matched nothing at all — a blank record on a main-card fight, with
    no alias entry able to help because the split is systematic, not per-fighter.
    Gluing the pieces back gives {choi, dooho}: an exact set match, either order.

    Only adjacent pieces are glued, one pair at a time, and the glued lists are
    offered *alongside* the plain one, never instead of it — so every name that
    matched before still matches, and a glued token still has to land exactly on
    a token from the other side to count.
    """
    out = [tokens]
    for i in range(len(tokens) - 1):
        out.append(tokens[:i] + [tokens[i] + tokens[i + 1]] + tokens[i + 2:])
    return out


def _names_denote_same_fighter(a, b, strict=False):
    """True when two FULL fighter names denote one person, order-independently.

    _name_tokens_match takes UFCStats' split (first, last) columns; the odds feed
    gives a single string per fighter, so this is the same comparison over two
    whole names. Both sides get the glued-syllable variants, which is what lets
    the card's "Choi Doo-ho" meet the feed's "Doo Ho Choi" or "Dooho Choi".
    """
    ta, tb = _name_tokens(a), _name_tokens(b)
    if not ta or not tb:
        return False
    return any(
        _token_lists_match(x, y, strict)
        for x in _name_token_variants(ta)
        for y in _name_token_variants(tb)
    )


def _name_tokens_match(row_first, row_last, target_name, strict=False):
    """Match a UFCStats (first, last) row against a card name.

    UFCStats stores first/last separately and files particle surnames under the
    particle ("Du Plessis", "De Ridder"), keeps generational suffixes, lists some
    names in the opposite order, and glues multi-syllable given names into one
    word. The old rule (row last-name == the card's *last token*) silently missed
    all of those. Here both sides are reduced to a normalised token list and
    matched order-independently, while still requiring the surname to line up so
    distinct fighters aren't conflated.
    """
    t_base   = _name_tokens(target_name)
    row_base = _name_tokens(row_first) + _name_tokens(row_last)
    if not t_base or not row_base:
        return False
    return any(
        _token_lists_match(t, row, strict)
        for t in _name_token_variants(t_base)
        for row in _name_token_variants(row_base)
    )


def _token_lists_match(t, row, strict=False):
    """One normalised token list against another. See _name_tokens_match.

    ``strict`` drops the two-letter given-name rule and keeps only a given name
    that equals or wholly prefixes the other (Jon/Jonathan). The loose rule is
    what bridges Joe/Joseph and Mike/Michael, but it also reads Alex and Alice
    as one name: Alice Pereira was handed Alex Pereira's UFCStats page (record,
    age, height, opponents) on the 2026-10-10 card. The old UFCStats search used
    the strict reading to choose between candidates, never to refuse a lone one.
    """
    # Exact token set (any order): particle surnames, suffixes, reversed order.
    if set(t) == set(row):
        return True
    # Otherwise BOTH sides must end on the same surname, and a given name must
    # be compatible (Jon/Jonathan, Saint/St.); extra given names are ignored so
    # a dropped one (UFCStats "Ian Garry" vs card "Ian Machado Garry") matches.
    #
    # The surname has to be the last token on each side, not merely present
    # somewhere in the other list. "Appears anywhere" reads a family-name-first
    # name's GIVEN name as its surname and then finds it among the other name's
    # given names: "Choi Doo-ho" matched "Doo Ho Kim" on a surname of "ho" plus
    # a shared "doo", so a stale or replacement bout in the odds feed could hand
    # Kim's prices to Choi's fight, and a UFCStats row for Kim was a candidate
    # for Choi's record. Requiring the two to line up costs nothing the dropped
    # -given-name cases need — those are Western order on both sides, where the
    # last token really is the family name.
    surname = t[-1]
    if surname != row[-1]:
        return False
    if len(t) == 1:
        return True
    givens_t   = [x for x in t   if x != surname]
    givens_row = [x for x in row if x != surname]
    if strict:
        return any(a.startswith(b) or b.startswith(a)
                   for a in givens_t for b in givens_row)
    return any(
        a == b or a.startswith(b[:2]) or b.startswith(a[:2])
        for a in givens_t
        for b in givens_row
    )


# UFCStats detail ids that belong to a NAMESAKE of the card's fighter, keyed by
# the card name clean()ed + lowercased. A blocked id is never chosen by search,
# and a cached entry pointing at one is dropped so the fighter is searched
# afresh (or left without stats) rather than carrying another man's numbers.
_UFCSTATS_NOT_THIS_FIGHTER = {
    # Adesanya vs. Kopylov (2026-12-05): the cache had Bruno Gustavo da Silva
    # (flyweight, 15-9-2 per UFC.com, born 1990) on a 1995-born namesake's page
    # with one fight (vs. George Mangos), so the card showed 8-1-0 and his model
    # inputs, FightBot notes and fantasy card were the other man's.
    "bruno gustavo da silva": ("0d68c7bfdff1dc34",),
}


def _ufcstats_blocked(name, href):
    """True when *href* is a UFCStats page known to be a namesake of *name*."""
    blocked = _UFCSTATS_NOT_THIS_FIGHTER.get(clean(name or "").lower(), ())
    tail = (href or "").rstrip("/").rsplit("/", 1)[-1]
    return bool(tail) and tail in blocked


def _norm_name(n):
    """Last name, lowercased, accents stripped — for rematch cross-reference."""
    n = unicodedata.normalize("NFD", n)
    n = "".join(c for c in n if unicodedata.category(c) != "Mn")
    parts = n.strip().split()
    return parts[-1].lower() if parts else ""


def _norm_full(n):
    """Full name, lowercased, accents stripped, whitespace-collapsed. Used for
    opponent-history rematch matching, where last-name-only comparison conflates
    distinct fighters who happen to share a surname."""
    n = unicodedata.normalize("NFD", n)
    n = "".join(c for c in n if unicodedata.category(c) != "Mn")
    return " ".join(n.lower().split())


def _wiki_rematch(wikitext, f1_name, f2_name):
    """Return True if the wikitext mentions a rematch between both fighters."""
    if not wikitext:
        return False
    # Search original text case-insensitively; use lowercased text for name matching
    wl = wikitext.lower()
    f1l = _norm_name(f1_name)
    f2l = _norm_name(f2_name)
    pattern = r'\b(rematch|re\-match|trilogy|rubber\s+match|II)\b'
    for m in re.finditer(pattern, wikitext, re.IGNORECASE):
        window = wl[max(0, m.start() - 1000): m.end() + 1000]
        if f1l in window and f2l in window:
            return True
    return False


def _record_row_date(row_l):
    """The bout date of a (folded, lower-cased) record row, or None.

    References are dropped first: a cited preview can predate the fight, and
    reading its date made a just-finished first meeting look like an earlier one
    (Codex on #281). The row's own {{dts|...}} cell is the bout date, numeric or
    named month ({{dts|2026|aug|15}}, as parse_date_wiki accepts); failing that,
    the earliest plain date left in the row.
    """
    row_l = re.sub(r'<ref[^>]*/>', ' ', row_l)
    row_l = re.sub(r'<ref[^>]*>.*?</ref>', ' ', row_l, flags=re.S)
    row_l = re.sub(r'\{\{\s*cite[^{}]*\}\}', ' ', row_l)

    def mk(y, mo, d):
        try:
            return date(int(y), int(mo), int(d))
        except ValueError:
            return None

    # Named options ({{dts|format=dmy|2026|March|28}}) come before the date.
    row_l = re.sub(r'(\{\{\s*dts\s*)((?:\|\s*[a-z]+\s*=[^|}]*)+)', r'\1', row_l)
    for y, mo, d in re.findall(r'\{\{\s*dts\s*\|\s*(\d{4})\s*\|\s*([a-z]+|\d{1,2})\s*\|\s*(\d{1,2})', row_l):
        mo = MONTH_MAP.get(mo) if mo.isalpha() else mo
        got = mk(y, mo, d) if mo else None
        if got:
            return got
    found = [mk(y, mo, d) for y, mo, d in re.findall(r'\b(\d{4})-(\d{2})-(\d{2})\b', row_l)]
    for mon, d, y in re.findall(r'\b([a-z]+)\.?\s+(\d{1,2}),?\s+(\d{4})\b', row_l):
        if mon in MONTH_MAP:
            found.append(mk(y, MONTH_MAP[mon], d))
    for d, mon, y in re.findall(r'\b(\d{1,2})\s+([a-z]+)\.?\s+(\d{4})\b', row_l):
        if mon in MONTH_MAP:
            found.append(mk(y, MONTH_MAP[mon], d))
    found = [f for f in found if f]
    return min(found) if found else None


def _fighter_wiki_past_fight(wikitext, opp_name, before=None, today=None):
    """Return True if the fighter's Wikipedia fight record section shows a past result against opp_name.

    before (the bout's own card date): only a meeting dated at least two days
    earlier counts. Once a card is over, both fighters' records list THAT bout,
    so without it every finished first meeting read as a rematch: Tsarukyan vs
    Ruffy and Pitbull vs Choi (UFC 331), Heili vs Castaneda (2026-09-26), and all
    four Hooker vs Parnasse bouts badged REMATCH. A row with no readable date is
    trusted only for a card still to come, whose own bout can't be listed yet.
    """
    if not wikitext:
        return False
    # Normalize name parts (accent-strip + lowercase). The record text gets the
    # same treatment below: it spells opponents as Wikipedia does ("Jiří
    # Procházka"), so folding only the name we search for never matched an
    # accented opponent at all.
    def _fold(t):
        t = unicodedata.normalize("NFD", t)
        return "".join(c for c in t if unicodedata.category(c) != "Mn").lower()
    parts = _fold(opp_name).strip().split()
    last_l = parts[-1] if parts else ""
    first_l = parts[0] if len(parts) > 1 else ""
    if not last_l:
        return False
    # Locate the professional/MMA record section
    m = re.search(
        r'==\s*(?:Professional record|Mixed martial arts record|MMA record|Career statistics)\s*==',
        wikitext, re.IGNORECASE,
    )
    if not m:
        return False
    # Extract just that section (up to the next == heading)
    nxt = re.search(r'\n==\s*\w', wikitext[m.end():])
    section = _fold(wikitext[m.start(): m.end() + nxt.start() if nxt else len(wikitext)])

    if last_l not in section:
        return False

    # Split into individual table rows (separated by |-) and require BOTH
    # a result keyword AND the opponent name to appear in the SAME row.
    result_pat = re.compile(r'\b(win|loss|draw|no contest|nc)\b', re.IGNORECASE)
    for row in re.split(r'\|\-', section):
        row_l = row.lower()
        if last_l not in row_l:
            continue
        if not result_pat.search(row):
            continue
        # Disambiguate common last names (e.g. "Pereira", "Silva", "Santos") by
        # requiring the full first name to also appear near the last name in the row.
        if first_l:
            idx = row_l.find(last_l)
            context = row_l[max(0, idx - 80): idx + len(last_l) + 80]
            if first_l not in context:
                continue
        if before is not None:
            fought = _record_row_date(row_l)
            if fought is None:
                if today is None or before <= today:
                    continue
            elif fought > before - timedelta(days=2):
                continue
        return True
    return False


def _wiki_record(wikitext):
    """Derive a 'W-L-D' record from a fighter's Wikipedia page.

    Most pages today split the record by method, in the infobox
    (``mma_ko_win``, ``mma_sub_win`` … ``mma_draw``) and in {{MMArecordbox}}
    (``ko-wins``, ``sub-losses`` …), so the totals are the sums; older pages
    give ``wins`` / ``losses`` / ``draws`` (or ``mma_win``) directly. Returns ''
    when no record fields can be found (no infobox, or a non-fighter page).
    """
    if not wikitext:
        return ""

    def num(key):
        # Anchor on the '|' so 'wins' doesn't also match 'amateur wins'.
        m = re.search(r'\|\s*(?:' + key + r')\s*=\s*(\d+)', wikitext, re.IGNORECASE)
        return int(m.group(1)) if m else None

    def total(keys):
        vals = [num(k) for k in keys]
        return None if all(v is None for v in vals) else sum(v or 0 for v in vals)

    methods = ("ko", "sub", "dec", "dq", "other")
    for w, l, d in (
        (r"mma_?wins?", r"mma_?loss(?:es)?", r"mma_?draws?"),
        (r"wins", r"losses", r"draws"),
    ):
        wins, losses = num(w), num(l)
        if wins is not None and losses is not None:
            return f"{wins}-{losses}-{num(d) or 0}"
    for win_k, loss_k, draw_k in (
        ([f"mma_{m}_win" for m in methods], [f"mma_{m}_loss" for m in methods], ["mma_draw"]),
        ([f"{m}-wins" for m in methods], [f"{m}-losses" for m in methods], ["draws"]),
    ):
        wins, losses = total(win_k), total(loss_k)
        if wins is not None or losses is not None:
            return f"{wins or 0}-{losses or 0}-{total(draw_k) or 0}"
    return ""


# Layer 4's verdict per bout, kept across runs. A full rebuild re-checks every
# listed bout (~150 across 12 cards), and Layer 4 fetches the fighters' own
# Wikipedia pages to do it: 171 fetches, 175s of a 207s scrape on 2026-10-04,
# repeated every run for answers that almost never change. Combined with the
# stats budget that pushed runs past the 5-minute dispatch, so they were
# cancelled having committed nothing. Only this layer's own verdict is cached
# (never data.js's final `rematch` flag, which other layers also set), it
# expires after REMATCH_CACHE_TTL_H so a Wikipedia edit is picked up, and a
# verdict built on a fetch that failed for a reason other than a missing page is
# never stored.
REMATCH_CACHE_FILE = Path("rematch-cache.json")
REMATCH_CACHE_TTL_H = 24
# Bump when Layer 4's matching changes, so verdicts made the old way are
# re-checked instead of standing for up to a day. 2: redirects followed and the
# record text accent-folded (2026-10-04).
REMATCH_CACHE_VER = 3  # 3: keyed by card date, only earlier meetings count


def load_rematch_cache(path=REMATCH_CACHE_FILE):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_rematch_cache(cache, now, path=REMATCH_CACHE_FILE):
    """Write the cache, dropping expired entries so the file stays bounded."""
    keep = {k: v for k, v in cache.items() if _rematch_cache_fresh(v, now)}
    Path(path).write_text(json.dumps(keep, sort_keys=True, indent=0), encoding="utf-8")


def _rematch_key(f1, f2):
    return "|".join(sorted([asc(f1).strip().lower(), asc(f2).strip().lower()]))


def _rematch_cache_fresh(entry, now):
    try:
        # A damaged committed entry (a list, a string, null) is just stale: it
        # must never raise out of here and abort the scrape.
        if not isinstance(entry, dict) or entry.get("ver") != REMATCH_CACHE_VER:
            return False
        return now - datetime.fromisoformat(entry["at"]) < timedelta(hours=REMATCH_CACHE_TTL_H)
    except (KeyError, TypeError, ValueError):
        return False


def _rematch_layer4(f1, f2, cache, now, ev_date=None):
    """Layer 4: do BOTH fighters' Wikipedia records show an EARLIER bout? Cached.

    ev_date is the card's date (YYYY-MM-DD); it is part of the key, since the
    same pair on a later card is a different question.
    """
    before = None
    if ev_date:
        try:
            before = datetime.strptime(ev_date, "%Y-%m-%d").date()
        except ValueError:
            before = None
    key = _rematch_key(f1, f2) + (f"@{ev_date}" if before else "")
    hit = cache.get(key)
    if hit is not None and _rematch_cache_fresh(hit, now):
        return bool(hit.get("v"))
    s1, s2 = f1.replace(" ", "_"), f2.replace(" ", "_")
    fw1 = fetch_wikitext(s1, follow_redirects=True)
    verdict, definite = False, bool(fw1) or s1 in _WIKI_MISSING
    today = now.date()
    if _fighter_wiki_past_fight(fw1, f2, before, today):
        time.sleep(0.5)
        fw2 = fetch_wikitext(s2, follow_redirects=True)
        verdict = _fighter_wiki_past_fight(fw2, f1, before, today)
        definite = bool(fw2) or s2 in _WIKI_MISSING
    if definite:
        cache[key] = {"v": verdict, "at": now.isoformat(), "ver": REMATCH_CACHE_VER}
    return verdict


def fetch_wiki_record(name):
    """Fetch a fighter's Wikipedia page and return their 'W-L-D' record (or '')."""
    return _wiki_record(fetch_wikitext(name.replace(" ", "_")))


# How often a cached fighter is re-validated from UFCStats, and how long we wait
# before retrying one whose fetch failed. The record and opponent list are the
# only fields that silently go wrong (a stale/incorrect record freezes forever,
# an empty opponent list breaks rematch detection), so entries are refreshed on
# a cadence rather than cached once and trusted indefinitely.
STATS_REFRESH_DAYS = 14   # re-validate a cached fighter (record + opponents) this often
STATS_RETRY_DAYS   = 3    # cooldown before retrying a fighter whose fetch failed
# ...except for fighters on an imminent card, who are retried every run. The flat
# 3-day cooldown was silently fatal: Carlos Diego Ferreira and Jose Luiz both
# failed their lookup on Aug 6 for a card on Aug 8, so the cooldown ran to Aug 9
# and they were structurally guaranteed to show a blank record right through the
# event. Close to a card, a wasted retry costs one request; a blank record costs
# the card.
STATS_URGENT_DAYS  = 7    # a card this close retries failures + refreshes every run
# Wall-clock budget for the stats loop, so a run always finishes and commits.
# update.yml cancels an in-progress run when the next is dispatched (every ~5
# min on a card day), so a run that outlasts that saves nothing, and the next
# one starts the same work over. The one-time "res" backfill (#258) queued every
# booked fighter at ~2s each and froze every data update, the UFC card's
# included, from 2026-10-03 05:04 UTC. Urgent and brand-new fighters go first;
# the rest of a backlog drains across runs, since each run commits what it did.
STATS_FETCH_BUDGET_S = float(os.environ.get("STATS_FETCH_BUDGET_S", "60"))
# Gaps get longer but still a hard stop: a UFCStats outage, or a new card full of
# uncached fighters, would otherwise turn every gap into an unbounded loop again.
STATS_GAP_BUDGET_S = float(os.environ.get("STATS_GAP_BUDGET_S", "120"))
# Fighters DO compete into their late 40s, so age alone cannot condemn a profile
# — it is age together with an empty UFC history that no real roster member can
# produce. A 47-year-old on a card has fought in the UFC many times (Arlovski
# carries ~30 opponents); a 48-year-old namesake scraped from a 2005 record
# carries one. Both of the profiles this caught fit the second shape exactly:
# Jean Silva at 48.9 with a single opponent, Petr Yan at 46.5 with one.
#
# It matters because the freshness cadence alone will never repair a wrong entry
# — it looks exactly as fresh as a right one. Yan sat on a title co-main as an
# 11-13-0 fighter born in 1980: the run that cached him stamped fetched_at, so
# the search fix that shipped hours later was locked out for STATS_REFRESH_DAYS.
STATS_MAX_PLAUSIBLE_AGE   = 44
STATS_MAX_NAMESAKE_OPPS   = 1   # UFC opponents a career this long cannot have
# ...but re-searching every run would be wasteful (and would loop forever on a
# genuine 45-year-old), so an implausible profile is re-derived at most daily.
STATS_MISMATCH_RECHECK_H  = 24


def _parse_ts(s):
    """Parse an ISO timestamp; treat anything unparseable as long-stale.

    A naive value is assumed to be UTC so the caller's tz-aware arithmetic never
    raises — a single bad timestamp must not abort the whole scrape.
    """
    try:
        dt = datetime.fromisoformat(s)
    except (TypeError, ValueError):
        return datetime.min.replace(tzinfo=timezone.utc)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _profile_age_years(entry, now):
    """Age implied by a cached profile's UFCStats DOB, or None if unreadable."""
    try:
        born = datetime.strptime(entry.get("dob", ""), "%b %d, %Y")
    except (TypeError, ValueError):
        return None
    return (now - born.replace(tzinfo=timezone.utc)).days / 365.25


def profile_is_implausible(entry, now):
    """True when a cached profile cannot be the fighter it is filed under.

    Deliberately narrow: a long-in-the-tooth profile that ALSO has next to no UFC
    history. Age alone would libel the genuine 47-year-old veterans who do fight
    (and cost a search a day forever); an empty history alone is just a debutant.
    Together they describe a namesake and nothing else. health.py reports the
    same condition (plus a ranking-based one it has the data for); this is the
    half that has to live in the scraper, because detection that cannot trigger
    a correction only describes the problem for two weeks.
    """
    entry = entry or {}
    age = _profile_age_years(entry, now)
    if age is None or age < STATS_MAX_PLAUSIBLE_AGE:
        return False
    return len(entry.get("opp") or []) <= STATS_MAX_NAMESAKE_OPPS


def stats_gap(entry, urgent):
    """A fetch that fills a hole someone would see: a fighter with nothing
    cached, or one on an imminent card whose record is missing or whose last
    fetch failed. Never deferred by the budget."""
    if not entry:
        return True
    return bool(urgent and (entry.get("fetch_failed") or not entry.get("rec")))


def stats_fetch_order(to_fetch, urgency, cache):
    """Gaps first, then the rest of an imminent card, then everything else;
    alphabetical within each, so a backlog drains in a stable order."""
    def rank(n):
        u = urgency.get(n, False)
        return (0 if stats_gap(cache.get(n), u) else 1 if u else 2, n)
    return sorted(to_fetch, key=lambda t: rank(t[0]))


def stats_budget_spent(started, now, gap=False):
    """True once this fetch should wait for the next run: a refresh after
    STATS_FETCH_BUDGET_S, a gap (see stats_gap) only after STATS_GAP_BUDGET_S.
    stats_fetch_order puts gaps first, so they get the budget before refreshes."""
    return now - started >= (STATS_GAP_BUDGET_S if gap else STATS_FETCH_BUDGET_S)


def stats_days_out(event_date, now):
    """Whole calendar days (UTC) from today to the card: 0 on fight day all day,
    -1 the day after. `(ed - now).days` read -1 from 00:00 UTC on the card's own
    date, dropping the card being fought from the urgent set."""
    try:
        ed = datetime.strptime(event_date, "%Y-%m-%d").date()
    except (TypeError, ValueError):
        return 999
    return (ed - now.astimezone(timezone.utc).date()).days


def stats_url_conflicts(cache):
    """Names whose cached UFCStats page is also filed under a DIFFERENT fighter.

    Two cache names may share a page legitimately ("Gane" / "Ciryl Gane",
    "Chris Duncan" / "Christian Leroy Duncan"). They may not when the names are
    two people, like Alex and Alice Pereira, who only the loose two-letter rule
    reads as one. Both names in such a pair are returned, and each gets a fresh
    search, which now prefers the candidate whose given name really matches.
    Only same-surname pairs count: an alias (Jose Luiz → Jose Montanha) shares
    a page with a different surname by design. A misspelt duplicate
    ("Bodgan Grad") is flagged too, but only once: the re-search stamps
    ``shared_ok`` with the page it settled on, and a name already stamped for
    its current page is never flagged again.
    """
    by_url = {}
    for n, e in (cache or {}).items():
        url = (e or {}).get("url")
        if url:
            by_url.setdefault(url, []).append(n)
    out = set()
    for names in by_url.values():
        for i, a in enumerate(names):
            for b in names[i + 1:]:
                ta, tb = _name_tokens(a), _name_tokens(b)
                if not ta or not tb or ta[-1] != tb[-1]:
                    continue
                if (_names_denote_same_fighter(a, b, strict=True)
                        or _names_denote_same_fighter(b, a, strict=True)):
                    continue
                url = cache[a]["url"]
                out.update(n for n in (a, b) if cache[n].get("shared_ok") != url)
    return out


def _needs_stats_fetch(entry, now, urgent=False, conflict=False):
    """Decide whether a fighter's cached stats should be (re)fetched this run.

    Returns (fetch: bool, force_search: bool). ``force_search`` resolves the
    fighter's Wikipedia article afresh (card link, then name) rather than
    re-reading the cached page title.

    ``urgent`` marks a fighter booked on a card inside STATS_URGENT_DAYS: the
    failure cooldown and the refresh window are both bypassed, because a gap that
    persists until the card is a gap the user sees.

    Legacy entries written before this cadence existed carry no ``fetched_at``
    stamp, so they are treated as stale and re-validated once — which is what
    repairs a frozen wrong record or an opponent list emptied by a past failure.
    """
    if not entry:
        return True, True                       # brand new → full search fetch
    if not wiki_title_from_url(entry.get("url")) and entry.get("fail_src") != "wikipedia":
        # Cached from UFCStats (or never resolved): move it to Wikipedia now. Its
        # fetch_failed, if any, records UFCStats' block, not a Wikipedia miss,
        # so it doesn't hold the fighter in a cooldown. Bounded by the budget.
        return True, True
    if urgent and (entry.get("fetch_failed") or not entry.get("rec")):
        return True, True                       # imminent card + known gap → retry now
    failed = entry.get("fetch_failed")
    if failed and now - _parse_ts(failed) < timedelta(days=STATS_RETRY_DAYS):
        return False, False                     # failed recently → cooldown, skip
    if conflict:
        return True, True                       # page shared with another fighter → re-search once
    fetched = entry.get("fetched_at")
    # Checked BEFORE the incomplete-entry branch below: an implausible profile
    # that is also missing form/opp would otherwise take the cheap cached-URL
    # path, which re-hits the WRONG fighter's page and stamps it fresh — the
    # corrective search then waits another day behind a re-confirmed mistake.
    # A profile that cannot belong to this fighter is re-derived from the search
    # page whatever its freshness stamp says; otherwise the entry that is wrong
    # is precisely the one nothing ever revisits.
    if profile_is_implausible(entry, now) and (
            not fetched
            or now - _parse_ts(fetched) >= timedelta(hours=STATS_MISMATCH_RECHECK_H)):
        return True, True
    if "form" not in entry or "opp" not in entry:
        return True, False                      # incomplete → cheap cached-URL refetch
    if not fetched or now - _parse_ts(fetched) >= timedelta(days=STATS_REFRESH_DAYS):
        return True, True                       # stale/legacy → re-validate via search
    if "res" not in entry and entry.get("url"):
        return True, False                      # predates per-fight results → backfill once
    return False, False


def extract_stats_cache(doc):
    """A copy of the FIGHTER_STATS cache in data.js ({} when absent)."""
    got = doc.get("FIGHTER_STATS")
    return copy.deepcopy(got) if isinstance(got, dict) else {}


def extract_card_records(doc):
    """Map each fighter name to their last-known record from the existing card data.

    A full rebuild reconstructs every fight with an empty record and refills only
    what UFCStats/Wikipedia can currently resolve. Names UFCStats can't match
    (particle surnames like "du Plessis"/"de Ridder", "Jr."/"III" suffixes,
    romanised names) would otherwise be blanked on every run. This lets the
    rebuild fall back to the record already on the page — better stale than empty.
    """
    records = {}
    for f in _doc_fights(doc):
        for side in (f["f1"], f["f2"]):
            name, rec = side.get("name"), side.get("record")
            if name and rec and name not in records:
                records[name] = rec
    return records

# ---------------------------------------------------------------------------
# Push notifications
# ---------------------------------------------------------------------------

# Where a scrape run leaves its new results for update.yml to push AFTER the
# commit. send-push rebuilds an anon-key result push from the COMMITTED data.js
# on main and answers 409 "Result not final yet" when the result isn't there, so
# a push sent from inside the scrape (before `git push`) was refused every time
# and the scraper never retried it: on 2026-10-03 Soldic/Williams and
# Kopylov/Gautier went out 12-15 minutes late, via the slower backup senders.
PUSH_DEFER_FILE = os.environ.get("PUSH_DEFER_FILE", "")
# A 409 straight after the commit is the same race, briefly: raw.githubusercontent
# can lag a push by seconds and a warm send-push caches data.js for 60s. Bounded
# well inside the 5-minute dispatch.
PUSH_409_RETRY_WAITS_S = (15, 30, 45)


def defer_push_notifications(new_results, path):
    """Append new_results to the JSON list at path, for --send-pending."""
    if not new_results:
        return
    p = Path(path)
    pending = []
    if p.exists():
        try:
            pending = json.loads(p.read_text(encoding="utf-8")) or []
        except (OSError, ValueError):
            pending = []
    pending.extend(new_results)
    p.write_text(json.dumps(pending), encoding="utf-8")
    print(f"Deferred {len(new_results)} result push(es) to {path}", file=sys.stderr)


def send_pending_pushes(path, clear=False):
    """Send the results a scrape deferred, once data.js is committed.

    The queue is a committed file, not runner temp: update.yml's concurrency
    cancels a run the moment the next dispatch arrives, and one cancelled
    between its commit and its send step would otherwise lose the push for
    good (the next run sees the result already in data.js, so it isn't new).
    So each run first replays the queue the last run committed (clear=True,
    then empties it); notif_log makes a replay of a push already sent a no-op.
    """
    p = Path(path)
    if not p.exists():
        print("No deferred result pushes", file=sys.stderr)
        return
    try:
        pending = json.loads(p.read_text(encoding="utf-8")) or []
    except (OSError, ValueError) as e:
        print(f"Deferred pushes unreadable ({e}); check-results will cover them", file=sys.stderr)
        pending = []
    if pending:
        # A replay reads a data.js that was committed a run ago: no 409 to wait out.
        send_push_notifications(pending, defer=False,
                                retry_waits=() if clear else PUSH_409_RETRY_WAITS_S)
    if clear and pending:
        p.write_text("[]", encoding="utf-8")


def _post_push(payload, retry_waits=()):
    """POST one result push; retry a 409 (data.js not visible yet) per retry_waits."""
    waits = list(retry_waits)
    while True:
        r = requests.post(
            f"{SUPABASE_URL}/functions/v1/send-push",
            headers={
                "Authorization": f"Bearer {SUPABASE_ANON}",
                "Content-Type": "application/json",
            },
            json=payload,
            timeout=15,
        )
        if r.status_code != 409 or not waits:
            return r
        wait = waits.pop(0)
        print(f"  send-push 409 for {payload['type']}; retrying in {wait}s", file=sys.stderr)
        time.sleep(wait)


def send_push_notifications(new_results, defer=True, retry_waits=()):
    """Send win/loss push notifications for newly resolved fights.

    push_subs is readable only by the service role (RLS), so the actual web-push
    delivery happens inside the send-push edge function. This asks for both
    groups of every result (win, loss) with the anon key, and send-push builds
    each audience from picks itself (200 "Nobody to tell" for an empty side).
    It used to read picks here to decide which groups to ask for, and once the
    table passed PostgREST's 1,000-row cap (2026-11-21) that read lost whole
    groups, while send-push ignored the audience it sent anyway. The
    function's notif_log claim (event_date + type) makes re-sends no-ops, and
    check-results checks every decided bout in data.js against it.

    With PUSH_DEFER_FILE set (update.yml), the results are written there instead
    and sent by `scrape.py --send-pending` after the commit; see PUSH_DEFER_FILE.
    """
    if not new_results:
        return
    if defer and PUSH_DEFER_FILE:
        defer_push_notifications(new_results, PUSH_DEFER_FILE)
        return
    if not SUPABASE_ANON:
        print("Push skipped: SUPABASE_ANON not set", file=sys.stderr)
        return
    for res in new_results:
        winner, loser = res["winner"], res["loser"]
        event_date = res.get("event_date", "")
        # Recency guard: a full rebuild re-injects an entire recent card at once,
        # so every fight looks "newly injected" here. notif_log dedups fights
        # already announced (by an earlier run or a client-side trigger), and
        # this bounds whatever remains to genuinely-recent cards — so a catch-up
        # rebuild can back up the live path without ever firing stale spoilers
        # for an event that aged out and got re-scraped. Live fights are same-day.
        if event_date:
            try:
                ed = datetime.strptime(event_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
                if ed < datetime.now(timezone.utc) - timedelta(days=2):
                    continue
            except ValueError:
                pass
        # asc() before the slug: an unfolded "ł" survives the lowercase and comes
        # out as a separator here ("sygu-a"), which is a different key from the
        # "sygua" every folded sender derives — and a different key means a
        # second notification for the same fight. Fold at the key, not only
        # upstream, so it is stable whichever spelling reaches this function.
        fight_key = re.sub(r"[^a-z0-9]+", "-", asc(f"{winner}-{loser}").lower()).strip("-")
        # send-push rebuilds an anon caller's text, spoiler-free variant and
        # audience from the committed data.js and picks, so the type and date
        # are all it needs.
        for group in ("win", "loss"):
            try:
                r = _post_push({
                    "event_date": event_date,
                    "type": f"result:{fight_key}:{group}",
                }, retry_waits)
                if r.status_code == 425:
                    # Inside the bout's lock grace: send-push won't claim the
                    # audience yet, and check-results sends it once the grace is over.
                    print(f"  Push {group} ({winner} def. {loser}): inside the lock grace, check-results will send it",
                          file=sys.stderr)
                    continue
                r.raise_for_status()
                print(
                    f"  Push {group} ({winner} def. {loser}): {r.json()}",
                    file=sys.stderr,
                )
            except Exception as e:
                print(f"  Push failed ({group}, {winner} def. {loser}): {e}", file=sys.stderr)

# ---------------------------------------------------------------------------
# Results injection
# ---------------------------------------------------------------------------

def _js_safe_method(method):
    """A scraped method with the characters data.js's text readers can't take removed.

    The scraper itself no longer cares (datafile escapes whatever it is given),
    but health.py, write_status.py and the edge functions still match the
    published file with patterns that end the field at the next quote, which
    an escaped quote or a backslash would split. Methods are short prose ("Submission
    (rear-naked choke)"), so dropping those characters loses nothing.
    """
    return re.sub(r'["\\\x00-\x1f\u2028\u2029]', "", str(method or "")).strip()


def _js_safe_round(rnd):
    """The round as an int from 1 to 5, or None."""
    try:
        n = int(rnd)
    except (TypeError, ValueError):
        return None
    return n if 1 <= n <= 5 else None


def _result_sides(fight, res):
    """Which corner of `fight` a parsed result names as the winner.

    Returns (f1_won, f2_won); both False when the result is not this bout's. A
    draw / no contest has no winner, so both names must match (either way
    round) and it comes back as (True, False) just to say "this bout".
    """
    f1n, f2n = fight["f1"]["name"], fight["f2"]["name"]
    if res.get("undecided"):
        a, b = res["f1"], res["f2"]
        return (((names_match(f1n, a) and names_match(f2n, b))
                 or (names_match(f1n, b) and names_match(f2n, a))), False)
    winner, loser = res["winner"], res.get("loser", "")
    return (names_match(f1n, winner) and (not loser or names_match(f2n, loser)),
            names_match(f2n, winner) and (not loser or names_match(f1n, loser)))


def inject_results(doc, results):
    """Mark each newly finished bout in `doc` (winner, method, round, state).

    A result goes to the first bout it names, and only if that bout is not
    already final. Edits `doc` in place; returns how many bouts it finished.
    """
    count = 0
    for res in results:
        method, rnd = _js_safe_method(res["method"]), _js_safe_round(res["round"])
        und = bool(res.get("undecided"))
        for fight in _doc_fights(doc):
            f1w, f2w = _result_sides(fight, res)
            if not f1w and not f2w:
                continue
            f1n, f2n = fight["f1"]["name"], fight["f2"]["name"]
            wn = "" if und else (f1n if f1w else f2n)
            if fight.get("state") == "post":
                print(f"  Already set: {wn or f1n + ' vs ' + f2n}", file=sys.stderr)
                break
            fight.update({"winner": wn, "method": method, "round": rnd, "state": "post"})
            if und:
                print(f"  Injected: {f1n} vs {f2n} {method} R{rnd}", file=sys.stderr)
            else:
                print(f"  Injected: {wn} def {f2n if f1w else f1n} R{rnd}", file=sys.stderr)
            count += 1
            break
    return count


# Bouts whose result was corrected by hand and must never be re-read from
# Wikipedia, as (fighter, fighter) in either order. correct_results would
# otherwise put a wrong reading straight back. UFC 333's main event went in as
# Submission R1 from an early edit; every outlet has TKO (punches) 4:54 R2.
_RESULT_PINS = {
    ("Alexander Volkanovski", "Movsar Evloev"),
}


def _result_pinned(f1n, f2n):
    return any(
        (names_match(f1n, a) and names_match(f2n, b))
        or (names_match(f1n, b) and names_match(f2n, a))
        for a, b in _RESULT_PINS
    )


def correct_results(doc, results):
    """Bring an already-finished bout's method and round up to date.

    inject_results never touches a bout once it is final, so a wrong early
    reading stood for good: UFC 333's main event went in as Submission R1
    and stayed there after the page was fixed, scoring every KO/TKO pick on it
    as a method miss. This re-reads method and round only, and only when the
    reading still names the same winner: a changed winner is a different claim
    (an overturn, or a bad edit) and stays for a human. A blank method or round
    never replaces a known one, a pinned bout (_RESULT_PINS) is never touched,
    and a correction is no new result, so the caller pushes nothing for it.
    Edits `doc` in place; returns the count of bouts corrected.
    """
    count = 0
    for res in results:
        if res.get("undecided") or not res.get("winner"):
            continue
        method = _js_safe_method(res.get("method"))
        rnd    = _js_safe_round(res.get("round"))
        if not method and not rnd:
            continue
        for fight in _doc_fights(doc):
            f1w, f2w = _result_sides(fight, res)
            if not f1w and not f2w:
                continue
            f1n, f2n = fight["f1"]["name"], fight["f2"]["name"]
            if fight.get("state") != "post" or _result_pinned(f1n, f2n):
                break
            if fight.get("winner") != (f1n if f1w else f2n):
                break
            new = {"method": method or fight.get("method", ""),
                   "round": rnd or fight.get("round")}
            if new == {"method": fight.get("method", ""), "round": fight.get("round")}:
                break
            fight.update(new)
            print(f"  Corrected: {fight['winner']} now {method or '?'} R{rnd or '?'}",
                  file=sys.stderr)
            count += 1
            break
    return count

# ---------------------------------------------------------------------------
# Cards already published
# ---------------------------------------------------------------------------

def _dedupe_events(events):
    """Collapse events that share a (name, date) to a single richest entry.

    Discovery keys de-duplication on the Wikipedia slug, so the same event can be
    built twice under different slugs — most damagingly a title-fallback stub
    (one TBD bout derived from the event name) colliding with the fully-parsed
    card preserved from existing data. Keep the version with the most fights, in
    first-seen order, so a stub can never shadow or duplicate the real card.
    """
    best = {}
    for ev in events:
        key = (ev.get("name"), ev.get("date"))
        if key not in best or len(ev.get("fights", [])) > len(best[key].get("fights", [])):
            best[key] = ev
    seen, out = set(), []
    for ev in events:
        key = (ev.get("name"), ev.get("date"))
        if key in seen:
            continue
        seen.add(key)
        out.append(best[key])
    if len(out) != len(events):
        print(f"Deduped events: {len(events)} -> {len(out)}", file=sys.stderr)
    return out


def _extract_existing_cards(doc):
    """The fight cards already in data.js, keyed by (name, date).

    A full rebuild re-scrapes each event from Wikipedia. Once an event is over,
    Wikipedia rewrites its page from an announced-bouts table into a results
    table that parse_upcoming_card can't read, so the parse returns nothing and
    the title-regex fallback synthesises a one-bout stub from the event name —
    which then overwrites the real card AND drops every result already injected.
    Reading the existing card back lets step_build_events refuse to shrink a card
    (see the regression guard), so a bad parse can never destroy good data.

    Copies, so a card the rebuild keeps and edits never changes `doc` itself.
    """
    return {(ev["name"], ev["date"]): copy.deepcopy(ev["fights"])
            for ev in _doc_events(doc) if ev.get("fights")}


# ---------------------------------------------------------------------------
# Pipeline steps
# ---------------------------------------------------------------------------

def _wiki_event_slug(ev_name):
    """Wikipedia article slug for an event name.

    A numbered PPV's article is titled just "UFC 329" — the full
    "UFC 329: McGregor vs. Holloway 2" is only a redirect, whose short stub the
    fetcher discards, so results were never read. A Fight Night's article IS the
    full "UFC Fight Night: A vs. B" title, so keep that as-is.
    """
    m = re.match(r"UFC\s+\d+", ev_name)
    base = m.group(0) if m else ev_name
    return re.sub(r"[^a-zA-Z0-9 :._-]", "", base).replace(" ", "_")


def step_inject_results(doc, now):
    """
    Check Wikipedia for results from events in the past few days and write them
    into `doc`. Returns (bouts changed, new_results); (0, []) and an untouched
    `doc` when there was nothing new.
    """
    total_injected = 0
    new_results    = []

    for ev in list(_doc_events(doc)):
        ev_name, ev_date = ev["name"], ev["date"]
        try:
            ed = datetime.strptime(ev_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if ed < now - timedelta(days=4) or ed > now + timedelta(hours=6):
            continue
        print(f"Checking results: {ev_name}", file=sys.stderr)
        slug = ev.get("slug") or _wiki_event_slug(ev_name)
        wt   = fetch_event_wikitext(ev_name, slug)
        if not wt:
            print(f"WARNING: no results page reachable for {ev_name} "
                  f"({ev_date}) — tried slug '{slug}' and title search; "
                  "results cannot update until this resolves", file=sys.stderr)
        results = parse_results(wt) if wt else []
        if results:
            total_injected += correct_results(doc, results)
            n = inject_results(doc, results)
            total_injected += n
            if n:
                # A draw / no contest has no winner to announce: no result push.
                decided = [r for r in results if not r.get("undecided")]
                for r in decided:
                    r["event_date"] = ev_date
                new_results.extend(decided)
        # ESPN backup: only bouts Wikipedia hasn't finished yet. Runs after
        # Wikipedia so Wikipedia's reading always wins. Remove before any App
        # Store launch (see RESULTS_ESPN).
        if RESULTS_ESPN:
            espn = parse_espn_results(_espn_scoreboard(ev_date), ev_name, ev_date,
                                      ev.get("fights", []))
            n = inject_results(doc, espn)
            total_injected += n
            if n:
                print(f"  ESPN backup filled {n} result(s) for {ev_name}", file=sys.stderr)
                for r in espn:
                    r["event_date"] = ev_date
                new_results.extend(espn)
        time.sleep(1)

    if not total_injected:
        return 0, []

    doc["GENERATED_AT"] = fmt_update(now)
    return total_injected, new_results


def _existing_results(doc):
    """Finished bouts already in data.js, by the pair's lower-cased names.

    A draw / no contest is over without a winner; it is kept too.
    """
    out = {}
    for f in _doc_fights(doc):
        if f.get("state") != "post":
            continue
        if f.get("winner") or f.get("method") in ("Draw", "NC"):
            key = frozenset([f["f1"]["name"].lower(), f["f2"]["name"].lower()])
            out[key] = {"winner": f.get("winner", ""), "method": f.get("method", ""),
                        "round": f.get("round"), "state": "post"}
    return out


# Records checked by hand against UFC.com and ESPN for a card the automatic
# sources got wrong: card name -> (record, last UTC date the pin holds). A pin
# sets the card side and the stats-cache record on every rebuild until that
# date, and never once the bout has a result (the record moves on then).
_RECORD_PINS = {
    # Adesanya vs. Kopylov (2026-12-05). UFCStats has served a browser check
    # since late November, so these never refreshed: da Silva carried a
    # namesake's 8-1-0, Gnizditskiy and Osmanli pre-autumn records, and
    # Daniyalbekov none at all (14-1-0 per Fightmatrix and mmasucka; ESPN
    # stops at 8-0 in 2023).
    "Bruno Gustavo da Silva": ("15-9-2", "2026-12-06"),
    "Ivan Gnizditskiy":       ("7-0-0",  "2026-12-06"),
    "Mehemmedeli Osmanli":    ("13-2-0", "2026-12-06"),
    "Anvarbek Daniyalbekov":  ("14-1-0", "2026-12-06"),
    # Oliveira vs. Lopes (UFC 335, 2026-12-12). Haddon's May 30 2026 win over
    # Qileng Aori never reached his record (9-1-0 per Sherdog, ESPN and
    # next-fight). Ewert, Susurkaev's short-notice replacement, has no
    # Wikipedia article, so his record was blank (9-2-0 per Sherdog's fight
    # list: wins at MFL 4 and 5 after the DWCS and LFA 228 losses).
    "Cody Haddon":            ("9-1-0",  "2026-12-13"),
    "Christopher Ewert":      ("9-2-0",  "2026-12-13"),
    # Yannis, Wellmaker's opponent, has no Wikipedia article, so his record
    # was blank (10-5-0 per UFC.com, ESPN and mmasucka, Dec 2026).
    "John Yannis":            ("10-5-0", "2026-12-13"),
}


def apply_record_pins(events, stats_cache, now, pins=None):
    """Apply _RECORD_PINS to the undecided bouts of *events* (in place)."""
    pins = _RECORD_PINS if pins is None else pins
    today = now.strftime("%Y-%m-%d")
    for ev in events:
        for fight in ev.get("fights", []):
            if fight.get("winner") or fight.get("method"):
                continue
            for side in (fight.get("f1") or {}, fight.get("f2") or {}):
                pin = pins.get(side.get("name"))
                if not pin or today > pin[1]:
                    continue
                rec = pin[0]
                if side.get("record") != rec:
                    print(f"  Record pin [{side['name']}]: "
                          f"{side.get('record') or '(blank)'} -> {rec}", file=sys.stderr)
                side["record"] = rec
                stats_cache.setdefault(side["name"], {})["rec"] = rec


def step_build_events(doc, now):
    """
    Rebuild EVENTS from Wikipedia and The Odds API, refresh fighter stats, and
    update rankings. Edits `doc` in place and returns True; returns False, with
    `doc` untouched, when no event could be built.
    """
    # Everything the rebuild needs from the published file is read here, before
    # anything is fetched, and as copies: `doc` only changes at the very end.
    existing_odds    = extract_existing_odds(doc)
    existing_cards   = _extract_existing_cards(doc)
    existing_results = _existing_results(doc)
    prev_records     = extract_card_records(doc)
    stats_cache      = extract_stats_cache(doc)
    rematch_cache  = load_rematch_cache()

    # Odds are quota-metered; pull only when the cadence allows (see
    # should_fetch_odds). Skipping is safe — the empty index falls through to the
    # lines already in data.js.
    odds_state = load_odds_state()
    days_out   = _next_event_days_out(doc, now)
    idle_pulls = odds_state.get("idle_pulls", 0)
    if should_fetch_odds(now, odds_state.get("last_fetch_at"), days_out, idle_pulls):
        print(f"Fetching odds (next card {days_out}d out)...", file=sys.stderr)
        odds_index = fetch_odds(state=odds_state, now=now)
        try:
            record_odds_lines(odds_index, now)
        except Exception as e:      # a side file must never cost a data update
            print(f"odds-lines not recorded: {e}", file=sys.stderr)
        digest     = odds_lines_digest(odds_index)
        odds_state["idle_pulls"] = next_idle_pulls(
            idle_pulls, odds_state.get("lines_digest"), digest)
        # Only a pull that returned lines updates the fingerprint. Overwriting it
        # with None on a failed pull would make the NEXT successful pull look like
        # movement and reset the backoff for no reason.
        if digest is not None:
            odds_state["lines_digest"] = digest
        odds_state["last_fetch_at"] = now.isoformat()
        apply_pull_status(odds_state, _odds_last_status, _odds_requests_remaining)
        odds_state["next_event_days_out"] = days_out
        # Per-provider budgets, so the next run can skip a spent one and let the
        # unmetered fallback price the card instead (#94).
        record_provider_state(odds_state, now)
        # Which cards the books have actually posted a market for, so an unpriced
        # card can be told apart from an unparsed one downstream.
        record_market_state(odds_state, now)
        save_odds_state(odds_state)
        if odds_state["idle_pulls"]:
            print(
                f"Odds unchanged for {odds_state['idle_pulls']} consecutive pull(s) "
                f"— next wait x{odds_activity_multiplier(odds_state['idle_pulls'])}",
                file=sys.stderr,
            )
    else:
        odds_index = {}
        iv = odds_min_interval_hours(days_out)
        mult = odds_activity_multiplier(idle_pulls)
        print(
            f"Skipping odds pull — next card {days_out}d out, "
            f"min interval {iv}h x{mult} (idle {idle_pulls}), "
            f"last pull {odds_state.get('last_fetch_at')}",
            file=sys.stderr,
        )

    print("Building events from Wikipedia...", file=sys.stderr)
    discovered = discover_upcoming_events(now)
    seen_slugs = {slug for _, slug, *_ in discovered}

    # Include recent past events from the current data.js that Wikipedia's
    # "Scheduled" section no longer lists — ensures results for events in the
    # last 30 days are preserved when the EVENTS array is rebuilt.
    past = extract_recent_past_events(doc, now, seen_slugs)

    merged = [
        (ev_date, slug, ev_name, venue, loc) + _event_times(ev_name, loc)
        for ev_date, slug, ev_name, venue, loc in (discovered + past)
    ]
    merged.sort(key=lambda x: x[0])

    official_cards = load_official_times()
    new_events = []
    for ev_date, slug, ev_name, venue, loc, main_time, prelim_time in merged:
        try:
            ed = datetime.strptime(ev_date, "%Y-%m-%d").replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        if ed < now - timedelta(days=30) or ed > now + timedelta(days=90):
            continue
        print(f"Fetching: {ev_name}", file=sys.stderr)
        main_time, prelim_time = resolve_event_times(
            ev_name, ev_date, main_time, prelim_time, loc)
        _warn_if_implausible_time(ev_name, loc, main_time)
        wt          = fetch_event_wikitext(ev_name, slug)
        # If the direct slug missed and the title search found the real
        # article, persist the resolved slug rather than the broken one.
        slug        = _event_slug_cache.get(ev_name) or slug
        wiki_fights = parse_upcoming_card(wt) if wt else []
        print(f"  Wiki fights found: {len(wiki_fights)}", file=sys.stderr)

        # Whether the card below came from a real parse or the title-regex stub.
        # The regression guard needs to tell those apart: a stub must never
        # replace a real card, while a real parse that came back one bout shorter
        # is a withdrawal and has to be allowed through.
        parse_collapsed = not wiki_fights
        if not wiki_fights:
            m = re.search(r":\s*(\w+)\s+vs\.?\s+(\w+)", ev_name, re.IGNORECASE)
            if m:
                wiki_fights = [{"f1": m.group(1), "f2": m.group(2), "wc": "TBD", "title": False}]

        card = []
        no_prelims = ev_name in _NO_PRELIM_CARDS
        main_card_size = _main_card_size(ev_name)
        # Only a PPV runs a third (early-prelim) segment. The boundary keys off
        # the event name rather than the resolved prelim time, which isn't known
        # until after this loop; a PPV that ends up without an early-prelim clock
        # simply has these bouts fall back to the prelim clock, as before.
        early_prelim_start = (
            main_card_size + _prelim_card_size(ev_name)
            if _is_ppv(ev_name) and not no_prelims else None
        )
        for i, wf in enumerate(wiki_fights):
            if i == 0:        lbl = "Main Event"
            elif i == 1:      lbl = "Co-Main"
            elif no_prelims:  lbl = "Main Card"
            elif i < main_card_size: lbl = "Main Card"
            elif early_prelim_start is not None and i >= early_prelim_start:
                lbl = "Early Prelim"
            else:             lbl = "Prelim"
            f1, f2 = wf["f1"], wf["f2"]
            # The per-bout block flag is scoped to THIS bout's own wikitext, so it
            # stands on its own. _wiki_rematch is a PAGE-WIDE proximity heuristic
            # (±1000 chars around any "rematch"/"trilogy"/"II", matched on last
            # names only) and is a hint, never proof: on a card whose main event is
            # a rematch, the background section explaining it sits inside the
            # window of half the other bouts on the page. UFC 331 badged Tsarukyan
            # vs Ruffy and Vera vs Jourdain — both first meetings — off the Van vs
            # Pantoja 2 and Oliveira-replacement paragraphs. A false REMATCH badge
            # is the app stating something false about a fight people are picking,
            # so the hint now has to clear the same cross-confirmation an unflagged
            # bout does. Genuine rematches keep two independent nets: this one, and
            # the UFCStats opponent-history pass below, which reruns for anything
            # still unflagged.
            wiki_rematch = wf.get("rematch", False)
            if wiki_rematch:
                print(f"  Rematch (bout block): {f1} vs {f2}", file=sys.stderr)
            # Layer 4: BOTH fighters' Wikipedia fight records must confirm the past bout.
            # Requiring cross-confirmation eliminates false positives from common surnames
            # or upcoming fights inadvertently appearing in one fighter's record. Runs for
            # every bout, not just the headliners — mid-card rematches (e.g. Sandhagen vs
            # Bautista II) were being missed when the event page didn't spell out "rematch".
            if not wiki_rematch:
                hinted = _wiki_rematch(wt, f1, f2)
                if _rematch_layer4(f1, f2, rematch_cache, now, ev_date):
                    wiki_rematch = True
                    print(f"  Rematch (fighter wiki): {f1} vs {f2}", file=sys.stderr)
                if hinted and not wiki_rematch:
                    print(f"  Rematch hint unconfirmed, ignoring: {f1} vs {f2}",
                          file=sys.stderr)
            card.append({
                "label":   lbl,
                "wc":      wf.get("wc", "TBD"),
                "title":   wf.get("title", False),
                "belt":    belt_for(wf, wt, f1, f2, now),
                "rematch": wiki_rematch,
                "odds":   get_odds_with_fallback(odds_index, existing_odds, f1, f2),
                "winner": "", "method": "", "round": None, "state": "pre",
                "f1":     {"name": f1, "record": "", "ranking": wf.get("f1_rk", "")},
                "f2":     {"name": f2, "record": "", "ranking": wf.get("f2_rk", "")},
            })
        # Regression guard: never let a BAD parse shrink a card that we already
        # have. Once an event is over, Wikipedia's page flips to a results table
        # parse_upcoming_card can't read, so the parse returns nothing and the
        # title-regex fallback above builds a one-bout stub from the event name.
        # That stub must not replace the fuller card — with all its injected
        # results — already in data.js.
        #
        # A GOOD parse that comes back shorter is the opposite case: a fighter
        # withdrew, and keeping the old card leaves a bout on screen that will
        # never happen. _shrink_is_a_withdrawal separates the two; only the bad
        # parse falls through to the keep-the-fuller-card branch.
        prev = existing_cards.get((ev_name, ev_date))
        if prev and len(prev) > len(card) and _shrink_is_a_withdrawal(
                prev, card, parse_collapsed):
            # A real parse, a bounded drop, and nothing decided yet: the card
            # genuinely lost a bout. Take the smaller card. Reverting here is what
            # kept a cancelled Ortega/Moicano bout on UFC 331 through fight week —
            # the parse was right every run and the guard overruled it every run.
            print(f"  Withdrawal: {ev_name} went from {len(prev)} to {len(card)} "
                  f"bout(s); publishing the shorter card", file=sys.stderr)
        elif prev and len(prev) > len(card):
            print(f"  Card regression guard: parse gave {len(card)} fight(s) for "
                  f"{ev_name}; keeping existing {len(prev)}-fight card", file=sys.stderr)
            # Keep the fuller card, but NOT its stale prices. Swapping the whole
            # card also discarded the lines this run just fetched, so an event
            # that trips the guard every run could never be priced at all: the
            # Sep 5 2026 card matched 12 of 13 bouts against a healthy Odds API
            # and still published with zero odds, which then reported as a parse
            # failure. Re-price the bouts we keep; get_odds_with_fallback returns
            # the existing line when the feed has nothing, so a bout the guard
            # saved never loses the price it already had.
            card = prev
            # Re-ask Layer 4 for every kept bout instead of keeping the flag it
            # carried: a finished card always lands here (its page turns into a
            # results table), and the UFCStats pass skips anything already
            # flagged, so a stale rematch:true from before only-earlier-meetings
            # would never clear (Codex on #281). Cached, so a kept card costs
            # nothing after the first run of the day; the UFCStats pass still
            # re-checks every bout this leaves unflagged.
            for fight in card:
                fight["rematch"] = _rematch_layer4(
                    fight["f1"]["name"], fight["f2"]["name"], rematch_cache, now, ev_date)
            repriced = reprice_card(card, odds_index, existing_odds)
            if repriced:
                print(f"  Re-priced {repriced} bout(s) on the kept card",
                      file=sys.stderr)
        if not card:
            continue
        for f in one_belt_per_card(card):
            print(f"  Belt on more than one bout: cleared it from "
                  f"{f['f1']['name']} vs {f['f2']['name']}", file=sys.stderr)
        # Per-event source attribution: count which adapter covered each bout's
        # line, so a card filled by the secondary fallback is visible in the logs.
        # Count over the card being PUBLISHED, not the parse that produced it.
        # Reading from wiki_fights meant a guard-kept card reported the sources of
        # bouts it had just discarded — the log said 12 bouts priced on a card
        # that shipped with none.
        src_counts = {}
        for fight in card:
            src = odds_source(
                odds_index, fight["f1"]["name"], fight["f2"]["name"]) or "none"
            src_counts[src] = src_counts.get(src, 0) + 1
        print(f"  Odds sources for {ev_name}: {src_counts}", file=sys.stderr)
        # Free second opinion on the clock, from the payload already fetched.
        main_time, prelim_time = reconcile_times_with_odds(
            ev_name, loc, main_time, prelim_time,
            odds_card_start_et(odds_index, card, ev_date))
        # The official-times reading outranks every guess above, when it is fresh.
        main_time, prelim_time, official_early = apply_official_times(
            ev_name, ev_date, card, main_time, prelim_time,
            official_reading(official_cards, ev_name, ev_date, now))
        new_events.append({
            "name":        ev_name,
            "date":        ev_date,
            "venue":       venue,
            "loc":         loc,
            "slug":        slug,
            "tv":          "Paramount+",
            "time":        main_time,
            "prelimTime":  prelim_time,
            # Gated on the built card, not just on "is this a PPV": withdrawals
            # shrink cards routinely, and a PPV down to nine bouts has its last
            # one land in the prelim segment, leaving no Early Prelim bout at
            # all. Publishing the clock anyway would advertise a segment that
            # doesn't exist and — via cardStartTime() — call the card live two
            # hours before its real first bout.
            "earlyPrelimTime": (
                (official_early or _early_prelim_time(ev_name, prelim_time))
                if any(f.get("label") == "Early Prelim" for f in card) else ""
            ),
            "fights":      card,
        })
        print(f"  Built: {ev_name} ({len(card)} fights)", file=sys.stderr)
        time.sleep(1)

    try:
        save_rematch_cache(rematch_cache, now)
    except OSError as e:
        print(f"  Rematch cache not saved: {e}", file=sys.stderr)

    if not new_events:
        print("No events built — keeping existing data.js", file=sys.stderr)
        return False

    # Preserve results already injected into the existing data so a full rebuild
    # never wipes winners for fights that finished more than 2 days ago.
    if existing_results:
        print(f"  Preserving {len(existing_results)} post-fight results", file=sys.stderr)
        for ev in new_events:
            for fight in ev["fights"]:
                key = frozenset([fight["f1"]["name"].lower(), fight["f2"]["name"].lower()])
                if key in existing_results:
                    r = existing_results[key]
                    fight.update({"winner": r["winner"], "method": r["method"],
                                  "round": r["round"], "state": r["state"]})

    report_unmatched_odds(odds_index, new_events)

    # Fighter stats — fetch new, backfill missing form, refresh changed records.
    # Fighters booked inside STATS_URGENT_DAYS are marked urgent so a previously
    # failed lookup is retried immediately rather than waiting out its cooldown.
    all_fighters = {}
    for ev in new_events:
        days_out = stats_days_out(ev.get("date"), now)
        # -1 too: a US night card runs past UTC midnight into the next date.
        urgent = -1 <= days_out <= STATS_URGENT_DAYS
        for fight in ev["fights"]:
            for side in (fight["f1"], fight["f2"]):
                n = side.get("name")
                if n and n != "TBD":
                    all_fighters[n] = all_fighters.get(n, False) or urgent
    for n in all_fighters:
        if _ufcstats_blocked(n, stats_cache.get(n, {}).get("url")):
            # A cached namesake's numbers go too, so nothing carries them over.
            print(f"  Stats: dropping cached namesake page for {n}", file=sys.stderr)
            del stats_cache[n]
    to_fetch = []
    conflicts = stats_url_conflicts(stats_cache)
    for n in sorted(all_fighters):
        fetch, force_search = _needs_stats_fetch(
            stats_cache.get(n), now, urgent=all_fighters[n],
            conflict=n in conflicts)
        if fetch:
            to_fetch.append((n, force_search))
    to_fetch = stats_fetch_order(to_fetch, all_fighters, stats_cache)
    print(
        f"Fetching stats for {len(to_fetch)} fighters "
        f"({sum(1 for n, _ in to_fetch if n not in stats_cache)} new)...",
        file=sys.stderr,
    )
    stats_started = time.monotonic()
    for i, (fname, force_search) in enumerate(to_fetch):
        if stats_budget_spent(stats_started, time.monotonic(),
                              gap=stats_gap(stats_cache.get(fname), all_fighters[fname])):
            print(f"Stats budget spent: {len(to_fetch) - i} "
                  f"refresh(es) left for the next run", file=sys.stderr)
            break
        # force_search skips the cached page title, so the article is resolved
        # afresh from the card's link and the name (a conflict, an implausible
        # profile, a stale entry).
        prev = stats_cache.get(fname, {})
        cached_url = None if force_search else prev.get("url")
        s = fetch_fighter_stats(fname, cached_url=cached_url, prev=prev, force=force_search)
        if s:
            s = merge_with_cached_record(fname, s, prev)
            s["fetched_at"] = now.isoformat()
            if fname in conflicts and s.get("url"):
                s["shared_ok"] = s["url"]     # searched for this conflict; don't repeat it
            stats_cache[fname] = s            # replace wholesale → clears any prior fetch_failed
        else:
            # No readable article this run. Keep every cached field (an empty
            # opponent list would poison rematch detection) and mark the failure
            # for a bounded retry; the app dates what it shows from fetched_at.
            entry = stats_cache.setdefault(fname, {})
            entry["fetch_failed"] = now.isoformat()
            entry["fail_src"] = "wikipedia"
        time.sleep(1)
    print(f"Stats cache: {len(stats_cache)} fighters", file=sys.stderr)

    # Back-fill fighter records: prefer the freshly-fetched record, but fall
    # back to the last-known record already on the card so a rebuild never
    # blanks a fighter Wikipedia couldn't resolve this run.
    for ev in new_events:
        for fight in ev["fights"]:
            for side in (fight["f1"], fight["f2"]):
                if not side.get("record"):
                    cached = stats_cache.get(side["name"], {})
                    if cached.get("rec"):
                        side["record"] = cached["rec"]
                    elif prev_records.get(side["name"]):
                        side["record"] = prev_records[side["name"]]
    apply_record_pins(new_events, stats_cache, now)

    # Rematch detection via UFCStats opponent history. Opponent lists hold only
    # COMPLETED bouts (the upcoming fight is excluded at fetch time), matched on
    # full name so distinct fighters sharing a surname aren't conflated. A bout
    # already concluded this card sits in both histories, so it counts as a
    # rematch only when they ALSO met before it (require 2 meetings for a
    # concluded bout, 1 for an upcoming one).
    _opp_full_cache = {}
    def _opp_fulls(name):
        if name not in _opp_full_cache:
            _opp_full_cache[name] = [_norm_full(o) for o in stats_cache.get(name, {}).get("opp", [])]
        return _opp_full_cache[name]

    for ev in new_events:
        for fight in ev["fights"]:
            if fight.get("rematch"):
                continue  # already flagged by Wikipedia
            f1n = fight["f1"]["name"]
            f2n = fight["f2"]["name"]
            need = 2 if fight.get("state") == "post" else 1
            met = max(_opp_fulls(f1n).count(_norm_full(f2n)),
                      _opp_fulls(f2n).count(_norm_full(f1n)))
            if met >= need:
                fight["rematch"] = True
                print(f"  Rematch detected: {f1n} vs {f2n}", file=sys.stderr)

    new_events = _dedupe_events(new_events)

    doc["EVENTS"] = new_events
    doc["FIGHTER_STATS"] = stats_cache
    rankings = fetch_rankings()
    if rankings:
        doc["RANKINGS"] = rankings
    try:
        doc["FIGHTER_ALIASES"] = update_fighter_aliases(
            extract_fighter_aliases(doc), existing_cards, new_events)
    except Exception as e:      # a side map must never cost a data update
        print(f"fighter aliases not recorded: {e}", file=sys.stderr)
    doc["FIGHTER_ESPN"] = update_espn_ids(extract_espn_ids(doc), new_events, now)
    doc["GENERATED_AT"] = fmt_update(now)
    return True

# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------

# A data.js this small has lost its cards or its stats: never publish it.
_MIN_DATA_JS_CHARS = 20000


def _write_data(path, doc):
    """Write `doc` as data.js plus fighter-stats.js and stats-state.json beside
    it (datafile.checked_dump_files), or exit non-zero with every file left as
    it was. The stats files go first: data.js is what every reader starts from,
    so it is never written ahead of the stats it now leaves out."""
    try:
        files = datafile.checked_dump_files(doc)
    except datafile.DataError as e:
        print(f"ERROR: refusing to write data.js: {e}", file=sys.stderr)
        sys.exit(1)
    if len(files["data.js"]) < _MIN_DATA_JS_CHARS:
        print("Output suspiciously small — aborting write", file=sys.stderr)
        return False
    for name in sorted(files, key=lambda n: n == "data.js"):
        (path.parent / name).write_text(files[name], encoding="utf-8")
    return True


def main():
    data_path = Path("data.js")
    if not data_path.exists():
        print("No data.js", file=sys.stderr)
        sys.exit(1)

    try:
        # data.js plus fighter-stats.js / stats-state.json, as one document.
        doc = datafile.read_files(data_path.parent)
    except datafile.DataError as e:
        # Not a guess, and not a silent fallback: the published file stays as
        # it is and the run fails, which is what gets a human to look.
        print(f"ERROR: data.js cannot be read ({e}); nothing can update until "
              "it is fixed", file=sys.stderr)
        sys.exit(1)
    now = datetime.now(timezone.utc)

    print(
        "Existing events:",
        [(ev["date"], ev["name"]) for ev in _doc_events(doc)[:6]],
        file=sys.stderr,
    )

    # Step 1: inject results for recent/live events
    injected, new_results = step_inject_results(doc, now)
    if injected:
        update_results_archive(doc, now)
        if not _write_data(data_path, doc):
            sys.exit(1)     # nothing was published, so nothing is announced
        print("Results injected", file=sys.stderr)
        send_push_notifications(new_results)
        sys.exit(0)

    # Step 2: full rebuild — events, odds, stats, rankings
    step_build_events(doc, now)
    # A rebuild re-adds recently-finished events as "pending". Inject their
    # results in the same run so a freshly restored card (e.g. one that had
    # dropped out of the data) is scored immediately instead of waiting for a
    # second pass. Push fires here too so the scraper backs up the client-
    # side trigger when a result lands only via this path — the notif_log
    # dedup and the recency guard in send_push_notifications keep it from
    # re-announcing or spoiling already-final / aged-out fights.
    reinjected, reinjected_results = step_inject_results(doc, now)
    update_results_archive(doc, now)
    if _write_data(data_path, doc):
        if reinjected:
            print("Results injected after rebuild", file=sys.stderr)
            send_push_notifications(reinjected_results)
        print(f"Done: {len(_doc_events(doc))} events", file=sys.stderr)


if __name__ == "__main__":
    if len(sys.argv) in (3, 4) and sys.argv[1] == "--send-pending":
        send_pending_pushes(sys.argv[2], clear=sys.argv[3:] == ["--clear"])
    else:
        main()
