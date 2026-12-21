#!/usr/bin/env python3
"""Ingest ONRC open-data monthly dumps into a local SQLite index.

Feeds the self-hosted replacement for demoanaf.ro used by paianjenul.ro
(task: build free data API after demoanaf paywalled REST on 2026-08-21).
Sources (data.gov.ro, monthly refresh, license OGL-RO):
  od_firme.csv               all registered companies (name, CUI, address)
  od_reprezentanti_legali.csv legal representatives per company (person graph)
Financials stay on ANAF's free /bilant endpoint at query time, not ingested.

Stdlib only. Deletes the raw CSVs after a successful build; the DB is the
artifact. Sends a vb-notify page at the end either way (a detached job owes
its own report; a session watcher is not a delivery rail).
"""
import csv
import os
import sqlite3
import subprocess
import sys
import time

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.environ.get("ONRC_DB", os.path.join(BASE, "onrc.db"))
TASK_ID = os.environ.get("PJ_TASK_ID", "")

# refresh.py discovers the newest monthly dataset and overrides these; the
# defaults are the July 2026 drop used for the first build.
FIRME_URL = os.environ.get("ONRC_FIRME_URL",
            "https://data.gov.ro/dataset/6f73f5a0-f981-4676-85fa-3a66a963984e"
            "/resource/fc12eb5c-ce0f-46f1-8ef9-216925d3009d/download/od_firme.csv")
REPS_URL = os.environ.get("ONRC_REPS_URL",
           "https://data.gov.ro/dataset/6f73f5a0-f981-4676-85fa-3a66a963984e"
           "/resource/74103c0f-71c6-47be-a873-d78f18d5c8e3/download/od_reprezentanti_legali.csv")

csv.field_size_limit(10_000_000)

# A sole trader is a natural person whose registered seat is usually the
# holder's home, so only locality and county are kept (GDPR task 922, D4).
# PF and AF are the pre-2008 filings of PFA and IF.
SOLE_TRADER_FORMS = frozenset({"PFA", "II", "IF", "PF", "AF"})

# GDPR task 922, D5. Sole traders filed before about 2008 carry the holder's
# CNP in the CUI column: 122,212 firms in the 2026-10 file, 99.95% of them
# struck off, none with a financial statement on file. True stores no CUI
# for them; False keeps the CNP, which the API then shows only as a keyed
# token. Any CUI above MAX_CUI is a CNP (server.MAX_PUBLIC_CUI).
DROP_CNP = True
MAX_CUI = 9_999_999_999


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def heartbeat():
    if TASK_ID:
        subprocess.run(["task", "heartbeat", TASK_ID], capture_output=True)


def notify(title, body):
    # A shell without vb-notify on its PATH must not turn a finished run into a failed one.
    try:
        subprocess.run(["vb-notify", title, body], capture_output=True)
    except OSError as e:
        log(f"vb-notify not sent: {e}")


def download(url, dest):
    log(f"downloading {os.path.basename(dest)}")
    rc = subprocess.run(["curl", "-sSL", "--retry", "3", "-m", "1800",
                         "-o", dest, url]).returncode
    if rc != 0 or not os.path.exists(dest) or os.path.getsize(dest) < 1_000_000:
        raise RuntimeError(f"download failed rc={rc} for {url}")
    log(f"got {os.path.getsize(dest) // 1_000_000} MB")
    heartbeat()


FIRM_COLUMNS = ("DENUMIRE", "CUI", "COD_INMATRICULARE", "DATA_INMATRICULARE", "FORMA_JURIDICA",
                "ADR_JUDET", "ADR_LOCALITATE", "ADR_DEN_STRADA", "ADR_NR_STRADA", "WEB")
REP_COLUMNS = ("COD_INMATRICULARE", "PERSOANA_IMPUTERNICITA", "CALITATE", "DATA_NASTERE")


def positions(header, columns, name):
    """Where each of columns sits in the header row of the ONRC file `name`.
    A column is found by its header name, never by position: in
    firme-03-12-2026 ONRC put TIP_EXERCITARE_PUTERI third in
    od_reprezentanti_legali, and a read by position took the role for the
    birth date, which made one person of every set of namesakes. A file
    without one of the columns stops the build."""
    header = [c.strip().upper() for c in header or []]
    missing = [c for c in columns if c not in header]
    if missing:
        raise RuntimeError(f"{name} has no column {', '.join(missing)}: header is "
                           f"{'^'.join(header)}")
    return [header.index(c) for c in columns]


