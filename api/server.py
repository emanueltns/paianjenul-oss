#!/usr/bin/env python3
"""Self-hosted company-data API for paianjenul.ro.

Replaces demoanaf.ro (free REST sunset 2026-08-21). Serves the exact JSON
shapes the investigate UI consumes, from onrc.db (monthly ONRC open data)
and financials.db (yearly bulk statements, financials.py, larger filers and
small firms alike); ANAF's still-free /bilant web service remains the
fallback for companies missing from the bulk files (banks, insurers, late
filers), cached in bilant_cache.db.

Endpoints (all under /api, shaped {success, data}):
  GET  /api/search?q=&limit=            company name or CUI search
  GET  /api/search/people?q=&limit=     person -> companies (legal reps, family-enterprise members)
  GET  /api/company/<cui>               company + administrators + ANAF fiscal status + EU branches
  GET  /api/company/<cui>/fiscal        ANAF VAT / inactive / e-Factura status (anaf_status.py)
  GET  /api/company/<cui>/courts        court cases from portal.just.ro (courts.py), cached a week
  GET  /api/company/<cui>/contracts     public contracts won in SEAP (procurement.py)
  GET  /api/company/<cui>/history       what changed month by month (history.py, Pro on the site)
  POST /api/company/batch {cuis:[..]}   -> {found:[company,...]}
  GET  /api/company/<cui>/balance/<yr>  ANAF bilant, one year
  GET  /api/company/<cui>/financials    ANAF bilant, recent years
  GET  /api/company/<cui>/risk          risk analysis (risk.py): register, ANAF, courts, peers
  GET  /api/stats/counties              firms per county, total + active
  GET  /api/search/advanced             county/CAEN/turnover/employee filters
  GET  /api/sanctions/search?q=&limit=  EU/UN/OFAC lists (sanctions.py builds them)
  GET  /api/companies/list?county=&caen=&status=&offset=  all live firms by county + CAEN (caen.py)
  GET  /api/person/portfolio?q=&cui=&key= a person's companies with latest figures and totals
  GET  /api/public/company/<cui>        public page facts (allow-listed fields)
  GET  /api/public/cuis?page=           sitemap page of indexable firms
  GET  /health                          unauthenticated liveness probe

GDPR suppression (suppress.py): a firm on the list is left out of every list
and its own routes answer 404; a person on the list is left out of person
search and portfolio, and shows on a company only as a role with no name.

Auth: X-Api-Key must match PAIANJENUL_API_KEY (only the Vercel proxy has
it); with the key unset every /api call answers 401. The listener stays on
127.0.0.1 and Tailscale Funnel is the public door. Stdlib only, same
reasoning as vb-notify: no venv to break.
"""
import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
import threading
import time
import unicodedata
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

import anaf_status
import courts
import flags
import history
import identity
import ngos
import risk
import suppress

BASE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE, "onrc.db")
FIN_PATH = os.path.join(BASE, "financials.db")
GEO_PATH = os.path.join(BASE, "geo.db")
REG_PATH = os.path.join(BASE, "registers.db")
PORT = int(os.environ.get("PORT", "8117"))
API_KEY = os.environ.get("PAIANJENUL_API_KEY", "")
PERSON_KEY_SECRET = os.environ.get("PERSON_KEY_SECRET", "").encode()


def person_identity(name, birth_date, birth_locality, birth_county):
    """(personKey, dated) for one reps row: see identity.person_identity."""
    return identity.person_identity(name, birth_date, birth_locality, birth_county, PERSON_KEY_SECRET)


def birth_place(locality, county):
    return ", ".join(x for x in (locality, county) if x) or None
BILANT_YEARS = list(range(time.localtime().tm_year - 1, 2019, -1))

_local = threading.local()


def db():
    if not hasattr(_local, "con"):
        con = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        if os.path.exists(FIN_PATH):   # advanced search joins across the files
            con.execute("ATTACH DATABASE ? AS findb", (f"file:{FIN_PATH}?mode=ro",))
        if os.path.exists(GEO_PATH):   # locality/county centroids, geo_build.py
            con.execute("ATTACH DATABASE ? AS geodb", (f"file:{GEO_PATH}?mode=ro",))
        # family-enterprise members and EU branches, registers.py
        _local.regs = os.path.exists(REG_PATH)
        if _local.regs:
            con.execute("ATTACH DATABASE ? AS regdb", (f"file:{REG_PATH}?mode=ro",))
        _local.con = con
    return _local.con


def big_filers_only(alias=""):
    """With small-firms switched off, the bulk financials answer as they did
    before the small-firm file was loaded: larger filers only, so a small
    firm drops out of explore and its card figures come from ANAF live."""
    return "" if flags.is_on("small-firms") else f" AND {alias}src = 'BL'"


def fin_db():
    """Local bulk-loaded yearly financials (financials.py); None until built."""
    if not hasattr(_local, "fin"):
        if os.path.exists(FIN_PATH):
            con = sqlite3.connect(f"file:{FIN_PATH}?mode=ro", uri=True, timeout=5)
            con.row_factory = sqlite3.Row
            _local.fin = con
        else:
            _local.fin = None
    return _local.fin


def cache_db():
    if not hasattr(_local, "cache"):
        con = sqlite3.connect(os.path.join(BASE, "bilant_cache.db"), timeout=10)
        con.execute("""CREATE TABLE IF NOT EXISTS bilant
            (cui INTEGER, year INTEGER, body TEXT, fetched_at INTEGER,
             PRIMARY KEY (cui, year))""")
        _local.cache = con
    return _local.cache


FISCAL_MAX_AGE = 7 * 86400


def anaf_db():
    """anaf_status.db: the backfill fills it, a card open refreshes one row."""
    if not hasattr(_local, "anaf"):
        con = anaf_status.open_db()
        con.row_factory = sqlite3.Row
        _local.anaf = con
    return _local.anaf


def fiscal_status(cui):
    """The cached ANAF fiscal row for the card; None when never checked or
    when the firm is filed under a CNP (never sent to ANAF)."""
    if not cui or cui > MAX_PUBLIC_CUI or not os.path.exists(anaf_status.DB_PATH):
        return None
    try:
        r = anaf_db().execute("SELECT * FROM status WHERE cui = ?", (cui,)).fetchone()
    except sqlite3.Error:
        return None
    if r is None:
        return None
    checked = time.strftime("%Y-%m-%d", time.localtime(r["checked_at"]))
    if not r["found"]:
        return {"found": False, "checkedAt": checked, "source": "ANAF"}
    return {"found": True,
            "vatRegistered": bool(r["vat"]), "vatSince": r["vat_since"],
            "vatUntil": r["vat_until"],
            # ANAF leaves the RTVAI flag on after it strikes a firm off the
            # VAT register (SCD IMPEX, 37573): only a VAT payer can use it.
            "vatOnCollection": bool(r["vat_cash"] and r["vat"]),
            "vatOnCollectionSince": r["vat_cash_since"],
            "splitVat": bool(r["split_vat"]),
            "inactive": bool(r["inactive"]), "inactiveSince": r["inactive_since"],
            "reactivatedOn": r["reactivated_on"],
            "eFactura": bool(r["efactura"]), "eFacturaSince": r["efactura_since"],
            "checkedAt": checked, "source": "ANAF"}


def refresh_fiscal(cui):
    """Make sure a card has an ANAF row. None yet: ask now, which costs the
    card at most ~8 s (2 s for its pacing turn, 6 s for the call). One over a
    week old: refresh in the background and show the cached one meanwhile.
    True when a new row was stored before returning."""
    if not cui or cui > MAX_PUBLIC_CUI:
        return False
    try:
        r = anaf_db().execute("SELECT checked_at FROM status WHERE cui = ?", (cui,)).fetchone()
    except sqlite3.Error:
        return False
    if r is None:
        return _fetch_fiscal(cui)
    if r[0] < time.time() - FISCAL_MAX_AGE:
        threading.Thread(target=_fetch_fiscal, args=(cui, True), daemon=True).start()
    return False


