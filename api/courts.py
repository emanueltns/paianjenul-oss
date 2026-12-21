#!/usr/bin/env python3
"""Ingest Romanian court cases into a local SQLite store, keyed by company.

Feeds paianjenul.ro's company investigation with litigation history: which
cases a firm is party to, before which court, in what stage, with hearing
outcomes. Source is the Ministry of Justice case portal (portal.just.ro),
queried through its own public SOAP service at portalquery.just.ro/Query.asmx
(operation CautareDosare2). That service is the portal's supported query
interface, so this is an API client, not a scraper of the HTML site.

Task 546 was filed believing the portal was unreachable from this host and
needed paid RO residential egress. It is not: TCP, TLS and SOAP all succeed
direct from Hetzner. What looked like a block was portal.just.ro serving an
incomplete certificate chain (its own site, not used here).

Three constraints the service imposes, all handled below:
  - it returns at most 1000 cases per call, silently, so a broad query on a
    litigious company truncates. Windows that come back full are bisected on
    the last-modified range until each slice fits, and anything still full at
    max depth is recorded status='truncated' rather than passed off as whole.
  - https://portalquery.just.ro does not complete a TLS handshake at all
    (rechecked 2026-10-26: Cloudflare answers 525, its own handshake with the
    origin fails), so the call goes over plain HTTP. Acceptable only because
    this is public court data sent with no credentials; never put a secret
    on this rail.

What is stored is narrower than what the portal returns (GDPR task 922):
criminal matters are never written (Art. 10 data), and of each case's
parties only the firm asked about is kept, so no other person's name lands
here. purge() brings a database filled before that rule to the same state:
python3 courts.py --purge [--dry-run] [--db PATH].
  - it emits XML that is not well formed, echoing C0 control characters out
    of its own text columns. One &#x0; in one party's role field aborts the
    parse for that company's whole result set, so responses are scrubbed of
    XML-illegal characters before parsing.

Stdlib only, same reasoning as server.py: no venv to break. Writes courts.db
(gitignored) and never touches onrc.db / financials.db except read-only, to
pick which companies to ask about. server.py imports it for
/api/company/<cui>/courts: lookup() serves a firm from courts.db and asks the
portal itself when the firm was never asked about or its answer is a week
old (company_cases below).
"""
import argparse
import io
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta
from xml.sax.saxutils import escape

import suppress

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.environ.get("COURTS_DB", os.path.join(BASE, "courts.db"))
ONRC_DB = os.path.join(BASE, "onrc.db")
FIN_DB = os.path.join(BASE, "financials.db")
TASK_ID = os.environ.get("PJ_TASK_ID", "")

ENDPOINT = "http://portalquery.just.ro/Query.asmx"
NS = "{portalquery.just.ro}"
UA = "paianjenul-api/1.0 (+https://paianjenul.ro; company litigation index)"

# The service caps a result set at this many cases with no error and no flag;
# a call returning exactly this many is assumed clipped, not complete.
PAGE_CAP = 1000
# Portal coverage effectively starts here, so a first-ever run asks from it.
FULL_SINCE = "2005-01-01T00:00:00"
# Re-query overlap: edits land with a lag, so repeat runs re-ask a few days
# behind the last covered point rather than resuming exactly at it.
OVERLAP_DAYS = 3
TS = "%Y-%m-%dT%H:%M:%S"

