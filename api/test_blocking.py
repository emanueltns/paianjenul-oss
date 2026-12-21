#!/usr/bin/env python3
"""Checks for blocking.py (GDPR task 922, D8): a firm struck off over 10
years ago loses its people, a sole trader struck off over a year ago leaves
the index whole, nothing is hidden early, and the older ONRC file layouts
seed the struck-off dates. Runs on tiny fixtures: python3 -m unittest test_blocking"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import blocking

TODAY = "2026-10-26"
SEEN = "2026-10-20"
# reg, name, form, status label, person, struck-off date already in the store
FIRMS = [
    ("J12/1/2010", "VECHE SRL", "SRL", "Radiată", "IONESCU VECHIUL", "2015-03-01"),
    ("J12/2/2010", "RECENTA SRL", "SRL", "Radiată", "POPESCU RECENTUL", "2020-03-01"),
    ("J12/3/2010", "ACTIVA SRL", "SRL", "În funcțiune", "GEORGESCU ACTIVUL", None),
    ("F12/4/2010", "MARINESCU DORU PFA", "PFA", "Radiată", "MARINESCU DORU", "2025-06-01"),
    ("F12/5/2010", "VASILESCU ANA II", "II", "Radiată", "VASILESCU ANA", None),
    ("F12/6/2010", "DUMITRESCU ION PFA", "PFA", "În funcțiune", "DUMITRESCU ION", None),
    ("J12/7/2010", "REPUSA SRL", "SRL", "În funcțiune", "STANESCU REPUSUL", "2010-01-01"),
    ("F12/8/2005", "STOICA PF", "PF", "Radiată", "STOICA PETRE", "2013-10-21"),
]


def read(path):
    with open(path, "rb") as f:
        return f.read()


def build(path):
    con = sqlite3.connect(path)
    con.executescript("""
        CREATE TABLE firms (reg TEXT, name TEXT, cui INTEGER, reg_date TEXT,
            form TEXT, county TEXT, locality TEXT, street TEXT, web TEXT);
        CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT,
            birth_locality TEXT, birth_county TEXT);
        CREATE TABLE stare (reg TEXT PRIMARY KEY, label TEXT);
    """)
    for i, (reg, name, form, label, person, _) in enumerate(FIRMS):
        con.execute("INSERT INTO firms VALUES (?,?,?,?,?,?,?,?,?)",
                    (reg, name, 1000 + i, "01.01.2010", form, "Cluj", "Cluj-Napoca", None, ""))
        con.execute("INSERT INTO reps VALUES (?,?,?,?,?,?)",
                    (reg, person, "ADMINISTRATOR", "01.01.1970", "Turda", "Cluj"))
        con.execute("INSERT INTO stare VALUES (?,?)", (reg, label))
    con.executescript("""
        CREATE INDEX idx_firms_reg ON firms(reg);
        CREATE INDEX idx_reps_reg ON reps(reg);
        CREATE VIRTUAL TABLE fts_firms USING fts5(name, content='firms', content_rowid='rowid');
        INSERT INTO fts_firms(fts_firms) VALUES('rebuild');
        CREATE VIRTUAL TABLE fts_reps USING fts5(person, content='reps', content_rowid='rowid');
        INSERT INTO fts_reps(fts_reps) VALUES('rebuild');
    """)
    con.commit()
    con.close()


class Fixture(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.db = os.path.join(d, "onrc-new.db")
        self.store = os.path.join(d, "radiere.db")
        build(self.db)
        store = blocking.open_store(self.store)
        store.executemany("INSERT INTO radiere VALUES (?,?)",
                          [(f[0], f[5]) for f in FIRMS if f[5]])
        store.commit()
        store.close()

    def apply(self, **kw):
        return blocking.apply(self.db, SEEN, source="firme-19-10-2026", today=TODAY,
                              store_path=self.store, **kw)

    def query(self, sql):
        con = sqlite3.connect(self.db)
        try:
            return [r[0] for r in con.execute(sql)]
        finally:
            con.close()


class Apply(Fixture):
    def test_periods(self):
        counts = self.apply()
        self.assertEqual(sorted(self.query("SELECT person FROM reps")),
                         ["DUMITRESCU ION", "GEORGESCU ACTIVUL", "POPESCU RECENTUL",
                          "STANESCU REPUSUL", "VASILESCU ANA"])
        self.assertEqual(sorted(self.query("SELECT name FROM firms")),
                         ["ACTIVA SRL", "DUMITRESCU ION PFA", "RECENTA SRL", "REPUSA SRL",
                          "VASILESCU ANA II", "VECHE SRL"])
        self.assertEqual({k: counts[k] for k in ("blocked_firms", "sole_traders", "reps", "firms")},
                         {"blocked_firms": 3, "sole_traders": 2, "reps": 3, "firms": 2})

    def test_store_keeps_the_earliest_date_and_forgets_a_reinstated_firm(self):
        counts = self.apply()
        con = sqlite3.connect(self.store)
        since = dict(con.execute("SELECT reg, since FROM radiere"))
        self.assertEqual(since["J12/1/2010"], "2015-03-01")
        self.assertEqual(since["F12/5/2010"], SEEN)
        self.assertNotIn("J12/7/2010", since)
        self.assertEqual(counts["reinstated"], 1)
        self.assertEqual(con.execute("SELECT source, seen FROM loads").fetchall(),
                         [("firme-19-10-2026", SEEN)])

    def test_search_index_forgets_the_hidden(self):
        self.apply()
        hits = self.query("SELECT person FROM fts_reps WHERE fts_reps MATCH 'ionescu OR marinescu'")
        self.assertEqual(hits, [])
        self.assertEqual(self.query("SELECT name FROM fts_firms WHERE fts_firms MATCH 'marinescu'"), [])
        self.assertEqual(self.query("SELECT name FROM fts_firms WHERE fts_firms MATCH 'veche'"),
                         ["VECHE SRL"])

    def test_hidden_names_leave_the_file(self):
        self.apply()
        raw = read(self.db)
        for name in (b"IONESCU VECHIUL", b"MARINESCU", b"STOICA", b"vechiul", b"marinescu",
                     b"stoica"):
            self.assertNotIn(name, raw)

    def test_nothing_is_hidden_early(self):
        blocking.apply(self.db, SEEN, today="2014-01-01", store_path=self.store)
        self.assertEqual(len(self.query("SELECT reg FROM reps")), len(FIRMS))
        self.assertEqual(len(self.query("SELECT reg FROM firms")), len(FIRMS))

    def test_dry_run_counts_and_changes_nothing(self):
        before = read(self.db), read(self.store)
        counts = self.apply(dry_run=True)
        self.assertEqual({k: counts[k] for k in ("blocked_firms", "sole_traders", "reps")},
                         {"blocked_firms": 3, "sole_traders": 2, "reps": 3})
        self.assertEqual((read(self.db), read(self.store)), before)

    def test_cli(self):
        env = dict(os.environ, RADIERE_DB=self.store)
        out = subprocess.run([sys.executable, blocking.__file__, "apply", "--db", self.db,
                              "--seen", SEEN, "--today", TODAY, "--json"],
                             capture_output=True, text=True, env=env)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(json.loads(out.stdout)["blocked_firms"], 3)
        bad = subprocess.run([sys.executable, blocking.__file__, "apply", "--db", self.db,
                              "--seen", "19-10-2026"], capture_output=True, text=True, env=env)
        self.assertEqual(bad.returncode, 1)


class Seed(unittest.TestCase):
    LAYOUTS = {
        "2013": ["VECHE SRL|0|J12/1/2010|1084,2075|Cluj|Cluj-Napoca",
                 "ALTA SRL|0|J12/9/2010|1048|Cluj|Cluj-Napoca"],
        "2016": ['DENUMIRE|CUI|COD_INMATRICULARE|STARE_FIRMA|JUDET|LOCALITATE',
                 '"VECHE SRL"|"1000"|"J12/1/2010"|"1084"|"Cluj"|"Cluj-Napoca"',
                 '"STOICA PF"|"0"|"F12/8/2005"|"2076,1084"|"Cluj"|"Turda"'],
        "2025": ["DENUMIRE^CUI^COD_INMATRICULARE^EUID^STARE_FIRMA^ADRESA_COMPLETA",
                 "NOUA SRL^1^J2024000123456^ROONRC.J2024000123456^1084^Str. X, Cluj"],
        "stare": ["COD_INMATRICULARE^COD", "J12/1/2010^1084", "J12/3/2010^1048",
                  "F12/4/2010^2069", "F12/4/2010^1084"],
    }

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.store = os.path.join(self.dir, "radiere.db")

    def seed(self, layout, seen, lines=None):
        path = os.path.join(self.dir, layout + ".csv")
        with open(path, "w", encoding="utf-8-sig") as f:
            f.write("\r\n".join(lines or self.LAYOUTS[layout]) + "\r\n")
        return blocking.seed_source(path, seen, self.store)

    def since(self):
        return dict(sqlite3.connect(self.store).execute("SELECT reg, since FROM radiere"))

    def test_every_layout_and_the_earliest_date_wins(self):
        self.assertEqual(self.seed("2016", "2016-11-03")["struck_off"], 2)
        self.assertEqual(self.seed("2013", "2013-10-21")["struck_off"], 1)
        self.assertEqual(self.seed("2025", "2025-03-19")["struck_off"], 1)
        self.assertEqual(self.seed("stare", "2026-10-20")["struck_off"], 2)
        self.assertEqual(self.since(), {"J12/1/2010": "2013-10-21", "F12/8/2005": "2016-11-03",
                                        "J2024000123456": "2025-03-19",
                                        "F12/4/2010": "2026-10-20"})

    def test_a_struck_off_list_without_status(self):
        lines = ["EPITOME SA|24107196|J40/11193/2008", "VECHE SRL|0|J12/1/2010"]
        self.assertEqual(self.seed("open-data-21-10-2013-radiate-fara-sediu", "2013-10-22",
                                   lines)["struck_off"], 2)
        self.assertEqual(self.seed("open-data-21-10-2013-neradiate-fara-sediu", "2013-10-22",
                                   ["ALTA SRL|0|J12/9/2010"])["struck_off"], 0)
        self.assertEqual(self.since(), {"J40/11193/2008": "2013-10-22",
                                        "J12/1/2010": "2013-10-22"})

    def test_a_misread_layout_is_rolled_back(self):
        self.seed("2016", "2016-11-03")
        with self.assertRaises(RuntimeError):
            self.seed("bad", "2010-01-01",
                      ["COD_INMATRICULARE^STARE_FIRMA", "VECHE SRL^1084", "J12/1/2010^1084"])
        self.assertEqual(self.since()["J12/1/2010"], "2016-11-03")
        loads = sqlite3.connect(self.store).execute("SELECT count(*) FROM loads").fetchone()[0]
        self.assertEqual(loads, 1)

    def test_a_truncated_last_row_is_tolerated(self):
        lines = self.LAYOUTS["2025"] + ["NOUA SRL^1^J2024000123457^ROONRC.J2024000123457^1084^Str"
                                        for _ in range(200)] + ["TAIATA S"]
        self.assertEqual(self.seed("cut", "2025-03-19", lines)["struck_off"], 201)


if __name__ == "__main__":
    unittest.main()
