#!/usr/bin/env python3
"""Feature flags: every new feature ships switched on behind a flag the
owner can turn off without a deploy (owner rule, 2026-10-25).

    flags.py list [--json]   every flag, its value and what it does
    flags.py on <name>       switch a feature on
    flags.py off <name>      switch it off
    flags.py reset <name>    back to the shipped default

Flags are declared below, so a typo cannot switch anything and a rolled-back
server ignores a name its code no longer knows. The state file holds only
the owner's overrides; a missing or unreadable file, or a non-boolean entry,
reads as the shipped default. The server re-reads the file when its mtime
changes, so a switch takes effect on the next request. on/off/reset end by
asking the running server what it now reads, because with defaults on, a
write that did not land would silently leave the feature on.
"""
import json
import os
import sys
import tempfile
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
STATE = os.environ.get("PAIANJENUL_FLAGS_FILE", "/root/.freeapp/paianjenul-flags.json")

# name -> (default, since, what it switches, in the words the owner uses)
FLAGS = {
    "small-firms": (True, "2026-10-25",
                    "Small firms' yearly statements from the bulk file: Pro explore and advanced "
                    "search cover about 918 thousand firms a year instead of 74 thousand"),
    "anaf-status": (True, "2026-10-25",
                    "ANAF fiscal status on the card and in the VAT check: inactive, VAT payer, "
                    "VAT on collection, split VAT, e-Factura"),
    "court-cases": (True, "2026-10-25",
                    "Court cases on the card and by voice, from the courts portal"),
    "public-contracts": (True, "2026-10-25",
                         "Public contracts a firm won in SEAP, on the card and by voice"),
    "family-members": (True, "2026-10-25",
                       "Members of family enterprises on the card, in person search and in deep scan"),
    "eu-branches": (True, "2026-10-25",
                    "A firm's branches in other EU countries, on the card and by voice"),
    "ngos": (True, "2026-10-25",
             "NGOs (associations, foundations, federations, unions) in a list of their own on "
             "the site and by voice, with the yearly figures they filed"),
    "deep-scan-unlimited": (True, "2026-10-26",
                            "Pro deep scan keeps expanding past two levels, pausing every 250 new firms"),
    "xlsx-export": (True, "2026-10-26",
                    "Pro explore export as a real Excel file with the whole filtered result"),
    "bulk-sanctions": (True, "2026-10-26",
                       "Pro sanctions check on a whole list of CUIs at once, on the site and by voice"),
    "company-history": (True, "2026-10-26",
                        "Pro month by month history of a firm: what changed in name, address, "
                        "activity, administrators and state"),
    "pdf-report": (True, "2026-10-26",
                   "Pro PDF verification report of a firm, with the source of every section"),
    "office-satellite": (True, "2026-10-26",
                         "Pro satellite view pinned on the registered office address, not the town centre"),
    "names-pro": (True, "2026-11-03",
                  "Administrators' full names are Pro: without Pro, initials and a lock on the site, "
                  "the firm pages and by voice, and no search by a person's name. Off gives everyone "
                  "the full names again; people who asked to be hidden keep their initials either way"),
    "risk-v2": (True, "2026-11-03",
                "Risk analysis from the register state, ANAF inactivity, insolvency cases and a "
                "comparison with firms in the same activity code. Off brings back the analysis from "
                "the yearly figures alone"),
    "rolsync-box": (True, "2026-11-09",
                    "ROLSync promo box on the public firm pages, in the place of the similar firms "
                    "list. Off brings the similar firms list back"),
    "throwaway-email-block": (True, "2026-12-04",
                              "Sign-in refuses throwaway email addresses, about 10 thousand known "
                              "temporary mailbox domains, and signs out free accounts already on "
                              "one. Accounts that ever paid are never touched. Off lets them in again"),
}

_seen = {"mtime": None, "overrides": {}}


def _overrides():
    # Every write is a rename onto STATE, so the inode changes even when two
    # writes land in the same clock tick and share an mtime.
    try:
        st = os.stat(STATE)
        mtime = (st.st_ino, st.st_mtime_ns, st.st_size)
    except OSError:
        _seen.update(mtime=None, overrides={})
        return {}
    if mtime != _seen["mtime"]:
        try:
            with open(STATE, encoding="utf-8") as f:
                raw = json.load(f)
        except (OSError, ValueError):
            raw = {}
        _seen.update(mtime=mtime, overrides=raw if isinstance(raw, dict) else {})
    return _seen["overrides"]


def is_on(name):
    value = _overrides().get(name)
    return value if isinstance(value, bool) else FLAGS[name][0]


def values():
    return {name: is_on(name) for name in FLAGS}


def all_flags():
    over = _overrides()
    return [{"name": name, "value": is_on(name), "default": default,
             "overridden": isinstance(over.get(name), bool), "since": since,
             "description": description}
            for name, (default, since, description) in FLAGS.items()]


def _write(over):
    os.makedirs(os.path.dirname(STATE), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(STATE), prefix=".paianjenul-flags.")
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(over, f, indent=2, sort_keys=True)
        f.write("\n")
    os.replace(tmp, STATE)


def set_flag(name, value):
    if name not in FLAGS:
        raise KeyError(name)
    over = {k: v for k, v in _overrides().items() if k in FLAGS and isinstance(v, bool)}
    if value is None:
        over.pop(name, None)
    else:
        over[name] = value
    _write(over)


def server_values():
    """What the running server reads now; None when it does not answer."""
    key = ""
    try:
        with open(os.path.join(BASE, ".env"), encoding="utf-8") as f:
            for line in f:
                if line.startswith("PAIANJENUL_API_KEY="):
                    key = line.split("=", 1)[1].strip()
    except OSError:
        pass
    port = os.environ.get("PAIANJENUL_API_PORT", "8117")
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/flags", headers={"X-Api-Key": key})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return json.load(r).get("data")
    except Exception:
        return None


def main(argv):
    as_json = "--json" in argv
    args = [a for a in argv if a != "--json"]
    cmd = args[0] if args else "list"
    if cmd in ("-h", "--help", "help"):
        print(__doc__.strip())
        return 0
    if cmd == "list":
        rows = all_flags()
        if as_json:
            print(json.dumps({"product": "paianjenul", "flags": rows}, ensure_ascii=False))
            return 0
        width = max(len(r["name"]) for r in rows)
        for r in rows:
            mark = "*" if r["overridden"] else " "
            print(f"{mark} {r['name']:<{width}}  {'on ' if r['value'] else 'off'}  {r['description']}")
        print("* = changed from the shipped default")
        return 0
    if cmd in ("on", "off", "reset") and len(args) == 2:
        name = args[1]
        if name not in FLAGS:
            msg = f"unknown flag {name}; known: {', '.join(FLAGS)}"
            print(json.dumps({"ok": False, "error": msg}) if as_json else msg, file=sys.stderr)
            return 2
        set_flag(name, None if cmd == "reset" else cmd == "on")
        want = is_on(name)
        live = server_values()
        confirmed = live is not None and live.get(name) == want
        out = {"ok": live is None or confirmed, "name": name, "value": want,
               "serverConfirms": confirmed, "serverReachable": live is not None}
        if as_json:
            print(json.dumps(out))
        elif live is None:
            print(f"{name} {'on' if want else 'off'} (the data server did not answer, so it reads the file when it starts)")
        else:
            print(f"{name} {'on' if want else 'off'}" + ("" if confirmed else f", BUT the server still reads {'on' if live.get(name) else 'off'}"))
        return 0 if out["ok"] else 1
    print(__doc__.strip(), file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
