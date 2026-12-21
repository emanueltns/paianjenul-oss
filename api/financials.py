#!/usr/bin/env python3
"""Bulk-load yearly financial statements into financials.db.

Owner request 2026-08-25: all data local, cron-refreshed, so the site never
depends on a live external call. Source: data.gov.ro situatii_financiare_*
packages, two files per year with the same layout (comma-delimited, header
CUI,CAEN,I1..I20 - the same indicator codes ANAF's /bilant web service
returns, which stays as fallback for filers not in the dump: banks, NGOs,
insurers):
  WEB_BL_BS_SL_AN<year>.txt  larger filers, ~80k firms a year
  WEB_UU_AN<year>.txt        everyone else (small-firm form), 844k in 2025
The two are disjoint by CUI; should a CUI ever sit in both, the
larger-filer row wins.

Idempotent per file: a year's file is re-downloaded only when its CKAN
resource timestamp changed since the last load (fin_meta table), so the same
script serves first build and monthly cron. Usage:
  python3 financials.py            # all years 2020..current-1
  python3 financials.py 2025 2024  # specific years
  FIN_FORCE=1 python3 financials.py 2025   # reload even if unchanged
"""
import csv
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.environ.get("FIN_DB", os.path.join(BASE, "financials.db"))
TASK_ID = os.environ.get("PJ_TASK_ID", "")
CKAN = "https://data.gov.ro/api/3/action/package_search"
CODES = [f"I{n}" for n in range(1, 21)]
# kind -> (file name prefix, how the phone card names it). INSERT OR REPLACE
# for BL and OR IGNORE for UU is what lets the larger-filer row win.
KINDS = {"BL": ("web_bl_bs_sl_an", "larger filers"),
         "UU": ("web_uu_an", "small firms")}

# Display names from the ministry's own column spec (web_bl_bs_sl_an2025.csv);
# stable across years, used by server.py when serving local rows.
NAMES = {
    "I1": "ACTIVE IMOBILIZATE - TOTAL",
    "I2": "ACTIVE CIRCULANTE - TOTAL din care:",
    "I3": "Stocuri",
    "I4": "Creante",
    "I5": "Casa si conturi la banci",
    "I6": "CHELTUIELI IN AVANS",
    "I7": "DATORII",
    "I8": "VENITURI IN AVANS",
    "I9": "PROVIZIOANE",
    "I10": "CAPITALURI - TOTAL din care:",
    "I11": "Capital subscris varsat",
    "I12": "Patrimoniul regiei",
    "I13": "Cifra de afaceri neta",
    "I14": "VENITURI TOTALE",
    "I15": "CHELTUIELI TOTALE",
    "I16": "Profitul brut",
    "I17": "Pierdere bruta",
    "I18": "Profitul net",
    "I19": "Pierdere neta",
    "I20": "Numar mediu de salariati",
}

csv.field_size_limit(10_000_000)


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def heartbeat():
    if TASK_ID:
        subprocess.run(["task", "heartbeat", TASK_ID], capture_output=True)


def notify(title, body):
    # A host without vb-notify on its PATH must not turn a finished run into a failed one.
    if not os.environ.get("PJ_QUIET"):
        try:
            subprocess.run(["vb-notify", title, body], capture_output=True)
        except OSError:
            pass


