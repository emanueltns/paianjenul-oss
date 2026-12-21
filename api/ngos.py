#!/usr/bin/env python3
"""NGOs (associations, foundations, federations, unions) in a list of their
own (task 910), into ngos.db. The owner chose a separate list on 2026-10-25:
firm search, person search and the company card never read this file.

Three free sources, none of which is enough alone:

- ANAF's yearly NGO statements, WEB_ONG_AN<year>.txt, in the same
  data.gov.ro situatii_financiare packages financials.py reads: tax ID (CUI),
  CAEN and 46 figures, but no name. AN2025 is fiscal 2025, as for firms; the
  descriptor's "la 31.12.2024" labels are left over from the year before.
- ANAF's PlatitorTvaRest v9 service gives each of those tax IDs its name,
  seat, legal form and fiscal status. Answers are cached in ngo_anaf.db, so
  a monthly run only asks about IDs it has not checked in 30 days. Calls take
  the same pacing lock as anaf_status.py.
- The Ministry of Justice's national NGO register (registrul-national-ong-
  <year> on data.gov.ro, one Excel file per kind): name, register number,
  state (struck off, dissolved, in liquidation), seat, purpose and
  public-utility status, but no tax ID.

The register and the statements are joined on the cleaned name plus county,
and only where exactly one row on each side shares that key: nothing is
guessed. Register rows without a match stay in the list without figures, so
a name missing from the list is missing from both sources.

The register is typed by hand. Every stored text is scrubbed of 13-digit
runs (a personal ID number) and the build aborts if one is left.

Usage:
  python3 ngos.py lookup   # statements, then ANAF names for their tax IDs
  python3 ngos.py build    # lookup, register, join; builds ngos.db.tmp and
                           # swaps it in. Too few rows keeps the old file.
Stdlib only, same reasoning as server.py.
"""
import csv
import io
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.error
import urllib.request
import zipfile
import xml.etree.ElementTree as ET

import anaf_status

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("NGOS_DB", os.path.join(BASE, "ngos.db"))
CACHE_PATH = os.environ.get("NGO_ANAF_DB", os.path.join(BASE, "ngo_anaf.db"))
CKAN = "https://data.gov.ro/api/3/action"
UA = "paianjenul-api/1.0 (+https://www.paianjenul.ro)"
TASK_ID = os.environ.get("PJ_TASK_ID", "")
YEARS = 3                  # statement years kept per NGO
RECHECK_DAYS = 30
MIN_REGISTER = 100_000     # 2026-07 register: 152 810 rows
MIN_FILERS = 40_000        # WEB_ONG_AN2025: 61 367 tax IDs
MIN_NAMED = 0.8            # share of filers ANAF must know by name
REGISTER_KINDS = {"asociatii": "asociație", "fundatii": "fundație",
                  "federatii": "federație", "uniuni": "uniune"}
STATES = {"radiata": "radiată", "in lichidare": "în lichidare", "dizolvata": "dizolvată"}
# ANAF's forma_organizare for NGOs the register does not have.
FORMS = {"ASOCIATIE": "asociație", "FUNDATIE": "fundație",
         "ASOCIATIE FARA PERSONALITATE JURIDICA": "asociație fără personalitate juridică",
         "PERS. JUR. DE DREPT PRIVAT FARA SCOP PATRIMONIAL": "persoană juridică fără scop patrimonial",
         "SINDICAT,FEDERATIE SINDICALA,CONFEDERATIE": "sindicat"}
# The forms the site already shows (onrc.db spells them with cedillas).
COUNTIES = ["Alba", "Arad", "Argeş", "Bacău", "Bihor", "Bistriţa-Năsăud", "Botoşani",
            "Braşov", "Brăila", "Bucureşti", "Buzău", "Caraş-Severin", "Cluj", "Constanţa",
            "Covasna", "Călăraşi", "Dolj", "Dâmboviţa", "Galaţi", "Giurgiu", "Gorj",
            "Harghita", "Hunedoara", "Ialomiţa", "Iaşi", "Ilfov", "Maramureş", "Mehedinţi",
            "Mureş", "Neamţ", "Olt", "Prahova", "Satu Mare", "Sibiu", "Suceava", "Sălaj",
            "Teleorman", "Timiş", "Tulcea", "Vaslui", "Vrancea", "Vâlcea"]
