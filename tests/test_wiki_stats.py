"""Fighter stats from Wikipedia (fetch_fighter_stats and its parsers).

UFCStats has served a JavaScript browser check since 2026-11-27 and the
scraper no longer reads it. These hold the Wikipedia replacement to the shape
the app, the Lab and FightBot already read: the same fields, UFC bouts only in
form/opp/res, and the striking/grappling rates Wikipedia lacks carried over
with the date they were read.
"""

import sys
from datetime import date, datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import scrape  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "wiki-stats"
OLIVEIRA = (FIX / "oliveira.wikitext").read_text(encoding="utf-8")
NOW = datetime(2026, 12, 5, 12, tzinfo=timezone.utc)


def test_bio_fields_come_out_in_the_format_ufcstats_used():
    assert scrape.wiki_dob(OLIVEIRA) == "Oct 17, 1989"
    assert scrape.wiki_height(OLIVEIRA) == "5' 10\""
    assert scrape.wiki_reach(OLIVEIRA) == "74\""
    assert scrape.wiki_stance(OLIVEIRA) == "Orthodox"
    assert scrape._wiki_record(OLIVEIRA) == "37-11-0"


def test_other_height_and_reach_spellings():
    def box(**kv):
        return "{{Infobox martial artist\n" + "".join(f"| {k} = {v}\n" for k, v in kv.items()) + "}}"
    assert scrape.wiki_height(box(height="{{convert|6|ft|4|in|cm|abbr=on}}")) == "6' 4\""
    assert scrape.wiki_height(box(height="{{height|m=1.78}}")) == "5' 10\""
    assert scrape.wiki_height(box(height="{{convert|185|cm|ftin|abbr=on}}")) == "6' 1\""
    assert scrape.wiki_reach(box(reach="{{convert|193|cm|in|abbr=on}}")) == "76\""
    assert scrape.wiki_reach(box(reach="76 in (193 cm)")) == "76\""
    assert scrape.wiki_dob(box(birth_date="{{Birth date and age|df=yes|1996|9|23}}")) == "Sep 23, 1996"
    assert scrape.wiki_dob(box(birth_date="23 September 1996")) == "Sep 23, 1996"
    # Nothing readable is blank, never a guess.
    assert scrape.wiki_height(box(height="")) == ""
    assert scrape.wiki_reach(box(weight="155 lb")) == ""
    assert scrape.wiki_stance(box(stance="Unknown")) == ""


def test_history_lists_completed_ufc_bouts_newest_first():
    h = scrape.wiki_fight_history(OLIVEIRA)
    # Both layouts (one cell per line, inline "||") read; the NC and the two
    # regional wins are left out, as UFCStats' list never had them.
    assert h["opp"] == ["Max Holloway", "Mateusz Gamrot", "Ilia Topuria"]
    assert h["res"] == ["W U-Dec R5 2026", "W Sub R2 2025", "L KO/TKO R1 2025"]
    assert h["form"] == [{"r": "W", "m": "Dec"}, {"r": "W", "m": "Sub"}, {"r": "L", "m": "KO"}]
    assert (h["ko"], h["sub"]) == (0, 1)
    assert h["last_ufc"] == date(2026, 3, 7)


def test_a_reference_or_style_attribute_never_becomes_a_cell():
    rows = scrape._wiki_record_rows(OLIVEIRA)
    assert rows[1][0] == "Win" and rows[1][2] == "[[Mateusz Gamrot]]"
    nc = [r for r in rows if "NC" in r[0]][0]
    assert nc[0] == "NC"


def test_only_fighter_articles_are_accepted():
    assert scrape.is_wiki_fighter_page(OLIVEIRA)
    assert not scrape.is_wiki_fighter_page("{{hndis|Silva, Bruno}}\n" + "x" * 300)
    assert not scrape.is_wiki_fighter_page("{{Infobox football biography\n| name = Bruno Silva\n}}" + "x" * 300)
    assert not scrape.is_wiki_fighter_page("#REDIRECT [[Charles Oliveira]]")


def test_card_links_name_the_article_to_read():
    assert scrape.card_wiki_title("[[Bruno Silva (fighter, born 1990)|Bruno Silva]]") == \
        "Bruno Silva (fighter, born 1990)"
    assert scrape.card_wiki_title("[[Ilia Topuria]] (c)") == "Ilia Topuria"
    assert scrape.card_wiki_title("Plain Name") == ""
    assert scrape.card_wiki_title("[[File:Flag.svg]]") == ""
    wt = ("{{MMAevent bout\n|Flyweight\n|[[Bruno Silva (fighter, born 1990)|Bruno Gustavo da Silva]]\n"
          "|vs.\n|[[Joshua Van]]\n|\n}}")
    scrape._CARD_WIKI_TITLES.clear()
    fights = scrape.parse_upcoming_card(wt)
    assert fights[0]["f1"] == "Bruno Gustavo da Silva"
    assert scrape._CARD_WIKI_TITLES["Bruno Gustavo da Silva"] == "Bruno Silva (fighter, born 1990)"
    assert scrape._CARD_WIKI_TITLES["Joshua Van"] == "Joshua Van"


