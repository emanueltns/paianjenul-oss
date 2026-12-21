#!/usr/bin/env python3
"""Give the archive months written before personKey (2026-08, 2026-09) the
personKey column archive.py now writes, so the GDPR suppression list can hide
an archived person (task 922, D7). One-off.

    python3 archive_rekey.py MONTH_DIR [MONTH_DIR ...] [--db PATH] [--dry-run] [--json]

Those months kept no birth data, so a row is matched against the live index
(--db, default onrc.db next to this file, opened read-only): same reg, same
sorted name words. A row that matches exactly one person takes that person's
key. A row that matches nobody (the person has left the firm since) or
several people (namesakes on one board) cannot be checked against the list,
so it is dropped, and its reg gets a marker row with an empty person and
personKey: history.py then does not compare that board for the month, where
a dropped row would read as a departure that never happened or a person who
seems to join. Run it before the next refresh replaces the index: the closer
the index is to the month, the fewer rows drop.

The original reps.tsv.xz stays as reps.tsv.xz.orig until the owner deletes
it. The new file is written first and the manifest last, both by rename, and
the manifest's rekeyed.at changes the month's cache stamp in history.py, so
a running server reads the new rows without a restart. A month whose
manifest already lists personKey is skipped, so a re-run does nothing.

Prints counts only, never a name. Exit code is the verdict: 0 done, 1 failed.
"""
import argparse
import itertools
import json
import lzma
import os
import re
import sqlite3
import sys
import time

import archive
import identity

BASE = os.path.dirname(os.path.abspath(__file__))
LIVE_QUERY = ("SELECT reg, person, birth_date, birth_locality, birth_county FROM reps "
              "ORDER BY reg COLLATE BINARY")


def words(name):
    return " ".join(sorted(re.findall(r"\w+", (name or "").lower())))


def archived_rows(path):
    """(reg, person, role) of every row of a legacy reps file, in file order."""
    with lzma.open(path, "rt", encoding="utf-8", newline="\n") as f:
        for line in f:
            fields = line.rstrip("\n").split("\t")
            yield (fields + ["", "", ""])[:3]


def live_groups(con, key_secret):
    """(reg, {name words: {personKey}}) per reg, in reg order."""
    for reg, rows in itertools.groupby(con.execute(LIVE_QUERY), key=lambda r: r[0]):
        people = {}
        for _, person, birth_date, birth_locality, birth_county in rows:
            key = identity.person_identity(person, birth_date, birth_locality, birth_county, key_secret)[0]
            people.setdefault(words(person), set()).add(key)
        yield reg, people


def rekey(rows, groups, counts):
    """Yield (reg, person, role, personKey) for every archived row that
    resolves to one person, and count every row into counts. A reg that lost
    a row first gets the marker (reg, '', '', ''): its board that month is
    incomplete, so history.py does not compare it rather than report a
    departure as nothing or a namesake as someone new. Both inputs are in reg
    order (SQLite BINARY order is code point order, which is Python's), and
    the marker sorts first within its reg."""
    counts.update(rows=0, kept=0, droppedNoMatch=0, droppedSeveral=0, regsWithDrops=0)
    live_reg, live = None, {}
    for reg, group in itertools.groupby(rows, key=lambda r: r[0]):
        while live_reg is None or live_reg < reg:
            live_reg, live = next(groups, ("\U0010ffff", {}))
        people = live if live_reg == reg else {}
        kept, dropped = [], False
        for _, person, role in group:
            counts["rows"] += 1
            keys = people.get(words(person), set())
            if len(keys) == 1:
                kept.append((reg, person, role, next(iter(keys))))
            else:
                counts["droppedNoMatch" if not keys else "droppedSeveral"] += 1
                dropped = True
        if dropped:
            counts["regsWithDrops"] += 1
            yield reg, "", "", ""
        counts["kept"] += len(kept)
        yield from kept


def run_month(month_dir, db_path, key_secret, dry_run):
    manifest_path = os.path.join(month_dir, "manifest.json")
    with open(manifest_path, encoding="utf-8") as f:
        manifest = json.load(f)
    out = {"month": manifest.get("month") or os.path.basename(month_dir.rstrip("/"))}
    if "personKey" in manifest.get("columns", {}).get("reps", []):
        return {**out, "skipped": "already has personKey"}
    reps = os.path.join(month_dir, "reps.tsv.xz")
    orig = reps + ".orig"
    source = orig if os.path.exists(orig) else reps
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    counts = {}
    try:
        rows = rekey(archived_rows(source), live_groups(con, key_secret), counts)
        if dry_run:
            for _ in rows:
                pass
            return {**out, "dryRun": True, **counts}
        part = reps + ".part"
        with lzma.open(part, "wt", encoding="utf-8", newline="\n", preset=archive.PRESET) as f:
            for row in rows:
                f.write("\t".join(archive.clean(v) for v in row) + "\n")
    finally:
        con.close()
    if not os.path.exists(orig):
        os.link(reps, orig)
    os.replace(part, reps)
    manifest["schema"] = 3
    manifest["columns"]["reps"] = archive.REPS_COLUMNS
    manifest["tables"]["reps"] = {"file": "reps.tsv.xz", "rows": counts["kept"] + counts["regsWithDrops"],
                                  "bytes": os.path.getsize(reps), "sha256": archive.sha256(reps)}
    manifest.setdefault("notes", {})["reps"] = (
        "personKey added by archive_rekey.py from the live index; rows matching no person or "
        "several people were dropped, and their reg starts with a row whose person and personKey "
        "are empty, so its board that month is not compared; the original is reps.tsv.xz.orig")
    manifest["rekeyed"] = {"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                           "sourceDbMtime": time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                                          time.gmtime(os.path.getmtime(db_path))),
                           **counts}
    tmp = manifest_path + ".part"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, manifest_path)
    return {**out, **counts}


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("months", nargs="+", help="archive month directories")
    ap.add_argument("--db", default=os.path.join(BASE, "onrc.db"))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)
    try:
        key_secret = identity.secret()
        if not key_secret:
            raise RuntimeError("PERSON_KEY_SECRET is not set")
        if not os.path.exists(args.db):
            raise RuntimeError(f"{args.db} is missing")
        results = [run_month(m, args.db, key_secret, args.dry_run) for m in args.months]
    except (OSError, ValueError, RuntimeError, sqlite3.Error) as e:
        print(json.dumps({"ok": False, "error": str(e)}) if args.json else f"failed: {e}")
        return 1
    if args.json:
        print(json.dumps({"ok": True, "months": results}))
    else:
        for r in results:
            print(" ".join(f"{k}={v}" for k, v in r.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
