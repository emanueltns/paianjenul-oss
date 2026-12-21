#!/usr/bin/env python3
"""GDPR suppression list (task 922): firms (by CUI) and people (by personKey)
the site no longer shows, after an erasure request or an objection (GDPR
Art. 17 and 21). "pending" restricts exactly like "hidden" (Art. 18(1)(d)):
a request under review is already off the site.

    pj-suppress add (--cui N | --person KEY) [--state pending|hidden] --reason TEXT
                    [--request ID] [--by NAME] [--json]
    pj-suppress remove (--cui N | --person KEY) [--json]
    pj-suppress list [--json]
    pj-suppress drop --db PATH [--json]

The exit code is the verdict: 0 ok, 1 not found or invalid, 2 usage, 3 the
store changed but the website did not confirm it rebuilt the cached pages.
add on an entry that exists updates it, so pending becomes hidden in place.

The store is a JSON list at PAIANJENUL_SUPPRESS_FILE. The server re-reads it
when it changes, so an entry applies on the next request. Unlike flags.py it
fails closed: a file that exists but does not parse raises, so the server
refuses to start, and a running server answers 500 instead of unfiltered
data until the file is fixed. A missing file is an empty list.

After a change the CLI asks the website to rebuild the cached /firma pages
that show the entry (PAIANJENUL_REVALIDATE_URL and REVALIDATE_SECRET, from
the environment or the .env next to this file): a firm's own page, or every
firm a person administers, which needs onrc.db and PERSON_KEY_SECRET.
Without the hook a page stays cached until its weekly rebuild. Pages that
list a hidden firm among their similar firms are not rebuilt: they are every
firm of its county with its main CAEN code.

A firm decided "hidden" is also erased from the data: refresh.py runs drop on
each new index before it goes live, and archive.py leaves it out of the month
it writes and, with --erase, out of the months already archived.
"""
import argparse
import contextlib
import fcntl
import json
import os
import re
import sqlite3
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.request

BASE = os.path.dirname(os.path.realpath(__file__))
STORE = os.environ.get("PAIANJENUL_SUPPRESS_FILE", "/root/.freeapp/paianjenul-suppress.json")
STATES = ("pending", "hidden")
PERSON_KEY_RE = re.compile(r"[0-9a-f]{16}")


class StoreError(Exception):
    """The store exists but cannot be trusted, so nothing may be served."""


_seen = {"stamp": None, "entries": [], "firms": frozenset(), "people": frozenset()}
_lock = threading.Lock()
_write_lock = threading.Lock()


@contextlib.contextmanager
def _store_lock():
    """Serialize read-modify-write across both threads in server.py and CLI runs."""
    os.makedirs(os.path.dirname(STORE), exist_ok=True)
    lock_path = f"{STORE}.lock"
    with _write_lock:
        with open(lock_path, "a+") as lf:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
            try:
                yield
            finally:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def _valid(e):
    if not isinstance(e, dict) or e.get("state") not in STATES:
        return False
    if e.get("kind") == "firm":
        cui = e.get("cui")
        return isinstance(cui, int) and not isinstance(cui, bool) and cui > 0
    if e.get("kind") == "person":
        key = e.get("person_key")
        return isinstance(key, str) and PERSON_KEY_RE.fullmatch(key) is not None
    return False


def _load():
    # Every write is a rename onto STORE, so the inode changes even when two
    # writes land in the same clock tick and share an mtime.
    try:
        st = os.stat(STORE)
    except FileNotFoundError:
        _seen.update(stamp=None, entries=[], firms=frozenset(), people=frozenset())
        return _seen
    except OSError as e:
        raise StoreError(f"{STORE}: {e.strerror}") from e
    stamp = (st.st_ino, st.st_mtime_ns, st.st_size)
    if stamp != _seen["stamp"]:
        try:
            with open(STORE, encoding="utf-8") as f:
                raw = json.load(f)
        except (OSError, ValueError) as e:
            raise StoreError(f"{STORE} does not parse: {type(e).__name__}") from e
        if not isinstance(raw, list):
            raise StoreError(f"{STORE} is not a list")
        for i, e in enumerate(raw):
            if not _valid(e):
                raise StoreError(f"{STORE}: entry {i} is not a valid firm or person entry")
        _seen.update(stamp=stamp, entries=raw,
                     firms=frozenset(e["cui"] for e in raw if e["kind"] == "firm"),
                     people=frozenset(e["person_key"] for e in raw if e["kind"] == "person"))
    return _seen