def test_the_card_link_is_tried_first_and_a_non_fighter_page_is_skipped(monkeypatch):
    seen = []
    pages = {"Bruno_Silva_(fighter,_born_1990)": OLIVEIRA}

    def fake(slug, follow_redirects=False):
        seen.append(slug)
        return pages.get(slug, "{{hndis|Silva}}" + "x" * 300)
    monkeypatch.setattr(scrape, "fetch_wikitext", fake)
    monkeypatch.setitem(scrape._CARD_WIKI_TITLES, "Bruno Gustavo da Silva", "Bruno Silva (fighter, born 1990)")
    title, wt = scrape.resolve_fighter_wiki_page("Bruno Gustavo da Silva")
    assert title == "Bruno Silva (fighter, born 1990)" and wt == OLIVEIRA
    assert seen == ["Bruno_Silva_(fighter,_born_1990)"]

    seen.clear()
    pages = {"Jane_Doe_(fighter)": OLIVEIRA}
    title, _ = scrape.resolve_fighter_wiki_page("Jane Doe")
    assert title == "Jane Doe (fighter)"
    assert seen == ["Jane_Doe", "Jane_Doe_(fighter)"]


def test_rates_carry_over_dated_and_flagged_once_the_fighter_fights_again(monkeypatch):
    monkeypatch.setattr(scrape, "fetch_wikitext", lambda slug, follow_redirects=False: OLIVEIRA)
    prev = {"slpm": 3.4, "acc": 53, "td": 2.2, "tdd": 57, "stn": "Orthodox",
            "fetched_at": "2026-01-10T08:00:00+00:00",
            "url": "http://www.ufcstats.com/fighter-details/07f72a2a7591b409"}
    s = scrape.fetch_fighter_stats("Charles Oliveira", prev=prev)
    assert (s["slpm"], s["acc"], s["td"], s["tdd"]) == (3.4, 53, 2.2, 57)
    assert s["rates_at"] == "2026-01-10"
    assert s["rates_stale"] is True          # UFC 326 (Mar 7) came after
    assert s["url"] == "https://en.wikipedia.org/wiki/Charles_Oliveira"
    assert s["rec"] == "37-11-0" and s["opp"][0] == "Max Holloway"

    # Read after the last bout: not stale. The date already on the rates wins.
    prev2 = dict(s, rates_at="2026-03-20")
    prev2.pop("rates_stale")
    s2 = scrape.fetch_fighter_stats("Charles Oliveira", prev=prev2)
    assert s2["rates_at"] == "2026-03-20" and "rates_stale" not in s2

    # A fighter first seen after the switch has no rates at all, never zeros.
    s3 = scrape.fetch_fighter_stats("Charles Oliveira", prev={})
    assert not any(k in s3 for k in scrape.STATS_RATE_KEYS + ("rates_at",))


def test_a_blank_bio_field_never_replaces_a_known_one(monkeypatch):
    no_stance = OLIVEIRA.replace("| stance          = [[Orthodox stance|Orthodox]]\n", "")
    monkeypatch.setattr(scrape, "fetch_wikitext", lambda slug, follow_redirects=False: no_stance)
    s = scrape.fetch_fighter_stats("Charles Oliveira", prev={"stn": "Southpaw"})
    assert s["stn"] == "Southpaw"


def test_no_article_or_a_parse_error_is_a_failure_that_keeps_the_cache(monkeypatch):
    monkeypatch.setattr(scrape, "fetch_wikitext", lambda slug, follow_redirects=False: "")
    assert scrape.fetch_fighter_stats("Nobody Here") is None

    def boom(slug, follow_redirects=False):
        raise RuntimeError("network")
    monkeypatch.setattr(scrape, "fetch_wikitext", boom)
    assert scrape.fetch_fighter_stats("Charles Oliveira") is None


