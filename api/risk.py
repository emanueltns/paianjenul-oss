#!/usr/bin/env python3
"""Risk analysis for one firm (task 1009, owner 2026-11-03).

    risk.py bench [--fin PATH] [--out PATH]   build the peer tables from financials.db

Two kinds of finding:
- a stop: a legal fact that ends, suspends or freezes the firm: its state in
  the trade register, ANAF's fiscal inactivity, an insolvency case with a
  hearing ahead where the firm is the debtor. Any stop reads Risc ridicat.
- a signal: a figure in the newest filing that sits among the worst 5% of the
  firm's own industry (its CAEN code) and is bad in itself, or two missed
  filings after a year with turnover.

The levels follow a back-test of this code on the 2022 filings against the
register in November 2026 (1.39% of 659,444 SRL/SA firms with turnover went
insolvent): one signal x1.2 the average rate, two x1.7, three x2.9, four or
more x5.9; by level, clean x0.9, low x1.2, medium x1.7, high x3.4. Missed
filings after a year with turnover x2.4. One signal is shown but does
not raise the level. A fixed threshold without the industry, like "turnover
over 500,000 lei with under 3 employees", was x1.1 and is gone: it flagged
profitable one-person IT firms.

Sanctions are not scored here: an exact name match hit 262 live firms that
only share a name with a listed entity. The sanctions check stays separate.
Court cases against the firm are counted and shown but never scored: the
cases held locally (371 firms users looked up) cannot calibrate a weight.
"""
import json
import os
import subprocess
import sys
import threading
import time
import unicodedata
from array import array
from collections import defaultdict

BASE = os.path.dirname(os.path.abspath(__file__))
FIN_PATH = os.path.join(BASE, "financials.db")
BENCH_PATH = os.path.join(BASE, "risk_bench.json")
BENCH_FORMAT = 2      # 2: CAEN groups keyed by the 4-digit code
CUT = 0.05            # worst 5% of the industry
MIN_PEERS = 30        # fewer firms on a CAEN code: compare with its division, then with all
DROP_MIN_PREV = 100_000
MEDIUM_AT = 2         # signals for Risc moderat
HIGH_AT = 3           # signals for Risc ridicat
FILERS = {"SRL", "SA"}  # PFA, II and IF file no balance sheet
REBUILD_BACKOFF = 3600

# Insolvency rate against the average, by finding, from the back-test above.
LIFT = {1: "1,2", 2: "1,7", 3: "2,9", "gap": "2,4"}

# --- text ---------------------------------------------------------------


def plain(s):
    s = unicodedata.normalize("NFKD", s or "")
    return " ".join("".join(c for c in s if not unicodedata.combining(c)).lower().split())


def _ro(n, decimals):
    s = f"{n:,.{decimals}f}"
    return s.replace(",", " ").replace(".", ",").replace(" ", ".")


def lei(v):
    """The card's money format: 533,8 mii lei, 23,7 mil. lei, 9,0 mil. lei."""
    a = abs(v)
    for size, unit in ((1e9, "mld. lei"), (1e6, "mil. lei"), (1e3, "mii lei")):
        if a >= size:
            n = round(v / size, 1)
            s = _ro(n, 1)
            if abs(n) >= 100 and s.endswith(",0"):
                s = s[:-2]
            return f"{s} {unit}"
    return f"{_ro(round(v), 0)} lei"


def share(part, whole):
    return f"{_ro(round(part / whole * 100), 0)}% din cifra de afaceri"


def ro_date(iso):
    if iso and len(iso) >= 10 and iso[4] == "-":
        return f"{iso[8:10]}.{iso[5:7]}.{iso[:4]}"
    return iso or ""


# --- register state -----------------------------------------------------

# Every ONRC state label (onrc.db, November 2026) that ends, suspends or
# freezes the firm: struck off, dissolved, in liquidation, insolvent or
# bankrupt under any of the three insolvency laws, activity interrupted or
# forbidden.
_STOP_WORDS = ("radiat", "radiere", "dizolv", "lichid", "faliment", "insolven", "insolvabil",
               "85/2014", "85/2006", "deschidere procedura", "reorganizare judiciar",
               "intrerupere temporara", "interzicere activitate")
