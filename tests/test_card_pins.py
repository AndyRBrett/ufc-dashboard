"""Hand-checked fixes for a card the automatic sources got wrong."""
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import scrape  # noqa: E402

PINS = {"Jane Doe": ("7-0-0", "2026-12-06")}


def card(rec="5-0-0", **fight):
    return [{"date": "2026-12-05", "fights": [{
        "f1": {"name": "Jane Doe", "record": rec}, "f2": {"name": "Ann Roe", "record": "3-1-0"},
        "winner": "", "method": "", **fight}]}]


def at(day):
    return datetime(2026, 12, day, 12, tzinfo=timezone.utc)


def test_a_pin_sets_the_card_and_the_stats_record():
    evs, cache = card(), {"Jane Doe": {"rec": "5-0-0", "url": "x"}}
    scrape.apply_record_pins(evs, cache, at(4), PINS)
    assert evs[0]["fights"][0]["f1"]["record"] == "7-0-0"
    assert cache["Jane Doe"] == {"rec": "7-0-0", "url": "x"}
    assert evs[0]["fights"][0]["f2"]["record"] == "3-1-0"


def test_a_pin_fills_a_blank_record_and_a_missing_cache_entry():
    evs, cache = card(rec=""), {}
    scrape.apply_record_pins(evs, cache, at(5), PINS)
    assert evs[0]["fights"][0]["f1"]["record"] == "7-0-0"
    assert cache["Jane Doe"]["rec"] == "7-0-0"


def test_a_pin_lapses_after_its_date():
    evs, cache = card(), {}
    scrape.apply_record_pins(evs, cache, at(7), PINS)
    assert evs[0]["fights"][0]["f1"]["record"] == "5-0-0"
    assert cache == {}


def test_a_pin_never_touches_a_decided_bout():
    evs, cache = card(winner="Jane Doe", method="KO/TKO"), {}
    scrape.apply_record_pins(evs, cache, at(5), PINS)
    assert evs[0]["fights"][0]["f1"]["record"] == "5-0-0"


def test_the_shipped_pins_are_well_formed():
    for name, (rec, until) in scrape._RECORD_PINS.items():
        assert name == scrape.clean(name)
        assert len(rec.split("-")) == 3 and all(p.isdigit() for p in rec.split("-"))
        datetime.strptime(until, "%Y-%m-%d")


def test_the_namesake_ufcstats_page_is_blocked():
    href = "http://www.ufcstats.com/fighter-details/0d68c7bfdff1dc34"
    assert scrape._ufcstats_blocked("Bruno Gustavo da Silva", href)
    assert scrape._ufcstats_blocked("Bruno Gustavo da Silva", href + "/")
    assert not scrape._ufcstats_blocked("Bruno Gustavo da Silva", "http://www.ufcstats.com/fighter-details/abc")
    assert not scrape._ufcstats_blocked("Someone Else", href)
    assert not scrape._ufcstats_blocked("Bruno Gustavo da Silva", None)


def test_search_skips_a_blocked_page(monkeypatch):
    bad = "http://www.ufcstats.com/fighter-details/0d68c7bfdff1dc34"
    monkeypatch.setattr(scrape, "_load_ufcstats_letter",
                        lambda letter: [("Bruno", "Silva", bad, "8", "1", "0")])
    monkeypatch.setattr(scrape.time, "sleep", lambda s: None)
    assert scrape._search_ufcstats("Bruno Gustavo da Silva") is None


def test_the_books_spelling_of_brener_reaches_the_card():
    assert scrape._odds_name("Elves Brenner") == "Elves Brener"