def _fetch_fiscal(cui, own_thread=False):
    try:
        answers = anaf_status.fetch([cui], timeout=6, max_wait=2)
        if answers:
            anaf_status.store(anaf_db(), answers)
            return True
    except Exception as e:
        print(f"[{time.strftime('%H:%M:%S')}] fiscal {cui}: {e}", flush=True)
    finally:
        if own_thread:   # Handler.finish never sees this thread
            con = _local.__dict__.pop("anaf", None)
            if con is not None:
                con.close()
    return False


def fts_query(q):
    """Prefix-match every token; FTS5 unicode61 folds diacritics for us."""
    tokens = re.findall(r"[\w]+", q, re.UNICODE)
    return " ".join(f'"{t}"*' for t in tokens[:8])


def firm_row_to_summary(r):
    return {"name": r["name"], "cui": r["cui"],
            "statusLabel": r["status"] or "N/A",
            "county": r["county"] or None}


def pick_firm(rows_):
    """Same CUI can appear on several registrations; prefer the live one."""
    if not rows_:
        return None
    for r in rows_:
        if r["status"] and "func" in r["status"].lower():
            return r
    return rows_[0]


def hidden_person(role, name):
    """A person on the suppression list, on a company's board. Every caller
    of this API shares one key, signed-in or not, so the name is withheld
    from all of them. The initials and the role stay so the board is not
    misread (owner, 2026-11-02: "if requested to hide, show initials also in
    pro"); the personKey goes, so the person cannot be followed to other
    firms."""
    return {"name": None, "initials": identity.initials(name), "role": role, "hidden": True}


def not_hidden(template):
    """SQL `template` with the firms on the suppression list as its {}
    placeholders, and their CUIs as arguments; ("", []) while the list is
    empty, so the hot queries stay as they were. Filtered in SQL rather than
    after the fetch, so page sizes, totals and hasMore stay exact."""
    hidden = sorted(suppress.hidden_firms())
    if not hidden:
        return "", []
    return template.format(",".join("?" * len(hidden))), hidden


def resolve_geo(con, county, locality):
    """Locality-precision centroid when known, else county centroid, else None.
    Map-view pins jitter same-locality companies client-side; this just
    returns the shared centroid, same as any other firm in that town."""
    if not county:
        return None
    try:
        if locality:
            row = con.execute(
                "SELECT lat, lng FROM geodb.locality_centroid WHERE county=? AND locality=?",
                (county, locality)).fetchone()
            if row:
                return {"lat": row["lat"], "lng": row["lng"], "precision": "locality"}
        row = con.execute(
            "SELECT lat, lng FROM geodb.county_centroid WHERE county=?", (county,)).fetchone()
    except sqlite3.OperationalError:
        # geo.db is optional (geo_build.py): without it a firm has no map position.
        return None
    if row:
        return {"lat": row["lat"], "lng": row["lng"], "precision": "county"}
    return None


REPS_COLS = "person, role, birth_date, birth_locality, birth_county"


def reps_of(con, reg):
    """Legal representatives, plus the members of a family enterprise, which
    ONRC publishes in a file of their own (registers.py)."""
    sql = f"SELECT {REPS_COLS} FROM reps WHERE reg = ?"
    if getattr(_local, "regs", False) and flags.is_on("family-members"):
        return con.execute(sql + f" UNION ALL SELECT {REPS_COLS} FROM regdb.if_reps "
                           "WHERE reg = ?", (reg, reg))
    return con.execute(sql, (reg,))


def eu_branches(con, reg):
    """Branches the firm registered in other EU states (registers.py)."""
    if not getattr(_local, "regs", False) or not flags.is_on("eu-branches"):
        return []
    return [{"country": b["country"] or None, "name": b["name"] or None,
             "euid": b["euid"] or None, "taxCode": b["tax_code"] or None}
            for b in con.execute("SELECT country, name, euid, tax_code FROM regdb.branches "
                                 "WHERE reg = ? ORDER BY country", (reg,))]


def full_company(r, con):
    admins, seen = [], set()
    for a in reps_of(con, r["reg"]):
        if not a["person"]:
            continue
        pkey, dated = person_identity(a["person"], a["birth_date"],
                                      a["birth_locality"], a["birth_county"])
        key = (pkey, (a["role"] or "").lower())
        if key not in seen:
            seen.add(key)
            role = (a["role"] or "administrator").capitalize()
            if suppress.is_person_hidden(pkey):
                admins.append(hidden_person(role, a["person"]))
                continue
            admins.append({"name": a["person"], "role": role,
                           "personKey": pkey, "dated": dated,
                           "birthPlace": birth_place(a["birth_locality"], a["birth_county"])})
    address = ", ".join(x for x in (r["street"], r["locality"], r["county"]) if x)
    geo = resolve_geo(con, r["county"], r["locality"])
    fiscal = fiscal_status(r["cui"]) if flags.is_on("anaf-status") else None
    caen = None
    fin = fin_db()
    if fin is not None and r["cui"]:
        try:
            row = fin.execute(f"SELECT caen FROM fin WHERE cui=?{big_filers_only()} "
                              "ORDER BY year DESC LIMIT 1", (r["cui"],)).fetchone()
            caen = row["caen"] if row else None
        except sqlite3.Error:
            pass
    return {"cui": r["cui"], "name": r["name"], "reg": r["reg"],
            "onrcStatusLabel": r["status"] or "N/A",
            "legalForm": r["form"] or None,
            "caenCode": caen,
            "address": address or None,
            "county": r["county"] or None, "locality": r["locality"] or None,
            "lat": geo["lat"] if geo else None, "lng": geo["lng"] if geo else None,
            "geoPrecision": geo["precision"] if geo else None,
            "registrationDate": r["reg_date"] or None,
            "vatRegistered": fiscal["vatRegistered"] if fiscal and fiscal["found"] else None,
            "inactive": fiscal["inactive"] if fiscal and fiscal["found"] else None,
            "fiscal": fiscal,
            "euBranches": eu_branches(con, r["reg"]),
            "administrators": admins}


FIRM_SELECT = """SELECT f.rowid, f.reg, f.name, f.cui, f.reg_date, f.form,
    f.county, f.locality, f.street, s.label AS status
    FROM firms f LEFT JOIN stare s ON s.reg = f.reg"""


def get_company(con, cui):
    if suppress.is_firm_hidden(cui):
        return None
    rows_ = con.execute(FIRM_SELECT + " WHERE f.cui = ?", (cui,)).fetchall()
    r = pick_firm(rows_)
    return full_company(r, con) if r else None


def search_companies(con, q, limit):
    if q.isdigit():
        if suppress.is_firm_hidden(int(q)):
            return []
        rows_ = con.execute(FIRM_SELECT + " WHERE f.cui = ?", (int(q),)).fetchall()
        return [firm_row_to_summary(r) for r in rows_[:limit]]
    match = fts_query(q)
    if not match:
        return []
    hide_sql, hide_args = not_hidden(" AND f.cui NOT IN ({})")
    rows_ = con.execute(
        FIRM_SELECT + f""" JOIN fts_firms ft ON ft.rowid = f.rowid
        WHERE fts_firms MATCH ?{hide_sql}
        ORDER BY (s.label IS NOT 'În funcțiune'), bm25(fts_firms), length(f.name)
        LIMIT ?""", (match, *hide_args, limit)).fetchall()
    return [firm_row_to_summary(r) for r in rows_]


