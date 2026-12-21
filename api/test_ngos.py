#!/usr/bin/env python3
"""Checks for ngos.py (task 910): the statement columns, the register's
hand-typed text (Excel escapes, 13-digit numbers), the name-plus-county join
that pairs only one-to-one keys, and the switch on the HTTP route.
Runs on tiny fixtures: python3 -m unittest test_ngos"""
import io
import os
import re
import shutil
import sqlite3
import tempfile
import unittest
import zipfile
from unittest import mock
from xml.sax.saxutils import escape

import flags
import ngos

HEADER = "CUI,CAEN,CAENO," + ",".join(f"I{n}" for n in range(1, 47))
# A real 2025 line: I38 = I14 + I30 and I42 = I38 - I40, so the even columns
# are the year's actual figures.
ROW = ("14503673,210,9499,135151,8351234,,8249059,102175,,444940,1704367,,6337078,0,6337078,"
       ",1067592,,1008177,0,59415,0,0,,,,,0,0,0,0,0,1018371,0,663643,0,354728,0,0,0,2085963,"
       "0,1671820,0,414143,0,0,0,2")
REG_HEADER = ["Denumire", "Numar inreg Reg National", "Starea actuala", "sediu schimbat",
              "organizatia trece in circumscriptia altei instante", "Judet", "Localitate",
              "Adresa", "Scopul initial", "HG utilitate publica", "Data HG utilitate publica"]


