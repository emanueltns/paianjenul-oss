#!/usr/bin/env python3
"""ANAF fiscal status per company: VAT payer, VAT on collection, split VAT,
fiscal inactivity and the RO e-Factura register, into anaf_status.db.

Source: ANAF's free PlatitorTvaRest v9 service (no key). Its documented
limit is 100 CUIs per call and one call per second, so every caller on the
box, the API server's on-demand lookups and the backfill alike, waits on one
pacing lock file. These fields filled the vatRegistered/inactive slots that
server.py had always sent as null.

Only firms filed under a real CUI are ever sent: about 122k sole traders sit
in the register under a personal ID number (CNP), and that never leaves this
box (see server.py, MAX_PUBLIC_CUI).

Usage:
  python3 anaf_status.py backfill [--days N]   # live firms first, then the
      rest that are not struck off; skips firms checked in the last N days
      (default 30), so a rerun resumes where the last one stopped
  python3 anaf_status.py check <cui> [<cui>...] # fetch now and print rows
Stdlib only, same reasoning as server.py.
"""
import fcntl
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("ANAF_STATUS_DB", os.path.join(BASE, "anaf_status.db"))
ONRC_PATH = os.path.join(BASE, "onrc.db")
URL = "https://webservicesp.anaf.ro/api/PlatitorTvaRest/v9/tva"
UA = "paianjenul-api/1.0 (+https://www.paianjenul.ro)"
PACE_FILE = "/tmp/paianjenul-anaf-pace"
PACE_SECONDS = 1.05
BATCH = 100
MAX_CUI = 9_999_999_999
TASK_ID = os.environ.get("PJ_TASK_ID", "")

SCHEMA = """
CREATE TABLE IF NOT EXISTS status (
    cui INTEGER PRIMARY KEY,
    checked_at INTEGER NOT NULL,
    found INTEGER NOT NULL,
    vat INTEGER, vat_since TEXT, vat_until TEXT,
    vat_cash INTEGER, vat_cash_since TEXT,
    split_vat INTEGER,
    inactive INTEGER, inactive_since TEXT, reactivated_on TEXT,
    efactura INTEGER, efactura_since TEXT);
"""


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def open_db(path=DB_PATH):
    con = sqlite3.connect(path, timeout=30)
    # WAL: the server reads the card's row while the backfill writes.
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    return con


def wait_turn(max_wait=None):
    """Hold until one PACE_SECONDS has passed since the last call any process
    made; False when that would take longer than max_wait seconds."""
    fd = os.open(PACE_FILE, os.O_RDWR | os.O_CREAT, 0o644)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        raw = os.read(fd, 32).decode() or "0"
        wait = float(raw) + PACE_SECONDS - time.time()
        if max_wait is not None and wait > max_wait:
            return False
        if wait > 0:
            time.sleep(wait)
        os.lseek(fd, 0, os.SEEK_SET)
        os.ftruncate(fd, 0)
        os.write(fd, f"{time.time():.3f}".encode())
        return True
    finally:
        os.close(fd)


def _date(v):
    return v or None


def parse(item):
    """One `found` entry -> a status row (without cui/checked_at/found)."""
    g = item.get("date_generale") or {}
    vat = item.get("inregistrare_scop_Tva") or {}
    periods = vat.get("perioade_TVA") or []
    # The newest period first: an open one when the firm is a VAT payer now,
    # otherwise the one that ended last.
    last = max(periods, key=lambda p: p.get("data_inceput_ScpTVA") or "", default={})
    cash = item.get("inregistrare_RTVAI") or {}
    inact = item.get("stare_inactiv") or {}
    split = item.get("inregistrare_SplitTVA") or {}
    return {
        "vat": int(bool(vat.get("scpTVA"))),
        "vat_since": _date(last.get("data_inceput_ScpTVA")),
        "vat_until": _date(last.get("data_sfarsit_ScpTVA")),
        "vat_cash": int(bool(cash.get("statusTvaIncasare"))),
        "vat_cash_since": _date(cash.get("dataInceputTvaInc")),
        "split_vat": int(bool(split.get("statusSplitTVA"))),
        "inactive": int(bool(inact.get("statusInactivi"))),
        "inactive_since": _date(inact.get("dataInactivare")),
        "reactivated_on": _date(inact.get("dataReactivare")),
        "efactura": int(bool(g.get("statusRO_e_Factura"))),
        "efactura_since": _date(g.get("data_inreg_Reg_RO_e_Factura")),
    }


