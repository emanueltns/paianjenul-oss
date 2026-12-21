#!/usr/bin/env python3
"""Blocking periods (GDPR task 922, decision D8): a person's link to a firm
is hidden 10 years after the firm was struck off (radiată), and a sole trader
(PFA, II, IF, PF, AF), which is a person, leaves the index 1 year after.

ONRC publishes no struck-off date. radiere.db keeps, per registration code,
the date of the earliest snapshot that already showed status code 1084
(radiată). That date is an upper bound on the real one, so a link is never
hidden early and at most one snapshot gap late.

  python3 blocking.py apply --db onrc-new.db --seen YYYY-MM-DD [--source NAME]
                            [--today YYYY-MM-DD] [--dry-run] [--json]
      refresh.py runs this on the aside build after extend.py, before the
      swap. It records the firms struck off in this snapshot, forgets the
      ones no longer struck off, then deletes the representatives of every
      firm whose period is over and the whole row of every such sole trader.
      The aside build runs without a journal, like ingest.py: never point
      --db at the live onrc.db.
  python3 blocking.py seed FILE_OR_URL --seen YYYY-MM-DD [--json]
      loads one older ONRC file with the date its package was published: a
      'radiate cu/fără sediu' resource (2013-2025) or a monthly
      OD_STARE_FIRMA.CSV (2025 on).
  python3 blocking.py seed-ckan [--dry-run]
      every such resource on data.gov.ro, each dated by its package's
      creation; a source already loaded is skipped, so a re-run resumes.

The store path is RADIERE_DB, default radiere.db next to this file. Only the
registration code and the date are stored. Exit code is the verdict: 0 done,
1 failed. Stdlib only.
"""
import argparse
import datetime
import io
import itertools
import json
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.request

from ingest import SOLE_TRADER_FORMS

BASE = os.path.dirname(os.path.abspath(__file__))
STORE = os.environ.get("RADIERE_DB", os.path.join(BASE, "radiere.db"))
CKAN = "https://data.gov.ro/api/3/action/package_search"
STRUCK_OFF = "1084"
LINK_YEARS = 10
SOLE_TRADER_YEARS = 1
REG = re.compile(r"[A-Z]{1,2}\d{1,2}/\d+/\d{4}|[A-Z]\d{13}")
MIN_REG_SHARE = 0.99
SCHEMA = """
    CREATE TABLE IF NOT EXISTS {s}radiere (reg TEXT PRIMARY KEY, since TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS {s}loads (source TEXT, seen TEXT, struck_off INTEGER, at TEXT);
"""
UPSERT = ("INSERT INTO radiere VALUES (?, ?) ON CONFLICT(reg) DO UPDATE "
          "SET since = excluded.since WHERE excluded.since < radiere.since")


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] blocking: {msg}", file=sys.stderr, flush=True)


def iso(day):
    return datetime.date.fromisoformat(day).isoformat()


def now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def open_store(path=None):
    con = sqlite3.connect(path or STORE)
    con.executescript(SCHEMA.format(s=""))
    return con


def parse(lines, listed=False):
    """(reg, struck off) per row of an ONRC firm or status file. '^' or '|'
    separated, quoted or not, with a header naming COD_INMATRICULARE and
    STARE_FIRMA or COD, or the 2013 layout with no header (code third, status
    fourth). The status holds comma-separated codes ('1084,2075'). Some
    'radiate fără sediu' files carry no status at all: listed says the file
    is a struck-off list, so such a row counts as struck off."""
    first = next(lines, "")
    sep = "^" if first.count("^") > first.count("|") else "|"
    head = [c.strip().strip('"').upper() for c in first.lstrip("\ufeff").rstrip("\r\n").split(sep)]
    if "COD_INMATRICULARE" in head:
        status = next((c for c in ("STARE_FIRMA", "COD") if c in head), None)
        if status is None and not listed:
            raise ValueError(f"header has no status column: {head}")
        reg_at = head.index("COD_INMATRICULARE")
        status_at = head.index(status) if status else None
    else:
        reg_at, status_at = 2, 3
        lines = itertools.chain([first], lines)
    for line in lines:
        line = line.rstrip("\r\n")
        if not line.strip():
            continue
        cells = line.lstrip("\ufeff").split(sep)
        if len(cells) <= reg_at:
            yield None, False
            continue
        reg = cells[reg_at].strip().strip('"')
        if status_at is None or len(cells) <= status_at:
            yield reg, listed
            continue
        codes = cells[status_at].strip().strip('"').split(",")
        yield reg, STRUCK_OFF in (c.strip() for c in codes)