def check():
    """Read the store now. The server calls this before it listens."""
    entries()


def entries():
    with _lock:
        return [dict(e) for e in _load()["entries"]]


def hidden_firms():
    with _lock:
        return _load()["firms"]


def hidden_people():
    with _lock:
        return _load()["people"]


def is_firm_hidden(cui):
    try:
        return int(cui) in hidden_firms()
    except (TypeError, ValueError):
        return False


def is_person_hidden(person_key):
    return bool(person_key) and person_key in hidden_people()


def erased_firms():
    """A pending entry only hides, so a request that is refused needs no rebuild."""
    return frozenset(e["cui"] for e in entries() if e["kind"] == "firm" and e["state"] == "hidden")


def erased_regs(con, cuis):
    """The erased firms' registration numbers, from the index and from their
    entries (a rebuilt index no longer holds them), except one another firm
    shares: its people and state stay with that firm."""
    if not cuis:
        return frozenset()
    marks = ",".join("?" * len(cuis))
    regs = {reg for (reg,) in con.execute(f"SELECT DISTINCT reg FROM firms WHERE cui IN ({marks})", cuis)}
    regs |= {reg for e in entries() if e["kind"] == "firm" and e["cui"] in cuis for reg in e.get("regs") or ()}
    return frozenset(reg for reg in regs if not con.execute(
        f"SELECT 1 FROM firms WHERE reg = ? AND (cui IS NULL OR cui NOT IN ({marks})) LIMIT 1",
        [reg, *cuis]).fetchone())


def drop(db):
    con = sqlite3.connect(db)
    try:
        cuis = sorted(erased_firms())
        regs = erased_regs(con, cuis)
        counts = {"firms": 0, "reps": 0, "stare": 0}
        if cuis:
            counts["firms"] = con.execute(
                f"DELETE FROM firms WHERE cui IN ({','.join('?' * len(cuis))})", cuis).rowcount
        for table in ("reps", "stare"):
            counts[table] = sum(con.execute(f"DELETE FROM {table} WHERE reg = ?", (reg,)).rowcount
                                for reg in regs)
        con.commit()
        # Both FTS tables are external-content: they keep the deleted names until rebuilt.
        if counts["firms"]:
            con.execute("INSERT INTO fts_firms(fts_firms) VALUES ('rebuild')")
        if counts["reps"]:
            con.execute("INSERT INTO fts_reps(fts_reps) VALUES ('rebuild')")
        con.commit()
        return counts
    finally:
        con.close()


def _write(rows):
    os.makedirs(os.path.dirname(STORE), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(STORE), prefix=".paianjenul-suppress.")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(rows, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp, STORE)
    except BaseException:
        os.unlink(tmp)
        raise


def _match(e, kind, value):
    return e["kind"] == kind and e["cui" if kind == "firm" else "person_key"] == value


def firm_regs(cui):
    """Kept on the firm's entry, so the archive can still find its rows once a
    rebuilt index has dropped the firm."""
    import server
    if not os.path.exists(server.DB_PATH):
        return []
    con = sqlite3.connect(f"file:{server.DB_PATH}?mode=ro", uri=True)
    try:
        return sorted({reg for (reg,) in con.execute("SELECT reg FROM firms WHERE cui = ?", (cui,)) if reg})
    finally:
        con.close()


def add(kind, value, state, reason, request_id=None, by=None):
    """Add or update one entry; returns ("added" | "updated", entry)."""
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    regs = firm_regs(value) if kind == "firm" else []
    with _store_lock():
        rows = entries()
        for e in rows:
            if _match(e, kind, value):
                # Never downgrade a confirmed permanent erasure back to pending.
                next_state = "hidden" if e.get("state") == "hidden" and state == "pending" else state
                e.update(state=next_state, reason=reason, by=by, updated=now)
                if request_id:
                    e["request_id"] = request_id
                if regs:
                    e["regs"] = regs
                _write(rows)
                return "updated", e
        e = {"kind": kind, "cui": value if kind == "firm" else None,
             "person_key": value if kind == "person" else None, "state": state,
             "reason": reason, "request_id": request_id, "created": now, "by": by}
        if regs:
            e["regs"] = regs
        _write(rows + [e])
        return "added", e