def ask(cuis, timeout=60, max_wait=None):
    """ANAF's raw answer for up to 100 CUIs: {cui: found item or None
    (unknown to ANAF)}, or None when the pacing wait would exceed max_wait.
    ngos.py reads the name and address from the same item."""
    cuis = [c for c in cuis if 0 < c <= MAX_CUI][:BATCH]
    if not cuis:
        return {}
    if not wait_turn(max_wait):
        return None
    day = time.strftime("%Y-%m-%d")
    body = json.dumps([{"cui": c, "data": day} for c in cuis]).encode()
    req = urllib.request.Request(URL, data=body, headers={
        "Content-Type": "application/json", "User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        data = json.load(r)
    out = {c: None for c in cuis}
    for item in data.get("found") or []:
        cui = (item.get("date_generale") or {}).get("cui")
        if cui in out:
            out[cui] = item
    return out


def fetch(cuis, timeout=60, max_wait=None):
    """Ask ANAF about up to 100 CUIs. Returns {cui: row or None (unknown to
    ANAF)}, or None when the pacing wait would exceed max_wait."""
    items = ask(cuis, timeout, max_wait)
    if items is None:
        return None
    return {c: parse(item) if item else None for c, item in items.items()}


def store(con, answers):
    now = int(time.time())
    con.executemany(
        """INSERT OR REPLACE INTO status VALUES
           (:cui, :checked_at, :found, :vat, :vat_since, :vat_until,
            :vat_cash, :vat_cash_since, :split_vat, :inactive,
            :inactive_since, :reactivated_on, :efactura, :efactura_since)""",
        [{"cui": c, "checked_at": now, "found": int(row is not None),
          **(row or dict.fromkeys(("vat", "vat_since", "vat_until", "vat_cash",
                                    "vat_cash_since", "split_vat", "inactive",
                                    "inactive_since", "reactivated_on",
                                    "efactura", "efactura_since")))}
         for c, row in answers.items()])
    con.commit()


def backfill(days):
    con = open_db()
    con.execute("ATTACH DATABASE ? AS onrc", (f"file:{ONRC_PATH}?mode=ro",))
    stale = int(time.time()) - days * 86400
    # Live firms first: they are the ones people check before a contract.
    todo = [c for (c,) in con.execute("""
        SELECT f.cui FROM onrc.firms f JOIN onrc.stare s ON s.reg = f.reg
        WHERE f.cui BETWEEN 1 AND ? AND s.label != 'Radiată'
          AND NOT EXISTS (SELECT 1 FROM status st WHERE st.cui = f.cui
                          AND st.checked_at >= ?)
        GROUP BY f.cui
        ORDER BY max(s.label = 'În funcțiune') DESC, f.cui""", (MAX_CUI, stale))]
    log(f"backfill: {len(todo):,} firms to check")
    done, t0 = 0, time.time()
    for i in range(0, len(todo), BATCH):
        chunk = todo[i:i + BATCH]
        for attempt in range(1, 11):
            try:
                answers = fetch(chunk)
                break
            except (urllib.error.URLError, OSError, ValueError) as e:
                log(f"call failed ({e}), retry {attempt} in {30 * attempt} s")
                time.sleep(30 * attempt)
        else:
            raise RuntimeError(f"ANAF failed 10 times in a row at {done:,} of {len(todo):,}")
        store(con, answers)
        done += len(chunk)
        if done % 20000 < BATCH:
            rate = done / max(time.time() - t0, 1)
            log(f"{done:,}/{len(todo):,} checked, {rate:.0f}/s, "
                f"{(len(todo) - done) / max(rate, 1) / 3600:.1f} h left")
            if TASK_ID:
                quiet_run(["task", "heartbeat", TASK_ID])
    con.close()
    return done


def quiet_run(cmd):
    # A helper missing from PATH (systemd-run gives a bare one) must not end
    # a six-hour run: the first backfill died on a heartbeat at 20k firms.
    try:
        subprocess.run(cmd, capture_output=True)
    except OSError as e:
        log(f"{cmd[0]}: {e}")


def notify(title, body):
    if not os.environ.get("PJ_QUIET"):
        quiet_run(["vb-notify", title, body])


def main():
    args = sys.argv[1:]
    if args[:1] == ["check"] and len(args) > 1:
        con = open_db()
        answers = fetch([int(a) for a in args[1:] if a.isdigit()])
        store(con, answers)
        for cui, row in answers.items():
            print(cui, json.dumps(row, ensure_ascii=False))
        return
    if args[:1] == ["backfill"]:
        days = int(args[args.index("--days") + 1]) if "--days" in args else 30
        t0 = time.time()
        try:
            n = backfill(days)
        except Exception as e:
            log(f"FAILED: {e}")
            notify("Paianjenul VAT status backfill FAILED",
                   f"{e}. Rerun the same command: it resumes where it stopped.")
            sys.exit(1)
        log(f"done: {n:,} firms in {(time.time() - t0) / 3600:.1f} h")
        notify("Paianjenul VAT status backfill done",
               f"Checked {n:,} firms with ANAF for VAT, inactivity and e-Factura.")
        return
    sys.exit(__doc__)


if __name__ == "__main__":
    main()