SCHEMA = """
CREATE TABLE IF NOT EXISTS dosar (
    id TEXT PRIMARY KEY,
    numar TEXT,
    numar_vechi TEXT,
    data TEXT,
    institutie TEXT,
    departament TEXT,
    categorie_caz TEXT,
    categorie_caz_nume TEXT,
    stadiu_procesual TEXT,
    stadiu_procesual_nume TEXT,
    obiect TEXT,
    data_modificare TEXT
);
CREATE TABLE IF NOT EXISTS dosar_parte (
    dosar_id TEXT, nume TEXT, calitate TEXT
);
CREATE TABLE IF NOT EXISTS dosar_sedinta (
    dosar_id TEXT, data TEXT, ora TEXT, complet TEXT,
    solutie TEXT, solutie_sumar TEXT, data_pronuntare TEXT,
    document_sedinta TEXT, numar_document TEXT, data_document TEXT
);
CREATE TABLE IF NOT EXISTS dosar_cale_atac (
    dosar_id TEXT, data_declarare TEXT, parte_declaratoare TEXT, tip_cale_atac TEXT
);
-- Which company we were asking about when this case came back. The portal
-- matches numeParte as a substring across every party, so a case reached via
-- "DEDEMAN" may be titled after an unrelated debtor; this table, not the
-- party list, is the join back to onrc.db.
CREATE TABLE IF NOT EXISTS dosar_subiect (
    dosar_id TEXT, queried_name TEXT, cui INTEGER,
    PRIMARY KEY (dosar_id, queried_name)
);
CREATE TABLE IF NOT EXISTS query_log (
    queried_name TEXT PRIMARY KEY,
    cui INTEGER,
    last_run TEXT,
    covered_through TEXT,
    cases INTEGER,
    calls INTEGER,
    status TEXT
);
CREATE INDEX IF NOT EXISTS idx_dosar_numar ON dosar(numar);
CREATE INDEX IF NOT EXISTS idx_parte_dosar ON dosar_parte(dosar_id);
CREATE INDEX IF NOT EXISTS idx_sedinta_dosar ON dosar_sedinta(dosar_id);
CREATE INDEX IF NOT EXISTS idx_cale_dosar ON dosar_cale_atac(dosar_id);
CREATE INDEX IF NOT EXISTS idx_subiect_cui ON dosar_subiect(cui);
CREATE INDEX IF NOT EXISTS idx_dosar_institutie ON dosar(institutie);
"""


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def heartbeat():
    if TASK_ID:
        subprocess.run(["task", "heartbeat", TASK_ID], capture_output=True)


def notify(title, body):
    # A host without vb-notify on its PATH must not turn a finished run into a failed one.
    try:
        subprocess.run(["vb-notify", title, body], capture_output=True)
    except OSError:
        pass


def envelope(name, start, stop):
    """CautareDosare2 body. Every element is required even when nil, and the
    portal rejects the call outright if one is simply omitted."""
    return f"""<?xml version="1.0" encoding="utf-8"?>
<soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
 xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
 <soap:Body>
  <CautareDosare2 xmlns="portalquery.just.ro">
   <numeParte>{escape(name)}</numeParte>
   <institutie xsi:nil="true" />
   <dataStart xsi:nil="true" />
   <dataStop xsi:nil="true" />
   <dataUltimaModificareStart>{start.strftime(TS)}</dataUltimaModificareStart>
   <dataUltimaModificareStop>{stop.strftime(TS)}</dataUltimaModificareStop>
  </CautareDosare2>
 </soap:Body>
</soap:Envelope>""".encode("utf-8")


def soap_call(name, start, stop, timeout, attempts=4):
    """Return the raw response body, retrying with backoff. Read fully before
    parsing so a mid-stream drop retries the call instead of half-storing it."""
    last = None
    for i in range(attempts):
        req = urllib.request.Request(ENDPOINT, data=envelope(name, start, stop),
                                     headers={
                                         "Content-Type": "text/xml; charset=utf-8",
                                         "SOAPAction": "portalquery.just.ro/CautareDosare2",
                                         "User-Agent": UA,
                                     })
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read()
        except (urllib.error.URLError, OSError) as e:
            last = e
            if isinstance(e, urllib.error.HTTPError) and 400 <= e.code < 500:
                raise                      # a bad request will not fix itself
            wait = 5 * (2 ** i)
            log(f"  call failed ({type(e).__name__}: {e}), retry in {wait}s")
            time.sleep(wait)
    raise RuntimeError(f"portalquery unreachable after {attempts} tries: {last}")


# XML 1.0 forbids the C0 controls, but the portal echoes them straight out of
# its own text columns: a stray &#x0; parked at the end of one party's
# calitateParte aborts the parse for that company's entire result set. Strip
# them instead of losing thousands of cases to one dirty field.
_CHAR_REF = re.compile(rb"&#(x[0-9a-fA-F]+|[0-9]+);")
_RAW_CONTROL = re.compile(rb"[\x00-\x08\x0b\x0c\x0e-\x1f]")