# Labels that hold a word above but describe something else: the office was
# struck off, the parent company is insolvent, a criminal-law ban on starting
# a dissolution, a closed procedure under the 1995 law.
_NOT_STOP = ("sediu radiat", "societatea mama", "interdictia", "inchidere procedura")


def register_state(label):
    """'ok', 'stop', 'warn' or 'unknown' for an ONRC state label."""
    p = plain(label)
    if not p or p == "n/a":
        return "unknown"
    if p == "in functiune":
        return "ok"
    if any(w in p for w in _NOT_STOP):
        return "warn"
    if any(w in p for w in _STOP_WORDS):
        return "stop"
    return "warn"   # Sediu expirat, Mandat administratori expirat, sechestru, ...


# --- peer tables --------------------------------------------------------

WORSE_HIGH = {"debt", "recv"}


def metrics(ind, prev_turnover=None):
    """Ratios of one filing. ind maps I1..I20 to values; a missing one is 0,
    as the back-test read it."""
    g = lambda c: ind.get(c) or 0  # noqa: E731
    turnover = g("I13")
    out = {}
    if turnover > 0:
        out["margin"] = (g("I18") - g("I19")) / turnover
        out["debt"] = g("I7") / turnover
        out["recv"] = g("I4") / turnover
    assets = g("I1") + g("I2")
    if assets > 0:
        out["equity"] = g("I10") / assets
    if (prev_turnover or 0) >= DROP_MIN_PREV:
        out["drop"] = (turnover - prev_turnover) / prev_turnover
    return out


def caen_code(value):
    """The 4-digit CAEN code. ANAF's live answers send it as a number and the
    bulk file as text, both without the leading zero of divisions 01-09:
    0610 arrives as 610, whose first two digits would be division 61."""
    code = str(value).strip() if value is not None else ""
    return code.zfill(4) if code.isdigit() else code


def build_cuts(fin, year):
    """{group: {metric: [low cut, high cut, peers]}} for one year, where a
    group is a 4-digit CAEN code, its 2-digit division, or '*' for all."""
    prev = dict(fin.execute("SELECT cui, i13 FROM fin WHERE year = ?", (year - 1,)))
    groups = defaultdict(lambda: defaultdict(lambda: array("d")))
    for cui, caen, i1, i2, i4, i7, i10, i13, i18, i19 in fin.execute(
            "SELECT cui, caen, i1, i2, i4, i7, i10, i13, i18, i19 FROM fin WHERE year = ?", (year,)):
        m = metrics({"I1": i1, "I2": i2, "I4": i4, "I7": i7, "I10": i10, "I13": i13,
                     "I18": i18, "I19": i19}, prev.get(cui))
        caen = caen_code(caen)
        for key in (caen, caen[:2], "*"):
            if key:
                for k, v in m.items():
                    groups[key][k].append(v)
    del prev
    cuts = {}
    for key, g in groups.items():
        row = {}
        for k, a in g.items():
            n = len(a)
            if n >= MIN_PEERS:
                s = sorted(a)
                row[k] = [s[int(n * CUT)], s[min(n - 1, int(n * (1 - CUT)))], n]
        if row:
            cuts[key] = row
    return cuts


def peer_cut(cuts, caen, metric):
    caen = caen_code(caen)
    for key in (caen, caen[:2], "*"):
        c = cuts.get(key, {}).get(metric) if key else None
        if c:
            return key, c
    return None, None


SIGNALS = (
    ("loss", "margin", "Pierdere între cele mai mari 5% din domeniu"),
    ("debt", "debt", "Datorii peste cifra de afaceri, între cele mai mari 5% din domeniu"),
    ("neg_equity", "equity", "Capitaluri proprii negative, între cele mai slabe 5% din domeniu"),
    ("recv", "recv", "Creanțe peste jumătate din cifra de afaceri, între cele mai mari 5% din domeniu"),
    ("drop", "drop", "Cifra de afaceri scăzută cu peste jumătate, între cele mai mari scăderi din domeniu"),
)