def xlsx(path, rows):
    """A minimal workbook: inline strings only, which xlsx_rows reads too."""
    def cell(ref, value):
        return f'<c r="{ref}" t="inlineStr"><is><t>{escape(value)}</t></is></c>'
    body = "".join(
        f'<row r="{i + 1}">' + "".join(cell(f"{chr(65 + j)}{i + 1}", v) for j, v in enumerate(r) if v)
        + "</row>" for i, r in enumerate(rows))
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("xl/worksheets/sheet1.xml",
                   '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                   f"<sheetData>{body}</sheetData></worksheet>")


class Statements(unittest.TestCase):
    def test_even_columns_are_the_actual_figures(self):
        out = ngos.parse_statements(io.BytesIO(f"{HEADER}\n{ROW}\n".encode()))
        f = out[14503673]
        self.assertEqual((f["income"], f["expenses"], f["surplus"], f["deficit"]),
                         (2085963, 1671820, 414143, 0))
        self.assertEqual((f["nonprofit_income"], f["economic_income"]), (1067592, 1018371))
        self.assertEqual(f["staff"], 2)
        self.assertEqual(f["assets"], 135151 + 8351234)
        self.assertEqual(f["caen"], "210")

    def test_personal_id_sized_numbers_are_dropped(self):
        out = ngos.parse_statements(io.BytesIO(f"{HEADER}\n1800101123456,,9499\n".encode()))
        self.assertEqual(out, {})


class Register(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)

    def test_cleans_the_hand_typed_text(self):
        path = os.path.join(self.dir, "a.xlsx")
        xlsx(path, [REG_HEADER,
                    ["_x000D_\nASOCIATIA PLAI_x000D_\n", "1/A/2020", "radiata", "", "", "",
                     "BUCUREŞTI", "STR. X 1", "ajutor 1800101123456 social"],
                    ["„FUNDAŢIA SOARE”", "2/B/2021", "", "", "", "CONSTANTA", "CORBU", "",
                     "", "HG 12/2005"],
                    [",, ASOCIAŢIA LUNA”", "3/C/2022"], ["- FEDERAŢIA NOR", "4/D/2023"]])
        rows = ngos.register({"asociatii": path})
        self.assertEqual([r["name"] for r in rows],
                         ["ASOCIATIA PLAI", "FUNDAŢIA SOARE", "ASOCIAŢIA LUNA", "FEDERAŢIA NOR"])
        self.assertEqual(rows[0]["state"], "radiată")
        self.assertEqual(rows[0]["county"], "Bucureşti")
        self.assertNotRegex(rows[0]["purpose"], r"\d{13}")
        self.assertEqual(rows[1]["county"], "Constanţa")
        self.assertEqual(rows[1]["public_utility"], "HG 12/2005")
        self.assertIsNone(rows[1]["state"])

    def test_quotes_are_tightened_and_kept_in_pairs(self):
        for raw, want in (('ASOCIATIA " ONCOHELP"', 'ASOCIATIA "ONCOHELP"'),
                          ('LICEUL TEORETIC " ELF "', 'LICEUL TEORETIC "ELF"'),
                          ("„FUNDAŢIA SOARE”", "FUNDAŢIA SOARE"),
                          ('ASOCIATIA " ONCOHELP', "ASOCIATIA ONCOHELP"),
                          ('CLUBUL SPORTIV"VOINTA', "CLUBUL SPORTIV VOINTA")):
            self.assertEqual(ngos.clean_name(raw), want, raw)

    def test_county_forms_fold_alike(self):
        for raw in ("MUNICIPIUL BUCUREŞTI", "Bucureşti", "BUCUREȘTI"):
            self.assertEqual(ngos.county_of(raw), "Bucureşti", raw)
        self.assertEqual(ngos.county_of("CARAŞ-SEVERIN"), "Caraş-Severin")
        self.assertEqual(ngos.county_of("Argeș"), "Argeş")


class Join(unittest.TestCase):
    def a(self, name, county="ALBA"):
        return {"name": name, "county": county, "locality": ""}

    def test_only_one_to_one_keys_pair(self):
        reg = [{"name": "ASOCIAŢIA PLAI", "county": "Alba"},
               {"name": "ASOCIATIA DOI", "county": "Alba"},
               {"name": "ASOCIATIA DOI", "county": "Alba"},
               {"name": "FUNDATIA TREI", "county": "Cluj"}]
        named = {1: self.a("ASOCIATIA PLAI"), 2: self.a("ASOCIATIA DOI"),
                 3: self.a("FUNDATIA TREI")}
        self.assertEqual(ngos.join(reg, named), {0: 1})

    def test_leading_form_word_may_differ(self):
        reg = [{"name": "CLUBUL SPORTIV X", "county": "Cluj"}]
        named = {7: self.a("ASOCIATIA CLUBUL SPORTIV X", "CLUJ")}
        self.assertEqual(ngos.join(reg, named), {0: 7})


class Build(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.db = os.path.join(self.dir, "ngos.db")
        self.cache = os.path.join(self.dir, "ngo_anaf.db")
        self.xlsx = os.path.join(self.dir, "fixture.xlsx")
        xlsx(self.xlsx, [REG_HEADER,
                         ["ASOCIATIA PLAI", "1/A/2020", "", "", "", "ALBA", "AIUD", "STR. X",
                          "sprijin"],
                         ["FUNDATIA FARA CIF", "2/B/2021", "dizolvata", "", "", "CLUJ", "CLUJ"]])
        for p in (mock.patch.object(ngos, "DB_PATH", self.db),
                  mock.patch.object(ngos, "CACHE_PATH", self.cache),
                  mock.patch.object(ngos, "MIN_REGISTER", 1),
                  mock.patch.object(ngos, "MIN_FILERS", 1),
                  mock.patch.object(ngos, "lookup", lambda cuis: 0),
                  mock.patch.object(ngos, "register_files",
                                    lambda: ("pkg", {"asociatii": "x"})),
                  mock.patch.object(ngos, "download",
                                    lambda url, path: shutil.copy(self.xlsx, path))):
            p.start()
            self.addCleanup(p.stop)
        con = ngos.open_cache()
        con.executemany("INSERT INTO anaf VALUES (?,?,1,?,?,?,?,?,?,?,?,?,?)", [
            (14503673, 1, "ASOCIAŢIA PLAI", "JUD. ALBA, AIUD", "ALBA", "Aiud", "ASOCIATIE",
             "9499", "2002-03-07", "INREGISTRAT din data 07.03.2002", 0, 0),
            (555, 1, ",, ASOCIATIA DE PROPRIETARI BLOC 4", "JUD. CLUJ", "CLUJ", "Cluj-Napoca",
             "ASOCIATIE", "9499", None, "INREGISTRAT", 1, 0)])
        con.commit()
        con.close()
        two = ROW.replace("2085963", "1000", 1)
        figs = ngos.parse_statements(io.BytesIO(f"{HEADER}\n{ROW}\n555,,9499\n".encode()))
        older = ngos.parse_statements(io.BytesIO(f"{HEADER}\n{two}\n".encode()))
        with mock.patch.object(ngos, "statements", lambda: {2025: figs, 2024: older}):
            ngos.build()

    def test_register_rows_without_a_match_stay_without_figures(self):
        page = ngos.search(match='"FARA"*')
        self.assertEqual(page["total"], 1)
        row = page["items"][0]
        self.assertIsNone(row["cui"])
        self.assertIsNone(row["income"])
        self.assertEqual(row["state"], "dizolvată")

    def test_joined_row_has_figures_and_years(self):
        d = ngos.detail(14503673)
        self.assertEqual((d["name"], d["regNr"], d["county"], d["income"]),
                         ("ASOCIATIA PLAI", "1/A/2020", "Alba", 2085963))
        self.assertEqual([y["year"] for y in d["years"]], [2025, 2024])
        self.assertEqual(d["years"][1]["income"], 1000)
        self.assertFalse(d["inactive"])

    def test_filer_missing_from_register_is_listed_from_anaf(self):
        d = ngos.detail(555)
        self.assertEqual((d["name"], d["kind"], d["county"], d["inactive"]),
                         ("ASOCIATIA DE PROPRIETARI BLOC 4", "asociație", "Cluj", True))
        self.assertIsNone(d["regNr"])

    def test_income_sort_puts_filers_first_and_counties_count(self):
        names = [r["name"] for r in ngos.search()["items"]]
        self.assertEqual(names[0], "ASOCIATIA PLAI")
        self.assertEqual(names[-1], "FUNDATIA FARA CIF")
        self.assertEqual({c["county"]: c["count"] for c in ngos.counties()},
                         {"Alba": 1, "Cluj": 2})
        self.assertEqual(ngos.search(county="Cluj")["total"], 2)
        self.assertEqual(ngos.detail(1), {})

    def test_no_thirteen_digit_number_is_stored(self):
        con = sqlite3.connect(self.db)
        for row in con.execute("SELECT name, address, locality, purpose, reg_nr FROM ngos"):
            for value in row:
                self.assertIsNone(re.search(r"\d{13}", value or ""), value)


class Route(unittest.TestCase):
    """The switch on the HTTP route, without a socket."""

    def call(self, path):
        import server
        h = server.Handler.__new__(server.Handler)
        h.path, h.headers, sent = path, {"X-Api-Key": "test-key"}, []
        h.send_json = lambda payload, status=200: sent.append((status, payload))
        with mock.patch.object(server, "API_KEY", "test-key"):
            h.do_GET()
        return sent[0]

    def test_switched_off_answers_200_disabled(self):
        state = os.path.join(tempfile.mkdtemp(), "flags.json")
        with mock.patch.object(flags, "STATE", state):
            flags._seen.update(mtime=None, overrides={})
            flags.set_flag("ngos", False)
            status, payload = self.call("/api/ngos?q=crucea")
            self.assertEqual(status, 200)
            self.assertTrue(payload["disabled"])
        flags._seen.update(mtime=None, overrides={})

    def test_missing_list_is_503_not_a_crash(self):
        with mock.patch.object(ngos, "DB_PATH", "/nonexistent/ngos.db"):
            status, payload = self.call("/api/ngos/counties")
        self.assertEqual(status, 503)


if __name__ == "__main__":
    unittest.main()
