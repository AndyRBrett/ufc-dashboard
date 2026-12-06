"""
official_times.py (card clocks from ESPN's per-bout start times) and the
health.py checks that read its output.

The scoreboard fixture mirrors ESPN's payload (events, each with competitions
carrying their own `date` and two competitors' athlete names) and carries UFC
332's real clocks: early prelims 16:00, prelims 18:00, main card 20:00 ET, the
card the slot table shipped an hour late. The clock is pinned (NOW), never read
from the wall.

Run with:  python -m pytest -q
"""
from datetime import datetime, timedelta, timezone

import health
import official_times as ot
from tests.test_health import data_js, fight, kinds

NOW = datetime(2026, 10, 2, 3, 0, tzinfo=timezone.utc)
CARD = {"name": "UFC 332: Silva vs. Wang", "date": "2026-10-03"}

MAIN = [("Natalia Silva", "Cong Wang"), ("Deiveson Figueiredo", "Payton Talbott"),
        ("Main Three", "Main Threeb")]
PRELIM = [("Marcus McGhee", "Anthony Romero"), ("Anthony Wint", "Lucas Armand")]
EARLY = [("Johnny Walker", "Mick Parkin")]


def comp(a, b, at):
    return {"date": at, "competitors": [{"athlete": {"displayName": a}},
                                        {"athlete": {"displayName": b}}]}


def scoreboard(main="2026-10-04T00:00Z", prelim="2026-10-03T22:00Z",
               early="2026-10-03T20:00Z", name="UFC 332: Silva vs. Wang",
               main_bouts=MAIN, prelim_bouts=PRELIM, early_bouts=EARLY, extra=()):
    comps = ([comp(a, b, early) for a, b in early_bouts]
             + [comp(a, b, prelim) for a, b in prelim_bouts]
             + [comp(a, b, main) for a, b in main_bouts] + list(extra))
    return {"events": [{"name": name, "date": early or prelim or main,
                        "competitions": comps}]}


def url(key):
    return "%s?dates=%s" % (ot.ESPN_SCOREBOARD, key)


# --- parsing ----------------------------------------------------------------

def test_reads_each_segment_clock_in_et():
    got = ot.parse_espn_card(scoreboard(), CARD)
    assert {s: v["et"] for s, v in got["segments"].items()} == {
        "main": "20:00", "prelim": "18:00", "early": "16:00"}
    # 00:00 UTC Sunday is still Saturday night in ET.
    assert got["segments"]["main"]["date"] == "2026-10-03"
    assert got["segments"]["main"]["utc"] == "2026-10-04T00:00:00Z"


def test_reads_which_bouts_sit_in_which_segment():
    got = ot.parse_espn_card(scoreboard(), CARD)
    assert got["bouts"]["main"][0] == ["Natalia Silva", "Cong Wang"]
    assert got["bouts"]["prelim"] == [["Marcus McGhee", "Anthony Romero"],
                                      ["Anthony Wint", "Lucas Armand"]]
    assert got["bouts"]["early"] == [["Johnny Walker", "Mick Parkin"]]


def test_two_start_times_are_prelims_and_main_card():
    got = ot.parse_espn_card(scoreboard(early_bouts=()), CARD)
    assert set(got["segments"]) == {"main", "prelim"}
    assert got["segments"]["prelim"]["et"] == "18:00"


def test_et_follows_the_cards_own_date_across_dst():
    # A November card is EST (UTC-5): 01:00 UTC is 20:00 ET, not 21:00.
    ev = {"name": CARD["name"], "date": "2026-11-14"}
    got = ot.parse_espn_card(scoreboard(main="2026-11-15T01:00Z", prelim="2026-11-14T23:00Z",
                                        early="2026-11-14T21:00Z"), ev)
    assert got["segments"]["main"]["et"] == "20:00"
    assert got["segments"]["main"]["date"] == "2026-11-14"


def test_tba_bouts_are_left_out():
    tba = [comp("TBA", "Opponent TBA", "2026-10-03T19:00Z")]
    got = ot.parse_espn_card(scoreboard(extra=tba), CARD)
    assert set(got["segments"]) == {"main", "prelim", "early"}
    assert got["segments"]["early"]["et"] == "16:00"