def open_db():
    con = sqlite3.connect(DB, timeout=30)
    con.executescript("""
        CREATE TABLE IF NOT EXISTS fin (
            cui INTEGER, year INTEGER, caen TEXT,
            i1 INTEGER, i2 INTEGER, i3 INTEGER, i4 INTEGER, i5 INTEGER,
            i6 INTEGER, i7 INTEGER, i8 INTEGER, i9 INTEGER, i10 INTEGER,
            i11 INTEGER, i12 INTEGER, i13 INTEGER, i14 INTEGER, i15 INTEGER,
            i16 INTEGER, i17 INTEGER, i18 INTEGER, i19 INTEGER, i20 INTEGER,
            src TEXT NOT NULL DEFAULT 'BL',
            PRIMARY KEY (cui, year));
        CREATE TABLE IF NOT EXISTS fin_meta (
            year INTEGER, kind TEXT, package TEXT, stamp TEXT,
            rows INTEGER, loaded_at INTEGER, PRIMARY KEY (year, kind));
        CREATE TABLE IF NOT EXISTS indicator_names (
            code TEXT PRIMARY KEY, name TEXT);
        CREATE INDEX IF NOT EXISTS idx_fin_year ON fin(year);
    """)
    # Files built before the small-firm load held larger filers only, with
    # one fin_meta row per year.
    if "src" not in [c[1] for c in con.execute("PRAGMA table_info(fin)")]:
        con.execute("ALTER TABLE fin ADD COLUMN src TEXT NOT NULL DEFAULT 'BL'")
    if "kind" not in [c[1] for c in con.execute("PRAGMA table_info(fin_meta)")]:
        con.executescript("""
            ALTER TABLE fin_meta RENAME TO fin_meta_v1;
            CREATE TABLE fin_meta (
                year INTEGER, kind TEXT, package TEXT, stamp TEXT,
                rows INTEGER, loaded_at INTEGER, PRIMARY KEY (year, kind));
            INSERT INTO fin_meta SELECT year, 'BL', package, stamp, rows, loaded_at
                FROM fin_meta_v1;
            DROP TABLE fin_meta_v1;
        """)
    # server.py's ranking sorts walk these; the net expression must stay
    # identical to ADV_SORTS["profit"] there or SQLite ignores the index.
    con.executescript("""
        CREATE INDEX IF NOT EXISTS idx_fin_turnover ON fin(year, i13);
        CREATE INDEX IF NOT EXISTS idx_fin_staff ON fin(year, i20);
        CREATE INDEX IF NOT EXISTS idx_fin_net
            ON fin(year, (COALESCE(i18,0) - COALESCE(i19,0)));
    """)
    con.executemany("INSERT OR REPLACE INTO indicator_names VALUES (?,?)",
                    list(NAMES.items()))
    con.commit()
    return con


def discover(kinds=KINDS):
    """Map (year, kind) -> (package_name, resource_url, stamp), newest
    upload wins.

    Packages overlap (situatii_financiare_2020 also carries 2011-2019 files,
    _actualizat variants supersede originals) and one package can hold a
    year twice: situatii_financiare2023 has the 2024 upload and a 2025
    "WEB_BL_BS_SL_AN2023 - actualizat" whose name has no .txt. So match on
    the file name in the URL and keep the file uploaded last.
    """
    with urllib.request.urlopen(
            f"{CKAN}?q=situatii+financiare&rows=60", timeout=60) as r:
        pkgs = json.load(r)["result"]["results"]
    best = {}
    for p in pkgs:
        if not p["name"].startswith("situatii_financiare"):
            continue
        for res in p.get("resources", []):
            fname = res.get("url", "").rsplit("/", 1)[-1].lower()
            for kind, (prefix, _) in kinds.items():
                if not (fname.startswith(prefix) and fname.endswith(".txt")):
                    continue
                year = fname[len(prefix):-len(".txt")]
                if not year.isdigit():
                    continue
                key = (int(year), kind)
                mod = res.get("last_modified") or p.get("metadata_modified", "")
                stamp = f"{p['name']}@{mod}"
                if key not in best or mod > best[key][3]:
                    best[key] = (p["name"], res["url"], stamp, mod)
    return {k: v[:3] for k, v in best.items()}