LONG_DIGITS = re.compile(r"\d{13,}")
XLSX_ESCAPE = re.compile(r"_x([0-9A-Fa-f]{4})_")
XNS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


def quiet_run(cmd):
    try:
        subprocess.run(cmd, capture_output=True)
    except OSError as e:
        log(f"{cmd[0]}: {e}")


def fold(text):
    """Upper-case ASCII words: cedilla and comma-below letters fold alike."""
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(c for c in text if not unicodedata.combining(c))
    return re.sub(r"[^A-Z0-9]+", " ", text.upper()).strip()


def clean(text):
    text = XLSX_ESCAPE.sub(" ", str(text or ""))
    return re.sub(r"\s+", " ", LONG_DIGITS.sub("", text)).strip()


QUOTES = "\"„”“«»"


def clean_name(text):
    # The register's names were typed by hand: some open with ",," or "- ",
    # and quotes come padded or unpaired. Unpaired quotes all go, since where
    # the missing one belonged cannot be told; ASOCIATIA "X" keeps its pair.
    name = re.sub(r"^[\W_]+", "", clean(text))
    if sum(name.count(q) for q in QUOTES) % 2:
        name = re.sub(" +", " ", re.sub(f"[{QUOTES}]", " ", name)).strip()
    name = re.sub(r"(^|\s)([\"„“«]) +", r"\1\2", name)
    return re.sub(r" +([\"”»])(?=\s|$)", r"\1", name).strip()


COUNTY_BY_KEY = {fold(c): c for c in COUNTIES}


def county_of(county, locality=""):
    key = re.sub(r"^(MUNICIPIUL|JUDETUL|JUD) ", "", fold(county))
    if not key and fold(locality).startswith("BUCURESTI"):
        key = "BUCURESTI"
    return COUNTY_BY_KEY.get(key) or (clean(county).title() or None)


def get_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.load(r)


def download(url, path):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=600) as r, open(path, "wb") as f:
        while chunk := r.read(1 << 20):
            f.write(chunk)


def num(v):
    v = (v or "").strip()
    if not v:
        return None
    try:
        return int(float(v))
    except ValueError:
        return None


def parse_statements(stream):
    """WEB_ONG rows -> {cui: figures}. Columns: CUI, CAEN, CAENO, I1..I46;
    the odd I-columns from I13 on are the year's budget, the even ones what
    happened by 31 December."""
    out = {}
    reader = csv.reader(io.TextIOWrapper(stream, encoding="latin-1", newline=""))
    next(reader, None)
    for r in reader:
        if len(r) < 3 or not r[0].strip().isdigit():
            continue
        cui = int(r[0])
        if not 0 < cui <= anaf_status.MAX_CUI:
            continue
        i = lambda k: num(r[2 + k]) if len(r) > 2 + k else None
        staff = [x for x in (i(45), i(46)) if x is not None]
        out[cui] = {
            "caen": (r[1] or r[2]).strip() or None,
            "income": i(38), "expenses": i(40), "surplus": i(42), "deficit": i(44),
            "nonprofit_income": i(14), "economic_income": i(30),
            "assets": (i(1) or 0) + (i(2) or 0) if i(1) is not None or i(2) is not None else None,
            "cash": i(5), "debts": i(7), "staff": sum(staff) if staff else None,
        }
    return out


def statements(years=YEARS):
    """{year: {cui: figures}} for the newest `years` statement years."""
    import financials  # its import pulls nothing heavy, but server.py never needs it
    files = financials.discover({"ONG": ("web_ong_an", "NGOs")})
    out = {}
    for (year, _), (pkg, url, _) in sorted(files.items(), reverse=True)[:years]:
        log(f"statements {year}: {pkg}")
        req = urllib.request.Request(url, headers={"User-Agent": UA})
        with urllib.request.urlopen(req, timeout=600) as r:
            out[year] = parse_statements(io.BytesIO(r.read()))
        log(f"statements {year}: {len(out[year]):,} NGOs")
    return out


CACHE_SCHEMA = """
CREATE TABLE IF NOT EXISTS anaf (
    cui INTEGER PRIMARY KEY, checked_at INTEGER NOT NULL, found INTEGER NOT NULL,
    name TEXT, address TEXT, county TEXT, locality TEXT, form TEXT, caen TEXT,
    registered_on TEXT, state TEXT, inactive INTEGER, vat INTEGER);
"""