def name_rank(person, wanted):
    """0 when the name is the searched words and nothing else, in any order;
    1 when it holds every searched word whole; 2 when a word only starts
    with a searched one ("MUNTEANU PETRUTA" for "muntean petru")."""
    words = re.findall(r"\w+", _ascii(person))
    if sorted(words) == sorted(wanted):
        return 0
    return 1 if all(w in words for w in wanted) else 2


def search_people(con, q, limit):
    match = fts_query(q)
    if not match:
        return []
    # The cap takes the shortest names first: a name made of the searched
    # words alone is the shortest one that can match. Unordered, the cap cut
    # 67 of the 268 "POP IOAN" rows and a result page of 10 for "Muntean
    # Petru" held no MUNTEAN PETRU (2026-12-21).
    sql = """SELECT r.person, r.role, r.birth_date, r.birth_locality,
                  r.birth_county, f.cui AS company_cui, f.name AS company_name,
                  s.label AS company_status
           FROM (SELECT ft.rowid AS id FROM {fts}(?) ft
                 JOIN {table} r0 ON r0.rowid = ft.rowid
                 ORDER BY length(r0.person), ft.rowid LIMIT 2000) hit
           JOIN {table} r ON r.rowid = hit.id
           JOIN firms f ON f.reg = r.reg LEFT JOIN stare s ON s.reg = f.reg
           ORDER BY length(r.person), r.rowid"""
    rows_ = con.execute(sql.format(fts="fts_reps", table="reps"), (match,)).fetchall()
    if getattr(_local, "regs", False) and flags.is_on("family-members"):
        rows_ += con.execute(sql.format(fts="regdb.fts_if_reps", table="regdb.if_reps"),
                             (match,)).fetchall()
    people = {}
    hidden_firms, hidden_people = suppress.hidden_firms(), suppress.hidden_people()
    for r in rows_:
        if not r["company_cui"] or r["company_cui"] in hidden_firms:
            continue
        # One person, one key: see person_identity (found 2026-10-05, one
        # administrator split into 20 people by name order and time suffix).
        key, dated = person_identity(r["person"], r["birth_date"],
                                     r["birth_locality"], r["birth_county"])
        if key in hidden_people:
            continue
        p = people.setdefault(key, {
            "name": r["person"], "personKey": key, "dated": dated,
            "birthPlace": birth_place(r["birth_locality"], r["birth_county"]),
            "companies": []})
        if not any(c["companyCui"] == r["company_cui"] for c in p["companies"]):
            p["companies"].append({"companyCui": r["company_cui"],
                                   "companyName": r["company_name"],
                                   "statusLabel": r["company_status"] or None,
                                   "role": (r["role"] or "administrator").capitalize()})
    wanted = re.findall(r"\w+", _ascii(q))[:8]
    return sorted(people.values(), key=lambda p: name_rank(p["name"], wanted))[:limit]


CAEN_PATH = os.path.join(BASE, "caen.db")


def _ascii(text):
    s = unicodedata.normalize("NFKD", text or "")
    return "".join(c for c in s if not unicodedata.combining(c)).lower().strip()


def caen_db():
    """onrc.db with caen.db attached (caen.py builds it monthly); None until
    the first build."""
    if not hasattr(_local, "caen"):
        if not os.path.exists(CAEN_PATH):
            return None
        con = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        con.execute("ATTACH DATABASE ? AS caendb", (f"file:{CAEN_PATH}?mode=ro",))
        if os.path.exists(FIN_PATH):
            con.execute("ATTACH DATABASE ? AS findb", (f"file:{FIN_PATH}?mode=ro",))
        _local.caen = con
    return _local.caen


_counties = {"file": None, "names": {}}
_counties_lock = threading.Lock()


def county_names(con):
    """ASCII key to county as ONRC spells it ("timis" -> "Timiş"). Read once
    per onrc.db file, not per thread: every request runs on a fresh thread,
    and the scan of 3.4M firms costs 0.7 s of CPU (2026-11-25). refresh.py
    swaps the file with os.replace, so a new inode or mtime reads it again."""
    st = os.stat(DB_PATH)
    file = (st.st_ino, st.st_mtime_ns)
    with _counties_lock:
        if _counties["file"] != file:
            _counties["names"] = {_ascii(r[0]): r[0] for r in
                                  con.execute("SELECT DISTINCT county FROM firms WHERE county IS NOT NULL")}
            _counties["file"] = file
        return _counties["names"]


def list_companies(qs, limit):
    """Every live company in a county authorised for a CAEN code or prefix.
    Authorised activities are not the main activity; where the bulk
    statements name a main activity it is returned so callers can tell."""
    con = caen_db()
    if con is None:
        return None
    caen = (qs.get("caen", [""])[0]).strip()
    if not re.fullmatch(r"\d{2,4}", caen):
        raise ValueError("caen: 2 to 4 digits")
    county_in = (qs.get("county", [""])[0]).strip()
    county = None
    if county_in:
        key = _ascii(county_in)
        key = {"bucuresti": "bucuresti", "municipiul bucuresti": "bucuresti"}.get(key, key)
        county = county_names(con).get(key)
        if county is None:
            raise ValueError(f"unknown county: {county_in}")
    active_only = (qs.get("status", ["active"])[0]) != "all"
    offset = min(max(qs_int(qs, "offset") or 0, 0), 100000)
    where = ["a.code LIKE ?"]
    args = [caen + "%"]
    if county:
        where.insert(0, "a.county = ?")
        args.insert(0, county)
    hide_sql, hide_args = not_hidden("a.reg NOT IN (SELECT reg FROM firms WHERE cui IN ({}))")
    if hide_sql:
        where.append(hide_sql)
        args += hide_args
    cte = f"""WITH m AS (SELECT a.reg, group_concat(DISTINCT a.code) AS codes
                 FROM caendb.act a WHERE {' AND '.join(where)} GROUP BY a.reg)"""
    status_sql = "AND s.label = 'În funcțiune'" if active_only else ""
    total = con.execute(f"""{cte} SELECT count(*) FROM m JOIN stare s ON s.reg = m.reg
                            WHERE 1=1 {status_sql}""" if active_only else f"{cte} SELECT count(*) FROM m",
                        args).fetchone()[0]
    rows_ = con.execute(f"""{cte}
        SELECT f.name, f.cui, f.county, f.locality, f.form, s.label AS status, m.codes
        FROM m JOIN firms f ON f.reg = m.reg LEFT JOIN stare s ON s.reg = f.reg
        WHERE f.cui IS NOT NULL {status_sql}
        ORDER BY f.name LIMIT ? OFFSET ?""", (*args, limit, offset)).fetchall()
    out = []
    for r in rows_:
        main = None
        try:
            hit = con.execute(f"SELECT caen FROM findb.fin WHERE cui = ?{big_filers_only()} "
                              "ORDER BY year DESC LIMIT 1",
                              (r["cui"],)).fetchone()
            main = hit["caen"] if hit else None
        except sqlite3.Error:
            pass
        out.append({"name": r["name"], "cui": r["cui"], "county": r["county"],
                    "locality": r["locality"], "legalForm": r["form"],
                    "statusLabel": r["status"] or "N/A",
                    "authorisedCodes": sorted(set((r["codes"] or "").split(",")))[:10],
                    "mainCaen": main})
    return {"rows": out, "total": total, "offset": offset,
            "hasMore": offset + len(out) < total, "county": county, "caen": caen}