def _legal_xml_char(c):
    return (c in (0x9, 0xA, 0xD) or 0x20 <= c <= 0xD7FF
            or 0xE000 <= c <= 0xFFFD or 0x10000 <= c <= 0x10FFFF)


def sanitize(body):
    """Return (body, chars_dropped) with XML-illegal characters removed."""
    dropped = 0

    def repl(m):
        nonlocal dropped
        t = m.group(1)
        try:
            c = int(t[1:], 16) if t[:1] == b"x" else int(t)
        except ValueError:
            return m.group(0)
        if _legal_xml_char(c):
            return m.group(0)      # subn would count legal refs too, so the
        dropped += 1               # tally is kept here and not from the sub
        return b""
    body = _CHAR_REF.sub(repl, body)
    body, raw = _RAW_CONTROL.subn(b"", body)
    return body, dropped + raw


# ONRC writes the legal form with dots, the portal writes it without, and
# numeParte is matched as plain substring: "FORD OTOSAN ROMANIA S.R.L." finds
# nothing where "FORD OTOSAN ROMANIA SRL" finds 16 cases. Only a dotted form
# in final position is rewritten, so nothing mid-name is broadened.
_LEGAL_FORM = re.compile(
    r"\s+(S\.R\.L\.?|S\.A\.?|S\.C\.S\.?|S\.N\.C\.?|S\.C\.A\.?"
    r"|P\.F\.A\.?|I\.I\.?|I\.F\.?)$", re.IGNORECASE)


def portal_name(name):
    name = name.strip()
    return _LEGAL_FORM.sub(lambda m: " " + m.group(1).replace(".", "").upper(), name)


def dosar_id(d):
    """A case keeps its numar as it climbs, so the portal returns one record
    per court it has passed through (Fond at the judecatorie, Apel at the
    tribunal). numar alone collides and an appeal would overwrite the
    first-instance record along with its parties and hearings."""
    return "|".join((d["numar"], d["institutie"] or "", d["stadiu_procesual"] or ""))


def text(el, tag):
    child = el.find(NS + tag)
    if child is None or child.text is None:
        return None
    v = child.text.strip()
    return v or None


def parse_dosare(body):
    """Yield one dict per <Dosar>, clearing as we go: a broad query is several
    megabytes and a full DOM of it is an order of magnitude more."""
    fault = None
    body, dropped = sanitize(body)
    if dropped:
        log(f"  stripped {dropped} XML-illegal char(s) from the response")
    for _, el in ET.iterparse(io.BytesIO(body), events=("end",)):
        tag = el.tag
        if tag.endswith("}Fault") or tag == "Fault":
            fault = "".join(el.itertext())[:300]
            continue
        if tag != NS + "Dosar":
            continue
        d = {
            "numar": text(el, "numar"),
            "numar_vechi": text(el, "numarVechi"),
            "data": text(el, "data"),
            "institutie": text(el, "institutie"),
            "departament": text(el, "departament"),
            "categorie_caz": text(el, "categorieCaz"),
            "categorie_caz_nume": text(el, "categorieCazNume"),
            "stadiu_procesual": text(el, "stadiuProcesual"),
            "stadiu_procesual_nume": text(el, "stadiuProcesualNume"),
            "obiect": text(el, "obiect"),
            "data_modificare": text(el, "dataModificare"),
            "parti": [], "sedinte": [], "cai_atac": [],
        }
        parti = el.find(NS + "parti")
        for p in (parti if parti is not None else []):
            d["parti"].append((text(p, "nume"), text(p, "calitateParte")))
        sedinte = el.find(NS + "sedinte")
        for s in (sedinte if sedinte is not None else []):
            d["sedinte"].append((
                text(s, "data"), text(s, "ora"), text(s, "complet"),
                text(s, "solutie"), text(s, "solutieSumar"),
                text(s, "dataPronuntare"), text(s, "documentSedinta"),
                text(s, "numarDocument"), text(s, "dataDocument")))
        cai = el.find(NS + "caiAtac")
        for c in (cai if cai is not None else []):
            d["cai_atac"].append((
                text(c, "dataDeclarare"), text(c, "parteDeclaratoare"),
                text(c, "tipCaleAtac")))
        if d["numar"]:
            yield d
        el.clear()
    if fault:
        raise RuntimeError(f"SOAP fault: {fault}")