def test_more_start_times_than_segments_is_no_reading():
    odd = [comp("Odd One", "Odd Two", "2026-10-03T19:00Z")]
    got = ot.parse_espn_card(scoreboard(extra=odd), CARD)
    assert "segments" not in got and "segments" in got["error"]


def test_a_thin_main_card_is_no_reading():
    got = ot.parse_espn_card(scoreboard(main_bouts=MAIN[:2]), CARD)
    assert "segments" not in got and "too few" in got["error"]


def test_only_the_cards_own_event_is_accepted():
    other = scoreboard(name="UFC 333: Jones vs. Miocic", main_bouts=[
        ("Jon Jones", "Stipe Miocic")] + MAIN[1:])
    assert ot.parse_espn_card(other, CARD) == {"error": ot._NO_EVENT}
    moved = scoreboard(main="2026-10-11T00:00Z", prelim="2026-10-10T22:00Z",
                       early="2026-10-10T20:00Z")
    assert ot.parse_espn_card(moved, CARD) == {"error": ot._NO_EVENT}
    assert ot.parse_espn_card({}, CARD) == {"error": ot._NO_EVENT}


def test_headliners_named_only_by_their_corners_still_match():
    fn = {"name": "UFC Fight Night: Silva vs. Wang", "date": "2026-10-03"}
    got = ot.parse_espn_card(scoreboard(name="UFC Fight Night"), fn)
    assert got["segments"]["main"]["et"] == "20:00"


# --- network, stubbed ---------------------------------------------------------

def fake_get(boards):
    calls = []

    def get(u):
        calls.append(u)
        body = boards.get(u)
        return (200, body) if body is not None else (404, None)
    get.calls = calls
    return get


def test_the_cards_own_date_is_tried_first():
    get = fake_get({url("20261003"): scoreboard()})
    reading, _ = ot.read_card(CARD, get=get)
    assert reading["segments"]["main"]["et"] == "20:00"
    assert reading["url"] == url("20261003") and get.calls == [url("20261003")]


def test_falls_back_to_the_next_days_scoreboard():
    get = fake_get({url("20261003"): {"events": []}, url("20261004"): scoreboard()})
    reading, _ = ot.read_card(CARD, get=get)
    assert reading["url"] == url("20261004")


def test_a_card_whose_times_dont_read_reports_why():
    get = fake_get({url("20261003"): scoreboard(main_bouts=MAIN[:1])})
    reading, _ = ot.read_card(CARD, get=get)
    assert "too few" in reading["error"] and get.calls == [url("20261003")]


def test_one_scoreboard_is_fetched_once_per_run():
    get = fake_get({url("20261003"): scoreboard()})
    cache = {}
    ot.read_card(CARD, get=get, cache=cache)
    ot.read_card(CARD, get=get, cache=cache)
    assert get.calls == [url("20261003")]


def test_transport_errors_never_raise():
    def boom(*a, **k):
        raise ConnectionError("dns")
    import requests
    orig = requests.get
    requests.get = boom
    try:
        reading, _ = ot.read_card(CARD)
    finally:
        requests.get = orig
    assert reading["status"] == 0 and "error" in reading


def events():
    return [dict(CARD), {"name": "UFC 999: Far vs. Away", "date": "2027-03-01"}]


def test_update_records_a_reading_and_skips_far_cards():
    get = fake_get({url("20261003"): scoreboard()})
    state, changed, read = ot.update(events(), {}, NOW, get=get)
    assert changed and read == 1 and state["source"] == "ESPN"
    c = state["cards"]["UFC 332: Silva vs. Wang|2026-10-03"]
    assert c["segments"]["prelim"]["et"] == "18:00" and c["confirmed_at"]
    assert "UFC 999: Far vs. Away|2027-03-01" not in state["cards"]


