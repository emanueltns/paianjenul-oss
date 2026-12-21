#!/usr/bin/env python3
"""Load public procurement contracts (SEAP / e-licitatie.ro) into procurement.db.

Source: data.gov.ro packages achizitii-publice-<year>, one "Contracte" file
per quarter: every contract awarded through a procedure, with the
authority, the winning bidder and the contract value in RON. Direct
purchases (achizitii directe, 60-110 MB a quarter) are not loaded yet.

What the files throw at a loader, all handled below:
  - the format changes by quarter: CSV (2024 Q1-Q2, en-US numbers like
    "3,253,535,431" and dates like "03/25/2024 13:01:53"), xlsx (Excel serial
    dates), ods (2026 Q2: a 540 MB content.xml, streamed), and old binary
    .xls (2024 Q1-Q3, read by the small BIFF8 reader below);
  - the CSV next to an .xls can hold only the last of its sheets (2024 Q1:
    21,434 of 151,431 rows), so a quarter's .xls wins over its CSV;
  - a quarter can be split over several sheets (2024 Q4: 65,000 rows on the
    first, 30,419 on a second with the same header), and a legend sheet can
    sit next to the data (2026 Q3), so every sheet that repeats the first
    sheet's header is read and any other sheet is skipped;
  - the winner's CUI comes as "13733607", "RO14311791" or "RO 9693687", and
    a foreign winner's id with or without its leading zero ("03336320241",
    "3336320241"); a Romanian CUI never starts with 0, so such an id is never
    read as one, and contracts are matched on the id with the prefix, spaces
    and leading zeros taken off (winner_key);
  - a consortium win is one row per member, each carrying the full contract
    value, so a member's total counts the whole contract (server.py says
    "in asociere" for those);
  - a contract is published again in later quarters, sometimes with a new
    value after an amendment (2025 Q2: 77k unchanged repeats, 2k amended), so
    one row is kept per award notice, contract number, lot and winner, and
    the newest quarter's version wins whatever order files load in.

Idempotent per file: a quarter is re-read only when its CKAN resource
timestamp changed, so the same script serves first build and monthly cron.
Usage:
  python3 procurement.py              # current year and the two before
  python3 procurement.py 2025 2026    # specific years
  PROC_FORCE=1 python3 procurement.py 2026
Stdlib only, same reasoning as server.py.
"""
import csv
import io
import json
import os
import re
import sqlite3
import struct
import subprocess
import sys
import time
import urllib.request
import zipfile
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.environ.get("PROC_DB", os.path.join(BASE, "procurement.db"))
TASK_ID = os.environ.get("PJ_TASK_ID", "")
CKAN = "https://data.gov.ro/api/3/action/package_show?id=achizitii-publice-{year}"
MAX_CUI = 9_999_999_999