def _drop_cases(con, ids):
    for table, col in (("dosar", "id"), ("dosar_parte", "dosar_id"),
                       ("dosar_sedinta", "dosar_id"), ("dosar_cale_atac", "dosar_id"),
                       ("dosar_subiect", "dosar_id")):
        con.executemany(f"DELETE FROM {table} WHERE {col} = ?", [(i,) for i in ids])


def store(con, dosare, queried_name, cui):
    """Upsert cases. Child rows are replaced wholesale per case, because the
    portal returns the current full list and rows can be corrected upstream.
    A criminal case is not written, a case where the firm asked about is no
    party (a substring hit) is not written for it, and only the parties that
    are firms asked about are kept. One case can be reached from several
    firms, so the parties kept cover every firm already linked to it."""
    for d in dosare:
        n = dosar_id(d)
        if is_criminal(d["categorie_caz"], d["categorie_caz_nume"],
                       d["stadiu_procesual"], [r for _, r in d["parti"]]):
            _drop_cases(con, [n])
            continue
        if not any(a and _firm_match(queried_name)(a) for a, _ in d["parti"]):
            continue
        subjects = {queried_name} | {s for (s,) in con.execute(
            "SELECT queried_name FROM dosar_subiect WHERE dosar_id = ?", (n,))}
        is_subject = _any_firm(subjects)
        con.execute(
            "INSERT OR REPLACE INTO dosar VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (n, d["numar"], d["numar_vechi"], d["data"], d["institutie"],
             d["departament"], d["categorie_caz"], d["categorie_caz_nume"],
             d["stadiu_procesual"], d["stadiu_procesual_nume"], d["obiect"],
             d["data_modificare"]))
        for table in ("dosar_parte", "dosar_sedinta", "dosar_cale_atac"):
            con.execute(f"DELETE FROM {table} WHERE dosar_id=?", (n,))
        con.executemany("INSERT INTO dosar_parte VALUES (?,?,?)",
                        [(n, a, b) for a, b in d["parti"] if a and is_subject(a)])
        con.executemany(
            "INSERT INTO dosar_sedinta VALUES (?,?,?,?,?,?,?,?,?,?)",
            [(n,) + row for row in d["sedinte"]])
        con.executemany("INSERT INTO dosar_cale_atac VALUES (?,?,?,?)",
                        [(n, when, by if by and is_subject(by) else None, kind)
                         for when, by, kind in d["cai_atac"]])
        con.execute(
            "INSERT OR REPLACE INTO dosar_subiect VALUES (?,?,?)",
            (n, queried_name, cui))


def harvest(con, name, cui, start, stop, sleep, deadline, depth=0, max_depth=8):
    """Fetch [start, stop) for one company, halving the window whenever the
    service returns a full page. Returns (cases_seen, calls, truncated)."""
    if time.time() > deadline:
        raise TimeoutError("run budget exhausted")
    body = soap_call(name, start, stop, timeout=180)
    dosare = list(parse_dosare(body))
    store(con, dosare, name, cui)
    con.commit()
    span = stop - start
    log(f"  {start.date()}..{stop.date()} -> {len(dosare)} cases "
        f"({len(body) // 1024} KB)")
    time.sleep(sleep)
    if len(dosare) < PAGE_CAP:
        return len(dosare), 1, False
    if depth >= max_depth or span <= timedelta(days=1):
        log(f"  ! window {start.date()}..{stop.date()} still full at cap, "
            f"cannot split further")
        return len(dosare), 1, True
    mid = start + span / 2
    a = harvest(con, name, cui, start, mid, sleep, deadline, depth + 1, max_depth)
    b = harvest(con, name, cui, mid, stop, sleep, deadline, depth + 1, max_depth)
    return a[0] + b[0] + len(dosare), a[1] + b[1] + 1, a[2] or b[2]


# ---- on demand, for the API server -------------------------------------

CACHE_DAYS = 7
CASES_SHOWN = 30
_harvests = {}                      # portal name -> running Thread
_harvests_lock = threading.Lock()
# One portal harvest at a time from the API server, whatever the traffic:
# this is a public service, asked politely.
_portal_turn = threading.Semaphore(1)