def test_a_failed_read_keeps_the_last_good_reading():
    good, _, _ = ot.update(events(), {}, NOW, get=fake_get(
        {url("20261003"): scoreboard()}))
    later = NOW.replace(hour=5)
    state, _, read = ot.update(events(), good, later, get=fake_get({}))
    c = state["cards"]["UFC 332: Silva vs. Wang|2026-10-03"]
    assert read == 1
    assert c["segments"]["main"]["et"] == "20:00"       # kept
    assert c["error"] and c["confirmed_at"] == good["cards"][
        "UFC 332: Silva vs. Wang|2026-10-03"]["confirmed_at"]


def test_cadence_gate():
    good, _, _ = ot.update(events(), {}, NOW, get=fake_get(
        {url("20261003"): scoreboard()}))
    get = fake_get({})
    soon = NOW.replace(minute=30)
    state, changed, read = ot.update(events(), good, soon, get=get)
    assert read == 0 and not changed and get.calls == []
    _, _, read = ot.update(events(), good, soon, get=get, force=True)
    assert read == 1


def test_switched_off_reads_nothing(monkeypatch, tmp_path):
    monkeypatch.setattr(ot, "TIMES_ESPN", False)
    monkeypatch.setattr(ot, "OUT_JSON", tmp_path / "official-times.json")
    monkeypatch.setattr(ot, "_get", lambda u: (_ for _ in ()).throw(AssertionError(u)))
    assert ot.main(now=NOW) == 0
    assert not (tmp_path / "official-times.json").exists()


# --- health.py --------------------------------------------------------------

def card_js(time="21:00", prelim="19:00", early="17:00", wint_lbl="Prelim"):
    text = data_js([(CARD["name"], CARD["date"], [
        fight("Natalia Silva", "Wang Cong", lbl="Main Event"),
        fight("Marcus McGhee", "Anthony Romero", lbl="Prelim"),
        fight("Anthony Wint", "Lucas Armand", lbl=wint_lbl),
        fight("Johnny Walker", "Mick Parkin", lbl="Early Prelim"),
    ])], loc="Salt Lake City", time=time, prelim=prelim)
    return text.replace('prelimTime:"%s",' % prelim,
                        'prelimTime:"%s",\n    earlyPrelimTime:"%s",' % (prelim, early))


def official():
    state, _, _ = ot.update([dict(CARD)], {}, NOW, get=fake_get(
        {url("20261003"): scoreboard()}))
    return state


def test_the_ufc_332_miss_is_reported_and_says_which_way():
    findings, summary = health.check(card_js(), now=NOW, official=official())
    msgs = [f["message"] for f in findings if f["check"] == "time-mismatch"]
    assert len(msgs) == 3
    assert any("main card is 21:00 ET here, ESPN says 20:00 ET "
               "(picks lock 60 min AFTER the bell)" in m for m in msgs)
    assert summary["block"] == 0                      # never blocks a publish


def test_matching_clocks_are_quiet():
    findings, _ = health.check(card_js("20:00", "18:00", "16:00"), now=NOW,
                               official=official())
    assert not kinds(findings) & {"time-mismatch", "segment-mismatch",
                                  "time-unconfirmed", "time-stale"}


def test_a_bout_in_the_wrong_segment_is_reported():
    findings, _ = health.check(card_js("20:00", "18:00", "16:00", wint_lbl="Early Prelim"),
                               now=NOW, official=official())
    seg = [f for f in findings if f["check"] == "segment-mismatch"]
    assert len(seg) == 1 and "Anthony Wint" in seg[0]["message"]
    assert seg[0]["severity"] == "WARN"


def test_an_imminent_card_with_no_reading_is_unconfirmed():
    findings, summary = health.check(card_js(), now=NOW,
                                     official={"cards": {}})
    assert "time-unconfirmed" in kinds(findings, "WARN")
    assert summary["block"] == 0


def test_no_file_means_not_checking_yet():
    findings, _ = health.check(card_js(), now=NOW, official=None)
    assert not kinds(findings) & {"time-mismatch", "time-unconfirmed"}


def test_a_stale_reading_on_fight_eve_is_flagged():
    stale = official()
    later = datetime(2026, 10, 3, 12, 0, tzinfo=timezone.utc)
    findings, _ = health.check(card_js("20:00", "18:00", "16:00"), now=later,
                               official=stale)
    assert "time-stale" in kinds(findings, "WARN")