def remove(kind, value):
    """The removed entry, or None when it was not listed."""
    with _store_lock():
        rows = entries()
        gone = [e for e in rows if _match(e, kind, value)]
        if gone:
            _write([e for e in rows if not _match(e, kind, value)])
        return gone[0] if gone else None


def _setting(name):
    if os.environ.get(name):
        return os.environ[name]
    try:
        with open(os.path.join(BASE, ".env"), encoding="utf-8") as f:
            for line in f:
                key, sep, value = line.strip().partition("=")
                if sep and key.strip() == name:
                    return value.strip().strip("'\"")
    except OSError:
        pass
    return ""


def slugify(name):
    """The website's slugify (lib/server/publicCompany.js), character for
    character: a page is cached under /firma/<cui>-<slug>, and a slug one
    character off rebuilds a path nobody visits."""
    s = re.sub(r"[\u0300-\u036f]", "", unicodedata.normalize("NFKD", name or "")).upper()
    return re.sub(r"[^A-Z0-9]+", "-", s).strip("-")[:80].rstrip("-")


def firm_path(cui, name):
    slug = slugify(name)
    return f"/firma/{cui}-{slug}" if slug else f"/firma/{cui}"


def page_paths(kind, value):
    """The /firma paths of the cached pages that show this firm or person."""
    # The server's own rules, not a copy: a personKey computed any other way
    # matches nobody, and the page name is the registration pick_firm picks.
    import server
    if kind == "person" and not server.PERSON_KEY_SECRET:
        server.PERSON_KEY_SECRET = _setting("PERSON_KEY_SECRET").encode()
        if not server.PERSON_KEY_SECRET:
            raise RuntimeError("PERSON_KEY_SECRET is not set, so no administrator can be matched")
    if not os.path.exists(server.DB_PATH):
        raise RuntimeError(f"{server.DB_PATH} is missing, so no page can be named")
    con = sqlite3.connect(f"file:{server.DB_PATH}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        if kind == "firm":
            cuis = {value}
        else:
            regs = {r[0] for r in con.execute(
                "SELECT reg, person, birth_date, birth_locality, birth_county FROM reps")
                if server.person_identity(*r[1:])[0] == value}
            cuis = {c for reg in regs
                    for (c,) in con.execute("SELECT cui FROM firms WHERE reg = ?", (reg,))}
        paths = []
        for cui in sorted(c for c in cuis if c and c <= server.MAX_PUBLIC_CUI):
            r = server.pick_firm(con.execute(server.FIRM_SELECT + " WHERE f.cui = ?",
                                             (cui,)).fetchall())
            if r is not None:
                paths.append(firm_path(cui, r["name"]))
        return paths
    finally:
        con.close()


def revalidate(paths):
    """(True, None) when the website rebuilt every path, (False, why) when a
    call failed or the website skipped a path."""
    url, secret = _setting("PAIANJENUL_REVALIDATE_URL"), _setting("REVALIDATE_SECRET")
    # 500 paths per call is the website's limit.
    for i in range(0, len(paths), 500):
        req = urllib.request.Request(url, method="POST",
                                     data=json.dumps({"paths": paths[i:i + 500]}).encode(),
                                     headers={"Content-Type": "application/json",
                                              "x-revalidate-secret": secret})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                skipped = json.load(r).get("skipped")
        except Exception as e:
            return False, f"{type(e).__name__}: {e}"
        if skipped:
            return False, f"the website skipped {skipped}"
    return True, None


def parse_cui(text):
    s = re.sub(r"\s+", "", text or "")
    s = s[2:] if s[:2].upper() == "RO" else s
    return int(s) if s.isdigit() and int(s) > 0 else None


class _Usage(Exception):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message):
        raise _Usage(f"{self.prog}: {message}")


