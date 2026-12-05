"""ESPN scoreboard as a backup results source (Wikipedia stays the record)."""
import scrape

EV = "UFC Fight Night: Adesanya vs. Kopylov"
DATE = "2026-12-05"


def _fight(a, b, **kw):
    f = {"f1": {"name": a}, "f2": {"name": b}, "state": "pre"}
    f.update(kw)
    return f


def _comp(a, b, winner=None, name="STATUS_FINAL", period=3, details=None):
    done = name == "STATUS_FINAL"
    return {
        "status": {"period": period,
                   "type": {"name": name, "state": "post" if done else "in",
                            "completed": done}},
        "competitors": [
            {"athlete": {"displayName": a}, "winner": winner == a},
            {"athlete": {"displayName": b}, "winner": winner == b},
        ],
        "details": details or [],
    }


def _payload(*comps, ev_name="Adesanya vs. Kopylov", date="2026-12-05T15:00Z"):
    return {"events": [{"name": ev_name, "date": date, "competitions": list(comps)}]}


def test_final_bout_named_as_the_card_spells_it():
    fights = [_fight("Anvarbek Daniyalbekov", "Robert Bryczek")]
    p = _payload(_comp("Robert Bryczek", "Anvarbek Daniyalbekov",
                       winner="Anvarbek Daniyalbekov",
                       details=[{"type": {"text": "Unofficial Winner Decision"}}]))
    res = scrape.parse_espn_results(p, EV, DATE, fights)
    assert res == [{"winner": "Anvarbek Daniyalbekov", "loser": "Robert Bryczek",
                    "method": "Decision", "round": 3, "source": "espn"}]


def test_in_progress_and_no_winner_are_skipped():
    fights = [_fight("A Alpha", "B Bravo"), _fight("C Charlie", "D Delta")]
    p = _payload(_comp("A Alpha", "B Bravo", name="STATUS_IN_PROGRESS_2"),
                 _comp("C Charlie", "D Delta", winner=None))
    assert scrape.parse_espn_results(p, EV, DATE, fights) == []


def test_other_event_or_date_is_ignored():
    fights = [_fight("A Alpha", "B Bravo")]
    comp = _comp("A Alpha", "B Bravo", winner="A Alpha")
    assert scrape.parse_espn_results(_payload(comp, ev_name="Smith vs. Jones"),
                                     EV, DATE, fights) == []
    assert scrape.parse_espn_results(_payload(comp, date="2026-12-09T15:00Z"),
                                     EV, DATE, fights) == []


def test_unknown_method_text_is_blank():
    fights = [_fight("A Alpha", "B Bravo")]
    p = _payload(_comp("A Alpha", "B Bravo", winner="A Alpha", period=1,
                       details=[{"type": {"text": "Unofficial Winner Kotko"}},
                                ]))
    assert scrape.parse_espn_results(p, EV, DATE, fights)[0]["method"] == "KO/TKO"
    p = _payload(_comp("A Alpha", "B Bravo", winner="A Alpha",
                       details=[{"type": {"text": "Unofficial Winner Points"}}]))
    assert scrape.parse_espn_results(p, EV, DATE, fights)[0]["method"] == ""


def _doc(*fights):
    return {"EVENTS": [{"name": EV, "date": DATE, "fights": list(fights)}]}


def _run(monkeypatch, doc, wikitext, payload, enabled=True):
    monkeypatch.setattr(scrape, "fetch_event_wikitext", lambda n, s: wikitext)
    monkeypatch.setattr(scrape, "_espn_scoreboard", lambda d: payload)
    monkeypatch.setattr(scrape, "RESULTS_ESPN", enabled)
    monkeypatch.setattr(scrape.time, "sleep", lambda s: None)
    now = scrape.datetime(2026, 12, 5, 17, 30, tzinfo=scrape.timezone.utc)
    return scrape.step_inject_results(doc, now)


def test_espn_fills_when_wikipedia_has_nothing(monkeypatch):
    doc = _doc(_fight("Rafael Rebecki", "Elves Brener"))
    n, new = _run(monkeypatch, doc, "", _payload(
        _comp("Rafael Rebecki", "Elves Brener", winner="Elves Brener", period=2)))
    f = doc["EVENTS"][0]["fights"][0]
    assert n == 1 and f["state"] == "post" and f["winner"] == "Elves Brener"
    assert f["round"] == 2
    assert new and new[0]["event_date"] == DATE


def test_switch_off(monkeypatch):
    doc = _doc(_fight("Rafael Rebecki", "Elves Brener"))
    n, _ = _run(monkeypatch, doc, "", _payload(
        _comp("Rafael Rebecki", "Elves Brener", winner="Elves Brener")), enabled=False)
    assert n == 0 and doc["EVENTS"][0]["fights"][0]["state"] == "pre"


def test_wikipedia_wins_over_espn(monkeypatch):
    doc = _doc(_fight("Rafael Rebecki", "Elves Brener"))
    wiki = ("{{MMAevent bout\n|Lightweight\n|Elves Brener\n|def.\n|Rafael Rebecki\n"
            "|Submission (rear-naked choke)\n|1\n|3:10\n}}")
    _run(monkeypatch, doc, wiki, _payload(
        _comp("Rafael Rebecki", "Elves Brener", winner="Elves Brener", period=2)))
    f = doc["EVENTS"][0]["fights"][0]
    assert f["method"] == "Submission" and f["round"] == 1


def test_wikipedia_later_corrects_espn_method_and_round(monkeypatch):
    doc = _doc(_fight("Rafael Rebecki", "Elves Brener"))
    _run(monkeypatch, doc, "", _payload(
        _comp("Rafael Rebecki", "Elves Brener", winner="Elves Brener", period=1)))
    wiki = ("{{MMAevent bout\n|Lightweight\n|Elves Brener\n|def.\n|Rafael Rebecki\n"
            "|Submission (rear-naked choke)\n|1\n|3:10\n}}")
    _run(monkeypatch, doc, wiki, {})
    f = doc["EVENTS"][0]["fights"][0]
    assert f["method"] == "Submission" and f["winner"] == "Elves Brener"
