#!/usr/bin/env python3
"""Snapshot the live ONRC index before refresh.py overwrites it.

refresh.py rebuilds aside and then os.replace()s onrc-new.db over onrc.db.
That call destroys the outgoing month's person graph, which is the raw
material for talent-flow ("who moved where") over time. This writes a
compact, sorted, compressed copy of the two tables that carry that signal
before the swap, so month N is still readable after month N+1 lands.

Kept deliberately narrow: reps(reg, person, role, personKey), stare(reg,
label), and from 2026-10 on firme(reg, cui, name, form, county, locality,
street, caen), which is what the month-by-month history of a firm
(history.py) compares. firme leaves out deregistered firms: they no longer
change and are half the rows. The full 1.2 GB database and the FTS tables are
not archived.

personKey (identity.py) is what the GDPR suppression list keys people by, so
an archived person can still be hidden; the birth data it is derived from is
not archived (GDPR task 922, D7). Without PERSON_KEY_SECRET no month is
written, and refresh.py then keeps the outgoing index rather than swap it.
The manifest's labelDecoder says which status decoder built the stare labels,
so history.py never reports a decoder change as a change of status.

Storage lives OUTSIDE the git working tree. .gitignore covers *.db and *.csv
but not *.tsv.xz, and `git clean -fdx` deletes ignored directories, both of
which would put irreplaceable history one command from gone.

A firm hidden on request (suppress.py) is left out of the month written, and
`archive.py --erase` takes it out of the months already archived. It finds
the firm's registration number in the live index, so run it after hiding a
firm and before the next refresh drops the firm from that index.

Stdlib only. Idempotent: a month with a manifest is already complete and is
skipped. Silent on success apart from stdout; refresh.py owns the phone page.
"""
import hashlib
import json
import lzma
import os
import shutil
import sqlite3
import sys
import time

import identity
import ingest
import suppress

BASE = os.path.dirname(os.path.abspath(__file__))

# Deliberately NOT ONRC_DB: refresh.py points that variable at the half-built
# onrc-new.db, and this must always read the live database being retired.
SRC_DB = os.environ.get("PJ_ARCHIVE_DB", os.path.join(BASE, "onrc.db"))
ARCHIVE_DIR = os.environ.get("PJ_ARCHIVE_DIR", "/root/paianjenul-archive")
# onrc.db has no activity column. The card's CAEN is the main activity of the
# latest yearly statement, so firme keeps that same value.
FIN_DB = os.environ.get("PJ_ARCHIVE_FIN_DB", os.path.join(BASE, "financials.db"))

# The ORDER BY spills a temp file roughly the size of the uncompressed reps
# payload (~210 MB) onto the same 91%-full filesystem as the output.
MIN_FREE_BYTES = 1_500_000_000

PRESET = 6  # ~8x on this data; ~3 min for reps and stare, ~4 for firme, acceptable monthly

REPS_COLUMNS = ["reg", "person", "role", "personKey"]
REPS_QUERY = ("SELECT reg, person, role, birth_date, birth_locality, birth_county FROM reps "
              "ORDER BY reg COLLATE BINARY, person COLLATE BINARY, role COLLATE BINARY, "
              "birth_date COLLATE BINARY, birth_locality COLLATE BINARY, birth_county COLLATE BINARY")
STARE_QUERY = "SELECT reg, label FROM stare ORDER BY reg COLLATE BINARY"


def reps_row(key_secret):
    """The archived reps row: the birth data becomes personKey and is dropped."""
    def row(record):
        reg, person, role, birth_date, birth_locality, birth_county = record
        return (reg, person, role,
                identity.person_identity(person, birth_date, birth_locality, birth_county, key_secret)[0])
    return row


def label_decoder(con):
    """Which extend.decode_label built this database's stare labels: 1 marked
    every radiere code 'Radiată' and let the last status line win; 2
    (gdpr-922-data) keeps 'Radiată' for code 1084 alone and lets it outlive
    later notes. extend.py stamps the version as user_version; a database
    built before that stamp reads 0, and there the residence columns, which
    the same change dropped from reps, mark a decoder-1 build."""
    stamped = con.execute("PRAGMA user_version").fetchone()[0]
    if stamped > 0:
        return stamped
    return 1 if "res_locality" in {r[1] for r in con.execute("PRAGMA table_info(reps)")} else 2

FIRME_COLUMNS = ["reg", "cui", "name", "form", "county", "locality", "street", "caen"]
FIRME_CAEN = "(SELECT caen FROM findb.fin WHERE cui = f.cui ORDER BY year DESC LIMIT 1)"