def _parser():
    p = _Parser(prog="pj-suppress", description="GDPR suppression list for paianjenul.ro")
    verbs = p.add_subparsers(dest="verb", required=True)
    for name in ("add", "remove"):
        v = verbs.add_parser(name)
        who = v.add_mutually_exclusive_group(required=True)
        who.add_argument("--cui", help="the firm's CUI (RO prefix allowed)")
        who.add_argument("--person", help="the person's personKey, 16 hex characters")
        if name == "add":
            v.add_argument("--state", choices=STATES, default="hidden")
            v.add_argument("--reason", required=True)
            v.add_argument("--request", help="the GDPR request id")
            v.add_argument("--by", default=os.environ.get("USER") or "unknown")
    verbs.add_parser("list")
    verbs.add_parser("drop").add_argument("--db", required=True, help="a built onrc.db")
    return p


def _target(args):
    if args.cui is not None:
        cui = parse_cui(args.cui)
        if cui is None:
            raise ValueError(f"not a CUI: {args.cui}")
        return "firm", cui
    key = (args.person or "").strip().lower()
    if not PERSON_KEY_RE.fullmatch(key):
        raise ValueError(f"not a personKey (16 hex characters): {args.person}")
    return "person", key


def _describe(e):
    who = f"firm {e['cui']}" if e["kind"] == "firm" else f"person {e['person_key']}"
    request = f" [request {e['request_id']}]" if e.get("request_id") else ""
    return f"{who} {e['state']} since {e['created']} by {e['by']}: {e['reason']}{request}"


def main(argv):
    as_json = "--json" in argv
    argv = [a for a in argv if a != "--json"]

    def done(code, out, text):
        if as_json:
            print(json.dumps(out, ensure_ascii=False))
        elif text:
            print(text, file=sys.stdout if code == 0 else sys.stderr)
        return code

    try:
        args = _parser().parse_args(argv)
    except _Usage as e:
        return done(2, {"ok": False, "error": str(e)}, f"{e}\n\n{__doc__.strip()}")
    except SystemExit as e:   # --help
        return e.code or 0
    try:
        if args.verb == "list":
            rows = entries()
            return done(0, {"ok": True, "store": STORE, "entries": rows},
                        "\n".join(_describe(e) for e in rows) or "the suppression list is empty")
        if args.verb == "drop":
            counts = drop(args.db)
            return done(0, {"ok": True, **counts},
                        f"dropped {counts['firms']} firms, {counts['reps']} representatives and "
                        f"{counts['stare']} states hidden on request")
        kind, value = _target(args)
        if args.verb == "add":
            if not args.reason.strip():
                raise ValueError("--reason is empty")
            action, entry = add(kind, value, args.state, args.reason.strip(), args.request, args.by)
        else:
            entry = remove(kind, value)
            if entry is None:
                return done(1, {"ok": False, "error": "not listed", "kind": kind, "value": value},
                            f"{kind} {value} is not on the suppression list")
            action = "removed"
    except (ValueError, StoreError, sqlite3.Error) as e:
        return done(1, {"ok": False, "error": str(e)}, str(e))
    out = {"ok": True, "action": action, "entry": entry, "revalidated": None, "paths": []}
    text = f"{action}: {_describe(entry)}"
    if kind == "firm" and action != "removed":
        text += ("\nnote: pages that list this firm among similar firms keep it until "
                 "their weekly rebuild")
    if not (_setting("PAIANJENUL_REVALIDATE_URL") and _setting("REVALIDATE_SECRET")):
        return done(0, out, text + "\nnote: no revalidation hook configured, so cached "
                    "/firma pages keep the old answer until their weekly rebuild")
    try:
        paths = page_paths(kind, value)
        if kind == "person" and not paths:
            raise RuntimeError("no administrator in onrc.db has this personKey; check "
                               "PERSON_KEY_SECRET is the server's")
    except (RuntimeError, sqlite3.Error) as e:
        ok, why = False, str(e)
    else:
        out["paths"] = paths
        if not paths:
            return done(0, out, text + f"\nno /firma page to rebuild: CUI {value} is not "
                        "a public firm in onrc.db")
        ok, why = revalidate(paths)
    out["revalidated"] = ok
    if not ok:
        out.update(ok=False, error=f"the website did not rebuild the cached pages: {why}")
        if not as_json:
            print(text)
        retry = ("run the same add again to retry" if action != "removed" else
                 "the pages come back at their weekly rebuild")
        return done(3, out, f"warning: {out['error']}. The store change is kept; {retry}.")
    return done(0, out, text + f"\nthe website rebuilt {len(paths)} /firma page(s): "
                + ", ".join(paths))


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