def open_cache():
    con = sqlite3.connect(CACHE_PATH, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(CACHE_SCHEMA)
    return con


def anaf_row(item):
    g = item.get("date_generale") or {}
    seat = item.get("adresa_sediu_social") or {}
    status = anaf_status.parse(item)
    return {"name": clean_name(g.get("denumire")), "address": clean(g.get("adresa")),
            "county": clean(seat.get("sdenumire_Judet")),
            "locality": clean(seat.get("sdenumire_Localitate")),
            "form": clean(g.get("forma_organizare")), "caen": clean(g.get("cod_CAEN")) or None,
            "registered_on": g.get("data_inregistrare") or None,
            "state": clean(g.get("stare_inregistrare")),
            "inactive": status["inactive"], "vat": status["vat"]}


def lookup(cuis):
    """Ask ANAF for every tax ID not checked in RECHECK_DAYS. Resumable."""
    con = open_cache()
    fresh = int(time.time()) - RECHECK_DAYS * 86400
    known = {c for (c,) in con.execute("SELECT cui FROM anaf WHERE checked_at >= ?", (fresh,))}
    todo = sorted(set(cuis) - known)
    log(f"lookup: {len(todo):,} tax IDs to ask ANAF about, {len(known):,} cached")
    t0 = time.time()
    for n in range(0, len(todo), anaf_status.BATCH):
        chunk = todo[n:n + anaf_status.BATCH]
        for attempt in range(1, 11):
            try:
                items = anaf_status.ask(chunk)
                break
            except (urllib.error.URLError, OSError, ValueError) as e:
                log(f"call failed ({e}), retry {attempt} in {30 * attempt} s")
                time.sleep(30 * attempt)
        else:
            raise RuntimeError(f"ANAF failed 10 times in a row at {n:,} of {len(todo):,}")
        now = int(time.time())
        con.executemany(
            """INSERT OR REPLACE INTO anaf VALUES (:cui, :checked_at, :found, :name,
               :address, :county, :locality, :form, :caen, :registered_on, :state,
               :inactive, :vat)""",
            [{"cui": c, "checked_at": now, "found": int(item is not None),
              **(anaf_row(item) if item else dict.fromkeys(
                  ("name", "address", "county", "locality", "form", "caen",
                   "registered_on", "state", "inactive", "vat")))}
             for c, item in items.items()])
        con.commit()
        done = n + len(chunk)
        if done % 10_000 < anaf_status.BATCH:
            rate = done / max(time.time() - t0, 1)
            log(f"lookup: {done:,}/{len(todo):,}, {(len(todo) - done) / max(rate, 1) / 60:.0f} min left")
            if TASK_ID:
                quiet_run(["task", "heartbeat", TASK_ID])
    con.close()
    return len(todo)


def xlsx_rows(path):
    """Rows of every sheet as lists of strings. Streams: the associations
    file is 34 MB zipped."""
    z = zipfile.ZipFile(path)
    shared = []
    if "xl/sharedStrings.xml" in z.namelist():
        for _, el in ET.iterparse(z.open("xl/sharedStrings.xml")):
            if el.tag == XNS + "si":
                shared.append("".join(t.text or "" for t in el.iter(XNS + "t")))
                el.clear()
    for sheet in sorted(n for n in z.namelist() if n.startswith("xl/worksheets/sheet")):
        for _, el in ET.iterparse(z.open(sheet)):
            if el.tag != XNS + "row":
                continue
            cells = {}
            for c in el.iter(XNS + "c"):
                v, t = c.find(XNS + "v"), c.get("t")
                if t == "inlineStr":
                    value = "".join(x.text or "" for x in c.iter(XNS + "t"))
                elif v is None:
                    continue
                else:
                    value = shared[int(v.text)] if t == "s" else v.text
                letters = re.match(r"[A-Z]+", c.get("r") or "A").group()
                col = 0
                for ch in letters:
                    col = col * 26 + ord(ch) - 64
                cells[col - 1] = value
            el.clear()
            if cells:
                yield [cells.get(i, "") for i in range(max(cells) + 1)]


def register_files():
    """{kind: url} from the newest registrul-national-ong package."""
    found = get_json(f"{CKAN}/package_search?q=registrul+national+ong&rows=20")["result"]["results"]
    pkgs = [p for p in found if p["name"].startswith("registrul-national-ong")]
    pkg = max(pkgs, key=lambda p: p.get("metadata_modified", ""))
    files = {}
    for res in sorted(pkg["resources"], key=lambda r: r.get("created", "")):
        name = fold(res.get("name")).lower()
        for kind in REGISTER_KINDS:
            if name.startswith(kind) and res["url"].lower().endswith(".xlsx"):
                files[kind] = res["url"]
    missing = set(REGISTER_KINDS) - set(files)
    if missing:
        raise RuntimeError(f"{pkg['name']} has no {', '.join(sorted(missing))} file")
    return pkg["name"], files


def register(paths):
    """Register rows from {kind: xlsx path}."""
    out = []
    for kind, path in paths.items():
        header = None
        for r in xlsx_rows(path):
            if header is None:
                header = {fold(h): i for i, h in enumerate(r)}
                continue
            cell = lambda h: r[header[h]] if h in header and header[h] < len(r) else ""
            name = clean_name(cell("DENUMIRE"))
            if not name:
                continue
            hg = clean(cell("HG UTILITATE PUBLICA"))
            out.append({
                "name": name, "kind": REGISTER_KINDS[kind],
                "reg_nr": clean(cell("NUMAR INREG REG NATIONAL")) or None,
                "state": STATES.get(fold(cell("STAREA ACTUALA")).lower()),
                "county": county_of(cell("JUDET"), cell("LOCALITATE")),
                "locality": clean(cell("LOCALITATE")) or None,
                "address": clean(cell("ADRESA")) or None,
                "purpose": clean(cell("SCOPUL INITIAL"))[:600] or None,
                "public_utility": hg or None,
            })
    return out


FORM_WORD = re.compile(r"^(ASOCIATIA|FUNDATIA|FEDERATIA|UNIUNEA|ASOCIATIUNEA|ORGANIZATIA) ")


def join(reg_rows, named):
    """Pair register rows with named filers on (name, county), first exact,
    then without the leading form word. Only one-to-one keys pair.
    Returns {register index: cui}."""
    pairs = {}
    for strip in (False, True):
        key = (lambda n, c: (FORM_WORD.sub("", fold(n)), c)) if strip else (lambda n, c: (fold(n), c))
        left, right = {}, {}
        for i, r in enumerate(reg_rows):
            if i not in pairs:
                left.setdefault(key(r["name"], r["county"]), []).append(i)
        taken = set(pairs.values())
        for cui, a in named.items():
            if cui not in taken:
                right.setdefault(key(a["name"], county_of(a["county"], a["locality"])), []).append(cui)
        for k, idx in left.items():
            if len(idx) == 1 and len(right.get(k, ())) == 1:
                pairs[idx[0]] = right[k][0]
    return pairs


SCHEMA = """
CREATE TABLE ngos (cui INTEGER, name TEXT NOT NULL, kind TEXT, reg_nr TEXT,
    state TEXT, county TEXT, locality TEXT, address TEXT, purpose TEXT,
    public_utility TEXT, caen TEXT, registered_on TEXT, inactive INTEGER,
    vat INTEGER, year INTEGER, income INTEGER, staff INTEGER);
CREATE TABLE fin (cui INTEGER, year INTEGER, income INTEGER, expenses INTEGER,
    surplus INTEGER, deficit INTEGER, nonprofit_income INTEGER,
    economic_income INTEGER, assets INTEGER, cash INTEGER, debts INTEGER,
    staff INTEGER, PRIMARY KEY (cui, year));
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
"""


def state_from_anaf(text):
    return "radiată" if "RADI" in fold(text) else None


def build():
    by_year = statements()
    if not by_year:
        raise RuntimeError("no WEB_ONG statements file found on data.gov.ro")
    latest = max(by_year)
    if len(by_year[latest]) < MIN_FILERS:
        raise RuntimeError(f"only {len(by_year[latest]):,} NGO statements for {latest}, floor {MIN_FILERS:,}")
    filers = set().union(*by_year.values())
    lookup(filers)

    cache = open_cache()
    cache.row_factory = sqlite3.Row
    named = {r["cui"]: dict(r, name=clean_name(r["name"]))
             for r in cache.execute("SELECT * FROM anaf WHERE found = 1")}
    cache.close()
    named = {c: a for c, a in named.items() if c in filers and a["name"]}
    if len(named) < MIN_NAMED * len(filers):
        raise RuntimeError(f"ANAF named only {len(named):,} of {len(filers):,} filers")

    pkg, urls = register_files()
    log(f"register: {pkg}")
    tmpdir = tempfile.mkdtemp(prefix="ngos-")
    try:
        paths = {}
        for kind, url in urls.items():
            paths[kind] = os.path.join(tmpdir, f"{kind}.xlsx")
            download(url, paths[kind])
        reg_rows = register(paths)
    finally:
        for name in os.listdir(tmpdir):
            os.remove(os.path.join(tmpdir, name))
        os.rmdir(tmpdir)
    if len(reg_rows) < MIN_REGISTER:
        raise RuntimeError(f"only {len(reg_rows):,} register rows, floor {MIN_REGISTER:,}")
    pairs = join(reg_rows, named)
    log(f"join: {len(pairs):,} of {len(reg_rows):,} register rows matched one of {len(named):,} named filers")

    def latest_of(cui):
        for year in sorted(by_year, reverse=True):
            if cui in by_year[year]:
                return year, by_year[year][cui]
        return None, {}

    rows = []
    for i, r in enumerate(reg_rows):
        cui = pairs.get(i)
        a = named.get(cui, {})
        year, fig = latest_of(cui) if cui else (None, {})
        rows.append({**r, "cui": cui, "state": r["state"] or (state_from_anaf(a.get("state")) if a else None),
                     "caen": fig.get("caen") or a.get("caen"), "registered_on": a.get("registered_on"),
                     "inactive": a.get("inactive"), "vat": a.get("vat"),
                     "year": year, "income": fig.get("income"), "staff": fig.get("staff")})
    for cui in sorted(set(named) - set(pairs.values())):
        a = named[cui]
        year, fig = latest_of(cui)
        rows.append({"cui": cui, "name": a["name"], "kind": FORMS.get(fold(a["form"])),
                     "reg_nr": None, "state": state_from_anaf(a["state"]),
                     "county": county_of(a["county"], a["locality"]),
                     "locality": a["locality"] or None, "address": a["address"] or None,
                     "purpose": None, "public_utility": None,
                     "caen": fig.get("caen") or a["caen"], "registered_on": a["registered_on"],
                     "inactive": a["inactive"], "vat": a["vat"],
                     "year": year, "income": fig.get("income"), "staff": fig.get("staff")})

    tmp = DB_PATH + ".tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    con = sqlite3.connect(tmp)
    con.execute("PRAGMA journal_mode=OFF")
    con.executescript(SCHEMA)
    con.executemany(
        """INSERT INTO ngos VALUES (:cui, :name, :kind, :reg_nr, :state, :county,
           :locality, :address, :purpose, :public_utility, :caen, :registered_on,
           :inactive, :vat, :year, :income, :staff)""", rows)
    con.executemany(
        """INSERT INTO fin VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
        [(cui, year, f["income"], f["expenses"], f["surplus"], f["deficit"],
          f["nonprofit_income"], f["economic_income"], f["assets"], f["cash"],
          f["debts"], f["staff"])
         for year, figs in by_year.items() for cui, f in figs.items() if cui in named])
    con.create_function("long_digits", 1, lambda s: bool(LONG_DIGITS.search(s or "")))
    left = con.execute("""SELECT count(*) FROM ngos WHERE long_digits(name) OR long_digits(address)
        OR long_digits(locality) OR long_digits(purpose) OR long_digits(public_utility)
        OR long_digits(reg_nr)""").fetchone()[0]
    if left:
        con.close()
        os.remove(tmp)
        raise RuntimeError(f"{left} NGO rows still hold a 13-digit number")
    con.executescript("""
        CREATE INDEX idx_ngos_cui ON ngos(cui);
        CREATE INDEX idx_ngos_income ON ngos(income DESC);
        CREATE INDEX idx_ngos_county ON ngos(county, income DESC);
        CREATE VIRTUAL TABLE fts_ngos USING fts5(name, content='ngos', content_rowid='rowid');
        INSERT INTO fts_ngos(fts_ngos) VALUES('rebuild');
    """)
    meta = {"built_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "register": pkg,
            "years": ",".join(map(str, sorted(by_year))), "rows": str(len(rows)),
            "matched": str(len(pairs))}
    con.executemany("INSERT INTO meta VALUES (?, ?)", meta.items())
    con.commit()
    con.close()
    os.replace(tmp, DB_PATH)
    log(f"ngos.db: {len(rows):,} NGOs, {len(named):,} with figures ({len(pairs):,} also in the register)")
    return meta


# --- reads, for server.py -------------------------------------------------

FIELDS = ("cui", "name", "kind", "reg_nr", "state", "county", "locality", "address",
          "purpose", "public_utility", "caen", "registered_on", "inactive", "vat",
          "year", "income", "staff")
CAMEL = {"reg_nr": "regNr", "public_utility": "publicUtility", "registered_on": "registeredOn",
         "vat": "vatPayer", "nonprofit_income": "nonprofitIncome",
         "economic_income": "economicIncome"}


def _open():
    if not os.path.exists(DB_PATH):
        return None
    con = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True, timeout=5)
    con.row_factory = sqlite3.Row
    return con


def _item(r):
    out = {CAMEL.get(k, k): r[k] for k in FIELDS}
    for k in ("inactive", "vatPayer"):
        out[k] = None if out[k] is None else bool(out[k])
    return out


def search(match=None, cui=None, county="", sort="income", limit=25, offset=0):
    """A page of the list. `match` is an FTS5 query (server.fts_query)."""
    con = _open()
    if con is None:
        return None
    where, args = [], []
    if cui is not None:
        where.append("cui = ?")
        args.append(cui)
    elif match:
        where.append("rowid IN (SELECT rowid FROM fts_ngos WHERE fts_ngos MATCH ?)")
        args.append(match)
    if county:
        where.append("county = ?")
        args.append(county)
    sql_where = f"WHERE {' AND '.join(where)}" if where else ""
    order = "name" if sort == "name" else "income IS NULL, income DESC, name"
    try:
        total = con.execute(f"SELECT count(*) FROM ngos {sql_where}", args).fetchone()[0]
        rows = con.execute(f"SELECT * FROM ngos {sql_where} ORDER BY {order} LIMIT ? OFFSET ?",
                           [*args, limit, offset]).fetchall()
    finally:
        con.close()
    return {"total": total, "items": [_item(r) for r in rows]}


def detail(cui):
    """The NGO with that tax ID and its yearly figures; {} when not listed."""
    con = _open()
    if con is None:
        return None
    try:
        r = con.execute("SELECT * FROM ngos WHERE cui = ? LIMIT 1", (cui,)).fetchone()
        if r is None:
            return {}
        years = [{CAMEL.get(k, k): y[k] for k in y.keys() if k != "cui"}
                 for y in con.execute("SELECT * FROM fin WHERE cui = ? ORDER BY year DESC", (cui,))]
    finally:
        con.close()
    return {**_item(r), "years": years}


def counties():
    con = _open()
    if con is None:
        return None
    try:
        return [{"county": c, "count": n} for c, n in con.execute(
            "SELECT county, count(*) FROM ngos WHERE county IS NOT NULL GROUP BY county ORDER BY county")]
    finally:
        con.close()


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else ""
    if cmd not in ("lookup", "build"):
        sys.exit(__doc__)
    t0 = time.time()
    try:
        if cmd == "lookup":
            n = lookup(set().union(*statements().values()))
            log(f"lookup done: {n:,} tax IDs in {(time.time() - t0) / 60:.0f} min")
        else:
            build()
    except Exception as e:
        log(f"FAILED: {e}")
        if os.path.exists(DB_PATH + ".tmp"):
            os.remove(DB_PATH + ".tmp")
        if not os.environ.get("PJ_QUIET"):
            quiet_run(["vb-notify", "Paianjenul NGO list refresh FAILED",
                       f"{e}. The old NGO list stays live; rerun the same command, "
                       f"ANAF answers already fetched are kept."])
        sys.exit(1)


if __name__ == "__main__":
    main()
