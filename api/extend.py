#!/usr/bin/env python3
"""Extend onrc.db: firm status (decoded) + re-ingest reps with birth place.

The first ingest dropped LOCALITATE_NASTERE/JUDET_NASTERE, which the
investigate UI shows to disambiguate people, and skipped od_stare_firma
entirely, which drives the green/red status badges. Idempotent; safe re-run.
"""
import os
import sqlite3
import subprocess
import sys
import time

from ingest import rows

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.environ.get("ONRC_DB", os.path.join(BASE, "onrc.db"))

STARE_URL = os.environ.get("ONRC_STARE_URL",
            "https://data.gov.ro/dataset/6f73f5a0-f981-4676-85fa-3a66a963984e"
            "/resource/7b1f9db0-ed3a-44c4-8043-f42a2e5a8a93/download/od_stare_firma.csv")
NOM_STARE_URL = os.environ.get("ONRC_NOM_STARE_URL",
                "https://data.gov.ro/dataset/e7d37f81-ca9b-498e-b672-8b971c202e39"
                "/resource/c0115456-723a-43e1-9ed4-5c0e93fd089c/download/n_stare_firma.csv")
REPS_URL = os.environ.get("ONRC_REPS_URL",
           "https://data.gov.ro/dataset/6f73f5a0-f981-4676-85fa-3a66a963984e"
           "/resource/74103c0f-71c6-47be-a873-d78f18d5c8e3/download/od_reprezentanti_legali.csv")


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def download(url, dest, min_bytes=1000):
    rc = subprocess.run(["curl", "-sSL", "--retry", "3", "-m", "1800",
                         "-o", dest, url]).returncode
    if rc != 0 or not os.path.exists(dest) or os.path.getsize(dest) < min_bytes:
        raise RuntimeError(f"download failed rc={rc} for {url}")
    log(f"got {os.path.basename(dest)}: {os.path.getsize(dest) // 1_000_000} MB")


# UI colour rules are substring checks: 'Func' => green, 'Radiat' => red.
# Only code 1084 'radiată' means struck off; 'sediu radiat' and the pending
# 'cerere de radiere ...' codes do not, and public_index, caen and the
# blocking periods all key on the exact label.
# Stamped as onrc.db's user_version so archive.py knows which decoding wrote
# the labels it archives; raise it whenever decode_label changes.
LABEL_DECODER = 2


def decode_label(raw):
    low = raw.strip().lower()
    if low in ("radiată", "radiata"):
        return "Radiată"
    if "funcțiune" in low or "functiune" in low:
        return "În funcțiune"
    return raw.strip().capitalize() or None


# Birth date and place only tell namesakes apart. The residence (LOCALITATE,
# JUDET, TARA) is never read (GDPR task 922, B5).
REP_COLUMNS = ("COD_INMATRICULARE", "PERSOANA_IMPUTERNICITA", "CALITATE", "DATA_NASTERE",
               "LOCALITATE_NASTERE", "JUDET_NASTERE")


def main():
    con = sqlite3.connect(DB)
    con.executescript("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;")

    nom_csv = os.path.join(BASE, "n_stare_firma.csv")
    stare_csv = os.path.join(BASE, "od_stare_firma.csv")
    reps_csv = os.path.join(BASE, "od_reprezentanti_legali.csv")

    download(NOM_STARE_URL, nom_csv)
    labels = {code.strip(): decode_label(label)
              for code, label in rows(nom_csv, ("COD", "DENUMIRE"))}
    log(f"nomenclator: {len(labels)} status codes")

    download(STARE_URL, stare_csv, min_bytes=1_000_000)
    con.executescript("""
        DROP TABLE IF EXISTS stare;
        CREATE TABLE stare (reg TEXT PRIMARY KEY, label TEXT);
    """)
    # A firm has one line per status code; the last one wins, except that
    # struck off outlives the notes filed after it ('sediu expirat', ...).
    upsert = ("INSERT INTO stare VALUES (?,?) ON CONFLICT(reg) DO UPDATE "
              "SET label = excluded.label WHERE stare.label IS NOT 'Radiată'")
    batch, n = [], 0
    for reg, code in rows(stare_csv, ("COD_INMATRICULARE", "COD")):
        batch.append((reg, labels.get(code.strip())))
        if len(batch) >= 20000:
            con.executemany(upsert, batch)
            n += len(batch)
            batch = []
    con.executemany(upsert, batch)
    n += len(batch)
    log(f"stare rows {n}")

    download(REPS_URL, reps_csv, min_bytes=1_000_000)
    con.executescript("""
        DROP TABLE IF EXISTS fts_reps; DROP TABLE IF EXISTS reps;
        CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT,
            birth_locality TEXT, birth_county TEXT);
    """)
    batch, m = [], 0
    for reg, person, role, birth_date, locality, county in rows(reps_csv, REP_COLUMNS):
        batch.append((reg, person.strip(), role, birth_date, locality, county))
        if len(batch) >= 20000:
            con.executemany("INSERT INTO reps VALUES (?,?,?,?,?,?)", batch)
            m += len(batch)
            batch = []
    con.executemany("INSERT INTO reps VALUES (?,?,?,?,?,?)", batch)
    m += len(batch)
    log(f"reps rows {m}")

    log("rebuilding rep indexes + FTS")
    con.executescript("""
        CREATE INDEX IF NOT EXISTS idx_reps_reg ON reps(reg);
        CREATE VIRTUAL TABLE fts_reps USING fts5(person, content='reps', content_rowid='rowid');
        INSERT INTO fts_reps(fts_reps) VALUES('rebuild');
    """)
    con.execute(f"PRAGMA user_version = {LABEL_DECODER}")
    con.commit()
    con.close()

    for p in (nom_csv, stare_csv, reps_csv):
        os.remove(p)
    log("extend done")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        sys.exit(1)