def key_figures(indicators):
    """Turnover, net result and employees read by indicator NAME. The codes
    mean different things per statement form: on the IFN form I13 is
    provisions and I20 the profit after tax, which once printed 52 million
    employees for a leasing company."""
    named = [(_ascii(i.get("name") or ""), i.get("value")) for i in indicators]

    def find(pattern):
        for n, v in named:
            if re.search(pattern, n):
                return v
        return None
    # Spellings seen: "Profit net", "Profitul net", "Pierdere neta" (bulk and
    # live forms); the IFN form has one signed "... pierdere aferent/a
    # exercitiului" line instead.
    profit, loss = find(r"^profit(ul)? net"), find(r"^pierdere(a)? neta")
    if profit is not None or loss is not None:
        net = (profit or 0) - (loss or 0)
    else:
        net = find(r"pierdere aferent.*exercitiului")
    return {"turnover": find(r"cifra de afaceri"), "netResult": net,
            "employees": find(r"salariati")}


def person_portfolio(q, anchor_cui, person_key=""):
    """The companies one person administers, with each company's latest
    filed figures and the totals. The figures are the companies' results,
    not the person's income. With anchor_cui, only the person record that
    holds that company; otherwise every namesake record separately."""
    # A common name has hundreds of namesakes ("POPESCU ION": 249 rows on
    # 2026-12-21), so the one asked for by key or firm is looked up among all
    # of them, not among the first 30.
    groups = search_people(db(), q, 2000 if person_key or anchor_cui else 30)
    if person_key:
        groups = [g for g in groups if g["personKey"] == person_key]
    elif anchor_cui:
        groups = [g for g in groups if any(c["companyCui"] == anchor_cui for c in g["companies"])]
    latest = None
    fin = fin_db()
    if fin is not None:
        latest = fin.execute("SELECT max(year) FROM fin").fetchone()[0]
    years = [y for y in (latest, (latest or 0) - 1) if y] or BILANT_YEARS[:2]

    def figures(cui):
        for y in years:
            row = local_bilant(cui, y)
            if row is None:
                try:
                    row = bilant_to_year(fetch_bilant(cui, y))
                except Exception:
                    row = None
            if row:
                f = key_figures(row["indicators"])
                if any(v for v in f.values()):
                    return {"year": y, **f}
        return None

    out = []
    for g in groups[:5]:
        companies = g["companies"][:40]
        with ThreadPoolExecutor(max_workers=6) as pool:
            figs = list(pool.map(lambda c: figures(c["companyCui"]), companies))
        rows_ = []
        for c, f in zip(companies, figs):
            firm = get_company(db(), c["companyCui"])
            rows_.append({"cui": c["companyCui"], "name": c["companyName"], "role": c["role"],
                          "statusLabel": firm["onrcStatusLabel"] if firm else None,
                          "figures": f})
        with_fig = [r["figures"] for r in rows_ if r["figures"]]
        out.append({"name": g["name"], "personKey": g["personKey"], "birthPlace": g["birthPlace"], "companies": rows_,
                    "totals": {"companies": len(rows_), "withFigures": len(with_fig),
                               "turnover": sum(f["turnover"] or 0 for f in with_fig),
                               "netResult": sum(f["netResult"] or 0 for f in with_fig),
                               "employees": sum(f["employees"] or 0 for f in with_fig)}})
    return out


PROC_PATH = os.path.join(BASE, "procurement.db")


def proc_db():
    """Public procurement contracts (procurement.py); None until built."""
    if not hasattr(_local, "proc"):
        _local.proc = None
        if os.path.exists(PROC_PATH):
            con = sqlite3.connect(f"file:{PROC_PATH}?mode=ro", uri=True, timeout=5)
            con.row_factory = sqlite3.Row
            _local.proc = con
    return _local.proc


def company_contracts(cui, limit=20):
    """Contracts a firm won in SEAP procedures. A consortium win is one row
    per member, each with the full value, so `partners` says how many others
    share it and valueAlone counts only the contracts won alone."""
    con = proc_db()
    if con is None or not cui or cui > MAX_PUBLIC_CUI:
        return None
    rows = con.execute("""
        SELECT c.*, (SELECT count(*) FROM contract p
                     WHERE p.award_notice = c.award_notice AND p.contract_no IS c.contract_no
                       AND p.lot IS c.lot) - 1 AS partners
        FROM contract c WHERE c.winner_cui = ?
        ORDER BY c.contract_date DESC, c.award_date DESC""", (cui,)).fetchall()
    quarters = [r[0] for r in con.execute("SELECT src FROM proc_meta ORDER BY src")]
    by_auth, by_year = {}, {}
    for r in rows:
        a = by_auth.setdefault(r["authority_cui"] or r["authority"],
                               {"name": r["authority"], "cui": r["authority_cui"],
                                "contracts": 0, "value": 0.0})
        a["contracts"] += 1
        a["value"] += r["value_ron"] or 0
        y = by_year.setdefault((r["contract_date"] or r["src"])[:4], {"contracts": 0, "value": 0.0})
        y["contracts"] += 1
        y["value"] += r["value_ron"] or 0
    return {
        "contracts": len(rows),
        "value": round(sum(r["value_ron"] or 0 for r in rows), 2),
        "valueAlone": round(sum(r["value_ron"] or 0 for r in rows if not r["partners"]), 2),
        "inConsortium": sum(1 for r in rows if r["partners"]),
        "authorities": len(by_auth),
        "topAuthorities": sorted(by_auth.values(), key=lambda a: -a["value"])[:5],
        "byYear": [{"year": y, **v} for y, v in sorted(by_year.items(), reverse=True)],
        "latest": [{"date": r["contract_date"] or r["award_date"], "authority": r["authority"],
                    "authorityCui": r["authority_cui"], "object": r["cpv_name"], "cpv": r["cpv"],
                    "type": r["contract_type"], "procedure": r["procedure"],
                    "value": r["value_ron"], "partners": r["partners"],
                    "awardNotice": r["award_notice"], "contractNo": r["contract_no"]}
                   for r in rows[:limit]],
        "coverage": {"from": quarters[0] if quarters else None,
                     "to": quarters[-1] if quarters else None, "quarters": quarters},
        "source": "SEAP (e-licitatie.ro), via data.gov.ro"}


SANCTIONS_PATH = os.path.join(BASE, "sanctions.db")
# Legal-form and filler words carry no identity: "DANTE INTERNATIONAL SA"
# must not match a listed "XYZ SA" on "sa".
SANCTION_STOP = {"sa", "srl", "sc", "pfa", "ii", "if", "snc", "scs", "ra", "ltd", "llc", "inc",
                 "co", "company", "corp", "corporation", "jsc", "pjsc", "ojsc", "cjsc", "ooo",
                 "zao", "oao", "gmbh", "ag", "bv", "nv", "plc", "limited", "the", "of", "and",
                 "de", "si", "al", "el", "bin", "ibn"}


def _sanction_tokens(text):
    s = unicodedata.normalize("NFKD", text or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).lower()
    return [t for t in re.findall(r"[a-z0-9]+", s) if t not in SANCTION_STOP and len(t) > 1]


