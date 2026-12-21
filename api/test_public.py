#!/usr/bin/env python3
"""Checks for the public company page endpoints (task 742). Runs against
the real databases next to server.py: python3 -m unittest test_public"""
import json
import os
import unittest

import server

OMV = 1590082
HAS_DB = os.path.exists(server.DB_PATH)
PRIVATE_KEYS = {"birth_date", "birthDate", "birth_locality", "birth_county",
                "birthPlace", "res_locality", "res_county"}


def all_keys(value):
    if isinstance(value, dict):
        for k, v in value.items():
            yield k
            yield from all_keys(v)
    elif isinstance(value, list):
        for v in value:
            yield from all_keys(v)


@unittest.skipUnless(HAS_DB, "needs a built onrc.db next to server.py")
class PublicCompany(unittest.TestCase):
    def test_no_private_person_fields(self):
        data = server.public_company(OMV)
        self.assertTrue(data["administrators"])
        self.assertFalse(PRIVATE_KEYS & set(all_keys(data)))
        for a in data["administrators"]:
            self.assertEqual(set(a), {"name", "role"})

    def test_suppressed_name_is_hidden(self):
        name = server.public_company(OMV)["administrators"][0]["name"]
        path = server.SUPPRESS_PATH
        backup = open(path, encoding="utf-8").read() if os.path.exists(path) else None
        try:
            with open(path, "w", encoding="utf-8") as f:
                f.write(" ".join(reversed(name.lower().split())) + "\n")
            names = [a["name"] for a in server.public_company(OMV)["administrators"]]
            self.assertNotIn(name, names)
        finally:
            if backup is None:
                os.remove(path)
            else:
                with open(path, "w", encoding="utf-8") as f:
                    f.write(backup)

    def test_unknown_cui(self):
        self.assertIsNone(server.public_company(999999999))

    def test_personal_id_is_never_public(self):
        cnp = server.db().execute(
            "SELECT cui FROM firms WHERE cui > ? LIMIT 1", (server.MAX_PUBLIC_CUI,)).fetchone()
        if cnp is None:
            self.skipTest("no CNP-filed firm in this index")
        self.assertIsNone(server.public_company(cnp[0]))
        if server.public_cuis(0) is not None:
            con = server.sqlite3.connect(server.PUBLIC_INDEX_PATH)
            self.assertEqual(con.execute("SELECT count(*) FROM firms WHERE cui > ?",
                                         (server.MAX_PUBLIC_CUI,)).fetchone()[0], 0)

    def test_deregistered_firm_is_not_indexable(self):
        data = server.public_company(3916461)   # PAIANJENUL SRL, Radiată
        self.assertEqual(data["status"], "Radiată")
        self.assertFalse(data["indexable"])

    def test_caen_is_four_digits_with_label(self):
        caen = server.public_company(OMV)["caen"]
        self.assertEqual(caen["code"], "0610")
        self.assertTrue(caen["label"])

    def test_output_is_json(self):
        json.dumps(server.public_company(OMV), ensure_ascii=False)


class CaenLabel(unittest.TestCase):
    def test_rev2_up_to_2024(self):
        self.assertIn("soft", server.caen_label("6201", 2024))

    def test_2025_code_only_in_rev3(self):
        self.assertIn("soft", server.caen_label("6210", 2025))

    def test_2025_code_with_two_meanings_is_unnamed(self):
        names = json.load(open(os.path.join(server.BASE, "caen_names.json"), encoding="utf-8"))
        both = [c for c in names["2"] if c in names["3"] and names["2"][c] != names["3"][c]]
        self.assertIsNone(server.caen_label(both[0], 2025))


class PublicCuis(unittest.TestCase):
    def test_pages_cover_the_index(self):
        first = server.public_cuis(0)
        if first is None:
            self.skipTest("public_index.db not built")
        self.assertEqual(len(first["rows"]), server.SITEMAP_PAGE)
        last = server.public_cuis(first["pages"] - 1)
        covered = (first["pages"] - 1) * server.SITEMAP_PAGE + len(last["rows"])
        self.assertEqual(covered, first["total"])
        self.assertEqual(server.public_cuis(first["pages"])["rows"], [])


if __name__ == "__main__":
    unittest.main()
