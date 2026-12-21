#!/usr/bin/env python3
"""Checks for courts.py under GDPR task 922: no criminal case is stored or
served, only the firm's own party row is kept, a case where the firm is no
party (a substring hit) is dropped, and purge() cleans a database filled
before that. Runs on tiny fixtures: python3 -m unittest test_courts"""
import os
import sqlite3
import tempfile
import unittest

import courts


def dosar(numar, category, stage, parties, appeals=(), obiect="pretenții"):
    parti = "".join(f"<DosarParte><nume>{n}</nume><calitateParte>{r}</calitateParte></DosarParte>"
                    for n, r in parties)
    cai = "".join(f"<DosarCaleAtac><dataDeclarare>2024-02-01T00:00:00</dataDeclarare>"
                  f"<parteDeclaratoare>{by}</parteDeclaratoare><tipCaleAtac>Apel</tipCaleAtac>"
                  f"</DosarCaleAtac>" for by in appeals)
    return (f"<Dosar><numar>{numar}</numar><data>2024-01-10T00:00:00</data>"
            f"<institutie>TribunalulBUCURESTI</institutie><categorieCaz>{category}</categorieCaz>"
            f"<categorieCazNume>{category}</categorieCazNume><stadiuProcesual>{stage}</stadiuProcesual>"
            f"<stadiuProcesualNume>{stage}</stadiuProcesualNume><obiect>{obiect}</obiect>"
            f"<dataModificare>2024-05-01T00:00:00</dataModificare><parti>{parti}</parti>"
            f"<sedinte/><caiAtac>{cai}</caiAtac></Dosar>")


def response(*dosare):
    return ('<?xml version="1.0" encoding="utf-8"?><soap:Envelope '
            'xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>'
            '<CautareDosare2Response xmlns="portalquery.just.ro"><CautareDosare2Result>'
            + "".join(dosare) +
            "</CautareDosare2Result></CautareDosare2Response></soap:Body></soap:Envelope>").encode()


CIVIL = dosar("100/3/2024", "Civil", "Fond",
              [("ALFA SRL", "Reclamant"), ("POPESCU ION", "Pârât")],
              appeals=("POPESCU ION", "ALFA SRL"))
CRIMINAL = dosar("200/3/2024", "Penal", "Fond",
                 [("ALFA SRL", "Parte responsabilă civilmente"), ("IONESCU VASILE", "Inculpat")])
NCPP_STAGE = dosar("300/3/2024", "Civil", "ContestaţieNCPP",
                   [("ALFA SRL", "Contestator")])
CRIMINAL_ROLE = dosar("400/3/2024", "Civil", "Fond",
                      [("ALFA SRL", "Parte civilă"), ("GEORGESCU ANA", "Învinuit")])
SUBSTRING_HIT = dosar("500/3/2024", "Faliment", "Fond",
                      [("BETA ALFA SRL", "Debitor"), ("POPA MARIA", "Creditor")])
SHARED = dosar("600/3/2024", "Litigiicuprofesionistii", "Fond",
               [("ALFA SRL", "Reclamant"), ("GAMA SRL", "Pârât"), ("DUMITRU DAN", "Intervenient")])


class Fixture(unittest.TestCase):
    def setUp(self):
        self.path = os.path.join(tempfile.mkdtemp(), "courts.db")
        self.con = courts._open(self.path)

    def ingest(self, name, *dosare):
        courts.store(self.con, list(courts.parse_dosare(response(*dosare))), name, 1)
        self.con.commit()

    def numbers(self):
        return sorted(n for (n,) in self.con.execute("SELECT numar FROM dosar"))


class IsCriminal(unittest.TestCase):
    def test_markers(self):
        self.assertTrue(courts.is_criminal("Penal", "Penal", "Fond", []))
        self.assertTrue(courts.is_criminal(None, None, "ContestatieInAnulareNCPP", []))
        self.assertTrue(courts.is_criminal("Civil", "Civil", "Fond", ["intimat persoană vătămată"]))
        self.assertTrue(courts.is_criminal("Civil", "Civil", "Fond", ["Învinuit suspect"]))
        self.assertFalse(courts.is_criminal("Civil", "Civil", "Fond", ["Petent", "Intimat"]))
        self.assertFalse(courts.is_criminal("Faliment", "Faliment", "Apel", ["Creditor", "Debitor"]))


