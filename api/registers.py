#!/usr/bin/env python3
"""Build registers.db from the two ONRC files that onrc.db leaves out
(task 907), both in the same monthly data.gov.ro package as the firms:

- OD_REPREZENTANTI_IF.CSV: the members and representatives of family
  enterprises (IF), about 123 000 rows. OD_REPREZENTANTI_LEGALI has none of
  them, so an IF card had no people and person search never found them.
- OD_SUCURSALE_ALTE_STATE_MEMBRE.CSV: the branches Romanian firms opened in
  other EU states, with the country, the branch's EUID in that country's
  register and its tax code there, about 230 rows. COD_INMATRICULARE is the
  Romanian firm (OMV Petrom has one in Italy), not a foreign parent.

The IF file has no CNP column, but its free-text fields are typed by hand
and one birthplace held a 13-digit number in the 2026-10 file. Every stored
field except the registration code is scrubbed of 13-digit runs, and the
build aborts if one is left. The registration code itself is 13 digits in
the new format (F + year + number) and is the join key, so it is not touched.

Runs after refresh.py each month (cron), builds registers.db.tmp and swaps
it in atomically. A build with too few rows aborts, keeps the old file and
pages the owner. Stdlib only.
"""
import csv
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import time
import urllib.request

from ingest import positions

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("REGISTERS_DB", os.path.join(BASE, "registers.db"))
ONRC_PATH = os.path.join(BASE, "onrc.db")
CKAN = "https://data.gov.ro/api/3/action/package_search"
IF_FILE = "OD_REPREZENTANTI_IF.CSV"
BRANCH_FILE = "OD_SUCURSALE_ALTE_STATE_MEMBRE.CSV"
MIN_IF = 50_000        # 2026-10: 123 398 rows
MIN_BRANCHES = 100     # 2026-10: 233 rows
LONG_DIGITS = re.compile(r"\d{13,}")
# The source spells the roles without diacritics.
ROLE_FIX = {"familiala": "familială", "individuala": "individuală", "asociatie": "asociație"}


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


def notify(title, body):
    # A host without vb-notify on its PATH must not turn a finished run into a failed one.
    try:
        subprocess.run(["vb-notify", title, body], capture_output=True)
    except OSError:
        pass


def package():
    with urllib.request.urlopen(f"{CKAN}?q=firme&rows=50", timeout=60) as r:
        results = json.load(r)["result"]["results"]
    pkgs = [p for p in results if p["name"].startswith("firme-")]
    return max(pkgs, key=lambda p: p.get("metadata_modified", ""))


def open_file(pkg, name):
    """A local copy when REGISTERS_DIR is set (tests), else the download."""
    local = os.environ.get("REGISTERS_DIR")
    if local:
        return open(os.path.join(local, name.lower()), "rb")
    for res in pkg["resources"]:
        if res["name"].upper() == name:
            return urllib.request.urlopen(urllib.request.Request(
                res["url"], headers={"User-Agent": "paianjenul-api/1.0"}), timeout=600)
    raise RuntimeError(f"{name} missing from {pkg['name']}")


def clean(text):
    return re.sub(r"\s+", " ", LONG_DIGITS.sub("", text or "")).strip()


def abroad(country):
    """Birth country in place of the county, only when it is not Romania."""
    c = clean(country)
    return "" if c.lower() in ("românia", "romania") else c


def role(text):
    words = clean(text).split(" ")
    return " ".join(ROLE_FIX.get(w, w) for w in words)


IF_COLUMNS = ("COD_INMATRICULARE", "NUME", "CALITATE", "DATA_NASTERE", "LOCALITATE_NASTERE",
              "JUDET_NASTERE", "TARA_NASTERE")
BRANCH_COLUMNS = ("COD_INMATRICULARE", "TIP_UNITATE", "DENUMIRE_SUCURSALA", "EUID", "COD_FISCAL",
                  "TARA")


def rows(stream, columns, name):
    """The named columns of each row that has a registration code, which is
    the first column asked for."""
    text = io.TextIOWrapper(stream, encoding="utf-8-sig", newline="")
    reader = csv.reader(text, delimiter="^")
    header = next(reader, None) or []
    at = positions(header, columns, name)
    for r in reader:
        if len(r) >= len(header) and r[at[0]].strip():
            yield [r[i] for i in at]


