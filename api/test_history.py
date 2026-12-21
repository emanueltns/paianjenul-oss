#!/usr/bin/env python3
"""Checks for history.py and its route: the streaming scan finds a firm's
rows at any chunk boundary, each month names what changed and what was
compared, and the route honours the company-history switch and the firm
guard. GDPR (task 922): a hidden person has no name in any month, a firm past
its blocking period shows no people, a month without personKey or with a
marked board compares no people, status is compared only between months of
one decoder, and an unreadable suppression list or a missing secret raises.
Runs on tiny fixture databases: python3 -m unittest test_history"""
import contextlib
import io
import json
import lzma
import os
import shutil
import sqlite3
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

import archive
import blocking
import flags
import history
import server
import suppress
from test_archive import _no_secret, key, make_db, make_fin, read_tsv, run_archive, with_secret

LINES = ["C01/1/2000\ta", "J12/5/1999\tb", "J40/1/2001\tc\tx", "J40/1/2001\td\ty",
         "J40/10/2001\te", "J40/10/2001\tf", "J40/2/2001\tg", "J52/1/2020\th"]

FIRM = "J40/10/2001"
CUI = 222
TODAY = "2026-10-26"
PEOPLE = ("POP", "ANA", "GEORGE")


def firms(name="BETA SRL", street="Str. A 1", form="SRL"):
    return [(FIRM, name, CUI, form, "Bucureşti", "Bucureşti Sectorul 2", street),
            ("J12/5/1999", "ALFA SRL", 111, "SRL", "Cluj", "Cluj-Napoca", "")]


def person(change, name, **rest):
    return {"field": "administrators", "change": change, "name": name, "personKey": key(name), **rest}


def isolated_suppression(test):
    """An empty suppression list of the test's own."""
    d = tempfile.mkdtemp()
    test.addCleanup(shutil.rmtree, d)
    patcher = mock.patch.object(suppress, "STORE", os.path.join(d, "suppress.json"))
    patcher.start()
    test.addCleanup(patcher.stop)
    suppress._seen.update(stamp=None, entries=[], firms=frozenset(), people=frozenset())