_SOC_PREFIX = re.compile(r"^(S ?C |SOCIETATEA (COMERCIALA )?)")
_FORM_SUFFIX = re.compile(r" (SRL|SA|SCS|SNC|SCA|PFA|II|IF)$")
# Roles where the firm is the one asking the court, against those where it
# answers. Anything else (Intervenient, Lichidator, ...) counts in neither.
_BY = ("reclamant", "creditor", "apelant", "recurent", "contestator", "petent",
       "parte civil", "parte vatamat", "revizuent")
_AGAINST = ("parat", "debitor", "intimat", "inculpat", "faptuitor", "suspect")
# Criminal matters are Art. 10 GDPR data and are never stored (decision D2).
# The portal's CategorieCaz enum (Query.asmx WSDL) has one criminal value,
# Penal; the stages named ...NCPP exist only under the criminal procedure
# code; and these roles occur only in criminal trials (courts.db, 2026-10-26:
# none outside Penal), a backstop for a case that comes back mislabelled.
_CRIMINAL_ROLES = ("inculpat", "invinuit", "suspect", "faptuitor", "cercetat",
                   "condamnat", "civilmente", "parte civila", "vatamat")
_COURTS = (("InaltaCurtedeCasatiesiJustitie", "Înalta Curte de Casație și Justiție"),
           ("CurteadeApel", "Curtea de Apel "), ("TribunalulSpecializat", "Tribunalul Specializat "),
           ("Tribunalul", "Tribunalul "), ("Judecatoria", "Judecătoria "))


def _plain(s):
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(c for c in s if not unicodedata.combining(c)).upper()
    return " ".join(re.sub(r"[^A-Z0-9]+", " ", s.replace(".", "")).split())


def party_key(name):
    """'SC LIDL DISCOUNT S.R.L.' and 'LIDL DISCOUNT SRL' -> one key."""
    return _SOC_PREFIX.sub("", _plain(name))


def _is_firm(party, key, core):
    p = party_key(party)
    return p == key or p.startswith(key + " ") or _FORM_SUFFIX.sub("", p) == core


def _firm_match(name):
    """Party name -> is it the firm queried as `name`, not a substring hit."""
    key = party_key(name)
    core = _FORM_SUFFIX.sub("", key)
    return lambda party: _is_firm(party, key, core)


def _any_firm(names):
    tests = [_firm_match(n) for n in names]
    return lambda party: any(t(party) for t in tests)


def is_criminal(category, category_name, stage, roles):
    if "PENAL" in (_plain(category), _plain(category_name)):
        return True
    if "NCPP" in _plain(stage):
        return True
    return any(w in _plain(r).lower() for r in roles for w in _CRIMINAL_ROLES)


def court_name(code):
    for raw, nice in _COURTS:
        if code and code.startswith(raw):
            rest = re.sub(r"(?<=[A-Z])(?=[0-9])|(?<=[0-9])(?=[A-Z])", " ", code[len(raw):])
            return (nice + rest.title()).strip()
    return code


def _side(role):
    r = _plain(role).lower()
    if any(w in r for w in _AGAINST):
        return "against"
    if any(w in r for w in _BY):
        return "by"
    return None