def load_year(con, year, kind, pkg_name, url, stamp):
    raw = os.path.join(BASE, f"fin_{year}_{kind}.txt")
    tag = f"{year} {KINDS[kind][1]}"
    log(f"{tag}: downloading from {pkg_name}")
    rc = subprocess.run(["curl", "-sSL", "--retry", "3", "-m", "3600",
                         "-o", raw, url]).returncode
    if rc != 0 or not os.path.exists(raw) or os.path.getsize(raw) < 1_000_000:
        raise RuntimeError(f"{tag}: download failed rc={rc}")
    log(f"{tag}: got {os.path.getsize(raw) // 1_000_000} MB")
    heartbeat()
    insert = ("INSERT OR REPLACE" if kind == "BL" else "INSERT OR IGNORE") + \
        " INTO fin VALUES (" + ",".join("?" * 24) + ")"

    with open(raw, encoding="utf-8-sig", errors="replace", newline="") as f:
        reader = csv.reader(f)
        header = [h.strip().upper() for h in next(reader)]
        try:
            idx = {c: header.index(c) for c in ["CUI", "CAEN"] + CODES}
        except ValueError as e:
            raise RuntimeError(f"{tag}: unexpected header {header[:6]}: {e}")

        def val(r, c):
            v = r[idx[c]].strip()
            try:
                return int(v) if v else None
            except ValueError:
                return None

        con.execute("DELETE FROM fin WHERE year = ? AND src = ?", (year, kind))
        batch, n, skipped = [], 0, 0
        for r in reader:
            if len(r) < len(header) or not r[idx["CUI"]].strip().isdigit():
                skipped += 1
                continue
            batch.append((int(r[idx["CUI"]]), year, r[idx["CAEN"]].strip() or None)
                         + tuple(val(r, c) for c in CODES) + (kind,))
            if len(batch) >= 50000:
                con.executemany(insert, batch)
                con.commit()
                n += len(batch)
                batch = []
                if n % 500000 == 0:
                    log(f"{tag}: {n} rows")
                    heartbeat()
        con.executemany(insert, batch)
        n += len(batch)
    if skipped:
        log(f"{tag}: skipped {skipped} malformed rows")
    kept = con.execute("SELECT count(*) FROM fin WHERE year = ? AND src = ?",
                       (year, kind)).fetchone()[0]
    if kept != n:
        log(f"{tag}: {n - kept} rows skipped, their CUI was already held")
    con.execute("INSERT OR REPLACE INTO fin_meta VALUES (?,?,?,?,?,?)",
                (year, kind, pkg_name, stamp, kept, int(time.time())))
    con.commit()
    os.remove(raw)
    log(f"{tag}: {kept} filings loaded")
    return kept


def main():
    t0 = time.time()
    want = [int(a) for a in sys.argv[1:] if a.isdigit()]
    if not want:
        want = list(range(time.localtime().tm_year - 1, 2019, -1))
    con = open_db()
    found = discover()
    done, unchanged, missing = [], [], []
    for year in sorted(want, reverse=True):
        for kind in KINDS:
            tag = f"{year} {KINDS[kind][1]}"
            if (year, kind) not in found:
                missing.append(tag)
                log(f"{tag}: no bulk file on data.gov.ro")
                continue
            pkg_name, url, stamp = found[(year, kind)]
            prev = con.execute("SELECT stamp FROM fin_meta WHERE year = ? AND kind = ?",
                               (year, kind)).fetchone()
            if prev and prev[0] == stamp and not os.environ.get("FIN_FORCE"):
                unchanged.append(tag)
                log(f"{tag}: unchanged ({stamp})")
                continue
            done.append((tag, load_year(con, year, kind, pkg_name, url, stamp)))
    if done:
        con.execute("ANALYZE")
    con.close()
    mins = int(time.time() - t0) // 60
    log(f"done in {mins} min: loaded {done}, unchanged {unchanged}, "
        f"missing {missing}")
    if done:
        detail = ", ".join(f"{t}: {n:,} filings" for t, n in done)
        notify("Paianjenul financials refreshed",
               f"Loaded into the local index: {detail}. "
               f"{len(unchanged)} file(s) already current.")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        notify("Paianjenul financials refresh FAILED",
               f"{e}. Live site unaffected: missing years fall back to the "
               f"per-company ANAF fetch.")
        sys.exit(1)