def struck_off_list(name):
    return bool(re.search(r"(?<![a-z])radiate", fold(name)))


def seed(store, lines, seen, source, listed=None):
    """Load one file into the store in one transaction; a file whose layout
    was misread (registration codes in under 99% of rows) is rolled back.
    listed defaults to what the file name says."""
    seen = iso(seen)
    rows = regs = struck = 0
    batch = []
    try:
        if listed is None:
            listed = struck_off_list(os.path.basename(source))
        for reg, struck_off in parse(lines, listed):
            rows += 1
            if reg is None or not REG.fullmatch(reg):
                continue
            regs += 1
            if struck_off:
                batch.append((reg, seen))
            if len(batch) >= 50_000:
                store.executemany(UPSERT, batch)
                struck += len(batch)
                batch = []
        store.executemany(UPSERT, batch)
        struck += len(batch)
        if not rows or regs < rows * MIN_REG_SHARE:
            raise RuntimeError(f"{source}: registration code in {regs} of {rows} rows, "
                               "layout not understood")
        store.execute("INSERT INTO loads VALUES (?,?,?,?)", (source, seen, struck, now()))
        store.commit()
    except BaseException:
        store.rollback()
        raise
    return {"source": source, "seen": seen, "rows": rows, "regs": regs, "struck_off": struck}


def text_lines(source):
    if re.match(r"https?://", source):
        # data.gov.ro redirects http to https://data.gov.ro:443/..., which
        # answers urllib with 503.
        url = re.sub(r"^http://data\.gov\.ro/", "https://data.gov.ro/", source)
        req = urllib.request.Request(url, headers={"User-Agent": "paianjenul-api/1.0"})
        raw = urllib.request.urlopen(req, timeout=600)
    else:
        raw = open(source, "rb")
    return io.TextIOWrapper(raw, encoding="utf-8-sig", errors="replace", newline="")


def seed_source(source, seen, store_path=None, listed=None):
    store = open_store(store_path)
    try:
        with text_lines(source) as f:
            return seed(store, iter(f), seen, source, listed)
    finally:
        store.close()


def fold(text):
    return "".join(c for c in unicodedata.normalize("NFD", text.lower())
                   if unicodedata.category(c) != "Mn")


def ckan_sources():
    """(package, url, date) of every struck-off or status resource ONRC put on
    data.gov.ro. The 'neradiate' (not struck off) files are skipped."""
    req = urllib.request.Request(f"{CKAN}?q=firme&fq=organization:onrc&rows=1000",
                                 headers={"User-Agent": "paianjenul-api/1.0"})
    with urllib.request.urlopen(req, timeout=60) as r:
        packages = json.load(r)["result"]["results"]
    for p in packages:
        seen = (p.get("metadata_created") or p.get("metadata_modified") or "")[:10]
        for res in p.get("resources", []):
            url = res.get("url") or ""
            name = res.get("name") or os.path.basename(url)
            if seen and (struck_off_list(name) or "od_stare_firma" in fold(name)):
                yield p["name"], url, seen, struck_off_list(name)


def seed_ckan(dry_run=False, store_path=None):
    done = set()
    if not dry_run or os.path.exists(store_path or STORE):
        store = open_store(store_path)
        done = {s for (s,) in store.execute("SELECT source FROM loads")}
        store.close()
    results, failed = [], 0
    for package, url, seen, listed in sorted(ckan_sources(), key=lambda s: s[2]):
        if url in done:
            continue
        if dry_run:
            print(f"{seen} {package} {url}")
            continue
        try:
            got = seed_source(url, seen, store_path, listed)
            log(f"{package}: {got['struck_off']} struck off of {got['rows']} rows")
            results.append(got)
        except Exception as e:
            failed += 1
            log(f"{package}: FAILED {e}")
    return results, failed


