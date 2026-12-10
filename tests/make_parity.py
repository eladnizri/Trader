#!/usr/bin/env python3
"""Write tests/parity.json: what the personal app's alert checker answers.

The new alert engine (shared/logic.js) is a port of the personal app's
scripts/check_alerts.py. This runs that original, read-only, on fixed inputs
and records its answers, so tests/logic.test.mjs can hold the port to them
without needing the old repo:

  - trail: 33 open trades on synthetic daily bars, and the stop trail_for()
    suggests for each (the same suggestion the app shows);
  - advice: earnings_advice() for a spread of positions;
  - runs: a sequence of whole alert runs through main(), with the network,
    the clock and ntfy replaced, recording every notification it sends and
    the alert state it leaves behind.

    python3 tests/make_parity.py /path/to/old/Stocksapp

Nothing is written to the old checkout: its data paths are pointed at a
temporary folder first.
"""
import datetime as real_dt
import importlib.util
import json
import os
import random
import sys
import tempfile
import types
from zoneinfo import ZoneInfo

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "parity.json")


def load_checker(old):
    path = os.path.join(old, "scripts", "check_alerts.py")
    spec = importlib.util.spec_from_file_location("check_alerts", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def walk(seed, n, start, drift):
    """Daily bars [t, o, h, l, c, v], weekdays only, oldest first."""
    rnd = random.Random(seed)
    day = real_dt.date(2026, 6, 1)
    out, c = [], start
    while len(out) < n:
        if day.weekday() < 5:
            o = c
            c = max(1.0, o * (1 + drift + rnd.gauss(0, 0.018)))
            h = max(o, c) * (1 + abs(rnd.gauss(0, 0.008)))
            l = min(o, c) * (1 - abs(rnd.gauss(0, 0.008)))
            out.append([day.isoformat(), round(o, 2), round(h, 2), round(l, 2),
                        round(c, 2), 1000000])
        day += real_dt.timedelta(days=1)
    return out


def as_py(bars):
    return [{"t": b[0], "h": b[2], "l": b[3], "c": b[4]} for b in bars]


def trail_cases(ca):
    """33 trades: most generated, the rest the edges worth pinning."""
    cases = []
    rnd = random.Random(7)
    for i in range(26):
        bars = walk(100 + i, rnd.randint(40, 140), rnd.uniform(20, 400),
                    rnd.choice([0.004, 0.002, 0.0, -0.002]))
        k = rnd.randint(5, len(bars) - 3)
        entry = bars[k][4]
        a = ca.atr(as_py(bars[:k + 1])) or entry * 0.02
        stop0 = round(entry - a * rnd.uniform(1.0, 2.5), 2)
        stop = stop0
        if i % 4 == 1:
            stop = round(entry * rnd.uniform(0.99, 1.02), 2)   # already trailed past entry
        elif i % 4 == 2:
            stop = round((stop0 + entry) / 2, 2)
        price = round(bars[-1][4] * rnd.uniform(0.97, 1.04), 2)
        cases.append({"name": f"walk {i}", "bars": bars, "price": price,
                      "pos": {"entry": entry, "stop": stop, "stop0": stop0,
                              "opened": bars[k][0]}})
    up = walk(900, 80, 100, 0.006)
    e = up[30][4]
    edges = [
        ("no bars", [], 120.0, {"entry": e, "stop": e - 5, "stop0": e - 5, "opened": up[30][0]}),
        ("no price", up, None, {"entry": e, "stop": e - 5, "stop0": e - 5, "opened": up[30][0]}),
        ("opened after the last bar", up, up[-1][4], {"entry": e, "stop": e - 5, "stop0": e - 5, "opened": "2027-01-04"}),
        ("opened before the first bar", up, up[-1][4], {"entry": e, "stop": e - 5, "stop0": e - 5, "opened": "2026-01-02"}),
        ("price under the entry", up, round(e * 0.97, 2), {"entry": e, "stop": e - 5, "stop0": e - 5, "opened": up[30][0]}),
        ("stop just under the price", up, up[-1][4], {"entry": e, "stop": round(up[-1][4] * 0.995, 2), "stop0": e - 5, "opened": up[30][0]}),
        ("two bars", up[:2], up[1][4], {"entry": up[0][4], "stop": up[0][4] - 3, "stop0": up[0][4] - 3, "opened": up[0][0]}),
    ]
    for name, bars, price, pos in edges:
        cases.append({"name": name, "bars": bars, "price": price, "pos": pos})
    assert len(cases) == 33
    for c in cases:
        pos = dict(c["pos"])
        sug = ca.trail_for(pos, c["price"], as_py(c["bars"]))
        c["want"] = None if not sug else {"p": sug["p"], "label": sug["label"],
                                          "r": round(sug["r"], 6)}
    return cases


def advice_cases(ca):
    out = []
    for entry, stop, stop0, price in [
        (100, 90, 90, 125), (100, 90, 90, 110), (100, 90, 90, 100), (100, 90, 90, 95),
        (100, 101, 90, 120), (100, 100, 90, 99), (50, 45, 45, 55.01), (50, 45, 45, 49.99),
        (200, 180, 180, None), (100, 90, None, 120), (100, 110, 110, 120),
    ]:
        pos = {"entry": entry, "stop": stop, "stop0": stop0}
        out.append({"pos": pos, "price": price, "want": ca.earnings_advice(pos, price)})
    return out


# ---- whole runs -------------------------------------------------------------
STATE0 = {
    "setups": [
        {"id": 1, "s": "NVDA", "entry": 150, "stop": 140, "dir": "above", "alert": True},
        {"id": 2, "s": "AMD", "entry": 100, "stop": 95, "alert": False},
        {"id": 3, "s": "nflx", "entry": 900.5, "stop": 860, "alert": True},
    ],
    "trades": [
        {"id": 11, "s": "AAPL", "entry": 200, "stop": 190, "stop0": 190, "target": 260,
         "qty": 50, "exits": [{"q": 10, "p": 215}], "opened": "2026-10-01", "status": "open"},
        {"id": 12, "s": "MSFT", "entry": 400, "stop": 380, "stop0": 380, "qty": None,
         "opened": "2026-11-02", "status": "open"},
        {"id": 13, "s": "TSLA", "entry": 300, "stop": 280, "stop0": 280, "qty": 5,
         "opened": "2026-09-01", "status": "closed"},
    ],
    "alerts": [{"id": 21, "s": "META", "p": 600, "d": "below"},
               {"id": 22, "s": "NVDA", "p": 150, "d": "above"}],
}


def payload(state):
    """What the personal app sent the checker (its syncPayload), from a state."""
    alerts, seen = [], set()

    def add(s, d, p, m):
        k = f"{s}|{d}|{p}"
        if k not in seen and p and p > 0:
            seen.add(k)
            alerts.append({"s": s, "d": d, "p": p, "m": m})
    for s in state["setups"]:
        if s.get("alert") is not False:
            add(s["s"], s.get("dir") or "above", s["entry"], "כניסה לסטאפ")
    open_ = [t for t in state["trades"] if t.get("status") != "closed"]
    for t in open_:
        add(t["s"], "below", t["stop"], "סטופ")
        if t.get("target"):
            add(t["s"], "above", t["target"], "יעד")
    for a in state["alerts"]:
        add(a["s"], a["d"], a["p"], "התראת מחיר")
    positions = []
    for t in open_:
        q = t.get("qty")
        if q:
            q = max(0, q - sum(e["q"] for e in t.get("exits", [])))
        positions.append({"id": t["id"], "s": t["s"], "entry": t["entry"], "qty": q,
                          "stop": t["stop"], "stop0": t["stop0"],
                          "target": t.get("target"), "opened": t["opened"]})
    return {"alerts": alerts, "positions": positions}


def runs(ca, tmp):
    aapl = walk(31, 140, 150, 0.003)
    msft = walk(32, 140, 380, 0.0005)
    bars = {"AAPL": aapl, "MSFT": msft}
    a_last = aapl[-1][4]
    st = json.loads(json.dumps(STATE0))
    st["trades"][0]["opened"] = aapl[100][0]
    st["trades"][0]["entry"] = aapl[100][4]
    st["trades"][0]["stop"] = st["trades"][0]["stop0"] = round(aapl[100][4] * 0.94, 2)
    st["trades"][0]["target"] = round(a_last * 1.3, 2)
    st["trades"][1]["opened"] = msft[120][0]
    st["trades"][1]["entry"] = msft[120][4]
    st["trades"][1]["stop"] = st["trades"][1]["stop0"] = round(msft[120][4] * 0.95, 2)

    m_entry = st["trades"][1]["entry"]
    base = {"NVDA": 151.2, "NFLX": 880.0, "AAPL": round(a_last * 1.01, 2),
            "MSFT": round(m_entry * 1.02, 2), "META": 590.0, "SPY": 681.5, "QQQ": 612.25}
    pcts = {"SPY": 0.42, "QQQ": -0.31}
    cal = {"AAPL": {"d": "2026-12-15", "t": "post", "eps": "$2.41"},
           "MSFT": {"d": "2026-12-16", "t": "pre"},
           "ORCL": {"d": "2026-12-15"}}

    def at(s):
        return real_dt.datetime.fromisoformat(s).replace(tzinfo=real_dt.timezone.utc)

    steps = []
    # 1. 17:05 in Israel: entries, a manual alert, both reports, a trail, the summary
    steps.append(("first run", at("2026-12-14T15:05:00"), st, dict(base), cal))
    # 2. fifteen minutes on, nothing new
    steps.append(("same again", at("2026-12-14T15:20:00"), st, dict(base), cal))
    # 3. next day: NVDA falls back past its line (re-arms), MSFT is on the eve
    nxt = dict(base, NVDA=148.0, AAPL=round(a_last * 1.06, 2))
    steps.append(("next day", at("2026-12-15T15:05:00"), st, nxt, cal))
    # 4. NVDA crosses again: fires again
    steps.append(("crosses again", at("2026-12-15T15:35:00"), st, dict(nxt, NVDA=150.5), cal))
    # 5. the META alert deleted and AAPL closed: their memory goes
    st2 = json.loads(json.dumps(st))
    st2["alerts"] = [a for a in st2["alerts"] if a["s"] != "META"]
    st2["trades"][0]["status"] = "closed"
    steps.append(("deleted and closed", at("2026-12-16T14:20:00"), st2, dict(nxt, NVDA=150.5), cal))
    # 6. a week later: dated memory is pruned
    steps.append(("a week on", at("2026-12-24T15:05:00"), st2, dict(nxt, NVDA=150.5), {}))

    data = os.path.join(tmp, "data")
    os.makedirs(os.path.join(data, "candles"))
    for sym, b in bars.items():
        with open(os.path.join(data, "candles", f"{sym}.json"), "w") as fh:
            json.dump({"bars": b}, fh)
    ca.DATA = data
    ca.ALERTS = os.path.join(data, "alerts.json")
    ca.STATE = os.path.join(data, "alert_state.json")
    ca.TICKERS = os.path.join(data, "tickers.json")
    ca.CANDLES = os.path.join(data, "candles")
    os.environ["NTFY_TOPIC"] = "parity"
    sys.argv = ["check_alerts.py"]

    out = []
    for name, now, state, prices, calendar in steps:
        today = now.astimezone(ZoneInfo("America/New_York")).date().isoformat()

        class D(real_dt.date):
            @classmethod
            def today(cls):
                return cls.fromisoformat(today)

        class T(real_dt.datetime):
            @classmethod
            def now(cls, tz=None):
                return now.astimezone(tz) if tz else now

        ca.dt = types.SimpleNamespace(date=D, datetime=T, timedelta=real_dt.timedelta,
                                      timezone=real_dt.timezone)
        ca.israel_now = lambda now=now: now.astimezone(ZoneInfo("Asia/Jerusalem"))
        ca.prebuilt_quotes = lambda prices=prices: {
            s: (p, pcts.get(s)) for s, p in prices.items()}
        ca.earnings_calendar = lambda sess, syms, calendar=calendar: {
            s: dict(v) for s, v in calendar.items() if s in syms}
        sent = []

        def notify(topic, title, message, tags, dry_run, sent=sent):
            sent.append({"title": title, "body": message})
            return True
        ca.notify = notify
        with open(ca.ALERTS, "w") as fh:
            json.dump(payload(state), fh)
        assert ca.main() == 0, name
        with open(ca.STATE) as fh:
            keys = sorted(json.load(fh))
        out.append({"name": name, "now": now.isoformat(), "state": state,
                    "prices": prices, "pcts": pcts, "calendar": calendar,
                    "sent": sent, "keys": keys})
    return {"bars": bars, "runs": out}


def main():
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    ca = load_checker(sys.argv[1])
    with tempfile.TemporaryDirectory() as tmp:
        doc = {"trail": trail_cases(ca), "advice": advice_cases(ca), **runs(ca, tmp)}
    with open(OUT, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, indent=1)
        fh.write("\n")
    sent = sum(len(r["sent"]) for r in doc["runs"])
    hits = sum(1 for c in doc["trail"] if c["want"])
    print(f"{len(doc['trail'])} trail cases ({hits} with a suggestion), "
          f"{len(doc['advice'])} advice cases, {len(doc['runs'])} runs, "
          f"{sent} notifications -> {os.path.relpath(OUT)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