# A sole trader's seat is usually a home. ingest.py no longer keeps that
# street, but an index built before it does, and the month archived from it
# would keep the address for good.
SOLE_TRADER_SQL = ", ".join(f"'{form}'" for form in sorted(ingest.SOLE_TRADER_FORMS))
FIRME_STREET = f"CASE WHEN TRIM(f.form) IN ({SOLE_TRADER_SQL}) THEN NULL ELSE f.street END"


def firme_query(caen=FIRME_CAEN, where=""):
    """history.py reads the live month through this same query, so a live row
    and an archived one can only differ in data, never in shape."""
    return (f"SELECT f.reg, f.cui, f.name, f.form, f.county, f.locality, {FIRME_STREET}, {caen} "
            "FROM firms f LEFT JOIN stare s ON s.reg = f.reg "
            f"WHERE s.label IS NOT 'Radiată'{where}")


# Sorted by reg alone: the extra sort terms cost ten times the read through
# idx_firms_reg, and readers only rely on the reg order. Rows sharing a reg
# (about 5 000) keep the register's order.
def firme_table(has_fin):
    return ("firme", firme_query(FIRME_CAEN if has_fin else "NULL") + " ORDER BY f.reg COLLATE BINARY")

# Tab separates fields and newline ends the row, so neither may appear inside
# one. Mapping every C0 control byte to a space also keeps whole-line byte
# order identical to SQLite's field-wise BINARY order, which is what makes
# `LC_ALL=C sort -c` a valid check on the output.
_CTRL = {c: " " for c in range(0x20)}
_CTRL[0x7F] = " "


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] archive: {msg}", flush=True)


def clean(value):
    """NULL and empty both become '', so a null role never lands as 'None'."""
    if value is None:
        return ""
    return str(value).translate(_CTRL)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def dump(con, name, query, dest, row=tuple, skip=lambda record: False):
    """Stream one table to dest as sorted, xz-compressed TSV, each record
    through row, leaving out the records skip picks.

    Writes .part and renames, so a crash mid-compress cannot leave a truncated
    file that the next run mistakes for a finished snapshot.
    """
    part = dest + ".part"
    rows = dirty = 0
    with lzma.open(part, "wt", encoding="utf-8", newline="\n", preset=PRESET) as out:
        for record in map(row, con.execute(query)):
            if skip(record):
                continue
            fields = [clean(v) for v in record]
            if any(f != ("" if v is None else str(v)) for f, v in zip(fields, record)):
                dirty += 1
            out.write("\t".join(fields) + "\n")
            rows += 1
            if rows % 500_000 == 0:
                log(f"  {name} {rows}")
    os.replace(part, dest)
    if dirty:
        log(f"{name}: {dirty} rows had control characters replaced with spaces")
    log(f"{name}: {rows} rows, {os.path.getsize(dest) // 1_000_000} MB")
    return rows


def main():
    force = "--force" in sys.argv[1:]

    if not os.path.exists(SRC_DB):
        raise RuntimeError(f"source database missing: {SRC_DB}")

    src_mtime = os.path.getmtime(SRC_DB)
    # The database records no ONRC package name, so its build time is the only
    # honest label for which month's drop these rows are.
    month = time.strftime("%Y-%m", time.gmtime(src_mtime))
    out_dir = os.path.join(ARCHIVE_DIR, month)
    manifest_path = os.path.join(out_dir, "manifest.json")

    if os.path.exists(manifest_path) and not force:
        log(f"{month} already archived at {out_dir}, nothing to do")
        return

    key_secret = identity.secret()
    if not key_secret:
        raise RuntimeError("PERSON_KEY_SECRET is not set, so no archived person could be "
                           "matched against the suppression list")

    # On a first run neither the archive folder nor its parent may exist yet,
    # so the free space is read from the nearest folder that does.
    probe = os.path.abspath(ARCHIVE_DIR)
    while not os.path.isdir(probe):
        probe = os.path.dirname(probe)
    free = shutil.disk_usage(probe).free
    if free < MIN_FREE_BYTES:
        raise RuntimeError(f"only {free // 1_000_000} MB free, need "
                           f"{MIN_FREE_BYTES // 1_000_000} MB for sort temp + output")

    os.makedirs(out_dir, exist_ok=True)
    log(f"snapshotting {month} from {SRC_DB} -> {out_dir}")

    t0 = time.time()
    con = sqlite3.connect(f"file:{SRC_DB}?mode=ro", uri=True)
    con.execute("PRAGMA cache_size=-64000")
    has_fin = os.path.exists(FIN_DB)
    if has_fin:
        con.execute("ATTACH DATABASE ? AS findb", (f"file:{FIN_DB}?mode=ro",))
    else:
        log(f"{FIN_DB} missing, firme keeps an empty caen")
    counts, files = {}, {}
    try:
        decoder = label_decoder(con)
        cuis = sorted(suppress.erased_firms())
        regs = suppress.erased_regs(con, cuis)
        by_reg = lambda record: record[0] in regs
        tables = (("reps", REPS_QUERY, reps_row(key_secret), by_reg), ("stare", STARE_QUERY, tuple, by_reg),
                  firme_table(has_fin) + (tuple, lambda record: record[1] in cuis))
        for name, query, row, skip in tables:
            dest = os.path.join(out_dir, f"{name}.tsv.xz")
            counts[name] = dump(con, name, query, dest, row, skip)
            files[name] = {"file": f"{name}.tsv.xz",
                           "rows": counts[name],
                           "bytes": os.path.getsize(dest),
                           "sha256": sha256(dest)}
    finally:
        con.close()

    manifest = {
        "schema": 3,
        "month": month,
        "source_db": SRC_DB,
        "source_db_bytes": os.path.getsize(SRC_DB),
        "source_db_mtime": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(src_mtime)),
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "labelDecoder": decoder,
        "columns": {"reps": REPS_COLUMNS, "stare": ["reg", "label"],
                    "firme": FIRME_COLUMNS},
        "format": "tsv, utf-8, sorted by SQLite BINARY collation, xz preset 6",
        "notes": {"reps": "personKey is identity.person_identity of the row; no birth data is kept",
                  "firme": "firms not deregistered ('Radiată' left out), sorted by reg only; "
                           "caen is the main activity of the latest yearly statement in "
                           + ("financials.db" if has_fin else "financials.db, which was missing, so empty")},
        "tables": files,
    }
    # Manifest last and atomically: its presence is what marks the month done.
    tmp = manifest_path + ".part"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, manifest_path)

    total = sum(t["bytes"] for t in files.values())
    log(f"done: {month}, {total // 1_000_000} MB, {int(time.time() - t0)}s")


