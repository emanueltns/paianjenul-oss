#!/usr/bin/env python3
"""Month-by-month history of one firm (Pro): what changed in its
administrators and state, and in its name, address, CAEN and legal form
between months that both kept those (archive.py, from 2026-10 on).

The months are the archive archive.py writes before each refresh, plus the
live index as the newest month, labelled the way archive.py will label it.
An archived file is one xz stream sorted by reg and cannot be seeked, so a
firm's rows are found by streaming it and stopping at the first reg past
the firm's: about a second per month on the VPS, nothing kept on disk, a few
MB of memory. The files never change, so a firm read once is remembered, and
one small pool runs every scan, so a burst of card opens cannot take every
core or stack up full reads.

Only what both sides of a pair kept is compared, and each month says which
fields that was, so a month without firme is never presented as unchanged.

GDPR (task 922): a person is their personKey, so one on the suppression list
is shown without a name in every month, as on the card. A month written
before personKey (archive_rekey.py adds it) has no person data, since nobody
in it could be checked. A firm past its blocking period (blocking.py, D8)
shows no people in any month. A suppression list that cannot be read raises,
so nothing is served unfiltered. Status is compared only between months
whose labels the same decoder built (archive.label_decoder).
"""
import datetime
import functools
import json
import lzma
import os
import re
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor

import archive
import blocking
import identity
import suppress

BASE = os.path.dirname(os.path.abspath(__file__))
LIVE_DB = os.path.join(BASE, "onrc.db")
ARCHIVE_DIR = archive.ARCHIVE_DIR
MONTHS = 12
CHUNK = 1 << 20
TABLES = ("reps", "stare", "firme")
FIRM_FIELDS = ("name", "address", "caen", "legalForm")

_pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="history")


def archived():
    """Finished months, oldest first. archive.py writes the manifest last, so
    a month still being written during a refresh is not listed. A month's
    reps are read only once they carry personKey."""
    try:
        names = sorted(os.listdir(ARCHIVE_DIR))
    except OSError:
        return []
    out = []
    for name in names:
        path = os.path.join(ARCHIVE_DIR, name, "manifest.json")
        if not re.fullmatch(r"\d{4}-\d{2}", name) or not os.path.exists(path):
            continue
        try:
            with open(path, encoding="utf-8") as f:
                manifest = json.load(f)
        except (OSError, ValueError):
            continue
        keyed = "personKey" in manifest.get("columns", {}).get("reps", [])
        out.append({"month": name, "dir": os.path.dirname(path),
                    "asOf": (manifest.get("source_db_mtime") or "")[:10] or None,
                    "stamp": f"{manifest.get('generated_at')}|{(manifest.get('rekeyed') or {}).get('at')}"
                             f"|{(manifest.get('erased') or [{}])[-1].get('at')}",
                    "decoder": manifest.get("labelDecoder", 1),
                    "tables": [t for t in TABLES if t in manifest.get("tables", {})
                               and (t != "reps" or keyed)]})
    return out


def scan(path, reg, chunk=CHUNK):
    """Fields after reg of every line for reg, in file order."""
    key = reg.encode("utf-8") + b"\t"
    rows, rest = [], b""
    with lzma.open(path, "rb") as f:
        while True:
            block = f.read(chunk)
            data = rest + block
            end = data.rfind(b"\n") + 1 if block else len(data)
            lines, rest = data[:end], data[end:]
            if not lines:
                if not block:
                    return rows
                continue
            if lines.startswith(key):
                i = 0
            else:
                i = lines.find(b"\n" + key)
                i = i + 1 if i >= 0 else -1
            if i >= 0:
                while i < len(lines) and lines.startswith(key, i):
                    j = lines.find(b"\n", i)
                    j = len(lines) if j < 0 else j
                    rows.append(lines[i + len(key):j].decode("utf-8").split("\t"))
                    i = j + 1
                if i < len(lines):
                    return rows
            elif rows or _past(lines, key[:-1]):
                return rows
            if not block:
                return rows