def company_cases(con, name, limit=CASES_SHOWN):
    """Cases stored for one queried name where the firm itself is a party.
    The portal matches numeParte as a substring, so 'ALFA SRL' also brings
    'BETA ALFA SRL' back; those cases are dropped here."""
    key = party_key(name)
    core = _FORM_SUFFIX.sub("", key)
    today = time.strftime("%Y-%m-%d")
    out = []
    for d in con.execute(
            """SELECT d.* FROM dosar d JOIN dosar_subiect s ON s.dosar_id = d.id
               WHERE s.queried_name = ?""", (name,)):
        parties = con.execute(
            "SELECT nume, calitate FROM dosar_parte WHERE dosar_id = ?", (d[0],)).fetchall()
        if is_criminal(d[6], d[7], d[8], [r for _, r in parties]):
            continue
        roles = [r for n, r in parties if n and _is_firm(n, key, core)]
        if not roles:
            continue
        hearings = con.execute(
            """SELECT substr(data, 1, 10), solutie, solutie_sumar FROM dosar_sedinta
               WHERE dosar_id = ? ORDER BY data DESC""", (d[0],)).fetchall()
        upcoming = [h[0] for h in hearings if h[0] and h[0] >= today]
        past = next((h for h in hearings if h[0] and h[0] < today and h[1]), None)
        out.append({
            "number": d[1], "court": court_name(d[4]), "stage": d[9],
            "category": d[7], "object": d[10],
            "started": (d[3] or "")[:10] or None,
            "role": roles[0], "side": _side(roles[0]),
            "nextHearing": min(upcoming) if upcoming else None,
            "lastRuling": {"date": past[0], "solution": past[1],
                           "summary": (past[2] or "")[:240] or None} if past else None,
            "modified": (d[11] or "")[:10] or None,
        })
    # Upcoming first, soonest first; then the rest, most recently touched first.
    done = sorted((c for c in out if not c["nextHearing"]),
                  key=lambda c: c["modified"] or "", reverse=True)
    out = sorted((c for c in out if c["nextHearing"]), key=lambda c: c["nextHearing"]) + done
    return {"total": len(out),
            "upcoming": sum(1 for c in out if c["nextHearing"]),
            "asPlaintiff": sum(1 for c in out if c["side"] == "by"),
            "asDefendant": sum(1 for c in out if c["side"] == "against"),
            "cases": out[:limit]}


def _open(path=None):
    con = sqlite3.connect(path or DB, timeout=30)
    con.execute("PRAGMA journal_mode=WAL")   # the card reads while a harvest writes
    con.execute("PRAGMA secure_delete=ON")   # replaced party rows are names
    con.executescript(SCHEMA)
    return con


def purge(con, dry_run=False):
    """Bring a courts.db filled before task 922 to what store() keeps now:
    criminal cases go whole; a firm's link to a case where it is no party
    goes, and the case with it once no firm is left; every other party's
    name goes. Returns the counts removed (with dry_run, that would be)."""
    subjects = {}
    for i, s in con.execute("SELECT dosar_id, queried_name FROM dosar_subiect"):
        subjects.setdefault(i, set()).add(s)
    matchers = {}
    criminal, unmatched, links, parties, declared = [], [], [], [], []
    cases = con.execute("SELECT id, categorie_caz, categorie_caz_nume, stadiu_procesual "
                        "FROM dosar").fetchall()
    for i, cat, cat_name, stage in cases:
        rows = con.execute("SELECT rowid, nume, calitate FROM dosar_parte WHERE dosar_id = ?",
                           (i,)).fetchall()
        if is_criminal(cat, cat_name, stage, [r for _, _, r in rows]):
            criminal.append(i)
            continue
        names = [n for _, n, _ in rows if n]
        mine = subjects.get(i, set())
        kept = {s for s in mine
                if any(matchers.setdefault(s, _firm_match(s))(n) for n in names)}
        if not kept:
            unmatched.append(i)
            continue
        links += [(i, s) for s in mine - kept]
        is_subject = _any_firm(kept)
        parties += [rid for rid, n, _ in rows if not (n and is_subject(n))]
        declared += [rid for rid, by in con.execute(
            "SELECT rowid, parte_declaratoare FROM dosar_cale_atac "
            "WHERE dosar_id = ? AND parte_declaratoare IS NOT NULL", (i,))
            if not is_subject(by)]
    counts = {"cases": len(cases), "criminal": len(criminal), "no_firm_party": len(unmatched),
              "firm_links": len(links), "other_parties": len(parties),
              "appeal_names": len(declared)}
    if dry_run:
        return counts
    con.execute("PRAGMA secure_delete=ON")
    _drop_cases(con, criminal + unmatched)
    con.executemany("DELETE FROM dosar_subiect WHERE dosar_id = ? AND queried_name = ?", links)
    con.executemany("DELETE FROM dosar_parte WHERE rowid = ?", [(r,) for r in parties])
    con.executemany("UPDATE dosar_cale_atac SET parte_declaratoare = NULL WHERE rowid = ?",
                    [(r,) for r in declared])
    con.commit()
    con.execute("VACUUM")
    con.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    return counts


