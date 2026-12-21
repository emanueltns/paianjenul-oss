#!/usr/bin/env python3
"""Build caen.db: which activities (CAEN codes) each live company is
authorised for, by county, for the full company listing (task 733).

onrc.db has no activity column, and the only CAEN we had came from the bulk
financial statements, which cover about 80 000 mid and large filers a year.
ONRC publishes OD_CAEN_AUTORIZAT.CSV in the same monthly data.gov.ro package
as the firms: every authorised activity of every company, about 19.5 million
rows, in CAEN Rev.1 (ver 1), Rev.2 (ver 2) and Rev.3 (ver 3, from 2025).

Authorised is not the same as main activity: a firm may list dozens. The
main activity is known only for statement filers (fin.caen), so the listing
ranks those first and labels the rest as authorised.

Only Rev.2 and Rev.3 rows of companies that are not deregistered ('Radiată')
are kept. The join runs inside SQLite (the CSV is staged into a temporary
table) because the box has about 2 GB of free memory and a Python dict of
4 million registration numbers would not fit comfortably.

Runs after refresh.py each month (cron), downloads the newest package's file,
builds caen.db.tmp and swaps it in atomically. A build with suspiciously few
rows aborts and keeps the old file. Any failure pages the owner, as
refresh.py and financials.py do: the 2026-10-11 run died with no word.
Stdlib only.
"""
import csv
import io
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.request

from ingest import positions

BASE = os.path.dirname(os.path.abspath(__file__))
ONRC_PATH = os.path.join(BASE, "onrc.db")
DB_PATH = os.path.join(BASE, "caen.db")
CKAN = "https://data.gov.ro/api/3/action/package_search"
MIN_ROWS = 3_000_000   # 2026-10: about 7 million kept rows


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


def notify(title, body):
    # A host without vb-notify on its PATH must not turn a finished run into a failed one.
    try:
        subprocess.run(["vb-notify", title, body], capture_output=True)
    except OSError:
        pass


def caen_url():
    url = os.environ.get("ONRC_CAEN_URL")
    if url:
        return url
    with urllib.request.urlopen(f"{CKAN}?q=firme&rows=50", timeout=60) as r:
        results = json.load(r)["result"]["results"]
    pkgs = [p for p in results if p["name"].startswith("firme-")]
    pkg = max(pkgs, key=lambda p: p.get("metadata_modified", ""))
    for res in pkg["resources"]:
        if res["name"].upper() == "OD_CAEN_AUTORIZAT.CSV":
            log(f"using {pkg['name']}")
            return res["url"]
    raise RuntimeError(f"OD_CAEN_AUTORIZAT.CSV missing from {pkg['name']}")


COLUMNS = ("COD_INMATRICULARE", "COD_CAEN_AUTORIZAT", "VER_CAEN_AUTORIZAT")


def rows(stream):
    text = io.TextIOWrapper(stream, encoding="utf-8-sig", newline="")
    reader = csv.reader(text, delimiter="^")
    header = next(reader, None) or []
    at = positions(header, COLUMNS, "OD_CAEN_AUTORIZAT.CSV")
    for r in reader:
        if len(r) < len(header):
            continue
        reg, code, version = (r[i] for i in at)
        if version in ("2", "3") and code.isdigit():
            yield (reg.strip(), code.strip(), int(version))


def main():
    tmp = DB_PATH + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    con = sqlite3.connect(tmp)
    con.execute("PRAGMA journal_mode=OFF")
    con.execute("PRAGMA synchronous=OFF")
    con.execute("ATTACH DATABASE ? AS onrc", (f"file:{ONRC_PATH}?mode=ro",))
    con.execute("CREATE TEMP TABLE raw (reg TEXT, code TEXT, ver INTEGER)")
    url = caen_url()
    local = os.environ.get("ONRC_CAEN_FILE")
    stream = open(local, "rb") if local else urllib.request.urlopen(
        urllib.request.Request(url, headers={"User-Agent": "paianjenul-api/1.0"}), timeout=600)
    with stream:
        batch = []
        n = 0
        for row in rows(stream):
            batch.append(row)
            if len(batch) >= 50_000:
                con.executemany("INSERT INTO raw VALUES (?,?,?)", batch)
                n += len(batch)
                batch = []
        con.executemany("INSERT INTO raw VALUES (?,?,?)", batch)
        n += len(batch)
    log(f"staged {n} Rev.2/Rev.3 rows")
    con.execute("CREATE INDEX temp.raw_reg ON raw(reg)")
    con.executescript("""
        CREATE TABLE act (county TEXT, code TEXT, ver INTEGER, reg TEXT);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    """)
    con.execute("""
        INSERT INTO act (county, code, ver, reg)
        SELECT DISTINCT f.county, r.code, r.ver, r.reg
        FROM raw r
        JOIN onrc.firms f ON f.reg = r.reg
        LEFT JOIN onrc.stare s ON s.reg = r.reg
        WHERE s.label IS NOT 'Radiată'""")
    kept = con.execute("SELECT count(*) FROM act").fetchone()[0]
    if kept < MIN_ROWS:
        con.close()
        raise RuntimeError(f"only {kept} rows kept, floor {MIN_ROWS}")
    con.execute("CREATE INDEX idx_act_county_code ON act(county, code)")
    con.execute("CREATE INDEX idx_act_code ON act(code)")
    con.execute("CREATE INDEX idx_act_reg ON act(reg)")
    con.execute("INSERT INTO meta VALUES ('built_at', ?)", (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),))
    con.execute("INSERT INTO meta VALUES ('rows', ?)", (str(kept),))
    con.commit()
    con.execute("DETACH DATABASE onrc")
    con.close()
    os.replace(tmp, DB_PATH)
    log(f"caen.db: {kept} activity rows")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        if os.path.exists(DB_PATH + ".tmp"):
            os.remove(DB_PATH + ".tmp")
        notify("Paianjenul activity codes refresh FAILED",
               f"{e}. The old caen.db stays live, so county listings keep "
               f"last month's activities.")
        sys.exit(1)