def signal_states(ind, prev_turnover, cuts, caen):
    """{signal id: 'flag' | 'ok' | 'unknown' | 'na'} on one filing. A share of
    a turnover of 0 lei is unknown when there is something to share (NORDIS
    VIEW 2024 owes 9,0 mil. lei with no turnover; "Nu" would be false)."""
    g = lambda c: ind.get(c) or 0  # noqa: E731
    t, net, debts, equity, recv = g("I13"), g("I18") - g("I19"), g("I7"), g("I10"), g("I4")
    m = metrics(ind, prev_turnover)

    def worst(k):
        _, c = peer_cut(cuts, caen, k)
        if c is None or k not in m:
            return None
        return m[k] >= c[1] if k in WORSE_HIGH else m[k] <= c[0]

    def judge(k, bad):
        w = worst(k)
        return "unknown" if w is None else "flag" if (w and bad) else "ok"

    out = {}
    out["loss"] = ("unknown" if net < 0 else "ok") if t <= 0 else judge("margin", net < 0)
    out["debt"] = ("unknown" if debts > 0 else "ok") if t <= 0 else judge("debt", debts > t)
    if g("I1") + g("I2") > 0:
        out["neg_equity"] = judge("equity", equity < 0)
    else:
        out["neg_equity"] = "unknown" if equity < 0 else "ok"
    out["recv"] = ("unknown" if recv > 0 else "ok") if t <= 0 else judge("recv", recv / t > 0.5)
    out["drop"] = "na" if "drop" not in m else judge("drop", m["drop"] < -0.5)
    return out


def _signal_value(sid, state, ind, prev_turnover):
    g = lambda c: ind.get(c) or 0  # noqa: E731
    t = g("I13")
    if state == "ok":
        return "Nu"
    if state == "na":
        return "Fără an anterior comparabil"
    if state == "unknown":
        return "Fără cifră de afaceri" if t <= 0 else "Fără comparație cu domeniul"
    if sid == "loss":
        loss = g("I19") - g("I18")
        return f"{lei(loss)}, {share(loss, t)}"
    if sid == "debt":
        return f"{lei(g('I7'))}, {share(g('I7'), t)}"
    if sid == "neg_equity":
        return lei(g("I10"))
    if sid == "recv":
        return f"{lei(g('I4'))}, {share(g('I4'), t)}"
    return f"de la {lei(prev_turnover)} la {lei(t)}"


# --- the tables in the server -------------------------------------------

_bench = {"lock": threading.Lock(), "data": None, "stamp": None, "building": False,
          "failed_at": 0}


def _stamp(fin_path):
    try:
        return int(os.stat(fin_path).st_mtime)
    except OSError:
        return None


def bench(fin_path=FIN_PATH, path=BENCH_PATH):
    """The peer tables for the financials.db on disk, or None until the
    first build ends. Building reads about 900 thousand filings a year, so it
    runs once per financials.db, in a child process at the lowest priority
    (its memory goes back when it exits), and is kept on disk. A newer
    financials.db starts one rebuild; the older tables answer meanwhile."""
    stamp = _stamp(fin_path)
    if stamp is None:
        return None
    with _bench["lock"]:
        if _bench["stamp"] == stamp:
            return _bench["data"]
        try:
            with open(path, encoding="utf-8") as f:
                cached = json.load(f)
            if cached.get("stamp") == stamp and cached.get("format") == BENCH_FORMAT:
                _bench.update(data=cached, stamp=stamp)
                return cached
        except (OSError, ValueError):
            pass
        if not _bench["building"] and time.time() - _bench["failed_at"] > REBUILD_BACKOFF:
            _bench["building"] = True
            threading.Thread(target=_rebuild, args=(fin_path, path), daemon=True).start()
        return _bench["data"]


def _rebuild(fin_path, path):
    try:
        subprocess.run(["nice", "-n", "19", sys.executable, os.path.abspath(__file__), "bench",
                        "--fin", fin_path, "--out", path],
                       check=True, timeout=3600, stdout=subprocess.DEVNULL)
    except Exception as e:     # noqa: BLE001, logged and retried after the backoff
        print(f"[{time.strftime('%H:%M:%S')}] risk bench: {type(e).__name__}: {e}", flush=True)
        _bench["failed_at"] = time.time()
    finally:
        _bench["building"] = False


