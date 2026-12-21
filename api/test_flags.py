#!/usr/bin/env python3
"""Checks for flags.py: a missing, corrupt or non-boolean state file reads as
the shipped default, a switch survives a re-read, and an unknown name never
switches anything. Runs on a temp file: python3 -m unittest test_flags"""
import json
import os
import tempfile
import unittest
from unittest import mock

import flags


class Flags(unittest.TestCase):
    def setUp(self):
        self.state = os.path.join(tempfile.mkdtemp(), "flags.json")
        patcher = mock.patch.object(flags, "STATE", self.state)
        patcher.start()
        self.addCleanup(patcher.stop)
        flags._seen.update(mtime=None, overrides={})

    def test_missing_file_reads_the_defaults(self):
        self.assertEqual(flags.values(), {n: d for n, (d, _, _) in flags.FLAGS.items()})

    def test_off_then_reset(self):
        flags.set_flag("court-cases", False)
        self.assertFalse(flags.is_on("court-cases"))
        self.assertTrue(flags.is_on("public-contracts"))
        with open(self.state) as f:
            self.assertEqual(json.load(f), {"court-cases": False})
        flags.set_flag("court-cases", None)
        self.assertTrue(flags.is_on("court-cases"))

    def test_corrupt_or_wrong_type_reads_the_default(self):
        for text in ("{not json", '["court-cases"]', '{"court-cases": "off"}'):
            with open(self.state, "w") as f:
                f.write(text)
            os.utime(self.state, ns=(1, len(text)))
            self.assertTrue(flags.is_on("court-cases"), text)

    def test_unknown_name_is_refused(self):
        with self.assertRaises(KeyError):
            flags.set_flag("court-case", False)
        self.assertFalse(os.path.exists(self.state))

    def test_cli_off_without_a_server_still_switches(self):
        with mock.patch.object(flags, "server_values", return_value=None):
            self.assertEqual(flags.main(["off", "eu-branches", "--json"]), 0)
        self.assertFalse(flags.is_on("eu-branches"))

    def test_cli_says_when_the_server_disagrees(self):
        with mock.patch.object(flags, "server_values", return_value={"eu-branches": True}):
            self.assertEqual(flags.main(["off", "eu-branches", "--json"]), 1)


if __name__ == "__main__":
    unittest.main()