def test_ufcstats_era_entries_move_to_wikipedia_despite_their_cooldown():
    # 158 fighters carry a fetch_failed from UFCStats' block; that cooldown is
    # about UFCStats, so it must not keep them off Wikipedia.
    old = {"rec": "10-2-0", "form": [{"r": "W"}], "opp": ["X"], "res": ["W"],
           "url": "http://www.ufcstats.com/fighter-details/abc",
           "fetched_at": "2026-11-25T00:00:00+00:00",
           "fetch_failed": "2026-12-04T00:00:00+00:00"}
    assert scrape._needs_stats_fetch(old, NOW) == (True, True)
    # ...but a Wikipedia miss does hold it in the normal cooldown.
    missed = dict(old, fail_src="wikipedia")
    assert scrape._needs_stats_fetch(missed, NOW) == (False, False)
    # A fresh Wikipedia entry is left alone.
    fresh = dict(old, url="https://en.wikipedia.org/wiki/X", fetched_at=NOW.isoformat())
    fresh.pop("fetch_failed")
    assert scrape._needs_stats_fetch(fresh, NOW) == (False, False)


def test_the_retired_ufcstats_path_is_gone():
    # No solver, no browser-like headers, no request to the site.
    for name in ("_ufcstats_get", "_solve_ufcstats_pow", "_parse_ufcstats_challenge",
                 "_search_ufcstats", "_load_ufcstats_letter", "UFCSTATS_HDR"):
        assert not hasattr(scrape, name), name
    src = (Path(scrape.__file__)).read_text(encoding="utf-8")
    assert "ufcstats.com/statistics" not in src
    assert "Mozilla/5.0" not in src


def test_rate_fields_are_public_and_bookkeeping_stays_private():
    import datafile
    assert "fail_src" in datafile.STATS_BOOKKEEPING
    for k in ("rates_at", "rates_stale"):
        assert k not in datafile.STATS_BOOKKEEPING


# Layouts the live check against real pages turned up (Dec 5 card).
LIVE_TABLE = """{{Infobox martial artist
| name = Roberto Soldić
| mma_win = 22
| mma_loss = 4
}}
{{MMA record start}}
<!--|-
|
|align=center|
|[[Next Opponent]]
|
|[[UFC 340]]
|{{dts|2027|January|9}}
|-->
|{{yes2}}Win
|align=center| 22–4 (1)
|[[Khaos Williams]]
|Decision (unanimous)
|[[UFC 332]]
|{{dts|format=dmy|2026|October|3}}
|align=center|3
|align=center|5:00
|-
|{{no2|Loss}}
|align=center|21–4
|[[Rafael dos Anjos]]
|TKO (knee injury)
|[[UFC 308]]
|{{dts|format=dmy|2024|October|26}}
|align=center|1
|align=center|5:00
|-
|{{draw}}Draw
|align=center|21–3–1
|[[Marcus Buchecha]]
|Draw (majority)
|[[UFC on ESPN: Royval vs. Kape]]
|{{dts|2023|December|13}}
|align=center|3
|align=center|5:00
{{end}}
"""


def test_a_first_bout_with_no_row_marker_and_other_live_layouts_are_read():
    h = scrape.wiki_fight_history(LIVE_TABLE)
    # The first bout has no "|-" before it, the commented-out booking is not a
    # bout, the loss marker carries its word, the dates have a format option
    # and a draw is tagged by its decision as UFCStats did.
    assert h["opp"] == ["Khaos Williams", "Rafael dos Anjos", "Marcus Buchecha"]
    assert h["res"] == ["W U-Dec R3 2026", "L KO/TKO R1 2024", "D M-Dec R3 2023"]
    assert h["last_ufc"] == date(2026, 10, 3)
    assert scrape._wiki_record(LIVE_TABLE) == "22-4-0"
    assert scrape.is_wiki_fighter_page(LIVE_TABLE)


def test_infobox_record_field_spellings():
    assert scrape._wiki_record("| mmawins = 24\n| mmalosses = 6\n| mmadraws = 1") == "24-6-1"
    assert scrape._wiki_record("| wins = 5\n| losses = 2\n| amateur wins = 9") == "5-2-0"
    assert scrape._wiki_record("| ko wins = 3\n| mma_win = 7 | mma_loss = 1") == "7-1-0"
    # Split by method in the infobox (Geoff Neal's page) and in {{MMArecordbox}}
    # (Akbar Abdullaev's); amateur fields never count.
    neal = ("| mma_ko_win = 10\n| mma_sub_win = 2\n| mma_dec_win = 4\n| mma_dq_win = \n"
            "| mma_ko_loss = 3\n| mma_sub_loss = 2\n| mma_dec_loss = 3\n| mma_draw = \n"
            "| am_win = 10\n| am_loss = 1")
    assert scrape._wiki_record(neal) == "16-8-0"
    assert scrape._wiki_record("{{MMArecordbox\n|ko-wins=13\n|ko-losses=\n|sub-wins=1\n|nc=\n}}") == "14-0-0"
    assert scrape._wiki_record("| mma_ko_win = 4\n| mma_draw = 1\n| mma_dec_loss = 2") == "4-2-1"