def write_bench(fin_path, path):
    import sqlite3
    stamp = _stamp(fin_path)
    fin = sqlite3.connect(f"file:{fin_path}?mode=ro", uri=True)
    try:
        newest = fin.execute("SELECT max(year) FROM fin").fetchone()[0]
        years = {str(y): build_cuts(fin, y) for y in (newest, newest - 1)}
    finally:
        fin.close()
    data = {"format": BENCH_FORMAT, "stamp": stamp, "cut": CUT, "newest": newest,
            "builtAt": time.strftime("%Y-%m-%d %H:%M:%S"), "years": years}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
    os.replace(tmp, path)
    return data


# --- one firm ------------------------------------------------------------


def _row(cid, label, state, value, kind=None, source=None):
    sev = {"stop": "high", "signal": "medium", "warn": "medium"}.get(kind) if state == "flag" else None
    return {"id": cid, "label": label, "state": state, "value": value,
            "kind": kind, "severity": sev, "source": source}


def _indicators(year):
    out = {}
    for i in (year or {}).get("indicators") or []:
        v = i.get("value")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            out[i.get("code")] = v
    return out


def _reg_year(reg_date):
    tail = (reg_date or "")[-4:]
    return int(tail) if tail.isdigit() else None


def _courts_rows(courts):
    if courts.get("status") == "pending":
        wait = "Se verifică la portal.just.ro"
        return [_row("court-insolvency", "Cerere de insolvență cu termen viitor, firma fiind debitoare",
                     "unknown", wait, "stop", "portal.just.ro"),
                _row("court-against", "Procese cu termen viitor în care firma este pârâtă",
                     "unknown", wait, "info", "portal.just.ro")]
    if courts.get("status") not in ("ok", "truncated"):
        down = "Portalul instanțelor nu a răspuns"
        return [_row("court-insolvency", "Cerere de insolvență cu termen viitor, firma fiind debitoare",
                     "unknown", down, "stop", "portal.just.ro")]
    insolvency, against = None, 0
    for c in courts.get("cases") or []:
        role = plain(c.get("role"))
        debtor = "debitor" in role and "creditor" not in role
        if not c.get("nextHearing"):
            continue
        cat = plain(c.get("category"))
        if debtor and ("faliment" in cat or "insolven" in cat) and insolvency is None:
            insolvency = c
        if "parat" in role or debtor or ("intimat" in role and "creditor" not in role):
            against += 1
    if insolvency:
        value = (f"Dosar {insolvency.get('number')}, {insolvency.get('court')}, "
                 f"termen {ro_date(insolvency.get('nextHearing'))}")
        first = _row("court-insolvency", "Cerere de insolvență cu termen viitor, firma fiind debitoare",
                     "flag", value, "stop", "portal.just.ro")
    else:
        first = _row("court-insolvency", "Cerere de insolvență cu termen viitor, firma fiind debitoare",
                     "ok", "Nu", "stop", "portal.just.ro")
    return [first, _row("court-against", "Procese cu termen viitor în care firma este pârâtă",
                        "info", str(against) if against else "Niciunul", "info", "portal.just.ro")]


def _filing_row(firm, filed, failed, newest):
    """Two missed filings after a year with turnover, for a company old
    enough to owe both. None when the rule does not apply to this firm."""
    form = (firm.get("form") or "").upper()
    reg = _reg_year(firm.get("regDate"))
    if form not in FILERS or reg is None or reg > newest - 2:
        return None
    label = f"Bilanț depus pe {newest - 1} sau {newest}"
    if filed.get(newest) or filed.get(newest - 1):
        return _row("filing", label, "ok", "Da", "signal", "ANAF")
    if newest in failed or newest - 1 in failed:
        return _row("filing", label, "unknown", "ANAF nu a răspuns", "signal", "ANAF")
    older = [y for y in sorted(filed, reverse=True) if y < newest - 1]
    if not older:
        return _row("filing", label, "na", "Niciun bilanț la ANAF", "signal", "ANAF")
    last = older[0]
    turnover = _indicators(filed[last]).get("I13") or 0
    if turnover <= 0:
        return _row("filing", label, "na", f"Ultimul bilanț: {last}, fără cifră de afaceri", "signal", "ANAF")
    return _row("filing", label, "flag", f"Ultimul bilanț: {last}, cifra de afaceri {lei(turnover)}",
                "signal", "ANAF")


