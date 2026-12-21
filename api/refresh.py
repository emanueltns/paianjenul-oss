#!/usr/bin/env python3
"""Monthly refresh: discover the newest ONRC drop, rebuild aside, swap.

Dataset slugs on data.gov.ro change every month (firme-08-07-2026,
nomenclatoare-08-07-2026, ...), so the resource URLs cannot be pinned.
This discovers the newest packages via the CKAN API, rebuilds into
onrc-new.db while the live service keeps serving onrc.db, then swaps the
file and restarts the service. The outgoing month is archived by
archive.py first, since the swap is what destroys it. Failure at any
step leaves the live DB untouched and pages the phone. Cron: monthly,
after ONRC's early-month publication.

  python3 refresh.py --no-archive
      rebuilds the month that is already live, after a build that went live
      wrong. The outgoing index is not archived: archive.py labels a month by
      the build time of the index it reads, so it would file the wrong build
      as that month's history.
"""
import argparse
import json
import os
import sqlite3
import subprocess
import sys
import time
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
NEW_DB = os.path.join(BASE, "onrc-new.db")
LIVE_DB = os.path.join(BASE, "onrc.db")
CKAN = "https://data.gov.ro/api/3/action/package_search"


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


def notify(title, body):
    # A shell without vb-notify on its PATH must not turn a finished run into a failed one.
    try:
        subprocess.run(["vb-notify", title, body], capture_output=True)
    except OSError as e:
        log(f"vb-notify not sent: {e}")


def ckan(query):
    with urllib.request.urlopen(f"{CKAN}?q={query}&rows=50", timeout=60) as r:
        return json.load(r)["result"]["results"]


def newest(results, prefix):
    """Newest package whose slug starts with prefix, by metadata_modified."""
    cands = [p for p in results if p["name"].startswith(prefix)]
    if not cands:
        raise RuntimeError(f"no CKAN package with prefix {prefix}")
    return max(cands, key=lambda p: p.get("metadata_modified", ""))


def resource_url(pkg, filename):
    for r in pkg["resources"]:
        if r["name"].upper() == filename.upper():
            return r["url"]
    raise RuntimeError(f"{filename} missing from {pkg['name']}")


DATE = "[0-9][0-9]/[0-9][0-9]/[0-9][0-9][0-9][0-9]*"
MIN_SHARE = 0.99
MIN_DATED = 0.5


def verify(db_path):
    """Refuse a build whose representatives do not read as representatives:
    nearly every row has a role, most have a birth date, a birth date reads
    DD/MM/YYYY and never sits in the birthplace. The build of 2026-12-10 broke
    all four after ONRC added a column, and went live with every set of
    namesakes as one person. ingest.rows now reads by header name; this is
    the check on the values themselves."""
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    total, roles, dated, dates, misplaced = (n or 0 for n in con.execute(
        """SELECT count(*), sum(trim(role) != ''), sum(trim(birth_date) != ''),
                  sum(birth_date GLOB :date),
                  sum(birth_locality GLOB :date OR birth_county GLOB :date)
           FROM reps""", {"date": DATE}).fetchone())
    con.close()
    problems = []
    if not total:
        problems.append("no representatives")
    if roles < total * MIN_SHARE:
        problems.append(f"role filled in {roles} of {total} representatives")
    if dated < total * MIN_DATED or dates < dated * MIN_SHARE:
        problems.append(f"birth date present in {dated} of {total} and a date in {dates}")
    if misplaced > total * (1 - MIN_SHARE):
        problems.append(f"a date in the birthplace of {misplaced}")
    if problems:
        raise RuntimeError("build refused: " + "; ".join(problems))
    log(f"build verified: {total} representatives, {roles} with a role, {dates} with a birth date")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--no-archive", action="store_true",
                    help="rebuild the month already live; the outgoing index is not archived")
    args = ap.parse_args(argv)
    firme_pkg = newest(ckan("firme"), "firme-")
    nom_pkg = newest(ckan("nomenclatoare"), "nomenclatoare-")
    log(f"using {firme_pkg['name']} + {nom_pkg['name']}")

    env = dict(os.environ,
               ONRC_DB=NEW_DB,
               ONRC_FIRME_URL=resource_url(firme_pkg, "OD_FIRME.CSV"),
               ONRC_REPS_URL=resource_url(firme_pkg, "OD_REPREZENTANTI_LEGALI.CSV"),
               ONRC_STARE_URL=resource_url(firme_pkg, "OD_STARE_FIRMA.CSV"),
               ONRC_NOM_STARE_URL=resource_url(nom_pkg, "N_STARE_FIRMA.CSV"),
               PJ_TASK_ID="", PJ_QUIET="1")
    if os.path.exists(NEW_DB):
        os.remove(NEW_DB)
    for script in ("ingest.py", "extend.py"):
        log(f"running {script}")
        rc = subprocess.run([sys.executable, os.path.join(BASE, script)],
                            env=env).returncode
        if rc != 0:
            raise RuntimeError(f"{script} exited {rc}")
    verify(NEW_DB)

    # GDPR task 922, D8: hide links past their blocking period before the
    # build goes live. The package creation date bounds the snapshot from above.
    seen = (firme_pkg.get("metadata_created") or "")[:10] or time.strftime("%Y-%m-%d")
    log(f"applying blocking periods, snapshot {seen}")
    rc = subprocess.run([sys.executable, os.path.join(BASE, "blocking.py"), "apply",
                         "--db", NEW_DB, "--seen", seen, "--source", firme_pkg["name"]]).returncode
    if rc != 0:
        raise RuntimeError(f"blocking.py exited {rc}")

    log("dropping the firms hidden on request")
    rc = subprocess.run([sys.executable, os.path.join(BASE, "suppress.py"), "drop", "--db", NEW_DB]).returncode
    if rc != 0:
        raise RuntimeError(f"suppress.py drop exited {rc}")

    # Archive the outgoing month BEFORE the swap: os.replace destroys the only
    # copy of its person graph, and a month of talent-flow history cannot be
    # rebuilt from a later drop. A failure here aborts the refresh by design,
    # matching this file's contract: the site keeps serving last month's data,
    # which is recoverable, rather than losing history, which is not. archive.py
    # is run with the ambient env on purpose, because `env` above points
    # ONRC_DB at the half-built new database.
    if args.no_archive:
        log("not archiving the live index: it is rebuilt as the same month")
    else:
        log("archiving live index before swap")
        rc = subprocess.run([sys.executable, os.path.join(BASE, "archive.py")]).returncode
        if rc != 0:
            raise RuntimeError(f"archive.py exited {rc}, refusing to overwrite the "
                               f"live index and lose this month's history")

    os.replace(NEW_DB, LIVE_DB)
    # A failed sitemap index keeps last month's file; the swap above stands.
    if subprocess.run([sys.executable, os.path.join(BASE, "public_index.py")]).returncode:
        log("public_index.py failed, sitemaps keep last month's index")
    # PAIANJENUL_API_UNIT="" skips the restart, for a host that runs the API
    # without systemd; the server reads the new file on its next start.
    unit = os.environ.get("PAIANJENUL_API_UNIT", "paianjenul-api")
    if unit:
        subprocess.run(["systemctl", "restart", unit], check=True)
    log("refresh complete" + (", service restarted" if unit else ", restart the API to load it"))
    notify("Paianjenul data refreshed",
           f"Company index rebuilt from {firme_pkg['name']} and swapped in.")


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        log(f"FAILED: {e}")
        notify("Paianjenul data refresh FAILED",
               f"{e}. Live index untouched, site keeps serving last month's data.")
        sys.exit(1)
