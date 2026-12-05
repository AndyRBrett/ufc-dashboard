"""Temporary live check of the Wikipedia stats path (probe branch only)."""
import json
import sys

sys.path.insert(0, ".")
import datafile  # noqa: E402
import scrape  # noqa: E402

doc = datafile.read_files(".")
stats = doc.get("FIGHTER_STATS", {})
evs = [e for e in doc["EVENTS"] if e.get("date", "") >= "2026-12-05"][:3]
ok = miss = 0
for e in evs:
    wt = scrape.fetch_event_wikitext(e["name"], e.get("slug"))
    scrape.parse_upcoming_card(wt)
    print("EVENT", e["name"], file=sys.stderr)
    for f in e["fights"]:
        for side in (f["f1"], f["f2"]):
            n = side["name"]
            prev = stats.get(n, {})
            s = scrape.fetch_fighter_stats(n, prev=prev, force=True)
            ok += bool(s)
            miss += not s
            print("ROW " + json.dumps({
                "name": n, "card_rec": side.get("record"), "prev_rec": prev.get("rec"),
                "link": scrape._CARD_WIKI_TITLES.get(n),
                "new": s and {k: s.get(k) for k in ("rec", "ht", "rch", "stn", "dob", "ko", "sub",
                                                     "rates_at", "rates_stale", "url")},
                "form": s and s["form"], "opp": s and s["opp"][:4], "res": s and s["res"][:4],
                "prev": {k: prev.get(k) for k in ("ht", "rch", "stn", "dob", "ko", "sub")},
                "prev_opp": prev.get("opp", [])[:4],
            }, ensure_ascii=False))
print(f"SUMMARY ok={ok} miss={miss}")
