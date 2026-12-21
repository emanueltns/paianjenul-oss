#!/usr/bin/env python3
"""Checks for archive.py: a month keeps firme next to reps and stare, sorted by
reg, without deregistered firms, with the card's CAEN (latest yearly
statement), and a missing financials.db still archives the month. reps carry
the server's personKey and no birth data, the manifest says which status
decoder built the month, and without PERSON_KEY_SECRET nothing is written.
Runs on tiny fixture databases: python3 -m unittest test_archive"""
import calendar
import contextlib
import io
import json
import lzma
import os
import shutil
import sqlite3
import tempfile
import unittest
from unittest import mock

import archive
import identity
import suppress

SECRET = "test-secret"

SCHEMA = """
CREATE TABLE firms (reg TEXT, name TEXT, cui INTEGER, reg_date TEXT,
    form TEXT, county TEXT, locality TEXT, street TEXT, web TEXT);
CREATE INDEX idx_firms_reg ON firms(reg);
CREATE INDEX idx_firms_cui ON firms(cui);
CREATE TABLE stare (reg TEXT PRIMARY KEY, label TEXT);
CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT,
    birth_locality TEXT, birth_county TEXT{residence});
CREATE INDEX idx_reps_reg ON reps(reg);
"""


def make_db(path, firms, stare, reps, when, decoder=1, stamp=0):
    """firms rows: (reg, name, cui, form, county, locality, street).
    reps rows: (reg, person, role[, birth_date, birth_locality, birth_county]).
    when: (year, month, day), the build time archive.py labels the month by.
    decoder 1 builds the reps table as before gdpr-922-data, with residence.
    stamp is the user_version extend.py writes; 0 is a build from before it."""
    con = sqlite3.connect(path)
    con.executescript(SCHEMA.format(
        residence=", res_locality TEXT, res_county TEXT" if decoder == 1 else ""))
    con.execute(f"PRAGMA user_version = {stamp}")
    con.executemany("INSERT INTO firms (reg, name, cui, form, county, locality, street) "
                    "VALUES (?, ?, ?, ?, ?, ?, ?)", firms)
    con.executemany("INSERT INTO stare VALUES (?, ?)", stare)
    con.executemany("INSERT INTO reps (reg, person, role, birth_date, birth_locality, birth_county) "
                    "VALUES (?, ?, ?, ?, ?, ?)", [(tuple(r) + (None,) * 3)[:6] for r in reps])
    con.commit()
    con.close()
    t = calendar.timegm((*when, 4, 15, 0))
    os.utime(path, (t, t))


def make_fin(path, rows):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE fin (cui INTEGER, year INTEGER, caen TEXT, "
                "src TEXT NOT NULL DEFAULT 'BL', PRIMARY KEY (cui, year))")
    con.executemany("INSERT INTO fin (cui, year, caen) VALUES (?, ?, ?)", rows)
    con.commit()
    con.close()


def with_secret(secret=SECRET):
    """PERSON_KEY_SECRET as the environment gives it; None leaves it unset
    everywhere, the .env next to identity.py included."""
    if secret is None:
        return _no_secret()
    return mock.patch.dict(os.environ, {"PERSON_KEY_SECRET": secret})


@contextlib.contextmanager
def _no_secret():
    env = {k: v for k, v in os.environ.items() if k != "PERSON_KEY_SECRET"}
    with tempfile.TemporaryDirectory() as empty, mock.patch.dict(os.environ, env, clear=True), \
            mock.patch.object(identity, "BASE", empty):
        yield


def key(person, birth_date=None, birth_locality=None, birth_county=None):
    return identity.person_identity(person, birth_date, birth_locality, birth_county, SECRET.encode())[0]


def run_archive(src, out_dir, fin, secret=SECRET):
    with mock.patch.object(archive, "SRC_DB", src), mock.patch.object(archive, "ARCHIVE_DIR", out_dir), \
            mock.patch.object(archive, "FIN_DB", fin), mock.patch.object(archive, "MIN_FREE_BYTES", 0), \
            with_secret(secret), contextlib.redirect_stdout(io.StringIO()):
        archive.main()


def read_tsv(path):
    with lzma.open(path, "rt", encoding="utf-8") as f:
        return [line.rstrip("\n").split("\t") for line in f]


def read_manifest(out, month):
    with open(os.path.join(out, month, "manifest.json"), encoding="utf-8") as f:
        return json.load(f)