def _past(lines, reg):
    """Whether the last complete line sorts after reg, so it cannot follow."""
    last = lines.rstrip(b"\n").rsplit(b"\n", 1)[-1]
    return bool(last) and last.split(b"\t", 1)[0] > reg


@functools.lru_cache(maxsize=4096)
def _rows(path, stamp, reg):
    return tuple(tuple(r) for r in scan(path, reg))


def key_secret():
    """Keys made without the secret match nobody on the suppression list."""
    secret = identity.secret()
    if not secret:
        raise RuntimeError("PERSON_KEY_SECRET is not set, so no person can be checked")
    return secret


def live_rows(con, reg):
    """The live month in the archive's shape, through archive.clean, so a
    NULL role here and '' in a file are the same value."""
    clean, secret = archive.clean, key_secret()
    reps = tuple((clean(p), clean(r), identity.person_identity(p, bd, bl, bc, secret)[0])
                 for p, r, bd, bl, bc in con.execute(
                     "SELECT person, role, birth_date, birth_locality, birth_county "
                     "FROM reps WHERE reg = ?", (reg,)))
    stare = tuple((clean(r[0]),) for r in
                  con.execute("SELECT label FROM stare WHERE reg = ?", (reg,)))
    has_fin = any(r[1] == "findb" for r in con.execute("PRAGMA database_list"))
    query = archive.firme_query(archive.FIRME_CAEN if has_fin else "NULL", " AND f.reg = ?")
    firme = tuple(tuple(clean(v) for v in tuple(r)[1:]) for r in con.execute(query, (reg,)))
    return {"reps": reps, "stare": stare, "firme": firme}


def links_blocked(con, firm, seen, today=None):
    """D8, as blocking.apply decides it, date arithmetic included: a
    struck-off firm's people are hidden once its period has run from the day
    it was first seen struck off (a sole trader 1 year, any other firm 10). A
    missing store is an empty one, as in blocking.py; an unreadable one
    raises."""
    if firm["status"] != "Radiată":
        return False
    sole = (firm["form"] or "").strip() in blocking.SOLE_TRADER_FORMS
    since = None
    if os.path.exists(blocking.STORE):
        store = sqlite3.connect(f"file:{blocking.STORE}?mode=ro", uri=True)
        try:
            row = store.execute("SELECT since FROM radiere WHERE reg = ?", (firm["reg"],)).fetchone()
        finally:
            store.close()
        since = row[0] if row else None
    years = blocking.SOLE_TRADER_YEARS if sole else blocking.LINK_YEARS
    return bool(con.execute("SELECT date(min(coalesce(?, ?), ?), ?) <= ?",
                            (since, seen, seen, f"+{years} years",
                             today or datetime.date.today().isoformat())).fetchone()[0])


def _people(reps):
    """personKey and role to (person, role). A person keeps one key however
    ONRC orders the name words, and namesakes on one board keep two."""
    out = {}
    for row in reps:
        person, role, key = (tuple(row) + ("", "", ""))[:3]
        if person.strip() and key:
            out.setdefault((key, role.lower()), (person, (role or "administrator").capitalize()))
    return out


def _who(key, person):
    if suppress.is_person_hidden(key):
        return {"name": None, "initials": identity.initials(person), "hidden": True}
    return {"name": person, "personKey": key}


def _admin_changes(old, new):
    was, now = _people(old), _people(new)
    gone = sorted(was.keys() - now.keys())
    came = sorted(now.keys() - was.keys())
    out = []
    for key in list(gone):
        same = next((k for k in came if k[0] == key[0]), None)
        if same:
            gone.remove(key)
            came.remove(same)
            out.append({"field": "administrators", "change": "role", **_who(same[0], now[same][0]),
                        "from": was[key][1], "to": now[same][1]})
    out[:0] = ([{"field": "administrators", "change": "added", **_who(k[0], now[k][0]), "role": now[k][1]}
                for k in came]
               + [{"field": "administrators", "change": "removed", **_who(k[0], was[k][0]), "role": was[k][1]}
                  for k in gone])
    return out