def rows(path, columns):
    """Yield the named columns of each row, in the order asked; ONRC uses the
    '^' delimiter, no quoting, utf-8 BOM."""
    name = os.path.basename(path)
    skipped = 0
    with open(path, encoding="utf-8-sig", newline="") as f:
        reader = csv.reader(f, delimiter="^", quoting=csv.QUOTE_NONE)
        header = next(reader, None) or []
        at = positions(header, columns, name)
        for r in reader:
            if len(r) < len(header):
                skipped += 1
                continue
            yield [r[i] for i in at]
    if skipped:
        log(f"skipped {skipped} malformed rows in {name}")


def firm_row(r):
    """firms row from the FIRM_COLUMNS of an od_firme line. Block, staircase,
    floor, apartment, postcode and ADR_COMPLETARE are never read."""
    name, cui, reg, reg_date, form, county, locality, street_name, street_no, web = r
    cui = int(cui) if cui.strip().isdigit() and cui.strip() != "0" else None
    if DROP_CNP and cui is not None and cui > MAX_CUI:
        cui = None
    street = None
    if form.strip() not in SOLE_TRADER_FORMS:
        street = " ".join(x for x in (street_name, street_no) if x.strip())
    return (reg, name, cui, reg_date, form, county, locality, street, web)


def main():
    t0 = time.time()
    con = sqlite3.connect(DB)
    con.executescript("""
        PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;
        DROP TABLE IF EXISTS firms; DROP TABLE IF EXISTS reps;
        DROP TABLE IF EXISTS fts_firms; DROP TABLE IF EXISTS fts_reps;
        CREATE TABLE firms (reg TEXT, name TEXT, cui INTEGER, reg_date TEXT,
            form TEXT, county TEXT, locality TEXT, street TEXT, web TEXT);
        CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT);
    """)

    firme_csv = os.path.join(BASE, "od_firme.csv")
    reps_csv = os.path.join(BASE, "od_reprezentanti_legali.csv")
    download(FIRME_URL, firme_csv)
    download(REPS_URL, reps_csv)

    log("ingesting firms")
    batch, n = [], 0
    for r in rows(firme_csv, FIRM_COLUMNS):
        batch.append(firm_row(r))
        if len(batch) >= 20000:
            con.executemany("INSERT INTO firms VALUES (?,?,?,?,?,?,?,?,?)", batch)
            n += len(batch)
            batch = []
            if n % 200000 == 0:
                log(f"  firms {n}")
                heartbeat()
    con.executemany("INSERT INTO firms VALUES (?,?,?,?,?,?,?,?,?)", batch)
    n += len(batch)
    log(f"firms total {n}")

    log("ingesting reps")
    batch, m = [], 0
    for reg, person, role, birth_date in rows(reps_csv, REP_COLUMNS):
        batch.append((reg, person.strip(), role, birth_date))
        if len(batch) >= 20000:
            con.executemany("INSERT INTO reps VALUES (?,?,?,?)", batch)
            m += len(batch)
            batch = []
            if m % 200000 == 0:
                log(f"  reps {m}")
                heartbeat()
    con.executemany("INSERT INTO reps VALUES (?,?,?,?)", batch)
    m += len(batch)
    log(f"reps total {m}")

    log("building indexes + FTS")
    con.executescript("""
        CREATE INDEX idx_firms_reg ON firms(reg);
        CREATE INDEX idx_firms_cui ON firms(cui);
        CREATE INDEX idx_reps_reg ON reps(reg);
        CREATE VIRTUAL TABLE fts_firms USING fts5(name, content='firms', content_rowid='rowid');
        INSERT INTO fts_firms(fts_firms) VALUES('rebuild');
        CREATE VIRTUAL TABLE fts_reps USING fts5(person, content='reps', content_rowid='rowid');
        INSERT INTO fts_reps(fts_reps) VALUES('rebuild');
    """)
    con.commit()
    heartbeat()

    smoke = con.execute(
        "SELECT f.name, f.cui FROM fts_firms JOIN firms f ON f.rowid=fts_firms.rowid "
        "WHERE fts_firms MATCH 'dedeman' LIMIT 3").fetchall()
    con.close()
    log(f"smoke search 'dedeman': {smoke}")

    os.remove(firme_csv)
    os.remove(reps_csv)
    db_mb = os.path.getsize(DB) // 1_000_000
    mins = int(time.time() - t0) // 60
    log(f"done: {n} firms, {m} reps, db {db_mb} MB, {mins} min")
    if not os.environ.get("PJ_QUIET"):
        notify("Paianjenul data index built",
               f"{n} firms and {m} representatives indexed locally ({db_mb} MB, "
               f"{mins} min). Free replacement for the paid search provider is on "
               f"track; next step is the API service.")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        if not os.environ.get("PJ_QUIET"):
            notify("Paianjenul data ingest FAILED", str(e)[:200])
        sys.exit(1)
