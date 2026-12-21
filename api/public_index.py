#!/usr/bin/env python3
"""Build public_index.db: every indexable firm (not 'Radiată'), one row per
CUI in CUI order, for the site's sitemaps (task 742). Sole traders filed
under a 13-digit CNP instead of a CUI are left out: a CNP is a personal ID.

The same query run live against onrc.db takes 26 to 45 seconds per 50 000-row
page, so the sitemap reads this precomputed file instead, where page n is
the id range n*50000+1 .. (n+1)*50000.

refresh.py runs this after each monthly swap. Builds public_index.db.tmp
and swaps it in atomically. Stdlib only.
"""
import os
import sqlite3
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
ONRC = os.environ.get("ONRC_DB", os.path.join(BASE, "onrc.db"))
OUT = os.path.join(BASE, "public_index.db")
MIN_ROWS = 1_000_000   # a smaller build means a broken input, keep the old file


def main():
    tmp = OUT + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    con = sqlite3.connect(tmp)
    con.execute("ATTACH DATABASE ? AS onrc", (f"file:{ONRC}?mode=ro",))
    con.execute("CREATE TABLE firms (id INTEGER PRIMARY KEY, cui INTEGER, name TEXT)")
    con.execute("""INSERT INTO firms (cui, name)
        SELECT f.cui, min(f.name) FROM onrc.firms f JOIN onrc.stare s ON s.reg = f.reg
        WHERE f.cui IS NOT NULL AND f.cui < 10000000000 AND s.label != 'Radiată'
        GROUP BY f.cui ORDER BY f.cui""")
    con.commit()
    n = con.execute("SELECT count(*) FROM firms").fetchone()[0]
    con.close()
    if n < MIN_ROWS:
        os.remove(tmp)
        print(f"public_index: only {n} rows, keeping the old file", file=sys.stderr)
        return 1
    os.replace(tmp, OUT)
    print(f"public_index: {n} firms")
    return 0


if __name__ == "__main__":
    sys.exit(main())