def _firm(rows, cui):
    """The firm's details that month; None when the month did not keep them,
    or left the firm out of firme as deregistered."""
    if not rows:
        return None
    row = next((r for r in rows if r[0] == str(cui)), rows[0])
    _, name, form, county, locality, street, caen = (tuple(row) + ("",) * 7)[:7]
    return {"name": name or None, "legalForm": form or None, "caen": caen or None,
            "address": ", ".join(x for x in (street, locality, county) if x) or None}


def _snapshot(rows, cui, decoder, people):
    """reps is None when the month has no person data that may be shown, or
    archive_rekey.py marked its board incomplete (a row with no personKey)."""
    stare = rows.get("stare") or ()
    firm = _firm(rows.get("firme"), cui)
    reps = rows.get("reps") if people and "reps" in rows else None
    if reps is not None and any(not (tuple(r) + ("", "", ""))[2] for r in reps):
        reps = None
    return {"reps": reps, "status": stare[0][0] if stare else None, "decoder": decoder,
            "firm": firm, "present": bool(stare or rows.get("reps") or firm)}


def _diff(old, new):
    compared, changes = [], []
    if old["reps"] is not None and new["reps"] is not None:
        compared.append("administrators")
        changes += _admin_changes(old["reps"], new["reps"])
    if old["decoder"] == new["decoder"]:
        compared.append("status")
        if old["status"] != new["status"]:
            changes.append({"field": "status", "from": old["status"], "to": new["status"]})
    if old["firm"] and new["firm"]:
        compared += FIRM_FIELDS
        changes += [{"field": f, "from": old["firm"][f], "to": new["firm"][f]}
                    for f in FIRM_FIELDS if old["firm"][f] != new["firm"][f]]
    return {"compared": compared, "changes": changes}


def company(con, firm, today=None):
    """History of the firm the card shows: firm is its live firms row (reg,
    cui, name, form, status). Newest month first; a month before the firm
    appeared is not listed, and the oldest listed one is the baseline, with
    nothing to compare against."""
    reg, cui = firm["reg"], firm["cui"]
    mtime = os.path.getmtime(LIVE_DB)
    live = {"month": time.strftime("%Y-%m", time.gmtime(mtime)),
            "asOf": time.strftime("%Y-%m-%d", time.gmtime(mtime))}
    people = not links_blocked(con, firm, live["asOf"], today)
    # A refresh run twice in one month archives a month with the live label;
    # the live index is the newer read of that month.
    months = [m for m in archived() if m["month"] < live["month"]][-MONTHS:]
    jobs = [{t: _pool.submit(_rows, os.path.join(m["dir"], f"{t}.tsv.xz"), m["stamp"], reg)
             for t in m["tables"]} for m in months]
    snaps = [(m, _snapshot({t: job.result() for t, job in js.items()}, cui, m["decoder"], people))
             for m, js in zip(months, jobs)]
    snaps.append((live, _snapshot(live_rows(con, reg), cui, archive.label_decoder(con), people)))

    entries, prev = [], None
    for m, snap in snaps:
        entry = {"month": m["month"], "asOf": m["asOf"], "current": m is live}
        if prev is None or not prev["present"]:
            if not snap["present"]:
                prev = snap
                continue
            if prev is None:
                entry.update(baseline=True, compared=[], changes=[])
            else:
                entry.update(baseline=False, compared=["registry"],
                             changes=[{"field": "registry", "change": "appeared"}])
        elif not snap["present"]:
            entry.update(baseline=False, compared=["registry"],
                         changes=[{"field": "registry", "change": "gone"}])
        else:
            entry.update(baseline=False, **_diff(prev, snap))
        entries.append(entry)
        prev = snap
    return {"cui": cui, "name": firm["name"], "reg": reg, "months": entries[::-1]}
