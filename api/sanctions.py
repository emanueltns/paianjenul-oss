#!/usr/bin/env python3
"""Build sanctions.db from the three official consolidated sanctions lists.

Replaces the OpenSanctions API, whose key started answering "Invalid API
key" (found 2026-10-05) while the site read the error as "no match". These
sources are the governments' own publications, free to use, no key:

  EU   Financial Sanctions Files, consolidated list (XML). The token in the
       URL is the public one the Commission publishes for anonymous access.
  UN   Security Council consolidated list (XML).
  OFAC US Treasury SDN list (sdn.csv) plus its aliases (alt.csv).

Each run downloads all three, builds a fresh database next to the old one and
swaps it in atomically, so the server never reads a half-built file. A list
that fails to download or parses to suspiciously few rows aborts the run and
keeps yesterday's database: stale data beats a silently missing list.

Matching lives in server.py (search_sanctions); this file only stores names
in their normalised form. Stdlib only, same reasoning as server.py.
"""
import csv
import io
import os
import re
import sqlite3
import sys
import time
import unicodedata
import urllib.request
import xml.etree.ElementTree as ET

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE, "sanctions.db")
UA = "paianjenul-sanctions/1.0 (+https://www.paianjenul.ro)"

SOURCES = {
    "EU": "https://webgate.ec.europa.eu/fsd/fsf/public/files/xmlFullSanctionsList_1_1/content?token=dG9rZW4tMjAxNw",
    "UN": "https://scsanctions.un.org/resources/xml/en/consolidated.xml",
    "OFAC": "https://www.treasury.gov/ofac/downloads/sdn.csv",
    "OFAC_ALT": "https://www.treasury.gov/ofac/downloads/alt.csv",
}
# Floors well under the 2026-10 sizes (EU 6241, UN 1011, OFAC ~18000); a
# list below its floor is treated as a broken download, not as news.
MIN_ENTRIES = {"EU": 3000, "UN": 500, "OFAC": 8000}

EU_NS = {"e": "http://eu.europa.ec/fpi/fsd/export"}


def norm(name):
    """Lower-case ASCII words: diacritics stripped, punctuation dropped."""
    s = unicodedata.normalize("NFKD", name or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    return " ".join(re.findall(r"[a-z0-9]+", s))


def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def parse_eu(raw):
    root = ET.fromstring(raw)
    out = []
    for e in root.findall("e:sanctionEntity", EU_NS):
        st = e.find("e:subjectType", EU_NS)
        kind = "person" if st is not None and st.get("code") == "person" else "entity"
        reg = e.find("e:regulation", EU_NS)
        programme = reg.get("programme") if reg is not None else ""
        names = [a.get("wholeName", "").strip() for a in e.findall("e:nameAlias", EU_NS)]
        names = [n for n in dict.fromkeys(names) if n]
        if names:
            out.append({"ref": e.get("euReferenceNumber") or e.get("logicalId"),
                        "kind": kind, "program": programme, "names": names})
    return out


def parse_un(raw):
    root = ET.fromstring(raw)
    out = []
    for tag, kind in (("INDIVIDUALS/INDIVIDUAL", "person"), ("ENTITIES/ENTITY", "entity")):
        for e in root.findall(tag):
            parts = [(e.findtext(t) or "").strip() for t in
                     ("FIRST_NAME", "SECOND_NAME", "THIRD_NAME", "FOURTH_NAME")]
            names = [" ".join(p for p in parts if p)]
            for a in e.findall("INDIVIDUAL_ALIAS") + e.findall("ENTITY_ALIAS"):
                n = (a.findtext("ALIAS_NAME") or "").strip()
                if n:
                    names.append(n)
            names = [n for n in dict.fromkeys(names) if n]
            if names:
                out.append({"ref": (e.findtext("REFERENCE_NUMBER") or "").strip(),
                            "kind": kind, "program": (e.findtext("UN_LIST_TYPE") or "").strip(),
                            "names": names})
    return out


def parse_ofac(sdn_raw, alt_raw):
    # sdn.csv: ent_num, name, type ("individual" or -0-), program, ...
    # OFAC writes names "LAST, First" for individuals; both orders are stored
    # so a "First Last" query matches too.
    aliases = {}
    for row in csv.reader(io.StringIO(alt_raw.decode("latin-1"))):
        if len(row) >= 4 and row[0].strip().isdigit():
            aliases.setdefault(row[0].strip(), []).append(row[3].strip())
    out = []
    for row in csv.reader(io.StringIO(sdn_raw.decode("latin-1"))):
        if len(row) < 4 or not row[0].strip().isdigit():
            continue
        ent, name, typ, program = (c.strip() for c in row[:4])
        kind = "person" if typ.lower() == "individual" else "entity"
        names = [name] + aliases.get(ent, [])
        if kind == "person":
            for n in list(names):
                if "," in n:
                    last, first = n.split(",", 1)
                    names.append(f"{first.strip()} {last.strip()}")
        names = [n for n in dict.fromkeys(names) if n and n != "-0-"]
        if names:
            out.append({"ref": f"SDN-{ent}", "kind": kind, "program": program, "names": names})
    return out


def build(lists):
    tmp = DB_PATH + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    con = sqlite3.connect(tmp)
    con.executescript("""
        CREATE TABLE entries (id INTEGER PRIMARY KEY, list TEXT, ref TEXT,
                              kind TEXT, program TEXT, name TEXT);
        CREATE TABLE names (entry_id INTEGER, name TEXT, norm TEXT);
        CREATE VIRTUAL TABLE fts_names USING fts5(norm, content='names', content_rowid='rowid');
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    """)
    for list_name, entries in lists.items():
        for e in entries:
            cur = con.execute("INSERT INTO entries (list, ref, kind, program, name) VALUES (?,?,?,?,?)",
                              (list_name, e["ref"], e["kind"], e["program"], e["names"][0]))
            for n in e["names"]:
                nn = norm(n)
                if nn:
                    con.execute("INSERT INTO names (entry_id, name, norm) VALUES (?,?,?)",
                                (cur.lastrowid, n, nn))
    con.execute("INSERT INTO fts_names (rowid, norm) SELECT rowid, norm FROM names")
    con.execute("INSERT INTO meta VALUES ('built_at', ?)", (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),))
    for list_name, entries in lists.items():
        con.execute("INSERT INTO meta VALUES (?, ?)", (f"count_{list_name}", str(len(entries))))
    con.commit()
    con.close()
    os.replace(tmp, DB_PATH)


def main():
    raw = {k: fetch(u) for k, u in SOURCES.items()}
    lists = {
        "EU": parse_eu(raw["EU"]),
        "UN": parse_un(raw["UN"]),
        "OFAC": parse_ofac(raw["OFAC"], raw["OFAC_ALT"]),
    }
    for k, floor in MIN_ENTRIES.items():
        if len(lists[k]) < floor:
            print(f"ABORT: {k} parsed {len(lists[k])} entries, floor {floor}; keeping the old database", file=sys.stderr)
            sys.exit(1)
    build(lists)
    print(time.strftime("%Y-%m-%d %H:%M"), "sanctions.db:", ", ".join(f"{k} {len(v)}" for k, v in lists.items()))


if __name__ == "__main__":
    main()
