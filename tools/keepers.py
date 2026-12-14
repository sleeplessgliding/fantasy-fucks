#!/usr/bin/env python3
"""Keeper eligibility page for next season.

    python3 tools/keepers.py

Rewrites the DATA line and the "Updated" date on the page named in tools/league.json
("keepers.page") from Sleeper. Before the postseason is final it shows each team's roster
at the end of the regular season (Week 13), marks anyone dropped since, and lists pickups
since then (not keepable). Once Week 17 is final it switches to the end-of-postseason
rosters and every ✓ is final: on the same roster at the end of Week 13 and Week 17.

Keeper prices follow the league rules: drafted round minus 1; rounds 1-2 can't be kept;
undrafted players cost their locked ADP round plus 2; a repeat keep subtracts 3, then 9
rounds from the original round (league.json "kept_before" holds last year's keepers).
"""
import datetime, json, re, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from ff import CFG, ROOT, SHORT, TZ, Sleeper, die  # noqa: E402

K = CFG["keepers"]
PAGE = ROOT / K["page"]
KEPT = {pid: v for pid, v in K["kept_before"].items() if not pid.startswith("_")}
POS_ORDER = {p: i for i, p in enumerate(["QB", "RB", "WR", "TE", "K", "DEF"])}


def ordinal(n):
    return f"{n}{'th' if 10 <= n % 100 <= 13 else {1: 'st', 2: 'nd', 3: 'rd'}.get(n % 10, 'th')}"


def price(pid, picks):
    """(cost round or None for ADP-based, keepable?, explanation)"""
    k = KEPT.get(pid)
    if k:
        year, pen = k["times"] + 1, 3 ** k["times"]
        cost = k["origin"] - pen
        base = f"Kept {k['times']}x already (counts as a round {k['origin']} pick). A {ordinal(year)}-year keep costs {k['origin']} − {pen}"
        if k["times"] >= 3 or cost < 1:
            return None, False, f"{base}: below the 1st round, so no more keeps."
        return cost, True, f"{base} = {ordinal(cost)} round."
    pick = picks.get(pid)
    if pick:
        r = pick["round"]
        if r <= 2:
            return None, False, f"Drafted in round {r}. Only 3rd-round-or-later picks can be kept."
        return r - 1, True, f"Drafted in round {r}, so the keeper price is a {ordinal(r - 1)}."
    return None, True, "Undrafted: costs the locked ADP round + 2 (ADP locks one week before the draft)."


def roster_players(S, week):
    out = {}
    for m in S._get(f"https://api.sleeper.app/v1/league/{CFG['league_id']}/matchups/{week}", f"m{week}.json"):
        out[m["roster_id"]] = (m.get("players") or [], m.get("starters") or [])
    missing = [rid for rid in S.rosters if not out.get(rid, ([], []))[0]]
    if missing: die(f"Sleeper has no Week {week} roster for roster_id {missing}")
    return out


def build():
    reg, post = K["regular_season_end"], K["postseason_end"]
    S = Sleeper(0, 0)
    last = S.league["settings"].get("last_scored_leg", 0)
    if last < reg: die(f"Week {reg} isn't final on Sleeper yet")
    final = last >= post
    picks = {p["player_id"]: p for p in S._get(f"https://api.sleeper.app/v1/draft/{S.league['draft_id']}/picks", "picks.json")}
    w_reg = roster_players(S, reg)
    w_post = roster_players(S, post) if final else None
    slots = [s for s in S.league["roster_positions"] if s != "BN"]

    teams = []
    for rid, r in S.rosters.items():
        held = set(w_reg[rid][0])
        shown, starters = (w_post[rid] if final else w_reg[rid])
        now = set(r.get("players") or [])
        later = [] if final else [p for p in now if p not in held]
        rows = []
        for pid in list(shown) + later:
            name, _, pos = S.player(pid)
            p = S.players.get(pid, {})
            cost, ok, why = price(pid, picks)
            pick = picks.get(pid)
            row = {"id": pid, "name": name, "pos": pos or "?", "nfl": p.get("team") or ("" if pos == "DEF" else "FA"),
                   "draft": f"{pick['round']}.{(pick['pick_no'] - 1) % len(S.rosters) + 1:02d}" if pick else None, "pick_no": pick["pick_no"] if pick else 999,
                   "by": SHORT.get(pick["roster_id"]) if pick and pick["roster_id"] != rid else None,
                   "kept": KEPT[pid]["times"] if pid in KEPT else 0,
                   "cost": cost, "why": why}
            if pid in later or pid not in held:
                row.update(section="added", status="no", why=f"Not on this roster at the end of Week {reg}. " + why)
            else:
                row["section"] = "start" if pid in starters else "bench"
                row["slot"] = slots[starters.index(pid)] if pid in starters else "BN"
                row["status"] = ("yes" if final else "pending") if ok else "no"
                if not final and pid not in now:
                    row["gone"] = True
            rows.append(row)
        start = [x for x in rows if x["section"] == "start"]
        start.sort(key=lambda x: starters.index(x["id"]))
        rest = sorted((x for x in rows if x["section"] != "start"),
                      key=lambda x: (POS_ORDER.get(x["pos"], 9), x["pick_no"], x["name"]))
        for x in rows: x.pop("pick_no")
        st = r["settings"]
        teams.append({"rid": rid, "owner": SHORT[rid], "team": S.team(rid), "avatar": S.avatar(rid),
                      "record": f"{st.get('wins', 0)}–{st.get('losses', 0)}" + (f"–{st['ties']}" if st.get("ties") else ""),
                      "sort": (-st.get("wins", 0), -(st.get("fpts", 0) + st.get("fpts_decimal", 0) / 100)),
                      "players": start + rest})
    teams.sort(key=lambda t: t.pop("sort"))
    return {"season": CFG["season"], "next": K["next_season"], "reg": reg, "post": post, "final": final,
            "through": datetime.datetime.now(TZ).strftime("%Y-%m-%d"), "teams": teams}


def main():
    if not PAGE.exists(): die(f"{PAGE.relative_to(ROOT)} doesn't exist")
    data = build()
    s = PAGE.read_text()
    line = "const DATA = " + json.dumps(data, ensure_ascii=False, separators=(",", ":")).replace("</", "<\\/") + ";"
    s, n = re.subn(r"^const DATA = .*;$", lambda m: line, s, count=1, flags=re.M)
    if n != 1: die("couldn't find the `const DATA = ...;` line on the page")
    s, n = re.subn(r'<p class="meta">Updated \d{4}-\d{2}-\d{2}</p>', f'<p class="meta">Updated {data["through"]}</p>', s, count=1)
    if n != 1: die("couldn't find the Updated date on the page")
    PAGE.write_text(s)
    rows = [p for t in data["teams"] for p in t["players"]]
    count = lambda st: sum(p["status"] == st for p in rows)
    print(f"keepers: {PAGE.relative_to(ROOT)} built from Week {data['post'] if data['final'] else data['reg']} rosters"
          f" ({'final' if data['final'] else 'Week ' + str(data['post']) + ' not final yet'}): "
          f"{count('yes') + count('pending')} keepable, {count('no')} not, {sum(bool(p.get('gone')) for p in rows)} dropped since Week {data['reg']}.")


if __name__ == "__main__":
    main()