def test_the_same_clock_a_day_apart_is_a_mismatch():
    # A Sunday-local card airing Saturday ET: page_is_card allows the day, but
    # the app pins every clock to the card's own date, so 20:00 on the wrong
    # day locks picks 24 hours off.
    shifted = official()
    for seg in shifted["cards"]["UFC 332: Silva vs. Wang|2026-10-03"]["segments"].values():
        seg["date"] = "2026-10-04"
    findings, _ = health.check(card_js("20:00", "18:00", "16:00"), now=NOW,
                               official=shifted)
    msgs = [f["message"] for f in findings if f["check"] == "time-mismatch"]
    assert len(msgs) == 3
    assert any("picks lock 1440 min early" in m for m in msgs)


def test_a_partial_reading_leaves_the_missing_segment_unconfirmed():
    partial = official()
    del partial["cards"]["UFC 332: Silva vs. Wang|2026-10-03"]["segments"]["early"]
    findings, summary = health.check(card_js("20:00", "18:00", "16:00"), now=NOW,
                                     official=partial)
    unc = [f for f in findings if f["check"] == "time-unconfirmed"]
    assert [f["segment"] for f in unc] == ["early"]
    assert summary["block"] == 0


# --- scrape.py takes the reading -------------------------------------------

import scrape  # noqa: E402


def built(*bouts):
    """A card as scrape.py builds it: [(label, f1, f2), ...]."""
    return [{"label": lbl, "f1": {"name": a}, "f2": {"name": b}} for lbl, a, b in bouts]


def fn_board():
    """A Fight Night: six-bout main card and two prelims, no early prelims."""
    main = [("Brendan Allen", "Christian Leroy Duncan"), ("A Two", "B Two"),
            ("A Three", "B Three"), ("A Four", "B Four"), ("A Five", "B Five"),
            ("Malcolm Wellmaker", "Otari Tanzilovi")]
    prelim = [("C One", "D One"), ("C Two", "D Two")]
    return scoreboard(main="2026-10-11T00:00Z", prelim="2026-10-10T21:00Z", early=None,
                      name="UFC Fight Night: Allen vs. Duncan", main_bouts=main,
                      prelim_bouts=prelim, early_bouts=())


FN = {"name": "UFC Fight Night: Allen vs. Duncan", "date": "2026-10-10"}


def fn_reading():
    state, _, _ = ot.update([dict(FN)], {}, NOW, get=fake_get(
        {url("20261010"): fn_board()}))
    return state["cards"]["UFC Fight Night: Allen vs. Duncan|2026-10-10"]


def fn_card():
    return built(("Main Event", "Brendan Allen", "Christian Leroy Duncan"),
                 ("Co-Main", "A Two", "B Two"), ("Main Card", "A Three", "B Three"),
                 ("Main Card", "A Four", "B Four"), ("Main Card", "A Five", "B Five"),
                 ("Prelim", "Malcolm Wellmaker", "Otari Tanzilovi"),
                 ("Prelim", "C One", "D One"), ("Prelim", "C Two", "D Two"))


def test_a_fight_night_reads_two_segments():
    assert set(fn_reading()["segments"]) == {"main", "prelim"}


def test_a_sixth_main_card_bout_is_relabelled():
    card = fn_card()
    main, prelim, early = scrape.apply_official_times(
        FN["name"], FN["date"], card, "20:00", "17:00", fn_reading())
    assert (main, prelim, early) == ("20:00", "17:00", None)
    assert card[5]["label"] == "Main Card"
    assert [f["label"] for f in card[6:]] == ["Prelim", "Prelim"]


def test_ufc_332_clocks_replace_the_slot_guess():
    rd = official()["cards"]["UFC 332: Silva vs. Wang|2026-10-03"]
    card = built(("Main Event", "Natalia Silva", "Wang Cong"),
                 ("Prelim", "Marcus McGhee", "Anthony Romero"),
                 ("Prelim", "Anthony Wint", "Lucas Armand"),
                 ("Early Prelim", "Johnny Walker", "Mick Parkin"))
    got = scrape.apply_official_times(CARD["name"], CARD["date"], card,
                                      "21:00", "19:00", rd)
    assert got == ("20:00", "18:00", "16:00")
    assert [f["label"] for f in card] == ["Main Event", "Prelim", "Prelim", "Early Prelim"]