def apply(db_path, seen, source=None, today=None, dry_run=False, store_path=None):
    """Record this snapshot, then hide what is past its period. Returns counts."""
    seen = iso(seen)
    today = iso(today or datetime.date.today().isoformat())
    store_path = store_path or STORE
    if not dry_run:
        open_store(store_path).close()
    con = sqlite3.connect(f"file:{db_path}{'?mode=ro' if dry_run else ''}", uri=True)
    if dry_run and not os.path.exists(store_path):
        con.execute("ATTACH DATABASE ':memory:' AS store")
        con.executescript(SCHEMA.format(s="store."))
    else:
        con.execute("ATTACH DATABASE ? AS store",
                    (f"file:{store_path}{'?mode=ro' if dry_run else ''}",))
    counts = {"seen": seen, "today": today}
    counts["struck_off"] = con.execute(
        "SELECT count(*) FROM main.stare WHERE label = 'Radiată'").fetchone()[0]
    if not dry_run:
        con.execute("PRAGMA main.journal_mode = OFF")
        con.execute("PRAGMA main.secure_delete = ON")
        con.execute("INSERT INTO store.radiere SELECT reg, ? FROM main.stare "
                    "WHERE label = 'Radiată' ON CONFLICT(reg) DO UPDATE "
                    "SET since = excluded.since WHERE excluded.since < radiere.since", (seen,))
        counts["reinstated"] = con.execute(
            "DELETE FROM store.radiere WHERE reg IN "
            "(SELECT reg FROM main.stare WHERE label != 'Radiată')").rowcount
        con.execute("INSERT INTO store.loads VALUES (?,?,?,?)",
                    (source or os.path.basename(db_path), seen, counts["struck_off"], now()))
        con.commit()
    forms = {f"form{i}": f for i, f in enumerate(sorted(SOLE_TRADER_FORMS))}
    sole = ", ".join(":" + k for k in forms)
    con.execute("DROP TABLE IF EXISTS temp.blocked")
    con.execute(f"""
        CREATE TEMP TABLE blocked AS
        SELECT DISTINCT f.reg, trim(f.form) IN ({sole}) AS sole
        FROM main.firms f
        JOIN main.stare s ON s.reg = f.reg AND s.label = 'Radiată'
        LEFT JOIN store.radiere r ON r.reg = f.reg
        WHERE date(min(coalesce(r.since, :seen), :seen),
                   CASE WHEN trim(f.form) IN ({sole}) THEN :sole_period ELSE :link_period END)
              <= :today""",
                {**forms, "seen": seen, "today": today,
                 "sole_period": f"+{SOLE_TRADER_YEARS} years", "link_period": f"+{LINK_YEARS} years"})
    counts["blocked_firms"] = con.execute("SELECT count(*) FROM blocked").fetchone()[0]
    counts["sole_traders"] = con.execute("SELECT count(*) FROM blocked WHERE sole").fetchone()[0]
    counts["store"] = con.execute("SELECT count(*) FROM store.radiere").fetchone()[0]
    if dry_run:
        counts["reps"] = con.execute(
            "SELECT count(*) FROM main.reps WHERE reg IN (SELECT reg FROM blocked)").fetchone()[0]
        con.close()
        return counts
    counts["reps"] = con.execute(
        "DELETE FROM main.reps WHERE reg IN (SELECT reg FROM blocked)").rowcount
    counts["firms"] = con.execute(
        "DELETE FROM main.firms WHERE reg IN (SELECT reg FROM blocked WHERE sole)").rowcount
    con.commit()
    # Both FTS tables are external-content: they keep the deleted names until rebuilt.
    if counts["firms"]:
        con.execute("INSERT INTO main.fts_firms(fts_firms) VALUES ('rebuild')")
    if counts["reps"]:
        con.execute("INSERT INTO main.fts_reps(fts_reps) VALUES ('rebuild')")
    con.commit()
    con.close()
    return counts


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("apply")
    a.add_argument("--db", required=True)
    a.add_argument("--seen", required=True)
    a.add_argument("--source")
    a.add_argument("--today")
    a.add_argument("--dry-run", action="store_true")
    a.add_argument("--json", action="store_true")
    s = sub.add_parser("seed")
    s.add_argument("source")
    s.add_argument("--seen", required=True)
    s.add_argument("--listed", action="store_true",
                   help="the file is a struck-off list even if its name does not say so")
    s.add_argument("--json", action="store_true")
    c = sub.add_parser("seed-ckan")
    c.add_argument("--dry-run", action="store_true")
    args = ap.parse_args(argv)
    if args.cmd == "apply":
        got = apply(args.db, args.seen, args.source, args.today, args.dry_run)
        verb = "would hide" if args.dry_run else "hid"
        print(json.dumps(got) if args.json else
              f"{verb} the people of {got['blocked_firms']} struck-off firms ({got['reps']} "
              f"links), {got['sole_traders']} of them sole traders removed whole; "
              f"{got['store']} firms with a known struck-off date")
        return 0
    if args.cmd == "seed":
        got = seed_source(args.source, args.seen, listed=args.listed or None)
        print(json.dumps(got) if args.json else
              f"{got['source']}: {got['struck_off']} struck off of {got['rows']} rows, "
              f"seen {got['seen']}")
        return 0
    results, failed = seed_ckan(args.dry_run)
    if not args.dry_run:
        print(f"{len(results)} sources loaded, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        log(f"FAILED: {e}")
        sys.exit(1)