def _peer_note(cuts, caen, year):
    key, c = peer_cut(cuts, caen, "margin")
    if not c:
        return None
    n = _ro(c[2], 0)
    if key == "*":
        return f"Comparat cu toate cele {n} firme cu bilanț pe {year}."
    what = f"codul CAEN {key}" if len(key) > 2 else f"diviziunea CAEN {key}"
    return f"Comparat cu {n} firme cu {what}, pe bilanțurile din {year}."


def _summary(level, stops, signals, unknown, gap, total):
    if stops:
        return "; ".join(f"{c['label']}: {c['value']}" for c in stops) + "."
    n = len(signals)
    if n:
        found = "Un semnal" if n == 1 else f"{n} semnale"
        lift = LIFT[min(n, 3)]
        if gap and n == 1:
            return (f"Firma a avut cifră de afaceri, apoi nu a mai depus bilanț doi ani. În testul pe istoric, "
                    f"firmele în situația asta au intrat în insolvență de {LIFT['gap']} ori mai des decât media.")
        if n == 1:
            return (f"{found}. Singur nu ridică riscul: în testul pe istoric, firmele cu un singur semnal "
                    f"au intrat în insolvență aproape la fel de des ca media (de {lift} ori).")
        more = "sau mai des " if n >= 3 else ""
        return (f"{found}. În testul pe istoric, firmele cu {n} semnale au intrat în insolvență "
                f"de {lift} ori {more}mai des decât media.")
    if unknown:
        k = len(unknown)
        missing = "o verificare nu a putut fi făcută" if k == 1 else f"{k} verificări nu au putut fi făcute"
        return f"Nu am găsit semnale, dar {missing}."
    return f"Niciuna dintre cele {total} verificări nu a găsit un semnal."