def _harvest_one(name, cui):
    with _portal_turn:
        con = _open()
        try:
            prior = con.execute("SELECT covered_through, status FROM query_log "
                                "WHERE queried_name = ?", (name,)).fetchone()
            start = datetime.strptime(FULL_SINCE, TS)
            if prior and prior[0] and prior[1] in ("ok", "truncated"):
                start = datetime.strptime(prior[0], TS) - timedelta(days=OVERLAP_DAYS)
            now = datetime.now()
            try:
                cases, calls, truncated = harvest(con, name, cui, start, now, 2.0,
                                                  time.time() + 15 * 60)
                row = (name, cui, now.strftime(TS), now.strftime(TS), cases, calls,
                       "truncated" if truncated else "ok")
            except Exception as e:                  # noqa: BLE001, kept for the card
                log(f"courts {name}: {type(e).__name__}: {e}")
                row = (name, cui, now.strftime(TS), prior[0] if prior else None,
                       0, 0, f"error: {e}"[:200])
            con.execute("INSERT OR REPLACE INTO query_log VALUES (?,?,?,?,?,?,?)", row)
            con.commit()
        finally:
            con.close()
            with _harvests_lock:
                _harvests.pop(name, None)


def lookup(cui, firm_name, wait=10.0, limit=CASES_SHOWN):
    """The card's answer for one firm. Fresh in courts.db: served from there.
    Otherwise one harvest starts in the background and this waits up to
    `wait` seconds for it; a firm with thousands of cases takes longer, and
    the card asks again while status is 'pending'."""
    name = portal_name(firm_name)
    con = _open()
    try:
        def answer(status):
            row = con.execute("SELECT last_run, status FROM query_log WHERE queried_name = ?",
                              (name,)).fetchone()
            data = company_cases(con, name, limit) if row else {
                "total": 0, "upcoming": 0, "asPlaintiff": 0, "asDefendant": 0, "cases": []}
            return {"status": status, "checkedAt": row[0][:10] if row and row[0] else None,
                    "queriedAs": name, "source": "portal.just.ro", **data}
        row = con.execute("SELECT last_run, status FROM query_log WHERE queried_name = ?",
                          (name,)).fetchone()
        fresh = (row and row[0] and row[1] in ("ok", "truncated") and
                 datetime.strptime(row[0], TS) > datetime.now() - timedelta(days=CACHE_DAYS))
        if fresh:
            return answer(row[1])
        with _harvests_lock:
            t = _harvests.get(name)
            if t is None:
                t = threading.Thread(target=_harvest_one, args=(name, cui), daemon=True)
                _harvests[name] = t
                t.start()
        t.join(wait)
        if t.is_alive():
            return answer("pending")
        row = con.execute("SELECT status FROM query_log WHERE queried_name = ?",
                          (name,)).fetchone()
        status = row[0] if row else "error"
        return answer("error" if status.startswith("error") else status)
    finally:
        con.close()