def test_a_disambiguation_page_is_followed_to_its_fighter_entry(monkeypatch):
    dab = ("'''Marco Tulio''' may refer to:\n"
           "* [[Marco Túlio (footballer, born 1981)]], Brazilian football midfielder\n"
           "* [[Marco Túlio (fighter)]], Brazilian mixed martial artist\n{{hndis}}")
    pages = {"Marco_Tulio": dab, "Marco_Túlio_(fighter)": OLIVEIRA}
    seen = []

    def fake(slug, follow_redirects=False):
        seen.append(slug)
        return pages.get(slug, "")
    monkeypatch.setattr(scrape, "fetch_wikitext", fake)
    monkeypatch.delitem(scrape._CARD_WIKI_TITLES, "Marco Tulio", raising=False)
    title, wt = scrape.resolve_fighter_wiki_page("Marco Tulio")
    assert title == "Marco Túlio (fighter)" and wt == OLIVEIRA
    assert seen == ["Marco_Tulio", "Marco_Túlio_(fighter)"]
    # A footballer-only list leads nowhere.
    assert scrape.wiki_fighter_link_from_disambiguation(
        "Marco Tulio", dab.replace("fighter)]], Brazilian mixed martial artist", "x)]]")) is None


def test_a_fighter_the_card_names_without_a_link_gets_no_name_guess(monkeypatch):
    seen = []

    def fake(slug, follow_redirects=False):
        seen.append(slug)
        return OLIVEIRA      # a namesake's article would look just as valid
    monkeypatch.setattr(scrape, "fetch_wikitext", fake)
    monkeypatch.setitem(scrape._CARD_WIKI_TITLES, "Chris Padilla", "")
    assert scrape.resolve_fighter_wiki_page("Chris Padilla") == (None, "")
    assert seen == []
    # A page cached from an earlier read is still used.
    title, _ = scrape.resolve_fighter_wiki_page(
        "Chris Padilla", cached_url="https://en.wikipedia.org/wiki/Chris_Padilla_(fighter)")
    assert title == "Chris Padilla (fighter)"
    # A later linked mention wins over an unlinked one, never the reverse.
    scrape.remember_card_wiki_title("Chris Padilla", "[[Chris Padilla (fighter)|Chris Padilla]]")
    scrape.remember_card_wiki_title("Chris Padilla", "Chris Padilla")
    assert scrape._CARD_WIKI_TITLES["Chris Padilla"] == "Chris Padilla (fighter)"


def test_the_record_comes_from_the_newest_bout_when_the_infobox_lags(monkeypatch):
    lagging = LIVE_TABLE.replace("| mma_win = 22", "| mma_win = 21")
    assert scrape._wiki_record(lagging) == "21-4-0"
    assert scrape.wiki_table_record(lagging) == "22-4-0"
    monkeypatch.setattr(scrape, "resolve_fighter_wiki_page", lambda *a, **k: ("Roberto Soldić", lagging))
    assert scrape.fetch_fighter_stats("Roberto Soldic")["rec"] == "22-4-0"


def test_a_page_behind_the_cached_record_keeps_the_record_and_history():
    prev = {"rec": "21-6-0", "opp": ["Newest Opponent", "Older"], "res": ["W U-Dec R3 2026", "L Sub R3 2026"],
            "form": [{"r": "W", "m": "Dec"}], "ko": 4, "sub": 1, "ht": "5' 11\""}
    fresh = {"rec": "20-5-0", "opp": ["Older"], "res": ["L Sub R3 2026"], "form": [], "ko": 3, "sub": 1,
             "ht": "5' 11\"", "dob": "Oct 06, 1992", "url": scrape.wiki_url("Yair Rodríguez")}
    out = scrape.merge_with_cached_record("Yair Rodriguez", dict(fresh), prev)
    assert out["rec"] == "21-6-0" and out["opp"] == prev["opp"] and out["ko"] == 4
    assert out["dob"] == "Oct 06, 1992" and out["url"] == fresh["url"]
    # A page that has caught up (or is ahead) is taken as read, and a read
    # with no record keeps the cached one.
    ahead = scrape.merge_with_cached_record("X", dict(fresh, rec="22-6-0"), prev)
    assert ahead["opp"] == ["Older"] and ahead["rec"] == "22-6-0"
    assert scrape.merge_with_cached_record("X", dict(fresh, rec=""), prev)["rec"] == "21-6-0"
    assert scrape.record_bouts("14-7-1") == 22 and scrape.record_bouts("") == 0