FIRMS = [
    ("J40/10/2001", "BETA SRL", 222, "SRL", "Bucureşti", "Bucureşti Sectorul 2", "Str. A 1"),
    ("J12/5/1999", "ALFA\tSRL", 111, "SRL", "Cluj", "Cluj-Napoca", None),
    ("J40/9/2001", "GAMMA SRL", 333, "SRL", "Bucureşti", "Bucureşti Sectorul 3", "Str. B 2"),
    ("F01/1/2010", "POP ION PFA", None, "PFA", "Alba", "Alba Iulia", ""),
]
STARE = [("J40/10/2001", "În funcțiune"), ("J12/5/1999", "În funcțiune"),
         ("J40/9/2001", "Radiată"), ("F01/1/2010", "În funcțiune")]
REPS = [("J40/10/2001", "POP ION", "administrator", "03/04/1980 13:14:54", "Turda", "Cluj"),
        ("J12/5/1999", "ANA MARIA", None, None, "Dej", "Cluj")]


class Archive(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.src = os.path.join(self.dir, "onrc.db")
        self.fin = os.path.join(self.dir, "financials.db")
        self.out = os.path.join(self.dir, "archive")
        make_db(self.src, FIRMS, STARE, REPS, (2026, 10, 24))
        make_fin(self.fin, [(222, 2023, "4120"), (222, 2024, "4321"), (111, 2024, "6201")])
        patcher = mock.patch.object(suppress, "STORE", os.path.join(self.dir, "suppress.json"))
        patcher.start()
        self.addCleanup(patcher.stop)
        suppress._seen.update(stamp=None, entries=[], firms=frozenset(), people=frozenset())

    def test_firme_is_kept_sorted_by_reg_without_deregistered_firms(self):
        run_archive(self.src, self.out, self.fin)
        rows = read_tsv(os.path.join(self.out, "2026-10", "firme.tsv.xz"))
        self.assertEqual([r[0] for r in rows], ["F01/1/2010", "J12/5/1999", "J40/10/2001"])
        self.assertEqual(rows[1], ["J12/5/1999", "111", "ALFA SRL", "SRL", "Cluj", "Cluj-Napoca", "", "6201"])
        self.assertEqual(rows[2][-1], "4321")
        self.assertEqual(rows[0], ["F01/1/2010", "", "POP ION PFA", "PFA", "Alba", "Alba Iulia", "", ""])

    def test_a_sole_traders_street_is_not_archived(self):
        firms = FIRMS + [("F12/2/2015", "ANA MARIA II", 444, " II ", "Cluj", "Dej", "Str. Casa 7")]
        src = os.path.join(self.dir, "onrc-sole.db")
        make_db(src, firms, STARE + [("F12/2/2015", "În funcțiune")], REPS, (2026, 10, 24))
        run_archive(src, self.out, self.fin)
        rows = {r[0]: r for r in read_tsv(os.path.join(self.out, "2026-10", "firme.tsv.xz"))}
        self.assertEqual(rows["F12/2/2015"][6], "")
        self.assertEqual(rows["J40/10/2001"][6], "Str. A 1")

    def test_a_firm_hidden_on_request_is_left_out_of_the_month(self):
        suppress.add("firm", 222, "hidden", "erasure")
        suppress.add("firm", 111, "pending", "Art. 18 while we verify")
        run_archive(self.src, self.out, self.fin)
        month = os.path.join(self.out, "2026-10")
        for name in ("reps", "stare", "firme"):
            self.assertNotIn("J40/10/2001", [r[0] for r in read_tsv(os.path.join(month, f"{name}.tsv.xz"))], name)
        self.assertIn("J12/5/1999", [r[0] for r in read_tsv(os.path.join(month, "firme.tsv.xz"))])
        self.assertEqual(read_manifest(self.out, "2026-10")["tables"]["reps"]["rows"], 1)

    def test_erase_takes_a_hidden_firm_out_of_the_archived_months(self):
        run_archive(self.src, self.out, self.fin)
        month = os.path.join(self.out, "2026-10")
        shutil.copy(os.path.join(month, "reps.tsv.xz"), os.path.join(month, "reps.tsv.xz.orig"))
        suppress.add("firm", 222, "hidden", "erasure")
        with mock.patch.object(archive, "SRC_DB", self.src), mock.patch.object(archive, "ARCHIVE_DIR", self.out), \
                contextlib.redirect_stdout(io.StringIO()):
            archive.erase()
        for name in ("reps.tsv.xz", "reps.tsv.xz.orig", "stare.tsv.xz", "firme.tsv.xz"):
            self.assertNotIn("J40/10/2001", [r[0] for r in read_tsv(os.path.join(month, name))], name)
        manifest = read_manifest(self.out, "2026-10")
        for name, table in manifest["tables"].items():
            path = os.path.join(month, table["file"])
            self.assertEqual(table["rows"], len(read_tsv(path)), name)
            self.assertEqual(table["sha256"], archive.sha256(path), name)
        self.assertEqual(manifest["erased"][0]["rows"], {"firme.tsv.xz": 1, "reps.tsv.xz": 1,
                                                         "reps.tsv.xz.orig": 1, "stare.tsv.xz": 1})

    def test_manifest_lists_firme_personkey_and_the_decoder(self):
        run_archive(self.src, self.out, self.fin)
        manifest = read_manifest(self.out, "2026-10")
        self.assertEqual(manifest["schema"], 3)
        self.assertEqual(manifest["columns"]["firme"], archive.FIRME_COLUMNS)
        self.assertEqual(manifest["columns"]["reps"], ["reg", "person", "role", "personKey"])
        self.assertEqual(set(manifest["tables"]), {"reps", "stare", "firme"})
        self.assertEqual(manifest["tables"]["firme"]["rows"], 3)
        self.assertEqual(manifest["labelDecoder"], 1)

    def test_an_unstamped_build_without_residence_columns_is_decoder_2(self):
        src = os.path.join(self.dir, "onrc-2.db")
        make_db(src, FIRMS, STARE, REPS, (2026, 11, 10), decoder=2)
        run_archive(src, self.out, self.fin)
        self.assertEqual(read_manifest(self.out, "2026-11")["labelDecoder"], 2)

    def test_the_stamped_user_version_wins_over_the_residence_columns(self):
        src = os.path.join(self.dir, "onrc-3.db")
        make_db(src, FIRMS, STARE, REPS, (2026, 12, 10), decoder=1, stamp=3)
        run_archive(src, self.out, self.fin)
        self.assertEqual(read_manifest(self.out, "2026-12")["labelDecoder"], 3)

    def test_reps_carry_the_servers_personkey_and_no_birth_data(self):
        import server
        run_archive(self.src, self.out, self.fin)
        path = os.path.join(self.out, "2026-10", "reps.tsv.xz")
        rows = read_tsv(path)
        with mock.patch.object(server, "PERSON_KEY_SECRET", SECRET.encode()):
            self.assertEqual(rows, [
                ["J12/5/1999", "ANA MARIA", "", server.person_identity("ANA MARIA", None, "Dej", "Cluj")[0]],
                ["J40/10/2001", "POP ION", "administrator",
                 server.person_identity("POP ION", "03/04/1980 13:14:54", "Turda", "Cluj")[0]]])
        with lzma.open(path, "rt", encoding="utf-8") as f:
            text = f.read()
        for birth in ("1980", "Turda", "Dej"):
            self.assertNotIn(birth, text)

    def test_no_secret_writes_nothing(self):
        with self.assertRaisesRegex(RuntimeError, "PERSON_KEY_SECRET"):
            run_archive(self.src, self.out, self.fin, secret=None)
        self.assertFalse(os.path.exists(os.path.join(self.out, "2026-10")))

    def test_the_secret_is_read_from_the_env_file_when_the_environment_has_none(self):
        with _no_secret():
            with open(os.path.join(identity.BASE, ".env"), "w", encoding="utf-8") as f:
                f.write(f"OTHER=1\nPERSON_KEY_SECRET='{SECRET}'\n")
            self.assertEqual(identity.secret(), SECRET.encode())

    def test_missing_financials_still_archives_the_month(self):
        run_archive(self.src, self.out, os.path.join(self.dir, "absent.db"))
        rows = read_tsv(os.path.join(self.out, "2026-10", "firme.tsv.xz"))
        self.assertEqual([r[-1] for r in rows], ["", "", ""])
        self.assertTrue(os.path.exists(os.path.join(self.out, "2026-10", "manifest.json")))

    def test_a_first_run_creates_the_archive_folder_under_a_parent_that_does_not_exist_yet(self):
        out = os.path.join(self.dir, "state", "archive")
        run_archive(self.src, out, self.fin)
        self.assertTrue(os.path.exists(os.path.join(out, "2026-10", "manifest.json")))


if __name__ == "__main__":
    unittest.main()