class Scan(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        self.path = os.path.join(d, "t.tsv.xz")
        with lzma.open(self.path, "wt", encoding="utf-8") as f:
            f.write("\n".join(LINES) + "\n")

    def test_every_chunk_size_finds_the_same_rows(self):
        cases = {"C01/1/2000": [["a"]], "J40/1/2001": [["c", "x"], ["d", "y"]],
                 "J40/10/2001": [["e"], ["f"]], "J52/1/2020": [["h"]],
                 "J40/11/2001": [], "A0": [], "Z9": [], "J40/1": []}
        for chunk in list(range(1, 40)) + [1 << 20]:
            for reg, want in cases.items():
                self.assertEqual(history.scan(self.path, reg, chunk), want, (reg, chunk))


class Company(unittest.TestCase):
    """Three months: 2026-08 without firme (as archived before 2026-10),
    2026-09 with firme, and the live index built in 2026-10."""

    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.out = os.path.join(self.dir, "archive")
        self.fin = os.path.join(self.dir, "financials.db")
        make_fin(self.fin, [(CUI, 2024, "4120")])
        secret = with_secret()
        secret.start()
        self.addCleanup(secret.stop)
        isolated_suppression(self)
        store = mock.patch.object(blocking, "STORE", os.path.join(self.dir, "radiere.db"))
        store.start()
        self.addCleanup(store.stop)
        self.archive_months()
        con = sqlite3.connect(self.fin)
        con.execute("INSERT INTO fin (cui, year, caen) VALUES (?, 2025, '4321')", (CUI,))
        con.commit()
        con.close()
        self.relive()
        patcher = mock.patch.object(history, "ARCHIVE_DIR", self.out)
        patcher.start()
        self.addCleanup(patcher.stop)

    def archive_months(self, decoder=1):
        self.month("2026-08", firms(), [(FIRM, "În funcțiune"), ("J12/5/1999", "În funcțiune")],
                   [(FIRM, "POP ION", "administrator"), (FIRM, "ANA MARIA", "asociat")], decoder)
        self.month("2026-09", firms(), [(FIRM, "În funcțiune"), ("J12/5/1999", "În funcțiune")],
                   [(FIRM, "ION POP", "administrator"), (FIRM, "ANA MARIA", "administrator"),
                    (FIRM, "NOU GEORGE", "administrator"), ("J12/5/1999", "X Y", "")], decoder)
        os.remove(os.path.join(self.out, "2026-08", "firme.tsv.xz"))
        self.edit_manifest("2026-08", lambda m: m["tables"].pop("firme"))

    def relive(self, status="Dizolvare", form="SRL", decoder=1):
        """The live index, built 2026-10-24, with FIRM in the given state."""
        self.live = os.path.join(tempfile.mkdtemp(dir=self.dir), "onrc.db")
        make_db(self.live, firms(name="BETA NOU SRL", form=form), [(FIRM, status), ("J12/5/1999", "În funcțiune")],
                [(FIRM, "ION POP", "administrator"), (FIRM, "ANA MARIA", "administrator"),
                 ("J12/5/1999", "X Y", None)], (2026, 10, 24), decoder)
        self.con = sqlite3.connect(f"file:{self.live}?mode=ro", uri=True)
        self.con.row_factory = sqlite3.Row
        self.con.execute("ATTACH DATABASE ? AS findb", (f"file:{self.fin}?mode=ro",))
        self.addCleanup(self.con.close)
        patcher = mock.patch.object(history, "LIVE_DB", self.live)
        patcher.start()
        self.addCleanup(patcher.stop)

    def month(self, label, firm_rows, stare, reps, decoder=1, fin=None):
        src = os.path.join(self.dir, f"{label}.db")
        if os.path.exists(src):
            os.remove(src)
        y, m = map(int, label.split("-"))
        make_db(src, firm_rows, stare, reps, (y, m, 10), decoder)
        run_archive(src, self.out, fin or self.fin)

    def edit_manifest(self, label, change):
        path = os.path.join(self.out, label, "manifest.json")
        with open(path, encoding="utf-8") as f:
            manifest = json.load(f)
        change(manifest)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(manifest, f)

    def struck_off_since(self, since):
        store = blocking.open_store()
        store.execute("INSERT INTO radiere VALUES (?, ?)", (FIRM, since))
        store.commit()
        store.close()

    def history_of(self, cui=CUI):
        r = server.pick_firm(self.con.execute(server.FIRM_SELECT + " WHERE f.cui = ?", (cui,)).fetchall())
        return history.company(self.con, r, today=TODAY)

    def assertNoPeople(self, data):
        text = json.dumps(data, ensure_ascii=False)
        for name in PEOPLE:
            self.assertNotIn(name, text)
        for m in data["months"]:
            self.assertNotIn("administrators", m["compared"])

    def test_months_newest_first_with_what_changed(self):
        months = self.history_of()["months"]
        self.assertEqual([(m["month"], m["current"], m["baseline"]) for m in months],
                         [("2026-10", True, False), ("2026-09", False, False), ("2026-08", False, True)])
        self.assertEqual(months[0]["asOf"], "2026-10-24")
        self.assertEqual(months[2]["asOf"], "2026-08-10")
        self.assertCountEqual(months[0]["changes"], [
            person("removed", "NOU GEORGE", role="Administrator"),
            {"field": "status", "from": "În funcțiune", "to": "Dizolvare"},
            {"field": "name", "from": "BETA SRL", "to": "BETA NOU SRL"},
            {"field": "caen", "from": "4120", "to": "4321"},
        ])
        self.assertCountEqual(months[1]["changes"], [
            person("added", "NOU GEORGE", role="Administrator"),
            person("role", "ANA MARIA", **{"from": "Asociat", "to": "Administrator"}),
        ])

    def test_a_sole_traders_street_is_no_address_change(self):
        shutil.rmtree(os.path.join(self.out, "2026-09"))
        self.month("2026-09", firms(form="PFA", street="Str. Casa 7"),
                   [(FIRM, "În funcțiune"), ("J12/5/1999", "În funcțiune")], [(FIRM, "ION POP", "administrator")])
        self.relive(form="PFA")
        changes = self.history_of()["months"][0]["changes"]
        self.assertNotIn("address", [c["field"] for c in changes])

    def test_an_erased_month_is_read_again_without_a_restart(self):
        before = {m["month"]: m["stamp"] for m in history.archived()}
        suppress.add("firm", CUI, "hidden", "erasure")
        with mock.patch.object(archive, "SRC_DB", self.live), mock.patch.object(archive, "ARCHIVE_DIR", self.out), \
                contextlib.redirect_stdout(io.StringIO()):
            archive.erase()
        after = {m["month"]: m["stamp"] for m in history.archived()}
        self.assertNotEqual(before["2026-09"], after["2026-09"])

    def test_a_month_without_firme_compares_only_people_and_state(self):
        months = self.history_of()["months"]
        self.assertEqual(months[0]["compared"], ["administrators", "status", "name", "address", "caen", "legalForm"])
        self.assertEqual(months[1]["compared"], ["administrators", "status"])
        self.assertEqual(months[2]["compared"], [])

    def test_no_change_is_an_empty_list_and_null_role_matches_empty(self):
        months = self.history_of(111)["months"]
        self.assertEqual(months[0]["changes"], [])
        self.assertEqual(months[1]["changes"], [person("added", "X Y", role="Administrator")])

    def test_a_firm_new_in_a_month_appears_there(self):
        self.month("2026-07", firms()[1:], [("J12/5/1999", "În funcțiune")], [],
                   fin=os.path.join(self.dir, "none.db"))
        months = self.history_of()["months"]
        self.assertEqual([m["month"] for m in months], ["2026-10", "2026-09", "2026-08"])
        self.assertEqual(months[2]["changes"], [{"field": "registry", "change": "appeared"}])
        self.assertTrue(self.history_of(111)["months"][-1]["baseline"])

    def test_unfinished_and_live_labelled_months_are_skipped(self):
        os.makedirs(os.path.join(self.out, "2026-07"))
        self.month("2026-10", firms(), [(FIRM, "Radiată")], [], fin=os.path.join(self.dir, "none.db"))
        months = self.history_of()["months"]
        self.assertEqual([m["month"] for m in months], ["2026-10", "2026-09", "2026-08"])
        self.assertTrue(months[0]["current"])
        self.assertIn({"field": "status", "from": "În funcțiune", "to": "Dizolvare"}, months[0]["changes"])

    def test_a_hidden_person_has_no_name_and_no_key_in_any_month(self):
        suppress.add("person", key("ANA MARIA"), "pending", "Art. 21")
        data = self.history_of()
        self.assertIn({"field": "administrators", "change": "role", "name": None, "initials": "A. M.", "hidden": True,
                       "from": "Asociat", "to": "Administrator"}, data["months"][1]["changes"])
        text = json.dumps(data, ensure_ascii=False)
        self.assertNotIn("ANA", text)
        self.assertNotIn(key("ANA MARIA"), text)

    def test_an_unreadable_suppression_list_raises(self):
        with open(suppress.STORE, "w", encoding="utf-8") as f:
            f.write("not json")
        with self.assertRaises(suppress.StoreError):
            self.history_of()

    def test_no_secret_raises_rather_than_match_nobody(self):
        with _no_secret(), self.assertRaisesRegex(RuntimeError, "PERSON_KEY_SECRET"):
            self.history_of()

    def test_a_month_without_personkey_compares_no_people(self):
        self.edit_manifest("2026-09", lambda m: m["columns"].update(reps=["reg", "person", "role"]))
        months = self.history_of()["months"]
        self.assertEqual(months[0]["compared"], ["status", "name", "address", "caen", "legalForm"])
        self.assertEqual(months[1]["compared"], ["status"])
        self.assertNotIn("GEORGE", json.dumps(months, ensure_ascii=False))

    def test_a_board_marked_incomplete_is_not_compared(self):
        path = os.path.join(self.out, "2026-09", "reps.tsv.xz")
        rows = read_tsv(path)
        at = next(i for i, r in enumerate(rows) if r[0] == FIRM)
        rows.insert(at, [FIRM, "", "", ""])
        with lzma.open(path, "wt", encoding="utf-8") as f:
            f.write("".join("\t".join(r) + "\n" for r in rows))
        months = self.history_of()["months"]
        self.assertNotIn("administrators", months[0]["compared"])
        self.assertNotIn("administrators", months[1]["compared"])
        self.assertIn("administrators", self.history_of(111)["months"][0]["compared"])

    def test_d8_a_firm_struck_off_ten_years_ago_shows_no_people(self):
        self.relive(status="Radiată")
        self.struck_off_since("2016-01-01")
        self.assertNoPeople(self.history_of())

    def test_d8_a_firm_struck_off_less_than_ten_years_ago_keeps_its_people(self):
        self.relive(status="Radiată")
        self.struck_off_since("2017-01-01")
        self.assertIn("administrators", self.history_of()["months"][0]["compared"])

    def test_d8_a_sole_trader_is_blocked_after_one_year(self):
        self.relive(status="Radiată", form="PFA")
        self.struck_off_since("2025-10-01")
        self.assertNoPeople(self.history_of())

    def test_d8_a_sole_trader_struck_off_less_than_a_year_ago_keeps_its_people(self):
        self.relive(status="Radiată", form=" PFA ")
        self.struck_off_since("2025-11-01")
        self.assertIn("administrators", self.history_of()["months"][0]["compared"])

    def test_d8_without_a_store_the_period_runs_from_the_live_month(self):
        self.relive(status="Radiată", form="PFA")
        self.assertIn("administrators", self.history_of()["months"][0]["compared"])
        self.assertTrue(history.links_blocked(self.con, {"status": "Radiată", "form": "PFA", "reg": FIRM},
                                              "2026-10-24", today="2027-10-24"))

    def test_status_is_not_compared_across_a_decoder_change(self):
        self.relive(decoder=2)
        months = self.history_of()["months"]
        self.assertNotIn("status", months[0]["compared"])
        self.assertNotIn("status", [c["field"] for c in months[0]["changes"]])
        self.assertIn("status", months[1]["compared"])

    def test_status_is_compared_between_months_of_one_decoder(self):
        shutil.rmtree(self.out)
        self.archive_months(decoder=2)
        self.relive(decoder=2)
        months = self.history_of()["months"]
        self.assertIn({"field": "status", "from": "În funcțiune", "to": "Dizolvare"}, months[0]["changes"])

    def test_a_month_without_a_decoder_field_counts_as_decoder_1(self):
        self.edit_manifest("2026-09", lambda m: m.pop("labelDecoder"))
        self.assertIn("status", self.history_of()["months"][0]["compared"])
        self.relive(decoder=2)
        self.assertNotIn("status", self.history_of()["months"][0]["compared"])


class Route(unittest.TestCase):
    KEY = "route-key"

    def setUp(self):
        d = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, d)
        db = os.path.join(d, "onrc.db")
        make_db(db, firms() + [("F01/1/2010", "HIDDEN PFA", 333, "PFA", "Alba", "Alba Iulia", ""),
                               ("F01/2/2010", "CNP PFA", 1800101123456, "PFA", "Alba", "Alba Iulia", "")],
                [(FIRM, "În funcțiune")], [(FIRM, "POP ION", "administrator")], (2026, 10, 24))
        isolated_suppression(self)
        suppress.add("firm", 333, "hidden", "Art. 17")
        secret = with_secret()
        for p in (mock.patch.object(server, "DB_PATH", db), mock.patch.object(server, "FIN_PATH", os.path.join(d, "x")),
                  mock.patch.object(server, "GEO_PATH", os.path.join(d, "x")),
                  mock.patch.object(server, "REG_PATH", os.path.join(d, "x")),
                  mock.patch.object(server, "API_KEY", self.KEY),
                  mock.patch.object(server.Handler, "log_message", lambda *a: None),
                  mock.patch.object(flags, "STATE", os.path.join(d, "flags.json")),
                  mock.patch.object(history, "LIVE_DB", db),
                  mock.patch.object(history, "ARCHIVE_DIR", os.path.join(d, "archive")),
                  mock.patch.object(blocking, "STORE", os.path.join(d, "radiere.db")), secret):
            p.start()
            self.addCleanup(p.stop)
        flags._seen.update(mtime=None, overrides={})
        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.addCleanup(self.srv.server_close)
        self.addCleanup(self.srv.shutdown)

    def get(self, path):
        req = urllib.request.Request(f"http://127.0.0.1:{self.srv.server_port}{path}",
                                     headers={"X-Api-Key": self.KEY})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            with e:
                return e.code, json.load(e)

    def test_a_firm_answers_its_months(self):
        status, body = self.get(f"/api/company/{CUI}/history")
        self.assertEqual((status, body["success"], body["data"]["months"][0]["baseline"]), (200, True, True))

    def test_switched_off_answers_200_disabled(self):
        flags.set_flag("company-history", False)
        self.assertEqual(self.get(f"/api/company/{CUI}/history"),
                         (200, {"success": False, "disabled": True, "error": "company-history is switched off"}))

    def test_a_hidden_unknown_or_cnp_filed_firm_answers_404(self):
        for cui in (333, 999, 1800101123456):
            self.assertEqual(self.get(f"/api/company/{cui}/history"),
                             (404, {"success": False, "error": "not found"}), cui)

    def test_an_unreadable_suppression_list_answers_500_without_data(self):
        with open(suppress.STORE, "w", encoding="utf-8") as f:
            f.write("[")
        status, body = self.get(f"/api/company/{CUI}/history")
        self.assertEqual((status, body["success"], "data" in body), (500, False, False))


if __name__ == "__main__":
    unittest.main()