def test_no_reading_changes_nothing():
    card = fn_card()
    before = [f["label"] for f in card]
    assert scrape.apply_official_times(FN["name"], FN["date"], card,
                                       "20:00", "17:00", None) == ("20:00", "17:00", None)
    assert [f["label"] for f in card] == before


def test_an_old_reading_is_not_used():
    cards = {"UFC Fight Night: Allen vs. Duncan|2026-10-10": fn_reading()}
    assert scrape.official_reading(cards, FN["name"], FN["date"], NOW)
    later = NOW + timedelta(hours=scrape.OFFICIAL_MAX_AGE_H + 1)
    assert scrape.official_reading(cards, FN["name"], FN["date"], later) is None


def test_a_clock_on_another_day_is_not_taken():
    rd = fn_reading()
    rd["segments"]["main"]["date"] = "2026-10-11"
    main, prelim, _ = scrape.apply_official_times(
        FN["name"], FN["date"], fn_card(), "21:00", "16:00", rd)
    assert main == "21:00" and prelim == "17:00"


def test_a_mostly_unmatched_roster_keeps_the_bout_order_split():
    card = built(("Main Event", "Brendan Allen", "Christian Leroy Duncan"),
                 ("Prelim", "Malcolm Wellmaker", "Otari Tanzilovi"),
                 ("Prelim", "X One", "Y One"), ("Prelim", "X Two", "Y Two"),
                 ("Prelim", "X Three", "Y Three"))
    scrape.apply_official_times(FN["name"], FN["date"], card, "20:00", "17:00",
                                fn_reading())
    assert card[1]["label"] == "Prelim"


def test_the_main_event_is_never_demoted():
    rd = fn_reading()
    rd["bouts"]["prelim"].append(["Brendan Allen", "Christian Leroy Duncan"])
    rd["bouts"]["main"] = rd["bouts"]["main"][1:]
    card = fn_card()
    scrape.apply_official_times(FN["name"], FN["date"], card, "20:00", "17:00", rd)
    assert card[0]["label"] == "Main Event"


def test_a_shared_surname_is_not_a_match():
    rd = {"bouts": {"main": [["Natalia Silva", "Wang Cong"]],
                    "prelim": [["Jean Silva", "Wang Cong"], ["A Two", "B Two"]]}}
    segs = health.bout_segments(rd)
    # Exact names still resolve; the ambiguous surname pair does not.
    assert health.segment_of(segs, "Natalia Silva", "Wang Cong") == "main"
    assert health.segment_of(segs, "N. Silva", "C. Wang") is None
    assert health.segment_of(segs, "X Two", "Y Two") is None
    # A respelling of a unique pair still matches, in either corner order.
    segs = health.bout_segments({"bouts": {"early": [["Rafael Dos Anjos",
                                                      "Alexander Hernandez"]]}})
    assert health.segment_of(segs, "Alexander Hernandez", "Rafael dos Anjos") == "early"


def test_reordered_names_and_suffixes_still_match():
    segs = health.bout_segments({"bouts": {"main": [["Natalia Silva", "Cong Wang"]],
                                           "prelim": [["Khalil Rountree Jr.", "Jon Doe"]]}})
    assert health.segment_of(segs, "Wang Cong", "Natalia Silva") == "main"
    assert health.segment_of(segs, "Khalil Rountree", "Jon Doe") == "prelim"
    card = built(("Main Event", "A One", "B One"),
                 ("Prelim", "Wang Cong", "Natalia Silva"))
    rd = {"segments": {"main": {"et": "20:00", "date": "2026-10-03"}},
          "bouts": {"main": [["A One", "B One"], ["Natalia Silva", "Cong Wang"]]}}
    scrape.apply_official_times("UFC 332: Silva vs. Wang", "2026-10-03", card,
                                "20:00", "18:00", rd)
    assert card[1]["label"] == "Main Card"