def strip(path, drop):
    """Rewrite one archived file without the lines drop picks; returns how many
    it dropped. A file with none is left as it is."""
    with lzma.open(path, "rt", encoding="utf-8", newline="\n") as f:
        if not any(drop(line.rstrip("\n").split("\t")) for line in f):
            return 0
    part, dropped = path + ".part", 0
    with lzma.open(path, "rt", encoding="utf-8", newline="\n") as f, \
            lzma.open(part, "wt", encoding="utf-8", newline="\n", preset=PRESET) as out:
        for line in f:
            if drop(line.rstrip("\n").split("\t")):
                dropped += 1
            else:
                out.write(line)
    os.replace(part, path)
    return dropped


def erase():
    cuis = sorted(suppress.erased_firms())
    if not cuis:
        log("no firm is hidden on request, nothing to erase")
        return
    con = sqlite3.connect(f"file:{SRC_DB}?mode=ro", uri=True)
    try:
        regs = suppress.erased_regs(con, cuis)
        found = {c for (c,) in con.execute(
            f"SELECT DISTINCT cui FROM firms WHERE cui IN ({','.join('?' * len(cuis))})", cuis)}
    finally:
        con.close()
    for cui in sorted(set(cuis) - found):
        log(f"CUI {cui} is not in {SRC_DB}, so its archived rows cannot be found")
    cui_text = {str(c) for c in cuis}
    for month in sorted(os.listdir(ARCHIVE_DIR)):
        manifest_path = os.path.join(ARCHIVE_DIR, month, "manifest.json")
        if not os.path.exists(manifest_path):
            continue
        with open(manifest_path, encoding="utf-8") as f:
            manifest = json.load(f)
        dropped = {}
        for name in sorted(os.listdir(os.path.join(ARCHIVE_DIR, month))):
            if ".tsv.xz" not in name or name.endswith(".part"):
                continue
            path = os.path.join(ARCHIVE_DIR, month, name)
            if name.startswith("firme."):
                n = strip(path, lambda fields: len(fields) > 1 and fields[1] in cui_text)
            else:
                n = strip(path, lambda fields: fields[0] in regs)
            if not n:
                continue
            dropped[name] = n
            table = manifest.get("tables", {}).get(name.split(".")[0])
            if table and table["file"] == name:
                table.update(rows=table["rows"] - n, bytes=os.path.getsize(path), sha256=sha256(path))
        if not dropped:
            continue
        manifest.setdefault("erased", []).append(
            {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "rows": dropped})
        tmp = manifest_path + ".part"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp, manifest_path)
        log(f"{month}: erased " + ", ".join(f"{n} rows from {name}" for name, n in dropped.items()))


if __name__ == "__main__":
    try:
        erase() if "--erase" in sys.argv[1:] else main()
    except Exception as e:
        log(f"FAILED: {e}")
        sys.exit(1)