def worklist(args):
    """(name, cui) pairs to ask about, in a deterministic order."""
    items = []
    for n in args.name:
        items.append((n.strip(), None))
    if args.names_file:
        with open(args.names_file, encoding="utf-8") as f:
            for line in f:
                if line.strip():
                    items.append((line.strip(), None))
    if items or not args.limit:
        return items
    # Default: the companies a paianjenul user actually looks up, biggest
    # filers first, so a bounded run indexes cases people will search for.
    if not (os.path.exists(ONRC_DB) and os.path.exists(FIN_DB)):
        sys.exit("no onrc.db/financials.db to pick companies from; "
                 "pass --name or --names-file")
    con = sqlite3.connect(f"file:{FIN_DB}?mode=ro", uri=True)
    con.execute("ATTACH DATABASE ? AS o", (f"file:{ONRC_DB}?mode=ro",))
    rows = con.execute("""
        SELECT o.firms.name, f.cui, MAX(f.i13) AS turnover
          FROM fin f JOIN o.firms ON o.firms.cui = f.cui
         WHERE f.year >= ? AND f.i13 IS NOT NULL AND o.firms.name IS NOT NULL
         GROUP BY f.cui
         ORDER BY turnover DESC, f.cui
         LIMIT ?""", (args.min_year, args.limit)).fetchall()
    con.close()
    return [(r[0], r[1]) for r in rows if not suppress.is_firm_hidden(r[1])]


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--name", action="append", default=[],
                    help="party name to query (repeatable)")
    ap.add_argument("--names-file", help="file of party names, one per line")
    ap.add_argument("--limit", type=int, default=25,
                    help="companies to take from onrc.db when no name is given")
    ap.add_argument("--min-year", type=int, default=2023,
                    help="financial year floor for ranking companies")
    ap.add_argument("--since", default=FULL_SINCE,
                    help="last-modified floor for a company's first ingest")
    ap.add_argument("--refresh-days", type=int, default=30,
                    help="skip a company queried more recently than this")
    ap.add_argument("--sleep", type=float, default=2.0,
                    help="seconds between calls; this is a public service")
    ap.add_argument("--max-minutes", type=float, default=60.0)
    ap.add_argument("--db", default=DB)
    # A cron run owes its own report, so the page is the default. A run being
    # verified by hand is not a delivery: --quiet keeps test output off the
    # owner's phone.
    ap.add_argument("--quiet", action="store_true",
                    help="skip the vb-notify page at the end of the run")
    ap.add_argument("--purge", action="store_true",
                    help="one shot: remove criminal cases, substring hits and "
                         "other parties' names stored before task 922, then exit")
    ap.add_argument("--dry-run", action="store_true",
                    help="with --purge: count what would go, change nothing")
    args = ap.parse_args()

    if args.purge:
        con = sqlite3.connect(args.db)
        counts = purge(con, dry_run=args.dry_run)
        con.close()
        log(("would remove " if args.dry_run else "removed ")
            + ", ".join(f"{k}={v}" for k, v in counts.items()))
        return 0

    items = worklist(args)
    if not items:
        sys.exit("empty worklist")

    con = sqlite3.connect(args.db)
    con.execute("PRAGMA secure_delete=ON")
    con.executescript(SCHEMA)
    now = datetime.now()
    deadline = time.time() + args.max_minutes * 60
    floor = datetime.strptime(args.since, TS)
    done = skipped = failed = 0
    t0 = time.time()

    for raw_name, cui in items:
        name = portal_name(raw_name)
        if name != raw_name:
            log(f"{raw_name} -> querying as {name}")
        if time.time() > deadline:
            log("run budget reached, stopping")
            break
        prior = con.execute(
            "SELECT last_run, covered_through, status FROM query_log "
            "WHERE queried_name=?", (name,)).fetchone()
        start = floor
        if prior and prior[0] and prior[2] == "ok":
            age = (now - datetime.strptime(prior[0], TS)).days
            if age < args.refresh_days:
                skipped += 1
                continue
            if prior[1]:
                start = datetime.strptime(prior[1], TS) - timedelta(days=OVERLAP_DAYS)
        log(f"{name} (cui {cui}) from {start.date()}")
        try:
            cases, calls, truncated = harvest(
                con, name, cui, start, now, args.sleep, deadline)
            status = "truncated" if truncated else "ok"
            con.execute(
                "INSERT OR REPLACE INTO query_log VALUES (?,?,?,?,?,?,?)",
                (name, cui, now.strftime(TS), now.strftime(TS),
                 cases, calls, status))
            con.commit()
            done += 1
            log(f"  stored, {cases} case rows over {calls} calls [{status}]")
        except TimeoutError:
            log("run budget reached mid-company, stopping")
            break
        except Exception as e:                        # noqa: BLE001, one bad
            failed += 1                               # company must not end
            log(f"  FAILED: {type(e).__name__}: {e}") # the whole run
            con.execute(
                "INSERT OR REPLACE INTO query_log VALUES (?,?,?,?,?,?,?)",
                (name, cui, now.strftime(TS), None, 0, 0, f"error: {e}"[:200]))
            con.commit()
        heartbeat()

    totals = con.execute(
        "SELECT (SELECT COUNT(*) FROM dosar), (SELECT COUNT(*) FROM dosar_parte),"
        " (SELECT COUNT(*) FROM dosar_sedinta)").fetchone()
    con.close()
    mins = (time.time() - t0) / 60
    summary = (f"{done} companies ingested, {skipped} fresh, {failed} failed; "
               f"db now {totals[0]} cases / {totals[1]} parties / "
               f"{totals[2]} hearings in {mins:.1f} min")
    log(summary)
    if not args.quiet:
        notify("paianjenul court ingest", summary)
    return 1 if failed and not done else 0


if __name__ == "__main__":
    sys.exit(main())