# Our column -> the header names it has had across quarters. The first
# "Data publicare" is the initiation notice's, the second the award's.
COLUMNS = {
    "authority": ("Autoritate contractanta",),
    "authority_cui": ("CUI autoritate contractanta", "CUI"),
    "procedure": ("Tip procedura",),
    "contract_type": ("Tip contract",),
    "cpv": ("Cod CPV",),
    "cpv_name": ("Denumire CPV",),
    "lot": ("Numar lot",),
    "award_notice": ("Numar anunt atribuire",),
    "contract_date": ("Data contract",),
    "contract_no": ("Numar contract",),
    "framework": ("Incheiat prin", "Incheiar prin"),
    "value_ron": ("Valoare contract (RON)",),
    "winner": ("Ofertant castigator", "Ofertant"),
    "winner_cui_raw": ("CUI ofertant castigator", "CUI ofertant"),
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS contract (
    src TEXT NOT NULL,
    authority TEXT, authority_cui INTEGER,
    procedure TEXT, contract_type TEXT, cpv TEXT, cpv_name TEXT, lot TEXT,
    award_notice TEXT, award_date TEXT, contract_date TEXT, contract_no TEXT,
    framework TEXT, value_ron REAL,
    winner TEXT, winner_cui INTEGER, winner_cui_raw TEXT, winner_key TEXT NOT NULL,
    UNIQUE (award_notice, contract_no, lot, winner_key));
CREATE INDEX IF NOT EXISTS idx_contract_winner ON contract(winner_cui);
CREATE INDEX IF NOT EXISTS idx_contract_authority ON contract(authority_cui);
CREATE INDEX IF NOT EXISTS idx_contract_award
    ON contract(award_notice, contract_no, lot);
CREATE TABLE IF NOT EXISTS proc_meta (
    src TEXT PRIMARY KEY, url TEXT, stamp TEXT, rows INTEGER, loaded_at INTEGER);
"""


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def quiet_run(cmd):
    try:
        subprocess.run(cmd, capture_output=True)
    except OSError as e:
        log(f"{cmd[0]}: {e}")


def heartbeat():
    if TASK_ID:
        quiet_run(["task", "heartbeat", TASK_ID])


def notify(title, body):
    if not os.environ.get("PJ_QUIET"):
        quiet_run(["vb-notify", title, body])


# ---- values ---------------------------------------------------------------

def cui_of(raw):
    """'RO 9693687' -> 9693687; foreign, zero-led or empty ids -> None."""
    s = re.sub(r"^\s*RO\s*", "", str(raw or ""), flags=re.I).strip()
    if s.endswith(".0"):
        s = s[:-2]
    return int(s) if s.isdigit() and s[0] != "0" and int(s) <= MAX_CUI else None


def winner_key(raw, name):
    s = re.sub(r"\s+", "", re.sub(r"^\s*RO\s*", "", str(raw or ""), flags=re.I)).upper()
    return s.removesuffix(".0").lstrip("0") or f"name:{name.strip().upper()}"


def day_of(v):
    """Excel serial, ISO or en-US 'MM/DD/YYYY hh:mm:ss' -> 'YYYY-MM-DD'."""
    if v is None or v == "":
        return None
    s = str(v).strip()
    try:
        serial = float(s)
        if 20000 < serial < 80000:
            return (datetime(1899, 12, 30) + timedelta(days=serial)).strftime("%Y-%m-%d")
    except ValueError:
        pass
    m = re.match(r"(\d{1,2})/(\d{1,2})/(\d{4})", s)
    if m:
        return f"{m.group(3)}-{int(m.group(1)):02d}-{int(m.group(2)):02d}"
    m = re.match(r"(\d{4})-(\d{2})-(\d{2})", s)
    return m.group(0) if m else None


def money(v):
    if v is None or v == "":
        return None
    s = str(v).strip().replace(",", "")    # en-US thousands; never decimals
    try:
        return float(s)
    except ValueError:
        return None


# ---- readers: each yields (sheet number, list of cell strings) ------------

def read_csv(path):
    with open(path, encoding="utf-8-sig", errors="replace", newline="") as f:
        for row in csv.reader(f):
            yield 0, row


def same_header(rows):
    """The first sheet's header, then the data rows of every sheet that
    starts with that same header."""
    header, sheet, keep = None, None, True
    for n, row in rows:
        if n != sheet:
            sheet = n
            if header is None:
                header = row
                yield row
            else:
                keep = [c.strip() for c in row] == [c.strip() for c in header]
            continue
        if keep:
            yield row


X = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def _col(ref):
    n = 0
    for ch in ref:
        if ch.isdigit():
            break
        n = n * 26 + ord(ch) - 64
    return n - 1


def read_xlsx(path):
    z = zipfile.ZipFile(path)
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        for _, el in ET.iterparse(z.open("xl/sharedStrings.xml")):
            if el.tag == X + "si":
                shared.append("".join(t.text or "" for t in el.iter(X + "t")))
                el.clear()
    sheets = sorted((n for n in z.namelist() if re.fullmatch(r"xl/worksheets/sheet\d+\.xml", n)),
                    key=lambda n: int(re.search(r"(\d+)\.xml$", n).group(1)))
    for no, sheet in enumerate(sheets):
        for _, el in ET.iterparse(z.open(sheet)):
            if el.tag != X + "row":
                continue
            cells = {}
            for c in el.findall(X + "c"):
                t, v = c.get("t"), c.find(X + "v")
                if t == "inlineStr":
                    cells[_col(c.get("r"))] = "".join(x.text or "" for x in c.iter(X + "t"))
                elif v is not None:
                    cells[_col(c.get("r"))] = shared[int(v.text)] if t == "s" else v.text
            el.clear()
            yield no, [cells.get(i, "") for i in range(max(cells) + 1)] if cells else []


T = "{urn:oasis:names:tc:opendocument:xmlns:table:1.0}"
O = "{urn:oasis:names:tc:opendocument:xmlns:office:1.0}"
P = "{urn:oasis:names:tc:opendocument:xmlns:text:1.0}"


def read_ods(path):
    z = zipfile.ZipFile(path)
    no = -1
    for ev, el in ET.iterparse(z.open("content.xml"), events=("start", "end")):
        if ev == "start":
            no += el.tag == T + "table"
            continue
        if el.tag != T + "table-row":
            continue
        row = []
        for c in el:
            if c.tag not in (T + "table-cell", T + "covered-table-cell"):
                continue
            kind = c.get(O + "value-type")
            if kind in ("float", "currency", "percentage"):
                v = c.get(O + "value")
            elif kind == "date":
                v = c.get(O + "date-value")
            else:
                v = "\n".join("".join(p.itertext()) for p in c.findall(P + "p"))
            rep = int(c.get(T + "number-columns-repeated", "1"))
            row.extend([v or ""] * min(rep, 64))   # trailing blanks repeat ~16k times
        el.clear()
        while row and row[-1] == "":
            row.pop()
        yield no, row


def _cfb_stream(blob, want=("Workbook", "Book")):
    """One stream out of an OLE2 compound file (the .xls container)."""
    if blob[:8] != b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise ValueError("not an OLE2 file")
    size = 1 << struct.unpack_from("<H", blob, 0x1E)[0]
    n_fat, first_dir = struct.unpack_from("<I", blob, 0x2C)[0], struct.unpack_from("<I", blob, 0x30)[0]
    first_difat, n_difat = struct.unpack_from("<II", blob, 0x44)
    per = size // 4

    def sector(i):
        return blob[(i + 1) * size:(i + 2) * size]

    difat = list(struct.unpack_from("<109I", blob, 0x4C))
    nxt = first_difat
    for _ in range(n_difat):
        ids = struct.unpack(f"<{per}I", sector(nxt))
        difat.extend(ids[:-1])
        nxt = ids[-1]
    fat = []
    for i in difat[:n_fat]:
        fat.extend(struct.unpack(f"<{per}I", sector(i)))

    def chain(i):
        out = []
        while i < 0xFFFFFFFA:
            out.append(sector(i))
            i = fat[i]
        return b"".join(out)

    dirs = chain(first_dir)
    for off in range(0, len(dirs), 128):
        e = dirs[off:off + 128]
        name = e[:max(struct.unpack_from("<H", e, 0x40)[0] - 2, 0)].decode("utf-16-le", "replace")
        if e[0x42] == 2 and name in want:
            start, length = struct.unpack_from("<II", e, 0x74)
            if length < struct.unpack_from("<I", blob, 0x38)[0]:
                raise ValueError("workbook in the mini stream; too small to be a quarter")
            return chain(start)[:length]
    raise ValueError("no Workbook stream")


def _records(data, pos=0):
    while pos + 4 <= len(data):
        kind, n = struct.unpack_from("<HH", data, pos)
        yield kind, data[pos + 4:pos + 4 + n]
        pos += 4 + n


def _sst(parts):
    """Shared strings of a BIFF8 SST record and its CONTINUE records. A
    string's characters may run into the next record, which then starts
    with a fresh 8- or 16-bit flag; run and phonetic data just run on."""
    out, k, data = [], 0, parts[0]
    pos, total = 8, struct.unpack_from("<I", parts[0], 4)[0]

    def advance(skip):
        nonlocal k, data, pos
        pos += skip
        while pos >= len(data) and k + 1 < len(parts):
            pos -= len(data)
            k += 1
            data = parts[k]

    for _ in range(total):
        advance(0)
        nch, flags = struct.unpack_from("<HB", data, pos)
        pos += 3
        runs = ext = 0
        if flags & 8:
            runs = struct.unpack_from("<H", data, pos)[0]
            pos += 2
        if flags & 4:
            ext = struct.unpack_from("<i", data, pos)[0]
            pos += 4
        text, got = [], 0
        while True:
            if flags & 1:
                take = min((len(data) - pos) // 2, nch - got)
                text.append(data[pos:pos + 2 * take].decode("utf-16-le", "replace"))
                pos += 2 * take
            else:
                take = min(len(data) - pos, nch - got)
                text.append(data[pos:pos + take].decode("latin-1"))
                pos += take
            got += take
            if got >= nch:
                break
            k += 1
            data = parts[k]
            flags, pos = data[0], 1
        out.append("".join(text))
        advance(4 * runs + ext)
    return out


def _rk(v):
    if v & 2:
        x = (v - (1 << 32) if v & 0x80000000 else v) >> 2
    else:
        x = struct.unpack("<d", struct.pack("<Q", (v & 0xFFFFFFFC) << 32))[0]
    return x / 100 if v & 1 else x


def _num(x):
    return str(int(x)) if x == int(x) else repr(x)


def read_xls(path):
    """Old binary Excel (BIFF8): every worksheet's cells as strings, numbers
    and date serials as xlsx gives them, so the same helpers parse both."""
    with open(path, "rb") as f:
        wb = _cfb_stream(f.read())
    sheets, sst, parts = [], [], None
    for kind, d in _records(wb):
        if parts is not None and kind != 0x3C:
            sst, parts = _sst(parts), None
        if kind == 0x85 and d[5] == 0:                  # BOUNDSHEET, worksheet
            sheets.append(struct.unpack_from("<I", d)[0])
        elif kind == 0xFC:                              # SST
            parts = [d]
        elif kind == 0x3C and parts is not None:        # CONTINUE of the SST
            parts.append(d)
        elif kind == 0x0A:                              # end of the globals
            break
    for no, start in enumerate(sheets):
        row, cells = None, {}
        for kind, d in _records(wb, start):
            if kind == 0x0A:
                break
            if kind not in (0xFD, 0x203, 0x27E, 0xBD, 0x204, 0x06):
                continue
            r, c = struct.unpack_from("<HH", d)
            if r != row:
                if row is not None:
                    if r < row:
                        raise ValueError(f"sheet {no}: cells out of row order at row {r}")
                    yield no, [cells.get(i, "") for i in range(max(cells) + 1)] if cells else []
                row, cells = r, {}
            if kind == 0xFD:                            # LABELSST
                cells[c] = sst[struct.unpack_from("<I", d, 6)[0]]
            elif kind == 0x203:                         # NUMBER
                cells[c] = _num(struct.unpack_from("<d", d, 6)[0])
            elif kind == 0x27E:                         # RK
                cells[c] = _num(_rk(struct.unpack_from("<I", d, 6)[0]))
            elif kind == 0xBD:                          # MULRK
                for j in range((len(d) - 6) // 6):
                    cells[c + j] = _num(_rk(struct.unpack_from("<I", d, 6 + 6 * j)[0]))
            elif kind == 0x204:                         # LABEL
                nch, flags = struct.unpack_from("<HB", d, 6)
                raw = d[9:9 + nch * (2 if flags & 1 else 1)]
                cells[c] = raw.decode("utf-16-le" if flags & 1 else "latin-1")
            elif kind == 0x06 and d[12:14] != b"\xff\xff":  # FORMULA, numeric
                cells[c] = _num(struct.unpack_from("<d", d, 6)[0])
        if row is not None:
            yield no, [cells.get(i, "") for i in range(max(cells) + 1)] if cells else []


READERS = {"csv": read_csv, "xlsx": read_xlsx, "ods": read_ods, "xls": read_xls}


def sniff(path):
    with open(path, "rb") as f:
        head = f.read(8)
    if head.startswith(b"\xd0\xcf\x11\xe0"):
        return "xls"
    if head.startswith(b"PK"):
        with zipfile.ZipFile(path) as z:
            return "ods" if "content.xml" in z.namelist() else "xlsx"
    return "csv"


# ---- discovery and load ---------------------------------------------------

_QUARTER = [("iv", 4), ("4", 4), ("iii", 3), ("3", 3), ("ii", 2), ("2", 2), ("i", 1), ("1", 1)]


def quarter_of(name):
    m = re.search(r"\bt\s*_?(iv|iii|ii|i|[1-4])\b", name.lower().replace("_", " "))
    return dict(_QUARTER)[m.group(1)] if m else None


def discover(year):
    """{quarter: (name, url, stamp)} for one year's contract files. A quarter
    published in several formats keeps the one this script reads best."""
    with urllib.request.urlopen(CKAN.format(year=year), timeout=60) as r:
        res = json.load(r)["result"]["resources"]
    rank = {"xlsx": 0, "ods": 1, "xls": 2, "csv": 3}
    best = {}
    for r in res:
        name = (r.get("name") or "").strip()
        low = name.lower()
        if "contract" not in low or "modificare" in low:
            continue
        q = quarter_of(name)
        if q is None:
            continue
        ext = r["url"].rsplit(".", 1)[-1].lower()
        key = rank.get(ext, 5)
        stamp = r.get("last_modified") or r.get("created") or ""
        if q not in best or key < best[q][0]:
            best[q] = (key, name, r["url"], stamp)
    return {q: v[1:] for q, v in best.items()}


def open_db():
    con = sqlite3.connect(DB, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    return con


def load(con, src, url, stamp):
    raw = os.path.join(BASE, f"proc_{src}.part")
    log(f"{src}: downloading")
    rc = subprocess.run(["curl", "-sSL", "--retry", "3", "-m", "1800", "-o", raw, url]).returncode
    if rc != 0 or not os.path.exists(raw) or os.path.getsize(raw) < 100_000:
        raise RuntimeError(f"{src}: download failed rc={rc}")
    try:
        kind = sniff(raw)
        log(f"{src}: {os.path.getsize(raw) // 1_000_000} MB, {kind}")
        rows = same_header(READERS[kind](raw))
        header = [h.strip() for h in next(rows)]
        idx = {}
        for col, names in COLUMNS.items():
            idx[col] = next((header.index(n) for n in names if n in header), None)
        pubs = [i for i, h in enumerate(header) if h == "Data publicare"]
        idx["award_date"] = pubs[-1] if pubs else None
        missing = [c for c in ("winner", "winner_cui_raw", "value_ron", "authority") if idx[c] is None]
        if missing:
            raise RuntimeError(f"{src}: header lacks {missing}: {header[:8]}")

        def cell(r, col):
            i = idx[col]
            return r[i].strip() if i is not None and i < len(r) and r[i] is not None else ""

        con.execute("DELETE FROM contract WHERE src = ?", (src,))
        batch, n = [], 0
        cols = ("src, authority, authority_cui, procedure, contract_type, cpv, cpv_name, "
                "lot, award_notice, award_date, contract_date, contract_no, framework, "
                "value_ron, winner, winner_cui, winner_cui_raw, winner_key")
        insert = (f"INSERT INTO contract ({cols}) VALUES ({','.join('?' * 18)}) "
                  "ON CONFLICT (award_notice, contract_no, lot, winner_key) DO UPDATE SET "
                  + ", ".join(f"{c} = excluded.{c}" for c in cols.split(", "))
                  + " WHERE excluded.src >= contract.src")
        for r in rows:
            if not r or not cell(r, "winner"):
                continue
            cui_raw = cell(r, "winner_cui_raw")
            batch.append((
                src, cell(r, "authority"), cui_of(cell(r, "authority_cui")),
                cell(r, "procedure") or None, cell(r, "contract_type") or None,
                cell(r, "cpv") or None, cell(r, "cpv_name") or None,
                cell(r, "lot").removesuffix(".0") or None,
                cell(r, "award_notice") or None, day_of(cell(r, "award_date")),
                day_of(cell(r, "contract_date")), cell(r, "contract_no") or None,
                cell(r, "framework") or None, money(cell(r, "value_ron")),
                cell(r, "winner"), cui_of(cui_raw), cui_raw or None,
                winner_key(cui_raw, cell(r, "winner"))))
            if len(batch) >= 20000:
                con.executemany(insert, batch)
                con.commit()
                n += len(batch)
                batch = []
                heartbeat()
        con.executemany(insert, batch)
        n += len(batch)
        kept = con.execute("SELECT count(*) FROM contract WHERE src = ?", (src,)).fetchone()[0]
        con.execute("INSERT OR REPLACE INTO proc_meta VALUES (?,?,?,?,?)",
                    (src, url, stamp, kept, int(time.time())))
        con.commit()
        log(f"{src}: {n:,} rows read, {kept:,} held as this quarter's version")
        return kept
    finally:
        os.remove(raw)


def main():
    t0 = time.time()
    this_year = time.localtime().tm_year
    years = [int(a) for a in sys.argv[1:] if a.isdigit()] or [this_year - 2, this_year - 1, this_year]
    con = open_db()
    done, unchanged = [], []
    for year in sorted(years):
        for q, (name, url, stamp) in sorted(discover(year).items()):
            src = f"{year}Q{q}"
            prev = con.execute("SELECT stamp FROM proc_meta WHERE src = ?", (src,)).fetchone()
            if prev and prev[0] == stamp and not os.environ.get("PROC_FORCE"):
                unchanged.append(src)
                continue
            done.append((src, load(con, src, url, stamp)))
    if done:
        con.execute("ANALYZE")
    con.close()
    log(f"done in {int(time.time() - t0) // 60} min: loaded {done}, unchanged {unchanged}")
    if done:
        detail = ", ".join(f"{s}: {n:,}" for s, n in done)
        notify("Paianjenul public contracts refreshed",
               f"Loaded {detail}. {len(unchanged)} quarter(s) already current.")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        notify("Paianjenul public contracts refresh FAILED",
               f"{e}. The live site keeps the contracts it already had.")
        sys.exit(1)
