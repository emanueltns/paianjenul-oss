#!/usr/bin/env python3
"""Checks for registers.py (task 907): a 13-digit number typed into a
free-text field never reaches registers.db, and the registration code, which
is 13 digits in the new format, is kept as the join key.
Runs on a tiny fixture: python3 -m unittest test_registers"""
import os
import re
import sqlite3
import tempfile
import unittest
from unittest import mock

import registers

IF_ROWS = [
    "COD_INMATRICULARE^NUME^DATA_NASTERE^LOCALITATE_NASTERE^JUDET_NASTERE^TARA_NASTERE^CALITATE",
    "F01/94/1997^POP ANA^10/03/1954^BISTRA^Alba^România^reprezentant întreprindere familiala",
    "F2024000123456^POP ION 1800101123456^01/01/1980^1800101123456 Cluj^^România^membru întreprindere familiala",
    "F01/95/1997^KISS ANNA^02/02/1970^Budapesta^^Ungaria^membru asociatie familiala",
    "F01/96/1997^RADU PLECATUL^03/03/1960^Aiud^Alba^România^reprezentant întreprindere familiala",
]
# F01/96/1997 has no firms row: blocking.py removed it a year after it was struck off.
FIRM_REGS = ["F01/94/1997", "F2024000123456", "F01/95/1997"]
BRANCH_ROWS = [
    "COD_INMATRICULARE^TIP_UNITATE^DENUMIRE_SUCURSALA^EUID^COD_FISCAL^TARA",
    "J32/653/2016^Sucursală^HERRO FLEISCH SRL Sucursală^^0^Olanda",
]


class Registers(unittest.TestCase):
    def build(self, firm_regs=FIRM_REGS, if_rows=None):
        d = tempfile.mkdtemp()
        onrc = os.path.join(d, "onrc.db")
        if firm_regs is not None:
            with sqlite3.connect(onrc) as o:
                o.execute("CREATE TABLE firms (reg TEXT, name TEXT)")
                o.executemany("INSERT INTO firms VALUES (?, 'X')", [(r,) for r in firm_regs])
        for name, lines in ((registers.IF_FILE, if_rows or IF_ROWS),
                            (registers.BRANCH_FILE, BRANCH_ROWS)):
            with open(os.path.join(d, name.lower()), "w", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
        db = os.path.join(d, "registers.db")
        env = {"REGISTERS_DIR": d}
        with mock.patch.dict(os.environ, env), mock.patch.object(registers, "DB_PATH", db), \
                mock.patch.object(registers, "ONRC_PATH", onrc), \
                mock.patch.object(registers, "MIN_IF", 4), mock.patch.object(registers, "MIN_BRANCHES", 1):
            registers.main()
        con = sqlite3.connect(db)
        con.row_factory = sqlite3.Row
        return con

    def test_no_thirteen_digit_number_is_stored(self):
        con = self.build()
        for row in con.execute("SELECT person, role, birth_date, birth_locality, birth_county FROM if_reps"):
            for value in row:
                self.assertIsNone(re.search(r"\d{13}", value or ""), value)
        names = [r[0] for r in con.execute("SELECT person FROM if_reps ORDER BY rowid")]
        self.assertEqual(names, ["POP ANA", "POP ION", "KISS ANNA"])

    def test_a_column_added_in_the_middle_does_not_shift_the_members(self):
        # What ONRC did to od_reprezentanti_legali in firme-03-12-2026.
        shifted = [IF_ROWS[0].replace("^DATA_NASTERE", "^TIP^DATA_NASTERE")] + [
            "^".join(line.split("^")[:2] + ["nou"] + line.split("^")[2:]) for line in IF_ROWS[1:]]
        want = [tuple(r) for r in self.build().execute("SELECT * FROM if_reps ORDER BY rowid")]
        got = [tuple(r) for r in self.build(if_rows=shifted).execute(
            "SELECT * FROM if_reps ORDER BY rowid")]
        self.assertEqual(got, want)

    def test_a_file_without_a_column_we_read_stops_the_build(self):
        broken = [IF_ROWS[0].replace("CALITATE", "ROL")] + IF_ROWS[1:]
        with self.assertRaisesRegex(RuntimeError, "OD_REPREZENTANTI_IF.CSV has no column CALITATE"):
            self.build(if_rows=broken)

    def test_new_format_registration_code_is_kept(self):
        con = self.build()
        regs = {r[0] for r in con.execute("SELECT reg FROM if_reps")}
        self.assertIn("F2024000123456", regs)

    def test_roles_birthplace_and_branch(self):
        con = self.build()
        rows = {r["person"]: r for r in con.execute("SELECT * FROM if_reps")}
        self.assertEqual(rows["POP ANA"]["role"], "reprezentant întreprindere familială")
        self.assertEqual(rows["POP ANA"]["birth_county"], "Alba")
        self.assertEqual(rows["KISS ANNA"]["role"], "membru asociație familială")
        self.assertEqual(rows["KISS ANNA"]["birth_county"], "Ungaria")
        b = con.execute("SELECT * FROM branches").fetchone()
        self.assertEqual((b["country"], b["tax_code"]), ("Olanda", ""))
        hits = con.execute("SELECT count(*) FROM fts_if_reps('\"pop\"*')").fetchone()[0]
        self.assertEqual(hits, 2)


    def test_members_of_a_firm_gone_from_the_index_are_dropped(self):
        con = self.build()
        self.assertNotIn("RADU PLECATUL", {r[0] for r in con.execute("SELECT person FROM if_reps")})
        self.assertEqual(con.execute("SELECT count(*) FROM fts_if_reps('radu')").fetchone()[0], 0)

    def test_no_firm_index_stops_the_build(self):
        with self.assertRaises(RuntimeError):
            self.build(firm_regs=None)


if __name__ == "__main__":
    unittest.main()