def sanctions_db():
    if not hasattr(_local, "sanc"):
        if not os.path.exists(SANCTIONS_PATH):
            return None
        con = sqlite3.connect(f"file:{SANCTIONS_PATH}?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        _local.sanc = con
    return _local.sanc


def search_sanctions(q, limit):
    """Listed entries whose name matches q as a token set (order-free, so
    "Ivan Petrov" finds "PETROV, Ivan"). A hit needs every token of the
    shorter name inside the longer one, at least two shared words (or two
    identical one-word names) and a Jaccard overlap of at least 0.5."""
    con = sanctions_db()
    if con is None:
        return None
    qt = set(_sanction_tokens(q))
    if not qt:
        return {"matches": [], "lists": {}}
    match = " OR ".join(f'"{t}"' for t in qt)
    rows_ = con.execute("""SELECT n.entry_id, n.name, n.norm FROM fts_names f
                           JOIN names n ON n.rowid = f.rowid
                           WHERE fts_names MATCH ? LIMIT 3000""", (match,)).fetchall()
    best = {}
    for r in rows_:
        nt = set(t for t in r["norm"].split() if t not in SANCTION_STOP and len(t) > 1)
        if not nt:
            continue
        inter = qt & nt
        small = qt if len(qt) <= len(nt) else nt
        if small - inter:
            continue
        # Lists carry one-word aliases ("Vladimir", "International"); one
        # shared word is a match only when both names are that one word.
        if len(inter) < 2 and not (len(qt) == 1 and len(nt) == 1):
            continue
        score = len(inter) / len(qt | nt)
        if score < 0.5:
            continue
        prev = best.get(r["entry_id"])
        if prev is None or score > prev[0]:
            best[r["entry_id"]] = (score, r["name"])
    ranked = sorted(best.items(), key=lambda kv: -kv[1][0])[:limit]
    out = []
    for entry_id, (score, matched) in ranked:
        e = con.execute("SELECT list, ref, kind, program, name FROM entries WHERE id = ?", (entry_id,)).fetchone()
        out.append({"list": e["list"], "ref": e["ref"], "kind": e["kind"], "program": e["program"],
                    "name": e["name"], "matchedName": matched, "score": round(score, 2)})
    meta = dict(con.execute("SELECT key, value FROM meta").fetchall())
    return {"matches": out, "builtAt": meta.get("built_at"),
            "lists": {k[6:]: int(v) for k, v in meta.items() if k.startswith("count_")}}


_county_stats = {"lock": threading.Lock(), "data": None}
COUNTY_CACHE = os.path.join(BASE, "county_stats.json")


def county_stats(con):
    """Firms per county with active counts. The aggregate walks all 4.2M
    rows (~30s), so it is computed once per db build: cached to disk keyed
    on onrc.db's mtime, warmed by a daemon thread at startup."""
    with _county_stats["lock"]:
        if _county_stats["data"] is not None:
            return _county_stats["data"]
        db_stamp = int(os.stat(DB_PATH).st_mtime)
        try:
            with open(COUNTY_CACHE) as f:
                cached = json.load(f)
            if cached.get("stamp") == db_stamp:
                _county_stats["data"] = cached["data"]
                return _county_stats["data"]
        except (OSError, ValueError):
            pass
        rows_ = con.execute("""
            SELECT f.county, count(*) AS total,
                   sum(s.label = 'În funcțiune') AS active
            FROM firms f LEFT JOIN stare s ON s.reg = f.reg
            WHERE f.county != '' GROUP BY f.county
            ORDER BY total DESC""").fetchall()
        _county_stats["data"] = [
            {"county": r["county"], "total": r["total"],
             "active": r["active"] or 0} for r in rows_]
        tmp = COUNTY_CACHE + ".tmp"
        with open(tmp, "w") as f:
            json.dump({"stamp": db_stamp, "data": _county_stats["data"]}, f)
        os.replace(tmp, COUNTY_CACHE)
    return _county_stats["data"]


# Each fin sort matches an index financials.py builds (idx_fin_turnover,
# idx_fin_staff, idx_fin_net) expression for expression, so the ranking walks
# the index and stops at the page. Name has no index and sorts in full.
ADV_SORTS = {"turnover": "fi.i13", "employees": "fi.i20",
             "profit": "(COALESCE(fi.i18,0) - COALESCE(fi.i19,0))",
             "name": "f.name"}


def qs_int(qs, key):
    v = (qs.get(key, [""])[0]).strip()
    return int(v) if re.fullmatch(r"-?\d+", v) else None


def search_advanced(con, qs, limit):
    """Ranked company table: walk the per-year fin rows in sort order and
    join each CUI to its one preferred registration, the live one first (the
    SQL twin of pick_firm). With the small firms loaded a year holds ~918k
    rows, so joining all of them before ranking took 10-18 s; picking the
    registration per row lets LIMIT stop the walk. The county filter applies
    to that registration, so a firm that moved away no longer shows under
    its old, struck-off county."""
    fin = fin_db()
    if fin is None:
        return {"rows": [], "year": None, "hasMore": False}
    year = qs_int(qs, "year")
    if year is None:
        year = fin.execute("SELECT max(year) FROM fin").fetchone()[0]
    where, args = ["fi.year = ?" + big_filers_only("fi.")], [year]
    county = (qs.get("county", [""])[0]).strip()
    if county:
        # ONRC spells counties with cedilla forms (Timiş); accept the
        # comma-below standard (Timiș) callers are likely to send.
        county = county.translate(str.maketrans("șțȘȚ", "şţŞŢ"))
        where.append("f.county = ?")
        args.append(county)
    caen = (qs.get("caen", [""])[0]).strip()
    if re.fullmatch(r"\d{1,4}", caen):
        where.append("fi.caen LIKE ?")
        args.append(caen + "%")
    hide_sql, hide_args = not_hidden("fi.cui NOT IN ({})")
    if hide_sql:
        where.append(hide_sql)
        args += hide_args
    for key, expr in (("minTurnover", "fi.i13 >= ?"), ("maxTurnover", "fi.i13 <= ?"),
                      ("minEmployees", "fi.i20 >= ?"), ("maxEmployees", "fi.i20 <= ?")):
        v = qs_int(qs, key)
        if v is not None:
            where.append(expr)
            args.append(v)
    sort = ADV_SORTS.get((qs.get("sort", ["turnover"])[0]), ADV_SORTS["turnover"])
    direction = "ASC" if (qs.get("order", ["desc"])[0]).lower() == "asc" else "DESC"
    offset = min(max(qs_int(qs, "offset") or 0, 0), 5000)
    rows_ = con.execute(f"""
        SELECT f.name AS name, fi.cui AS cui, f.county AS county,
               f.locality AS locality, f.form AS form,
               s.label AS status, fi.caen AS caen,
               fi.i13 AS turnover, fi.i18 AS profit, fi.i19 AS loss,
               fi.i20 AS employees
        FROM findb.fin fi
        JOIN firms f ON f.rowid = (
            SELECT f2.rowid FROM firms f2 LEFT JOIN stare s2 ON s2.reg = f2.reg
            WHERE f2.cui = fi.cui
            ORDER BY (s2.label IS NOT 'În funcțiune'), f2.rowid LIMIT 1)
        LEFT JOIN stare s ON s.reg = f.reg
        WHERE {' AND '.join(where)}
        ORDER BY {sort} {direction} LIMIT ? OFFSET ?""",
        (*args, limit + 1, offset)).fetchall()
    data = [{"name": r["name"], "cui": r["cui"], "county": r["county"],
             "locality": r["locality"], "legalForm": r["form"],
             "statusLabel": r["status"] or "N/A", "caen": r["caen"],
             "turnover": r["turnover"], "employees": r["employees"],
             "netResult": (r["profit"] or 0) - (r["loss"] or 0)}
            for r in rows_[:limit]]
    return {"rows": data, "year": year, "hasMore": len(rows_) > limit,
            "offset": offset}


def fetch_bilant(cui, year):
    """ANAF's free yearly-financials endpoint; cached because it is static."""
    if cui > MAX_PUBLIC_CUI:   # a holder's CNP, which ANAF must never be asked about
        return {}
    cache = cache_db()
    hit = cache.execute("SELECT body, fetched_at FROM bilant WHERE cui=? AND year=?",
                        (cui, year)).fetchone()
    if hit:
        body, age = hit[0], time.time() - hit[1]
        parsed = json.loads(body)
        if parsed.get("i") or age < 3 * 86400:   # empty answers retry after 3d
            return parsed
    req = urllib.request.Request(
        f"https://webservicesp.anaf.ro/bilant?an={year}&cui={cui}",
        headers={"User-Agent": "paianjenul-api/1.0", "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=25) as resp:
        parsed = json.loads(resp.read().decode("utf-8"))
    cache.execute("INSERT OR REPLACE INTO bilant VALUES (?,?,?,?)",
                  (cui, year, json.dumps(parsed), int(time.time())))
    cache.commit()
    return parsed


def local_bilant(cui, year):
    """Bulk-loaded yearly financials, shaped like bilant_to_year(); None on
    miss (young years are partial until the ministry republishes) so the
    caller falls back to the live ANAF fetch."""
    fin = fin_db()
    if fin is None:
        return None
    try:
        r = fin.execute(f"SELECT * FROM fin WHERE cui=? AND year=?{big_filers_only()}",
                        (cui, year)).fetchone()
        if r is None:
            return None
        names = getattr(_local, "ind_names", None)
        if names is None:
            names = dict(fin.execute("SELECT code, name FROM indicator_names"))
            _local.ind_names = names
        firm = db().execute(
            "SELECT name FROM firms WHERE cui=? LIMIT 1", (cui,)).fetchone()
        return {"year": year, "cui": cui,
                "company": firm["name"] if firm else None,
                "caen": r["caen"], "caenName": None,
                "indicators": [{"code": c, "name": names.get(c),
                                "value": r[c.lower()] or 0}
                               for c in (f"I{n}" for n in range(1, 21))]}
    except sqlite3.Error:
        return None


def company_years(cui):
    """Every filed year in BILANT_YEARS, newest first: the bulk file, then
    ANAF live for the years it lacks. Also the years whose live lookup
    failed, which are unknown rather than not filed."""
    got = {y: local_bilant(cui, y) for y in BILANT_YEARS}
    misses = [y for y in BILANT_YEARS if got[y] is None]
    failed = set()

    def live(y):
        # one flaky ANAF year must not sink locally-served ones
        try:
            return bilant_to_year(fetch_bilant(cui, y))
        except Exception:
            failed.add(y)
            return None
    if misses:
        with ThreadPoolExecutor(max_workers=5) as pool:
            got.update(zip(misses, pool.map(live, misses)))
    return [got[y] for y in BILANT_YEARS if got[y]], failed


RISK_COURTS_WAIT = 3.0   # a first court lookup reads 'pending'; the site asks again


def company_risk(cui, firm):
    """risk.assess() for one firm. The fiscal refresh (up to ~8 s for a firm
    ANAF was never asked about) and the court lookup run beside the yearly
    figures, so the answer costs the slowest of the three, not their sum."""
    def fiscal():
        if not flags.is_on("anaf-status"):
            return None
        refresh_fiscal(cui)
        return fiscal_status(cui) or {}

    def cases():
        if not flags.is_on("court-cases") or not firm["name"]:
            return None
        try:
            # every case, not the card's first 30: an insolvency case without
            # a hearing ahead sorts below all the ones with
            return courts.lookup(cui, firm["name"], wait=RISK_COURTS_WAIT, limit=100000)
        except Exception as e:
            print(f"[{time.strftime('%H:%M:%S')}] risk courts {cui}: {e}", flush=True)
            return {"status": "error"}
    with ThreadPoolExecutor(max_workers=2) as pool:
        f_fiscal, f_cases = pool.submit(fiscal), pool.submit(cases)
        years, failed = company_years(cui)
        fiscal_row, court_rows = f_fiscal.result(), f_cases.result()
    facts = {"form": firm["form"], "regDate": firm["reg_date"], "label": firm["status"],
             # small-firms off hides most filings, so a gap would be invented
             "filings": flags.is_on("small-firms")}
    return risk.assess(facts, years, failed, fiscal_row, court_rows, risk.bench())


def bilant_to_year(parsed):
    if not parsed.get("i"):
        return None
    return {"year": parsed["an"], "cui": parsed["cui"],
            "company": parsed.get("deni") or None,
            "caen": parsed.get("caen") or None,
            "caenName": parsed.get("den_caen") or None,
            "indicators": [{"code": i["indicator"],
                            "name": i.get("val_den_indicator"),
                            "value": i.get("val_indicator")} for i in parsed["i"]]}


# Public company pages (/firma/<cui>-<slug> on the site). Everything below
# feeds pages that crawlers index, so the output is an allow-list: reps also
# holds birth date, birth place and residence, and none of that may appear.
PUBLIC_YEARS = 5
PUBLIC_LIVE_YEARS = 3      # newest years fetched from ANAF when not held locally
PUBLIC_SIMILAR = 8
SITEMAP_PAGE = 50000
NOT_INDEXED_STATUS = "Radiată"
SUPPRESS_PATH = os.path.join(BASE, "public_suppress.txt")
_caen_names = None


def caen_label(code, year):
    """Statements up to 2024 use CAEN Rev.2; 2025 filings mix Rev.2 and
    Rev.3, so a 2025 code is named only when one revision knows it."""
    global _caen_names
    if _caen_names is None:
        with open(os.path.join(BASE, "caen_names.json"), encoding="utf-8") as f:
            _caen_names = json.load(f)
    rev2, rev3 = _caen_names["2"].get(code), _caen_names["3"].get(code)
    if year <= 2024:
        return rev2
    if rev2 and rev3:
        return rev2 if rev2 == rev3 else None
    return rev2 or rev3


def suppressed_names():
    """Normalized names of administrators who objected (GDPR Art. 21), one
    per line; read per request so an edit applies without a restart."""
    try:
        with open(SUPPRESS_PATH, encoding="utf-8") as f:
            return {" ".join(sorted(_ascii(line).split())) for line in f if line.strip()}
    except FileNotFoundError:
        return set()


def data_as_of():
    """The day onrc.db was built from ONRC's monthly drop, which the firm page
    prints as the date its data is current to. The file records no package
    name (see archive.py), so its build time is the honest date."""
    return time.strftime("%Y-%m-%d", time.gmtime(os.path.getmtime(DB_PATH)))


def public_financials(cui):
    out = []
    for i, y in enumerate(BILANT_YEARS):
        row = local_bilant(cui, y)
        if row is None and i < PUBLIC_LIVE_YEARS:
            try:
                row = bilant_to_year(fetch_bilant(cui, y))
            except Exception:
                row = None
        if row:
            f = key_figures(row["indicators"])
            if any(v for v in f.values()):
                out.append({"year": y, "caen": row.get("caen"), **f})
        if len(out) >= PUBLIC_YEARS:
            break
    return out


# A real CUI has at most 10 digits; ONRC files some sole traders under their
# 13-digit CNP (personal ID), which must never reach a public page or URL.
MAX_PUBLIC_CUI = 9_999_999_999

# ONRC files ~122k sole traders under the owner's 13-digit CNP instead of a
# CUI. A CNP encodes sex, birth date and county of birth, so it never leaves
# this API: send_json swaps it for a keyed token ("PF" + 16 base32 chars) and
# every lookup accepts the token back. Keyed, because an unkeyed hash of a CNP
# is brute-forced in minutes. The swap goes by key, never by value shape: a
# turnover in lei runs to 13 digits too. Raw CNPs are still accepted as input
# (stored watch rows); the public site refuses them before they get here.
CUI_KEYS = ("cui", "companyCui")
PF_TOKEN_RE = re.compile(r"PF[A-Z2-7]{16}")
_pf = {"mtime": None, "map": {}}
_pf_lock = threading.Lock()


def pf_token(cui):
    if not PERSON_KEY_SECRET:
        raise RuntimeError("PERSON_KEY_SECRET is not set")
    mac = hmac.new(PERSON_KEY_SECRET, b"pf:" + str(cui).encode(), hashlib.sha256).digest()
    return "PF" + base64.b32encode(mac).decode()[:16]


def pf_lookup(token):
    # Rebuilt when refresh.py swaps onrc.db in, so a new month's sole
    # traders resolve without a restart.
    mtime = os.path.getmtime(DB_PATH)
    with _pf_lock:
        if _pf["mtime"] != mtime:
            con = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
            try:
                rows = con.execute("SELECT cui FROM firms WHERE cui > ?",
                                   (MAX_PUBLIC_CUI,)).fetchall()
            finally:
                con.close()
            _pf["map"] = {pf_token(c): c for (c,) in rows}
            _pf["mtime"] = mtime
        return _pf["map"].get(token)


def parse_cui(v):
    s = str(v or "").strip()
    if s.isdigit():
        return int(s)
    if PF_TOKEN_RE.fullmatch(s):
        return pf_lookup(s)
    return None


def is_cnp(v):
    if isinstance(v, str) and v.isdigit():
        v = int(v)
    return isinstance(v, int) and not isinstance(v, bool) and v > MAX_PUBLIC_CUI


def scrub_cnp(obj):
    if isinstance(obj, dict):
        return {k: (pf_token(v) if k in CUI_KEYS and is_cnp(v) else scrub_cnp(v))
                for k, v in obj.items()}
    if isinstance(obj, list):
        return [scrub_cnp(x) for x in obj]
    return obj


def public_company(cui):
    if cui > MAX_PUBLIC_CUI or suppress.is_firm_hidden(cui):
        return None
    con = db()
    r = pick_firm(con.execute(FIRM_SELECT + " WHERE f.cui = ?", (cui,)).fetchall())
    if r is None:
        return None
    hidden = suppressed_names()
    admins, seen = [], set()
    for a in con.execute(f"SELECT {REPS_COLS} FROM reps WHERE reg = ?", (r["reg"],)):
        if not a["person"]:
            continue
        norm = " ".join(sorted(_ascii(a["person"]).split()))
        role = (a["role"] or "administrator").capitalize()
        if norm in hidden:
            continue
        pkey, _ = person_identity(a["person"], a["birth_date"],
                                  a["birth_locality"], a["birth_county"])
        if suppress.is_person_hidden(pkey):
            # By key, not name, so a visible namesake with the same role
            # still shows.
            entry, key = hidden_person(role, a["person"]), (pkey, role.lower())
        else:
            entry, key = {"name": a["person"], "role": role}, (norm, role.lower())
        if key in seen:
            continue
        seen.add(key)
        admins.append(entry)
    fin = public_financials(r["cui"])
    caen = None
    for row in sorted(fin, key=lambda x: (x["year"] > 2024, -x["year"])):
        if row.get("caen"):
            code = str(row["caen"]).zfill(4)
            caen = {"code": code, "label": caen_label(code, row["year"])}
            break
    similar = []
    cc = caen_db()
    if cc is not None and caen and r["county"]:
        hide_sql, hide_args = not_hidden(" AND f.cui NOT IN ({})")
        for s in cc.execute(f"""SELECT DISTINCT f.cui, f.name FROM caendb.act a
                JOIN firms f ON f.reg = a.reg JOIN stare s ON s.reg = a.reg
                WHERE a.county = ? AND a.code = ? AND s.label = 'În funcțiune'
                  AND f.cui IS NOT NULL AND f.cui != ?{hide_sql} LIMIT ?""",
                (r["county"], caen["code"], r["cui"], *hide_args, PUBLIC_SIMILAR)):
            similar.append({"cui": s["cui"], "name": s["name"]})
    return {"cui": r["cui"], "name": r["name"], "reg": r["reg"],
            "status": r["status"] or None,
            "indexable": (r["status"] or "") != NOT_INDEXED_STATUS,
            "legalForm": r["form"] or None,
            "registrationDate": r["reg_date"] or None,
            "county": r["county"] or None, "locality": r["locality"] or None,
            "street": r["street"] or None,
            "caen": caen,
            "administrators": admins,
            "financials": [{k: row[k] for k in ("year", "turnover", "netResult", "employees")}
                           for row in fin],
            "similar": similar,
            "dataAsOf": data_as_of()}


PUBLIC_INDEX_PATH = os.path.join(BASE, "public_index.db")


def public_cuis(page):
    """One sitemap page of indexable firms, ordered by CUI, from the file
    public_index.py builds; None until the first build."""
    if not os.path.exists(PUBLIC_INDEX_PATH):
        return None
    hide_sql, hide_args = not_hidden(" AND cui NOT IN ({})")
    con = sqlite3.connect(f"file:{PUBLIC_INDEX_PATH}?mode=ro", uri=True)
    try:
        total = con.execute("SELECT max(id) FROM firms").fetchone()[0] or 0
        rows_ = con.execute(f"SELECT cui, name FROM firms WHERE id > ? AND id <= ?{hide_sql}",
                            (page * SITEMAP_PAGE, (page + 1) * SITEMAP_PAGE, *hide_args)).fetchall()
    finally:
        con.close()
    return {"page": page, "pages": -(-total // SITEMAP_PAGE), "total": total,
            "rows": [{"cui": c, "name": n} for c, n in rows_]}


class Handler(BaseHTTPRequestHandler):
    server_version = "paianjenul-api/1.0"

    def log_message(self, fmt, *args):
        # Person search and name screening carry a person's name in the query
        # string, so no log line keeps one (GDPR minimisation, task 922).
        line = re.sub(r"\?\S*", "", fmt % args)
        print(f"[{time.strftime('%H:%M:%S')}] {self.client_address[0]} {line}", flush=True)

    def finish(self):
        # ThreadingHTTPServer runs every request on a fresh thread, so the
        # per-thread connections are never reused, and dead threads do not
        # release them: open files hit the 1024 limit under crawler traffic
        # (2026-10-08). Close them before the thread exits.
        try:
            super().finish()
        finally:
            for name in ("con", "fin", "cache", "caen", "sanc", "anaf", "proc"):
                con = _local.__dict__.pop(name, None)
                if con is not None:
                    try:
                        con.close()
                    except Exception:
                        pass

    def send_json(self, payload, status=200):
        body = json.dumps(scrub_cnp(payload), ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def authed(self):
        # Fails closed: the Funnel makes this listener public, so an unset
        # key must refuse every call, not skip the check.
        given = (self.headers.get("X-Api-Key") or "").encode()
        if not API_KEY or not hmac.compare_digest(given, API_KEY.encode()):
            self.send_json({"success": False, "error": "unauthorized"}, 401)
            return False
        return True

    def ngos_route(self, rest, qs, q, limit):
        """The separate NGO list (ngos.py). Switched off it answers 200, for
        the same circuit-breaker reason as the card endpoints below."""
        if not flags.is_on("ngos"):
            return self.send_json({"success": False, "disabled": True, "error": "ngos is switched off"})
        if not rest:
            cui = int(q) if q.isdigit() and 0 < int(q) <= MAX_PUBLIC_CUI else None
            data = ngos.search(match=fts_query(q) if q and cui is None else None, cui=cui,
                               county=(qs.get("county", [""])[0]).strip(),
                               sort=(qs.get("sort", [""])[0]).strip(),
                               limit=limit, offset=max(qs_int(qs, "offset") or 0, 0))
        elif rest == ["counties"]:
            data = ngos.counties()
        elif len(rest) == 1 and rest[0].isdigit():
            data = ngos.detail(int(rest[0]))
            if data == {}:
                return self.send_json({"success": False, "error": "not found"})
        else:
            return self.send_json({"success": False, "error": "not found"}, 404)
        if data is None:
            return self.send_json({"success": False, "error": "ngo list not built"}, 503)
        return self.send_json({"success": True, "data": data})

    def do_GET(self):
        u = urlparse(self.path)
        parts = [p for p in u.path.split("/") if p]
        if parts == ["health"]:
            n = db().execute("SELECT count(*) FROM firms").fetchone()[0]
            return self.send_json({"ok": True, "firms": n})
        if not parts or parts[0] != "api" or not self.authed():
            if parts and parts[0] != "api":
                self.send_json({"success": False, "error": "not found"}, 404)
            return
        qs = parse_qs(u.query)
        q = (qs.get("q", [""])[0]).strip()
        limit = max(1, min(int(qs.get("limit", ["20"])[0] or 20), 100))
        rest = parts[1:]
        try:
            if rest == ["search"]:
                return self.send_json({"success": True,
                                       "data": search_companies(db(), q, limit)})
            if rest == ["search", "people"]:
                return self.send_json({"success": True,
                                       "data": search_people(db(), q, limit)})
            if rest == ["search", "advanced"]:
                return self.send_json({"success": True,
                                       "data": search_advanced(db(), qs, limit)})
            if rest == ["companies", "list"]:
                try:
                    data = list_companies(qs, min(limit, 100))
                except ValueError as e:
                    return self.send_json({"success": False, "error": str(e)}, 400)
                if data is None:
                    return self.send_json({"success": False, "error": "caen index not built"}, 503)
                return self.send_json({"success": True, "data": data})
            if rest == ["person", "portfolio"]:
                anchor = parse_cui((qs.get("cui") or [""])[0])
                pkey = (qs.get("key") or [""])[0].strip()
                return self.send_json({"success": True, "data": person_portfolio(q, anchor, pkey)})
            if rest == ["sanctions", "search"]:
                data = search_sanctions(q, limit)
                if data is None:
                    return self.send_json({"success": False, "error": "sanctions index not built"}, 503)
                return self.send_json({"success": True, "data": data})
            if len(rest) == 3 and rest[:2] == ["public", "company"] and rest[2].isdigit():
                data = public_company(int(rest[2]))
                if data is None:
                    return self.send_json({"success": False, "error": "not found"}, 404)
                return self.send_json({"success": True, "data": data})
            if rest == ["public", "cuis"]:
                data = public_cuis(max(qs_int(qs, "page") or 0, 0))
                if data is None:
                    return self.send_json({"success": False, "error": "public index not built"}, 503)
                return self.send_json({"success": True, "data": data})
            if rest == ["flags"]:
                return self.send_json({"success": True, "data": flags.values()})
            if rest[:1] == ["ngos"]:
                return self.ngos_route(rest[1:], qs, q, limit)
            if rest == ["stats", "counties"]:
                return self.send_json({"success": True,
                                       "data": county_stats(db())})
            cui = parse_cui(rest[1]) if len(rest) >= 2 and rest[0] == "company" else None
            # Before any sub-route, so a hidden firm is never sent to ANAF or
            # the courts portal either (a sole trader's name is its holder's).
            if cui is not None and suppress.is_firm_hidden(cui):
                return self.send_json({"success": False, "error": "not found"}, 404)
            # A firm the register no longer holds (blocking.py removes struck-off
            # sole traders) keeps no figures here either, and a holder's CNP is
            # never sent to ANAF or the courts portal. /fiscal is exempt from the
            # first: it names nobody, and a firm newer than the monthly dump is
            # checked for VAT there.
            firm = None
            if cui is not None:
                firm = pick_firm(db().execute(FIRM_SELECT + " WHERE f.cui = ?", (cui,)).fetchall())
                fiscal = rest[2:] == ["fiscal"]
                if (firm is None and not fiscal) or (len(rest) > 2 and cui > MAX_PUBLIC_CUI):
                    return self.send_json({"success": False, "error": "not found"}, 404)
            # A switched-off feature answers 200, not 404: the website proxy
            # counts every non-2xx toward its circuit breaker and retries it.
            off = {"courts": "court-cases", "contracts": "public-contracts", "fiscal": "anaf-status",
                   "history": "company-history", "risk": "risk-v2"}
            if len(rest) == 3 and cui is not None and rest[2] in off and not flags.is_on(off[rest[2]]):
                return self.send_json({"success": False, "disabled": True,
                                       "error": f"{off[rest[2]]} is switched off"})
            if len(rest) == 2 and cui is not None:
                if flags.is_on("anaf-status"):
                    refresh_fiscal(cui)
                data = get_company(db(), cui)
                if data is None:
                    return self.send_json({"success": False,
                                           "error": "not found"}, 404)
                return self.send_json({"success": True, "data": data})
            if len(rest) == 3 and cui is not None and rest[2] == "courts":
                if not firm["name"]:
                    return self.send_json({"success": False, "error": "not found"}, 404)
                data = courts.lookup(cui, firm["name"],
                                     limit=min(max(qs_int(qs, "limit") or 30, 1), 200))
                data["name"] = firm["name"]
                return self.send_json({"success": True, "data": data})
            if len(rest) == 3 and cui is not None and rest[2] == "history":
                return self.send_json({"success": True, "data": history.company(db(), firm)})
            if len(rest) == 3 and cui is not None and rest[2] == "contracts":
                data = company_contracts(cui, min(max(qs_int(qs, "limit") or 20, 1), 200))
                if data is None:
                    return self.send_json({"success": False, "error": "procurement index not built"}, 503)
                return self.send_json({"success": True, "data": data})
            if len(rest) == 3 and cui is not None and rest[2] == "fiscal":
                refresh_fiscal(cui)
                data = fiscal_status(cui)
                if data is None:
                    return self.send_json({"success": False, "error": "not checked"}, 404)
                return self.send_json({"success": True, "data": data})
            if (len(rest) == 4 and cui is not None
                    and rest[2] == "balance" and rest[3].isdigit()):
                year = (local_bilant(cui, int(rest[3]))
                        or bilant_to_year(fetch_bilant(cui, int(rest[3]))))
                if year is None:
                    return self.send_json({"success": False, "data": None})
                return self.send_json({"success": True, "data": year})
            if len(rest) == 3 and cui is not None and rest[2] == "financials":
                return self.send_json({"success": True, "data": company_years(cui)[0]})
            if len(rest) == 3 and cui is not None and rest[2] == "risk":
                return self.send_json({"success": True, "data": company_risk(cui, firm)})
            self.send_json({"success": False, "error": "not found"}, 404)
        except Exception as e:
            self.log_message("ERROR %s: %s", u.path, e)
            self.send_json({"success": False, "error": str(e)}, 500)

    def do_POST(self):
        u = urlparse(self.path)
        parts = [p for p in u.path.split("/") if p]
        if not self.authed():
            return
        if parts == ["api", "company", "batch"]:
            try:
                length = int(self.headers.get("Content-Length", 0))
                body = json.loads(self.rfile.read(length) or b"{}")
                cuis = [c for c in map(parse_cui, body.get("cuis", [])[:100]) if c is not None]
                found = []
                for cui in cuis:
                    c = get_company(db(), cui)
                    if c:
                        found.append(c)
                return self.send_json({"success": True, "data": {"found": found}})
            except Exception as e:
                return self.send_json({"success": False, "error": str(e)}, 500)
        self.send_json({"success": False, "error": "not found"}, 404)


def warm_county_stats():
    con = sqlite3.connect(f"file:{DB_PATH}?mode=ro", uri=True)
    con.row_factory = sqlite3.Row
    try:
        county_stats(con)
    finally:
        con.close()


if __name__ == "__main__":
    suppress.check()   # an unreadable suppression list must not serve unfiltered data
    threading.Thread(target=warm_county_stats, daemon=True).start()
    risk.bench()   # starts the peer-table build when financials.db is newer than its tables
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"paianjenul-api on 127.0.0.1:{PORT}, db={DB_PATH}", flush=True)
    if not API_KEY:
        print("PAIANJENUL_API_KEY is not set: every /api call answers 401", flush=True)
    srv.serve_forever()
