#!/usr/bin/env python3
"""Checks for ingest.py and extend.py under GDPR task 922 on tiny ONRC-shaped
CSVs: no street for sole traders, no residence for representatives.
Run: python3 -m unittest test_ingest"""
import contextlib
import io
import os
import sqlite3
import sys
import tempfile
import unittest
from unittest import mock

import caen
import extend
import ingest
import refresh

FIRME_HEADER = ("DENUMIRE^CUI^COD_INMATRICULARE^DATA_INMATRICULARE^EUID^FORMA_JURIDICA^"
                "ADR_TARA^ADR_JUDET^ADR_LOCALITATE^ADR_DEN_STRADA^ADR_NR_STRADA^ADR_BLOC^"
                "ADR_SCARA^ADR_ETAJ^ADR_APARTAMENT^ADR_COD_POSTAL^ADR_SECTOR^ADR_COMPLETARE^"
                "WEB^TARA_FIRMA_MAMA")
REPS_HEADER = ("COD_INMATRICULARE^PERSOANA_IMPUTERNICITA^CALITATE^DATA_NASTERE^"
               "LOCALITATE_NASTERE^JUDET_NASTERE^TARA_NASTERE^LOCALITATE^JUDET^TARA")
# firme-03-12-2026: ONRC put TIP_EXERCITARE_PUTERI third.
REPS_HEADER_2026_12 = ("COD_INMATRICULARE^PERSOANA_IMPUTERNICITA^TIP_EXERCITARE_PUTERI^CALITATE^"
                       "DATA_NASTERE^LOCALITATE_NASTERE^JUDET_NASTERE^TARA_NASTERE^LOCALITATE^"
                       "JUDET^TARA")


def firm(name, cui, reg, form):
    return "^".join([name, cui, reg, "01.02.2015", "ROONRC." + reg, form, "România",
                     "Cluj", "Cluj-Napoca", "Str. Florilor", "12", "BLOC-B4X", "SC-Z", "ET-9",
                     "AP-77", "400123", "", "lângă piață", "", ""])


FIRMS = [firm("ALFA SRL", "1234567", "J12/1/2015", "SRL"),
         firm("POP ION PFA", "2345678", "F12/2/2015", "PFA"),
         firm("POP ANA ÎNTREPRINDERE INDIVIDUALĂ", "3456789", "F12/3/2015", "II"),
         firm("POP FAMILIE", "4567890", "F12/4/2015", "IF"),
         firm("VECHI PF", "5678901", "F12/5/2005", "PF"),
         firm("VECHI AF", "6789012", "F12/6/2005", "AF"),
         firm("BETA SA", "7890123", "J12/7/2015", "SA"),
         firm("CNP PF", "1700101123456", "F12/8/1995", "PF")]
REPS = ["J12/1/2015^POPESCU ION^ADMINISTRATOR^01.01.1970^Turda^Cluj^România^"
        "Sat Rezidență^Județ Rezidență^România",
        "F12/2/2015^POP ION^TITULAR^02.02.1980^Gherla^Cluj^România^Gherla^Cluj^România"]

NOMENCLATOR = ["1048^funcțiune", "1084^radiată", "2069^sediu expirat", "2071^sediu radiat",
               "2053^cerere de radiere cf. art.237 din Legea nr. 31/1990 trimisă la tribunal "
               "spre soluționare"]
STARE = ["J12/1/2015^1048", "J12/1/2015^2071",
         "F12/2/2015^2053",
         "F12/5/2005^1084", "F12/5/2005^2069",
         "F12/6/2005^1084"]


def write(path, header, lines):
    with open(path, "w", encoding="utf-8-sig") as f:
        f.write("\n".join([header] + lines) + "\n")