def assess(firm, years, failed, fiscal, courts, cuts_data):
    """The risk answer for one firm.

    firm: {"form", "regDate" 'DD/MM/YYYY', "label" (ONRC state)}
    years: the /financials answer (each {"year", "caen", "indicators"})
    failed: years whose live ANAF lookup failed (not known, not "not filed")
    fiscal: fiscal_status() answer, {} when ANAF was never asked, None when
        the anaf-status feature is switched off
    courts: courts.lookup() answer, None when court-cases is switched off
    cuts_data: bench() answer, None while the first build runs
    """
    checks = []
    label = firm.get("label") or ""
    st = register_state(label)
    checks.append(_row("register", "Stare în registrul comerțului",
                       {"ok": "ok", "unknown": "unknown"}.get(st, "flag"),
                       label if st != "unknown" else "Necunoscută",
                       "stop" if st in ("stop", "ok", "unknown") else "warn", "ONRC"))
    if fiscal is not None:
        if not fiscal or not fiscal.get("found"):
            checks.append(_row("fiscal", "Inactivă fiscal la ANAF", "unknown", "Neverificat", "stop", "ANAF"))
        elif fiscal.get("inactive"):
            since = ro_date(fiscal.get("inactiveSince"))
            checks.append(_row("fiscal", "Inactivă fiscal la ANAF", "flag",
                               f"Da, din {since}" if since else "Da", "stop", "ANAF"))
        else:
            checks.append(_row("fiscal", "Inactivă fiscal la ANAF", "ok", "Nu", "stop", "ANAF"))
    if courts is not None:
        checks += _courts_rows(courts)

    filed = {y["year"]: y for y in years or [] if isinstance(y.get("year"), int) and _indicators(y)}
    newest_year = max(filed) if filed else None
    newest = (cuts_data or {}).get("newest")
    peer_note = None
    if newest:
        row = _filing_row(firm, filed, set(failed or ()), newest)
        if row and firm.get("filings") is False and row["state"] != "ok":
            row.update(state="unknown", value="Neverificat", severity=None)
        if row:
            checks.append(row)
    elif (firm.get("form") or "").upper() in FILERS:
        checks.append(_row("filing", "Bilanțuri depuse în ultimii doi ani", "unknown",
                           "Comparația se pregătește", "signal", "ANAF"))
    if newest_year is not None:
        cur = filed[newest_year]
        ind = _indicators(cur)
        prev = _indicators(filed.get(newest_year - 1)).get("I13") if filed.get(newest_year - 1) else None
        cuts = ((cuts_data or {}).get("years") or {}).get(str(newest_year))
        if cuts:
            states = signal_states(ind, prev, cuts, cur.get("caen"))
            peer_note = _peer_note(cuts, cur.get("caen"), newest_year)
        elif cuts_data and newest and newest_year < newest - 1:
            states = {sid: "na" for sid, _, _ in SIGNALS}
        else:
            states = {sid: "unknown" for sid, _, _ in SIGNALS}
        for sid, _, text in SIGNALS:
            value = _signal_value(sid, states[sid], ind, prev)
            if states[sid] == "na" and sid != "drop":
                value = f"Ultimul bilanț e din {newest_year}"
            elif states[sid] == "unknown" and not cuts:
                value = "Comparația cu domeniul se pregătește"
            checks.append(_row(sid, text, states[sid], value, "signal", "ANAF"))
        figures = _figures(ind)
    else:
        figures = []

    flagged = [c for c in checks if c["state"] == "flag"]
    stops = [c for c in flagged if c["kind"] == "stop"]
    signals = [c for c in flagged if c["kind"] == "signal"]
    warns = [c for c in flagged if c["kind"] == "warn"]
    unknown = [c for c in checks if c["state"] == "unknown"]
    gap = any(c["id"] == "filing" for c in signals)
    if stops or len(signals) >= HIGH_AT:
        level = "high"
    elif len(signals) >= MEDIUM_AT or gap:
        level = "medium"
    elif signals or warns:
        level = "low"
    elif unknown:
        level = "partial"
    else:
        level = "clean"
    judged = [c for c in checks if c["state"] in ("ok", "flag")]
    summary = _summary(level, stops, signals, unknown, gap, len(judged))
    if warns and not stops and not signals:
        summary = f"{warns[0]['label']}: {warns[0]['value']}. O mențiune în registru care nu ridică singură riscul."
    return {"version": 2, "riskLevel": level, "year": newest_year, "hasData": newest_year is not None,
            "stops": len(stops), "signals": len(signals), "skipped": len(unknown),
            "summary": summary, "peerNote": peer_note,
            "pending": any(c["value"] == "Se verifică la portal.just.ro" for c in checks),
            "checks": checks, "figures": figures}


def _figures(ind):
    def money(code):
        v = ind.get(code)
        return "-" if v is None else lei(v)
    net = None if ind.get("I18") is None and ind.get("I19") is None else (ind.get("I18") or 0) - (ind.get("I19") or 0)
    staff = ind.get("I20")
    return [{"label": "Cifră de afaceri", "value": money("I13")},
            {"label": "Rezultat net", "value": "-" if net is None else lei(net)},
            {"label": "Datorii", "value": money("I7")},
            {"label": "Capitaluri proprii", "value": money("I10")},
            {"label": "Angajați (medie)", "value": "-" if staff is None else _ro(staff, 0)}]


def main(argv):
    if not argv or argv[0] != "bench":
        print(__doc__.strip(), file=sys.stderr)
        return 2
    fin_path, out = FIN_PATH, BENCH_PATH
    if "--fin" in argv:
        fin_path = argv[argv.index("--fin") + 1]
    if "--out" in argv:
        out = argv[argv.index("--out") + 1]
    t = time.time()
    data = write_bench(fin_path, out)
    print(json.dumps({"ok": True, "newest": data["newest"], "groups": {y: len(c) for y, c in data["years"].items()},
                      "seconds": round(time.time() - t)}))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