def main():
    tmp = DB_PATH + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    pkg = None if os.environ.get("REGISTERS_DIR") else package()
    if pkg:
        log(f"using {pkg['name']}")
    con = sqlite3.connect(tmp)
    con.execute("PRAGMA journal_mode=OFF")
    con.execute("PRAGMA secure_delete=ON")
    con.executescript("""
        CREATE TABLE if_reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT,
            birth_locality TEXT, birth_county TEXT);
        CREATE TABLE branches (reg TEXT, kind TEXT, name TEXT, euid TEXT,
            tax_code TEXT, country TEXT);
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    """)
    with open_file(pkg, IF_FILE) as f:
        batch = [(reg.strip(), clean(person), role(quality), clean(born),
                  clean(locality), clean(county) or abroad(country))
                 for reg, person, quality, born, locality, county, country
                 in rows(f, IF_COLUMNS, IF_FILE) if clean(person)]
    con.executemany("INSERT INTO if_reps VALUES (?,?,?,?,?,?)", batch)
    with open_file(pkg, BRANCH_FILE) as f:
        batch = [(reg.strip(), clean(kind), clean(branch), clean(euid),
                  "" if clean(tax_code) in ("", "0") else clean(tax_code), clean(country))
                 for reg, kind, branch, euid, tax_code, country
                 in rows(f, BRANCH_COLUMNS, BRANCH_FILE)]
    con.executemany("INSERT INTO branches VALUES (?,?,?,?,?,?)", batch)
    n_if = con.execute("SELECT count(*) FROM if_reps").fetchone()[0]
    n_br = con.execute("SELECT count(DISTINCT reg) FROM branches").fetchone()[0]
    if n_if < MIN_IF or n_br < MIN_BRANCHES:
        con.close()
        raise RuntimeError(f"only {n_if} family-enterprise rows and {n_br} branches, "
                           f"floors {MIN_IF} and {MIN_BRANCHES}")
    con.create_function("long_digits", 1, lambda s: bool(LONG_DIGITS.search(s or "")))
    left = con.execute("""SELECT count(*) FROM if_reps WHERE long_digits(person)
        OR long_digits(role) OR long_digits(birth_date)
        OR long_digits(birth_locality) OR long_digits(birth_county)""").fetchone()[0]
    if left:
        con.close()
        raise RuntimeError(f"{left} rows still hold a 13-digit number")
    # blocking.py (GDPR task 922, D8) takes a family enterprise out of onrc.db
    # a year after it is struck off; its members leave with it. Without
    # onrc.db that cannot be checked, so the build stops.
    if not os.path.exists(ONRC_PATH):
        con.close()
        raise RuntimeError(f"{ONRC_PATH} is missing, so the members of firms that left "
                           f"the index cannot be dropped")
    con.execute("ATTACH DATABASE ? AS onrc", (f"file:{ONRC_PATH}?mode=ro",))
    gone = con.execute("DELETE FROM if_reps WHERE reg NOT IN (SELECT reg FROM onrc.firms)").rowcount
    con.commit()
    con.execute("DETACH DATABASE onrc")
    con.executescript("""
        CREATE INDEX idx_if_reps_reg ON if_reps(reg);
        CREATE INDEX idx_branches_reg ON branches(reg);
        CREATE VIRTUAL TABLE fts_if_reps USING fts5(person, content='if_reps', content_rowid='rowid');
        INSERT INTO fts_if_reps(fts_if_reps) VALUES('rebuild');
    """)
    con.execute("INSERT INTO meta VALUES ('built_at', ?)",
                (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),))
    con.execute("INSERT INTO meta VALUES ('source', ?)", (pkg["name"] if pkg else "local",))
    con.commit()
    con.close()
    os.replace(tmp, DB_PATH)
    log(f"registers.db: {n_if - gone} family-enterprise people ({gone} of firms no longer "
        f"in the index left out), {n_br} EU branches")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        if os.path.exists(DB_PATH + ".tmp"):
            os.remove(DB_PATH + ".tmp")
        notify("Paianjenul family enterprises and EU branches refresh FAILED",
               f"{e}. The old registers.db stays live, so cards keep last month's "
               f"family-enterprise members.")
        sys.exit(1)
