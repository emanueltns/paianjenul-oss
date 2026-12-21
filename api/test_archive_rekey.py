#!/usr/bin/env python3
"""Checks for archive_rekey.py: a legacy month's row takes the personKey of
the one live person it matches, rows matching nobody or several people are
dropped and their reg marked, the original stays as .orig, a second run
changes nothing, a dry run writes nothing, no name is printed, and history.py
sees the new rows through a new cache stamp.
Runs on tiny fixture files: python3 -m unittest test_archive_rekey"""
import contextlib
import hashlib
import io
import json
import lzma
import os
import shutil
import tempfile
import unittest
from unittest import mock

import archive_rekey
import history
from test_archive import _no_secret, key, make_db, read_tsv, with_secret

A, B, C = "J40/1/2001", "J40/2/2001", "J40/3/2001"
LEGACY = [(A, "ION POP", "administrator"), (A, "MARIA ANA", "asociat"),
          (B, "DAN VASILE", "administrator"),
          (C, "GONE GEORGE", "administrator"), (C, "STAY ELENA", "administrator")]
LIVE = [(A, "POP ION", "Administrator", "01/02/1970", None, None),
        (A, "ANA MARIA", "Asociat", None, "Dej", "Cluj"),
        (B, "DAN VASILE", "administrator", "03/04/1980", None, None),
        (B, "VASILE DAN", "asociat", "05/06/1990", None, None),
        (C, "STAY ELENA", "administrator", "07/08/1975", None, None)]
NAMES = ("ION", "POP", "MARIA", "DAN", "VASILE", "GEORGE", "ELENA")


class Rekey(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.month = os.path.join(self.dir, "archive", "2026-09")
        os.makedirs(self.month)
        self.reps = os.path.join(self.month, "reps.tsv.xz")
        with lzma.open(self.reps, "wt", encoding="utf-8") as f:
            f.write("".join("\t".join(r) + "\n" for r in LEGACY))
        with lzma.open(os.path.join(self.month, "stare.tsv.xz"), "wt", encoding="utf-8") as f:
            f.write(f"{A}\tÎn funcțiune\n")
        self.write_manifest({"schema": 1, "month": "2026-09", "generated_at": "2026-09-10T01:00:00Z",
                             "source_db_mtime": "2026-09-10T00:00:00Z",
                             "columns": {"reps": ["reg", "person", "role"], "stare": ["reg", "label"]},
                             "tables": {"reps": {"file": "reps.tsv.xz", "rows": 5},
                                        "stare": {"file": "stare.tsv.xz", "rows": 1}}})
        self.db = os.path.join(self.dir, "onrc.db")
        make_db(self.db, [], [], LIVE, (2026, 10, 24))
        with open(self.reps, "rb") as f:
            self.original = hashlib.sha256(f.read()).hexdigest()

    def write_manifest(self, manifest):
        with open(os.path.join(self.month, "manifest.json"), "w", encoding="utf-8") as f:
            json.dump(manifest, f)

    def manifest(self):
        with open(os.path.join(self.month, "manifest.json"), encoding="utf-8") as f:
            return json.load(f)

    def run_cli(self, *extra, secret="test-secret"):
        out = io.StringIO()
        with with_secret(secret), contextlib.redirect_stdout(out):
            code = archive_rekey.main([self.month, "--db", self.db, "--json", *extra])
        return code, out.getvalue()

    def test_one_match_takes_its_key_and_the_rest_drop_with_a_marker(self):
        code, out = self.run_cli()
        self.assertEqual(code, 0)
        self.assertEqual(read_tsv(self.reps), [
            [A, "ION POP", "administrator", key("POP ION", "01/02/1970")],
            [A, "MARIA ANA", "asociat", key("ANA MARIA", None, "Dej", "Cluj")],
            [B, "", "", ""],
            [C, "", "", ""],
            [C, "STAY ELENA", "administrator", key("STAY ELENA", "07/08/1975")],
        ])
        counts = json.loads(out)["months"][0]
        self.assertEqual({k: counts[k] for k in ("rows", "kept", "droppedNoMatch", "droppedSeveral", "regsWithDrops")},
                         {"rows": 5, "kept": 3, "droppedNoMatch": 1, "droppedSeveral": 1, "regsWithDrops": 2})

    def test_the_original_is_kept_and_the_manifest_lists_personkey(self):
        self.run_cli()
        with open(self.reps + ".orig", "rb") as f:
            self.assertEqual(hashlib.sha256(f.read()).hexdigest(), self.original)
        manifest = self.manifest()
        self.assertEqual(manifest["columns"]["reps"], ["reg", "person", "role", "personKey"])
        self.assertEqual(manifest["tables"]["reps"]["rows"], 5)
        self.assertEqual(manifest["generated_at"], "2026-09-10T01:00:00Z")
        self.assertIn("at", manifest["rekeyed"])

    def test_a_second_run_changes_nothing(self):
        self.run_cli()
        with open(self.reps, "rb") as f:
            first = f.read()
        before = self.manifest()
        code, out = self.run_cli()
        self.assertEqual((code, json.loads(out)["months"][0]["skipped"]), (0, "already has personKey"))
        with open(self.reps, "rb") as f:
            self.assertEqual(f.read(), first)
        self.assertEqual(self.manifest(), before)

    def test_a_dry_run_writes_nothing_and_no_output_names_anyone(self):
        before = self.manifest()
        code, out = self.run_cli("--dry-run")
        self.assertEqual((code, json.loads(out)["months"][0]["kept"]), (0, 3))
        self.assertFalse(os.path.exists(self.reps + ".orig"))
        self.assertEqual(self.manifest(), before)
        _, real = self.run_cli()
        for name in NAMES:
            self.assertNotIn(name, out + real)

    def test_no_secret_exits_1_and_writes_nothing(self):
        code, out = self.run_cli(secret=None)
        self.assertEqual((code, json.loads(out)["ok"]), (1, False))
        self.assertFalse(os.path.exists(self.reps + ".orig"))
        self.assertEqual(self.manifest()["schema"], 1)

    def test_history_reads_the_rewritten_month_under_a_new_stamp(self):
        with mock.patch.object(history, "ARCHIVE_DIR", os.path.dirname(self.month)):
            before = history.archived()[0]
            self.run_cli()
            after = history.archived()[0]
        self.assertEqual(before["tables"], ["stare"])
        self.assertEqual(after["tables"], ["reps", "stare"])
        self.assertNotEqual(before["stamp"], after["stamp"])


if __name__ == "__main__":
    unittest.main()