class Store(Fixture):
    def test_criminal_cases_are_not_stored(self):
        self.ingest("ALFA SRL", CIVIL, CRIMINAL, NCPP_STAGE, CRIMINAL_ROLE)
        self.assertEqual(self.numbers(), ["100/3/2024"])

    def test_only_the_firm_party_is_kept(self):
        self.ingest("ALFA SRL", CIVIL)
        self.assertEqual(self.con.execute("SELECT nume, calitate FROM dosar_parte").fetchall(),
                         [("ALFA SRL", "Reclamant")])
        declared = sorted(self.con.execute("SELECT parte_declaratoare FROM dosar_cale_atac"),
                          key=str)
        self.assertEqual(declared, [("ALFA SRL",), (None,)])

    def test_substring_hit_is_not_stored(self):
        self.ingest("ALFA SRL", SUBSTRING_HIT)
        self.assertEqual(self.numbers(), [])
        self.assertEqual(self.con.execute("SELECT count(*) FROM dosar_parte").fetchone()[0], 0)

    def test_second_firm_keeps_the_first_firm_party(self):
        self.ingest("ALFA SRL", SHARED)
        self.ingest("GAMA SRL", SHARED)
        names = sorted(n for (n,) in self.con.execute("SELECT nume FROM dosar_parte"))
        self.assertEqual(names, ["ALFA SRL", "GAMA SRL"])
        for firm, role in (("ALFA SRL", "Reclamant"), ("GAMA SRL", "Pârât")):
            cases = courts.company_cases(self.con, firm)["cases"]
            self.assertEqual([(c["number"], c["role"]) for c in cases], [("600/3/2024", role)])

    def test_a_case_turning_criminal_is_removed(self):
        self.ingest("ALFA SRL", dosar("700/3/2024", "Civil", "Fond", [("ALFA SRL", "Petent")]))
        self.ingest("ALFA SRL", dosar("700/3/2024", "Civil", "Fond",
                                      [("ALFA SRL", "Petent"), ("POP ION", "Inculpat")]))
        self.assertEqual(self.numbers(), [])
        self.assertEqual(self.con.execute("SELECT count(*) FROM dosar_subiect").fetchone()[0], 0)


class Legacy(Fixture):
    """A database written before task 922: every party, criminal cases and
    substring hits all stored as the portal returned them."""
    def setUp(self):
        super().setUp()
        for name, d in (("ALFA SRL", CIVIL), ("ALFA SRL", CRIMINAL), ("ALFA SRL", SUBSTRING_HIT),
                        ("ALFA SRL", SHARED), ("GAMA SRL", SHARED)):
            for x in courts.parse_dosare(response(d)):
                n = courts.dosar_id(x)
                self.con.execute("INSERT OR REPLACE INTO dosar VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                                 (n, x["numar"], x["numar_vechi"], x["data"], x["institutie"],
                                  x["departament"], x["categorie_caz"], x["categorie_caz_nume"],
                                  x["stadiu_procesual"], x["stadiu_procesual_nume"], x["obiect"],
                                  x["data_modificare"]))
                self.con.execute("DELETE FROM dosar_parte WHERE dosar_id = ?", (n,))
                self.con.executemany("INSERT INTO dosar_parte VALUES (?,?,?)",
                                     [(n, a, b) for a, b in x["parti"]])
                self.con.execute("DELETE FROM dosar_cale_atac WHERE dosar_id = ?", (n,))
                self.con.executemany("INSERT INTO dosar_cale_atac VALUES (?,?,?,?)",
                                     [(n,) + c for c in x["cai_atac"]])
                self.con.execute("INSERT OR REPLACE INTO dosar_subiect VALUES (?,?,?)", (n, name, 1))
        self.con.commit()

    def test_card_never_shows_a_criminal_case(self):
        numbers = [c["number"] for c in courts.company_cases(self.con, "ALFA SRL")["cases"]]
        self.assertEqual(sorted(numbers), ["100/3/2024", "600/3/2024"])

    def test_dry_run_counts_and_changes_nothing(self):
        before = self.con.execute("SELECT count(*) FROM dosar_parte").fetchone()[0]
        counts = courts.purge(self.con, dry_run=True)
        self.assertEqual(counts, {"cases": 4, "criminal": 1, "no_firm_party": 1, "firm_links": 0,
                                  "other_parties": 2, "appeal_names": 1})
        self.assertEqual(self.con.execute("SELECT count(*) FROM dosar_parte").fetchone()[0], before)

    def test_purge(self):
        courts.purge(self.con)
        self.assertEqual(self.numbers(), ["100/3/2024", "600/3/2024"])
        names = sorted(n for (n,) in self.con.execute("SELECT nume FROM dosar_parte"))
        self.assertEqual(names, ["ALFA SRL", "ALFA SRL", "GAMA SRL"])
        self.assertEqual(sorted(self.con.execute("SELECT parte_declaratoare FROM dosar_cale_atac"),
                                key=str), [("ALFA SRL",), (None,)])
        for table in ("dosar_parte", "dosar_sedinta", "dosar_cale_atac", "dosar_subiect"):
            orphans = self.con.execute(f"SELECT count(*) FROM {table} WHERE dosar_id NOT IN "
                                       "(SELECT id FROM dosar)").fetchone()[0]
            self.assertEqual(orphans, 0, table)
        self.assertEqual(courts.purge(self.con, dry_run=True),
                         {"cases": 2, "criminal": 0, "no_firm_party": 0, "firm_links": 0,
                          "other_parties": 0, "appeal_names": 0})

    def test_purged_names_leave_the_file(self):
        courts.purge(self.con)
        self.con.close()
        with open(self.path, "rb") as f:
            raw = f.read()
        for name in (b"IONESCU VASILE", b"POPESCU ION", b"DUMITRU DAN", b"POPA MARIA"):
            self.assertNotIn(name, raw)

    def test_purge_cli(self):
        self.con.close()
        import subprocess
        import sys
        out = subprocess.run([sys.executable, courts.__file__, "--purge", "--dry-run",
                              "--db", self.path], capture_output=True, text=True)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn("would remove cases=4, criminal=1", out.stdout)
        con = sqlite3.connect(self.path)
        self.assertEqual(con.execute("SELECT count(*) FROM dosar").fetchone()[0], 4)


if __name__ == "__main__":
    unittest.main()