class Build(unittest.TestCase):
    """Runs ingest.main() then extend.main() with downloads replaced by the
    fixtures above, as refresh.py runs them."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.db = os.path.join(self.dir, "onrc.db")
        self.fixtures = {"od_firme.csv": (FIRME_HEADER, FIRMS),
                         "od_reprezentanti_legali.csv": (REPS_HEADER, REPS),
                         "n_stare_firma.csv": ("COD^DENUMIRE", NOMENCLATOR),
                         "od_stare_firma.csv": ("COD_INMATRICULARE^COD", STARE)}

        def fake_download(url, dest, *a, **k):
            header, lines = self.fixtures[os.path.basename(dest)]
            write(dest, header, lines)

        env = mock.patch.dict(os.environ, {"PJ_QUIET": "1"})
        env.start()
        self.addCleanup(env.stop)
        for module in (ingest, extend):
            for name, value in (("BASE", self.dir), ("DB", self.db), ("download", fake_download)):
                patch = mock.patch.object(module, name, value)
                patch.start()
                self.addCleanup(patch.stop)

    def connect(self):
        con = sqlite3.connect(self.db)
        con.row_factory = sqlite3.Row
        return con

    def test_sole_traders_keep_locality_and_county_but_no_street(self):
        ingest.main()
        con = self.connect()
        got = {r["form"]: r for r in con.execute("SELECT * FROM firms WHERE name != 'CNP PF'")}
        for form in ("PFA", "II", "IF", "PF", "AF"):
            self.assertIsNone(got[form]["street"], form)
            self.assertEqual((got[form]["locality"], got[form]["county"]),
                             ("Cluj-Napoca", "Cluj"), form)
        for form in ("SRL", "SA"):
            self.assertEqual(got[form]["street"], "Str. Florilor 12", form)

    def test_no_address_detail_reaches_the_file(self):
        ingest.main()
        extend.main()
        with open(self.db, "rb") as f:
            raw = f.read()
        for detail in ("BLOC-B4X", "SC-Z", "ET-9", "AP-77", "400123", "lângă piață"):
            self.assertNotIn(detail.encode(), raw, detail)

    def test_representatives_keep_birth_but_no_residence(self):
        ingest.main()
        con = self.connect()
        self.assertEqual([c[1] for c in con.execute("PRAGMA table_info(reps)")],
                         ["reg", "person", "role", "birth_date"])
        con.close()
        extend.main()
        con = self.connect()
        self.assertEqual([c[1] for c in con.execute("PRAGMA table_info(reps)")],
                         ["reg", "person", "role", "birth_date", "birth_locality", "birth_county"])
        r = con.execute("SELECT * FROM reps WHERE person = 'POPESCU ION'").fetchone()
        self.assertEqual(tuple(r), ("J12/1/2015", "POPESCU ION", "ADMINISTRATOR", "01.01.1970",
                                    "Turda", "Cluj"))
        con.close()
        with open(self.db, "rb") as f:
            raw = f.read()
        for detail in ("Sat Rezidență", "Județ Rezidență"):
            self.assertNotIn(detail.encode(), raw, detail)

    def test_a_column_added_before_the_role_does_not_shift_the_representatives(self):
        self.fixtures["od_reprezentanti_legali.csv"] = (REPS_HEADER_2026_12, [
            "J12/1/2015^POPESCU ION^Puteri exercitate separat^administrator^01/01/1970 13:14:54^"
            "Turda^Cluj^România^Sat Rezidență^Județ Rezidență^România"])
        ingest.main()
        con = self.connect()
        self.assertEqual(tuple(con.execute("SELECT * FROM reps").fetchone()),
                         ("J12/1/2015", "POPESCU ION", "administrator", "01/01/1970 13:14:54"))
        con.close()
        extend.main()
        con = self.connect()
        self.assertEqual(tuple(con.execute("SELECT * FROM reps").fetchone()),
                         ("J12/1/2015", "POPESCU ION", "administrator", "01/01/1970 13:14:54",
                          "Turda", "Cluj"))

    def test_columns_in_another_order_are_still_read_by_name(self):
        self.fixtures["od_stare_firma.csv"] = ("COD^COD_INMATRICULARE", ["1084^F12/6/2005"])
        ingest.main()
        extend.main()
        con = self.connect()
        self.assertEqual(dict(con.execute("SELECT reg, label FROM stare")),
                         {"F12/6/2005": "Radiată"})

    def test_a_representatives_file_without_a_column_we_read_stops_the_build(self):
        self.fixtures["od_reprezentanti_legali.csv"] = (
            REPS_HEADER.replace("DATA_NASTERE", "DATA_N"), REPS)
        with self.assertRaisesRegex(RuntimeError, "od_reprezentanti_legali.csv.*DATA_NASTERE"):
            ingest.main()

    def test_a_firms_file_without_a_column_we_read_stops_the_build(self):
        self.fixtures["od_firme.csv"] = (FIRME_HEADER.replace("FORMA_JURIDICA", "FORMA"), FIRMS)
        with self.assertRaisesRegex(RuntimeError, "od_firme.csv.*FORMA_JURIDICA"):
            ingest.main()

    def test_a_status_file_without_a_column_we_read_stops_the_build(self):
        ingest.main()
        self.fixtures["od_stare_firma.csv"] = ("COD_INMATRICULARE^STARE", STARE)
        with self.assertRaisesRegex(RuntimeError, "od_stare_firma.csv.*COD"):
            extend.main()

    def test_only_code_1084_reads_struck_off_and_it_outlives_later_notes(self):
        ingest.main()
        extend.main()
        con = self.connect()
        labels = dict(con.execute("SELECT reg, label FROM stare"))
        self.assertEqual(labels, {
            "J12/1/2015": "Sediu radiat",
            "F12/2/2015": "Cerere de radiere cf. art.237 din legea nr. 31/1990 trimisă la "
                          "tribunal spre soluționare",
            "F12/5/2005": "Radiată",
            "F12/6/2005": "Radiată"})
        self.assertEqual(con.execute("PRAGMA user_version").fetchone()[0], extend.LABEL_DECODER)

    def test_a_personal_id_in_the_cui_column_is_not_stored(self):
        ingest.main()
        con = self.connect()
        row = con.execute("SELECT cui, form, locality FROM firms WHERE name = 'CNP PF'").fetchone()
        self.assertEqual(tuple(row), (None, "PF", "Cluj-Napoca"))
        self.assertEqual(con.execute("SELECT count(*) FROM firms WHERE cui IS NOT NULL")
                         .fetchone()[0], 7)
        con.close()
        with mock.patch.object(ingest, "DROP_CNP", False):
            ingest.main()
        con = self.connect()
        self.assertEqual(con.execute("SELECT cui FROM firms WHERE name = 'CNP PF'").fetchone()[0],
                         1700101123456)


class Caen(unittest.TestCase):
    def read(self, text):
        return list(caen.rows(io.BytesIO(text.encode("utf-8-sig"))))

    def test_activity_codes_are_read_by_column_name(self):
        want = [("J12/1/2015", "6201", 2), ("J12/1/2015", "6202", 3)]
        self.assertEqual(self.read(
            "COD_INMATRICULARE^COD_CAEN_AUTORIZAT^VER_CAEN_AUTORIZAT\n"
            "J12/1/2015^6201^2\nJ12/1/2015^6202^3\nJ12/1/2015^6203^1\n"), want)
        self.assertEqual(self.read(
            "COD_INMATRICULARE^NOU^COD_CAEN_AUTORIZAT^VER_CAEN_AUTORIZAT\n"
            "J12/1/2015^2^6201^2\nJ12/1/2015^3^6202^3\nJ12/1/2015^2^6203^1\n"), want)

    def test_a_file_without_a_column_we_read_stops_the_build(self):
        with self.assertRaisesRegex(RuntimeError, "no column VER_CAEN_AUTORIZAT"):
            self.read("COD_INMATRICULARE^COD_CAEN_AUTORIZAT^VERSIUNE\nJ12/1/2015^6201^2\n")


class Notify(unittest.TestCase):
    def test_a_missing_vb_notify_does_not_fail_the_run(self):
        for module in (ingest, refresh):
            with mock.patch.dict(os.environ, {"PATH": "/nonexistent"}), \
                    contextlib.redirect_stdout(io.StringIO()) as out:
                module.notify("title", "body")
            self.assertIn("vb-notify not sent", out.getvalue(), module.__name__)


def reps_db(path, rows):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT, "
                "birth_locality TEXT, birth_county TEXT)")
    con.executemany("INSERT INTO reps VALUES (?,?,?,?,?,?)", rows)
    con.commit()
    con.close()


GOOD_REPS = ([("J12/%d/2015" % i, "POPESCU ION", "administrator", "01/01/1970 13:14:54",
               "Turda", "Cluj") for i in range(90)]
             + [("J12/%d/2016" % i, "LICHIDATOR IPURL", "lichidator", "", "", "")
                for i in range(10)])


class Verify(unittest.TestCase):
    """refresh.verify on a built index: the shapes a shifted file breaks."""

    def setUp(self):
        self.db = os.path.join(tempfile.mkdtemp(), "onrc-new.db")

    def test_a_build_with_roles_and_birth_dates_in_place_passes(self):
        reps_db(self.db, GOOD_REPS)
        refresh.verify(self.db)

    def test_the_2026_12_shift_is_refused(self):
        # What went live on 2026-12-10: role empty, the role in the birth
        # date, the birth date in the birthplace.
        reps_db(self.db, [(reg, person, "", role, born, place)
                          for reg, person, role, born, place, _ in GOOD_REPS])
        with self.assertRaisesRegex(RuntimeError, "role .*birth date .*birthplace"):
            refresh.verify(self.db)

    def test_no_representatives_is_refused(self):
        reps_db(self.db, [])
        with self.assertRaisesRegex(RuntimeError, "no representatives"):
            refresh.verify(self.db)


class Refresh(unittest.TestCase):
    """The order of refresh.main with every step replaced by a recorder."""

    def steps(self, argv, verify_error=None):
        steps = []
        pkg = {"name": "firme-03-12-2026", "metadata_created": "2026-12-09T05:00:00",
               "metadata_modified": "2026-12-09T05:01:09",
               "resources": [{"name": n, "url": "https://example.invalid/" + n} for n in (
                   "OD_FIRME.CSV", "OD_REPREZENTANTI_LEGALI.CSV", "OD_STARE_FIRMA.CSV")]}
        nom = {"name": "nomenclatoare-03-12-2026", "metadata_modified": "2026-12-09T04:53:56",
               "resources": [{"name": "N_STARE_FIRMA.CSV", "url": "https://example.invalid/n"}]}

        def run(cmd, **kwargs):
            steps.append(os.path.basename(cmd[1]) if cmd[0] == sys.executable else cmd[0])
            return mock.Mock(returncode=0)

        def verify(db):
            steps.append("verify")
            if verify_error:
                raise RuntimeError(verify_error)

        new_db = os.path.join(tempfile.mkdtemp(), "onrc-new.db")
        with mock.patch.object(refresh.subprocess, "run", run), \
                mock.patch.object(refresh, "ckan", lambda query: [pkg, nom]), \
                mock.patch.object(refresh, "verify", verify), \
                mock.patch.object(refresh, "NEW_DB", new_db), \
                mock.patch.object(refresh.os, "replace",
                                  lambda src, dst: steps.append("swap")), \
                contextlib.redirect_stdout(io.StringIO()):
            try:
                refresh.main(argv)
            except RuntimeError as e:
                steps.append(f"failed: {e}")
        return steps

    def test_the_build_is_verified_before_anything_is_hidden_archived_or_swapped(self):
        self.assertEqual(self.steps([]), [
            "ingest.py", "extend.py", "verify", "blocking.py", "suppress.py", "archive.py",
            "swap", "public_index.py", "systemctl", "vb-notify"])

    def test_an_empty_unit_name_skips_the_restart(self):
        with mock.patch.dict(os.environ, {"PAIANJENUL_API_UNIT": ""}):
            steps = self.steps([])
        self.assertNotIn("systemctl", steps)
        self.assertEqual(steps[-3:], ["swap", "public_index.py", "vb-notify"])

    def test_a_refused_build_leaves_the_live_index_and_the_archive_alone(self):
        self.assertEqual(self.steps([], verify_error="build refused"),
                         ["ingest.py", "extend.py", "verify", "failed: build refused"])

    def test_no_archive_rebuilds_the_live_month_without_archiving_the_bad_index(self):
        steps = self.steps(["--no-archive"])
        self.assertNotIn("archive.py", steps)
        self.assertEqual(steps[:6], ["ingest.py", "extend.py", "verify", "blocking.py",
                                     "suppress.py", "swap"])
