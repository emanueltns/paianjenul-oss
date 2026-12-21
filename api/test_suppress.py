#!/usr/bin/env python3
"""Checks for the GDPR suppression list (task 922): the store fails closed,
the CLI's exit codes and JSON, that every route leaves out a hidden firm
and withholds a hidden person, and that the firm routes serve nothing for a
firm the register no longer holds or for a holder's CNP. Runs the real
request handler on small fixture databases, with no network:
python3 -m unittest test_suppress"""
import argparse
import contextlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

import courts
import flags
import identity
import server
import suppress

KEY = "test-key"
ALFA, PFA, GAMA = 1001, 2002, 1003
FIRMS = [
    ("J12/1/2010", "ALFA CONSTRUCT SRL", ALFA, "SRL"),
    ("F12/2/2017", "POPESCU ION PERSOANA FIZICA AUTORIZATA", PFA, "PFA"),
    ("J12/3/2012", "GAMA CONSTRUCT SRL", GAMA, "SRL"),
]
REPS = [
    ("J12/1/2010", "IONESCU MARIA", "administrator", "01/02/1970", "Dej", "Cluj"),
    ("J12/1/2010", "VASILE DAN", "asociat", "03/04/1980", "Turda", "Cluj"),
    ("J12/1/2010", "POPESCU ION", "asociat", "05/06/1975", "Gherla", "Cluj"),
    ("F12/2/2017", "POPESCU ION", "titular", "05/06/1975", "Gherla", "Cluj"),
    ("F12/2/2017", "MUNTEANU ANA", "membru", "07/08/1985", "Bistrita", "Bistrita-Nasaud"),
    ("J12/3/2012", "VASILE DAN", "administrator", "03/04/1980", "Turda", "Cluj"),
    ("J12/3/2012", "IONESCU MARIA", "administrator", "01/02/1970", "Dej", "Cluj"),
    # A namesake of the hidden person, born elsewhere: stays visible.
    ("J12/3/2012", "VASILE DAN", "administrator", "09/09/1990", "Arad", "Arad"),
]
TURNOVER = {ALFA: 500_000, PFA: 900_000, GAMA: 300_000}


def build_fixtures(d):
    onrc = sqlite3.connect(os.path.join(d, "onrc.db"))
    onrc.executescript("""
        CREATE TABLE firms (reg TEXT, name TEXT, cui INTEGER, reg_date TEXT,
            form TEXT, county TEXT, locality TEXT, street TEXT, web TEXT);
        CREATE TABLE stare (reg TEXT PRIMARY KEY, label TEXT);
        CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT,
            birth_locality TEXT, birth_county TEXT, res_locality TEXT, res_county TEXT);
    """)
    for reg, name, cui, form in FIRMS:
        onrc.execute("INSERT INTO firms VALUES (?,?,?,?,?,?,?,?,?)",
                     (reg, name, cui, "2015-01-01", form, "Cluj", "Cluj-Napoca", "Str. Lunga 1", ""))
        onrc.execute("INSERT INTO stare VALUES (?, 'În funcțiune')", (reg,))
    onrc.executemany("INSERT INTO reps VALUES (?,?,?,?,?,?,NULL,NULL)", REPS)
    onrc.executescript("""
        CREATE VIRTUAL TABLE fts_firms USING fts5(name, content='firms', content_rowid='rowid');
        INSERT INTO fts_firms(fts_firms) VALUES('rebuild');
        CREATE VIRTUAL TABLE fts_reps USING fts5(person, content='reps', content_rowid='rowid');
        INSERT INTO fts_reps(fts_reps) VALUES('rebuild');
    """)
    onrc.commit()
    onrc.close()

    fin = sqlite3.connect(os.path.join(d, "financials.db"))
    cols = ", ".join(f"i{n} INTEGER" for n in range(1, 21))
    fin.executescript(f"""
        CREATE TABLE fin (cui INTEGER, year INTEGER, caen TEXT, {cols},
            src TEXT NOT NULL DEFAULT 'BL', PRIMARY KEY (cui, year));
        CREATE TABLE indicator_names (code TEXT PRIMARY KEY, name TEXT);
    """)
    for cui, turnover in TURNOVER.items():
        fin.execute("INSERT INTO fin (cui, year, caen, i13, i18, i20) VALUES (?, 2024, '4120', ?, 1000, 5)",
                    (cui, turnover))
    fin.executemany("INSERT INTO indicator_names VALUES (?,?)",
                    [("I13", "Cifra de afaceri neta"), ("I18", "Profit net"),
                     ("I19", "Pierdere neta"), ("I20", "Numar mediu de salariati")])
    fin.commit()
    fin.close()

    caen = sqlite3.connect(os.path.join(d, "caen.db"))
    caen.execute("CREATE TABLE act (county TEXT, code TEXT, ver INTEGER, reg TEXT)")
    caen.executemany("INSERT INTO act VALUES ('Cluj', '4120', 2, ?)", [(f[0],) for f in FIRMS])
    caen.commit()
    caen.close()

    public = sqlite3.connect(os.path.join(d, "public_index.db"))
    public.execute("CREATE TABLE firms (id INTEGER PRIMARY KEY, cui INTEGER, name TEXT)")
    public.executemany("INSERT INTO firms (cui, name) VALUES (?, ?)",
                       sorted((f[2], f[1]) for f in FIRMS))
    public.commit()
    public.close()


class Store(unittest.TestCase):
    def setUp(self):
        self.path = os.path.join(tempfile.mkdtemp(), "suppress.json")
        patcher = mock.patch.object(suppress, "STORE", self.path)
        patcher.start()
        self.addCleanup(patcher.stop)
        suppress._seen.update(stamp=None, entries=[], firms=frozenset(), people=frozenset())

    def write(self, text):
        with open(self.path, "w", encoding="utf-8") as f:
            f.write(text)

    def test_missing_file_is_an_empty_list(self):
        suppress.check()
        self.assertEqual(suppress.entries(), [])
        self.assertFalse(suppress.is_firm_hidden(ALFA))
        self.assertFalse(suppress.is_person_hidden("0123456789abcdef"))

    def test_unparseable_file_fails_closed(self):
        """The server calls check() before it listens, so a broken file
        stops it from starting instead of serving unfiltered data."""
        self.write("[{not json")
        for call in (suppress.check, lambda: suppress.is_firm_hidden(ALFA),
                     lambda: suppress.is_person_hidden("0123456789abcdef")):
            with self.assertRaises(suppress.StoreError):
                call()

    def test_wrong_shapes_fail_closed(self):
        for text in ('{"kind": "firm", "cui": 1001, "state": "hidden"}',
                     '[{"kind": "firm", "cui": "1001", "state": "hidden"}]',
                     '[{"kind": "firm", "cui": 1001, "state": "gone"}]',
                     '[{"kind": "person", "person_key": "VASILE DAN", "state": "hidden"}]',
                     '[{"kind": "company", "cui": 1001, "state": "hidden"}]'):
            self.write(text)
            with self.assertRaises(suppress.StoreError, msg=text):
                suppress.check()

    def test_error_names_no_entry_content(self):
        self.write('[{"kind": "person", "person_key": "x", "state": "hidden", "reason": "VASILE DAN"}]')
        with self.assertRaises(suppress.StoreError) as caught:
            suppress.check()
        self.assertNotIn("VASILE", str(caught.exception))

    def test_pending_restricts_like_hidden(self):
        suppress.add("firm", ALFA, "pending", "Art. 18 while we verify")
        suppress.add("person", "0123456789abcdef", "pending", "Art. 18 while we verify")
        self.assertTrue(suppress.is_firm_hidden(ALFA))
        self.assertTrue(suppress.is_firm_hidden(str(ALFA)))
        self.assertTrue(suppress.is_person_hidden("0123456789abcdef"))

    def test_a_change_applies_without_a_restart(self):
        self.assertFalse(suppress.is_firm_hidden(ALFA))
        suppress.add("firm", ALFA, "hidden", "objection")
        self.assertTrue(suppress.is_firm_hidden(ALFA))
        suppress.remove("firm", ALFA)
        self.assertFalse(suppress.is_firm_hidden(ALFA))
        with open(self.path) as f:
            self.assertEqual(json.load(f), [])

    def test_server_refuses_to_start_on_a_broken_store(self):
        self.write("not json")
        env = dict(os.environ, PAIANJENUL_SUPPRESS_FILE=self.path, PORT="0")
        run = subprocess.run([sys.executable, os.path.join(server.BASE, "server.py")],
                             env=env, capture_output=True, text=True, timeout=30)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("StoreError", run.stderr)
        self.assertNotIn("paianjenul-api on", run.stdout)


class Cli(unittest.TestCase):
    def setUp(self):
        d = tempfile.mkdtemp()
        self.path = os.path.join(d, "suppress.json")
        build_fixtures(d)
        for patcher in (mock.patch.object(suppress, "STORE", self.path),
                        mock.patch.object(suppress, "BASE", d),
                        mock.patch.object(server, "DB_PATH", os.path.join(d, "onrc.db")),
                        mock.patch.object(server, "PERSON_KEY_SECRET", b"test-secret"),
                        mock.patch.dict(os.environ)):
            patcher.start()
            self.addCleanup(patcher.stop)
        for name in ("PAIANJENUL_REVALIDATE_URL", "REVALIDATE_SECRET", "PERSON_KEY_SECRET"):
            os.environ.pop(name, None)
        self.dir = d
        suppress._seen.update(stamp=None, entries=[], firms=frozenset(), people=frozenset())

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = suppress.main(list(argv))
        text = out.getvalue()
        return code, (json.loads(text) if "--json" in argv and text else text + err.getvalue())

    def stored(self):
        with open(self.path) as f:
            return json.load(f)

    def test_drop_erases_a_hidden_firm_from_an_index(self):
        suppress.add("firm", PFA, "hidden", "erasure")
        suppress.add("firm", GAMA, "pending", "Art. 18 while we verify")
        db = os.path.join(self.dir, "onrc.db")
        code, out = self.run_cli("drop", "--db", db, "--json")
        self.assertEqual((code, out), (0, {"ok": True, "firms": 1, "reps": 2, "stare": 1}))
        con = sqlite3.connect(db)
        self.addCleanup(con.close)
        count = lambda sql: con.execute(sql).fetchone()[0]
        self.assertEqual([c for (c,) in con.execute("SELECT cui FROM firms ORDER BY cui")], [ALFA, GAMA])
        self.assertEqual(count("SELECT count(*) FROM reps WHERE reg = 'F12/2/2017'"), 0)
        self.assertEqual(count("SELECT count(*) FROM stare WHERE reg = 'F12/2/2017'"), 0)
        self.assertEqual(count("SELECT count(*) FROM fts_firms WHERE fts_firms MATCH 'persoana'"), 0)
        self.assertEqual(count("SELECT count(*) FROM fts_reps WHERE fts_reps MATCH 'munteanu'"), 0)
        self.assertEqual(count("SELECT count(*) FROM fts_reps WHERE fts_reps MATCH 'popescu'"), 1)

    def test_a_firm_dropped_from_the_index_keeps_its_registration_number(self):
        suppress.add("firm", PFA, "hidden", "erasure")
        self.assertEqual(self.stored()[0]["regs"], ["F12/2/2017"])
        db = os.path.join(self.dir, "onrc.db")
        self.run_cli("drop", "--db", db, "--json")
        con = sqlite3.connect(db)
        self.addCleanup(con.close)
        self.assertEqual(suppress.erased_regs(con, [PFA]), {"F12/2/2017"})

    def test_drop_keeps_the_people_of_a_registration_number_another_firm_shares(self):
        db = os.path.join(self.dir, "onrc.db")
        con = sqlite3.connect(db)
        con.execute("INSERT INTO firms (reg, name, cui, form) VALUES ('F12/2/2017', 'ALT PFA', 3003, 'PFA')")
        con.commit()
        con.close()
        suppress.add("firm", PFA, "hidden", "erasure")
        self.assertEqual(self.run_cli("drop", "--db", db, "--json"),
                         (0, {"ok": True, "firms": 1, "reps": 0, "stare": 0}))

    def test_add_firm(self):
        code, out = self.run_cli("add", "--cui", "RO38409313", "--reason", "Art. 17/21",
                                 "--request", "req-1", "--by", "coordinator", "--json")
        self.assertEqual(code, 0)
        self.assertEqual((out["ok"], out["action"], out["revalidated"]), (True, "added", None))
        entry = self.stored()[0]
        self.assertEqual({k: entry[k] for k in ("kind", "cui", "person_key", "state", "reason",
                                                 "request_id", "by")},
                         {"kind": "firm", "cui": 38409313, "person_key": None, "state": "hidden",
                          "reason": "Art. 17/21", "request_id": "req-1", "by": "coordinator"})
        self.assertTrue(entry["created"].endswith("Z"))

    def test_add_again_updates_in_place(self):
        self.run_cli("add", "--cui", "1001", "--state", "pending", "--reason", "received", "--json")
        code, out = self.run_cli("add", "--cui", "1001", "--reason", "verified", "--json")
        self.assertEqual((code, out["action"]), (0, "updated"))
        rows = self.stored()
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["state"], rows[0]["reason"]), ("hidden", "verified"))

    def test_add_person_key_is_lowercased(self):
        code, out = self.run_cli("add", "--person", "0123456789ABCDEF", "--reason", "objection", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(self.stored()[0]["person_key"], "0123456789abcdef")
        self.assertIsNone(out["revalidated"])

    def test_invalid_values_exit_1_and_write_nothing(self):
        for argv in (("add", "--cui", "12AB", "--reason", "x"),
                     ("add", "--cui", "0", "--reason", "x"),
                     ("add", "--person", "VASILE DAN", "--reason", "x"),
                     ("add", "--cui", "1001", "--reason", "   ")):
            code, out = self.run_cli(*argv, "--json")
            self.assertEqual((code, out["ok"]), (1, False), argv)
        self.assertFalse(os.path.exists(self.path))

    def test_usage_errors_exit_2(self):
        for argv in ((), ("purge",), ("add", "--cui", "1001"),
                     ("add", "--cui", "1001", "--person", "0123456789abcdef", "--reason", "x"),
                     ("add", "--cui", "1001", "--state", "gone", "--reason", "x"),
                     ("remove",)):
            code, out = self.run_cli(*argv, "--json")
            self.assertEqual((code, out["ok"]), (2, False), argv)

    def test_remove(self):
        code, out = self.run_cli("remove", "--cui", "1001", "--json")
        self.assertEqual((code, out["error"]), (1, "not listed"))
        self.run_cli("add", "--cui", "1001", "--reason", "x")
        code, out = self.run_cli("remove", "--cui", "1001", "--json")
        self.assertEqual((code, out["action"], out["entry"]["cui"]), (0, "removed", 1001))
        self.assertEqual(self.stored(), [])

    def test_list(self):
        self.run_cli("add", "--cui", "1001", "--reason", "x")
        self.run_cli("add", "--person", "0123456789abcdef", "--state", "pending", "--reason", "y")
        code, out = self.run_cli("list", "--json")
        self.assertEqual(code, 0)
        self.assertEqual([(e["kind"], e["state"]) for e in out["entries"]],
                         [("firm", "hidden"), ("person", "pending")])
        code, text = self.run_cli("list")
        self.assertIn("firm 1001 hidden", text)

    def test_a_broken_store_is_never_overwritten(self):
        with open(self.path, "w") as f:
            f.write("[{not json")
        code, out = self.run_cli("add", "--cui", "1001", "--reason", "x", "--json")
        self.assertEqual(code, 1)
        with open(self.path) as f:
            self.assertEqual(f.read(), "[{not json")

    def hook(self, status, skip=()):
        seen = []

        class Hook(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                seen.append((body, self.headers.get("x-revalidate-secret")))
                out = json.dumps({"success": True,
                                  "revalidated": [p for p in body["paths"] if p not in skip],
                                  "skipped": [p for p in body["paths"] if p in skip]}).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

            def log_message(self, *args):
                pass
        srv = ThreadingHTTPServer(("127.0.0.1", 0), Hook)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        url = f"http://127.0.0.1:{srv.server_address[1]}/api/internal/revalidate"
        os.environ.update(PAIANJENUL_REVALIDATE_URL=url, REVALIDATE_SECRET="s3cret")
        return seen

    def test_firm_change_rebuilds_its_canonical_page(self):
        seen = self.hook(200)
        page = "/firma/2002-POPESCU-ION-PERSOANA-FIZICA-AUTORIZATA"
        code, out = self.run_cli("add", "--cui", "2002", "--reason", "x", "--json")
        self.assertEqual((code, out["revalidated"], out["paths"]), (0, True, [page]))
        code, out = self.run_cli("remove", "--cui", "2002", "--json")
        self.assertEqual((code, out["revalidated"]), (0, True))
        self.assertEqual(seen, [({"paths": [page]}, "s3cret")] * 2)

    def test_hook_settings_from_the_env_file(self):
        self.hook(200)
        url = os.environ.pop("PAIANJENUL_REVALIDATE_URL")
        os.environ.pop("REVALIDATE_SECRET")
        with open(os.path.join(self.dir, ".env"), "w") as f:
            f.write(f"PAIANJENUL_REVALIDATE_URL={url}\nREVALIDATE_SECRET='s3cret'\n")
        code, out = self.run_cli("add", "--cui", "1001", "--reason", "x", "--json")
        self.assertEqual((code, out["revalidated"]), (0, True))

    def test_failed_rebuild_exits_3_and_keeps_the_entry(self):
        self.hook(500)
        code, out = self.run_cli("add", "--cui", "1001", "--reason", "x", "--json")
        self.assertEqual((code, out["ok"], out["revalidated"]), (3, False, False))
        self.assertIn("500", out["error"])
        self.assertEqual(self.stored()[0]["cui"], 1001)
        code, text = self.run_cli("add", "--cui", "1001", "--reason", "x")
        self.assertEqual(code, 3)
        self.assertIn("warning:", text)

    def test_a_skipped_path_is_a_failure(self):
        self.hook(200, skip=("/firma/1001-ALFA-CONSTRUCT-SRL",))
        code, out = self.run_cli("add", "--cui", "1001", "--reason", "x", "--json")
        self.assertEqual((code, out["revalidated"]), (3, False))
        self.assertIn("skipped", out["error"])

    def test_a_firm_with_no_page_calls_no_hook(self):
        seen = self.hook(200)
        for cui in ("4004", "1234567890123"):   # not in the register; a CNP filing
            code, out = self.run_cli("add", "--cui", cui, "--reason", "x", "--json")
            self.assertEqual((code, out["paths"]), (0, []), cui)
        self.assertEqual(seen, [])

    def test_person_change_rebuilds_every_firm_the_person_runs(self):
        seen = self.hook(200)
        key = server.person_identity("DAN VASILE", "03/04/1980 13:14:54", None, None)[0]
        pages = ["/firma/1001-ALFA-CONSTRUCT-SRL", "/firma/1003-GAMA-CONSTRUCT-SRL"]
        code, out = self.run_cli("add", "--person", key, "--reason", "x", "--json")
        self.assertEqual((code, out["revalidated"], out["paths"]), (0, True, pages))
        self.assertEqual(seen, [({"paths": pages}, "s3cret")])

    def test_person_secret_from_the_env_file(self):
        seen = self.hook(200)
        key = server.person_identity("VASILE DAN", "03/04/1980", None, None)[0]
        with open(os.path.join(self.dir, ".env"), "w") as f:
            f.write("PERSON_KEY_SECRET=test-secret\n")
        with mock.patch.object(server, "PERSON_KEY_SECRET", b""):
            code, out = self.run_cli("add", "--person", key, "--reason", "x", "--json")
        self.assertEqual((code, len(out["paths"])), (0, 2))

    def test_a_person_matching_nobody_exits_3(self):
        seen = self.hook(200)
        for secret in (b"test-secret", b""):   # unknown key; secret unset
            with mock.patch.object(server, "PERSON_KEY_SECRET", secret):
                code, out = self.run_cli("add", "--person", "0123456789abcdef", "--reason", "x",
                                         "--json")
            self.assertEqual((code, out["revalidated"]), (3, False))
            self.assertIn("PERSON_KEY_SECRET", out["error"])
        self.assertEqual((seen, self.stored()[0]["person_key"]), ([], "0123456789abcdef"))

    def test_a_missing_register_exits_3(self):
        self.hook(200)
        with mock.patch.object(server, "DB_PATH", os.path.join(self.dir, "gone.db")):
            code, out = self.run_cli("add", "--cui", "1001", "--reason", "x", "--json")
        self.assertEqual((code, out["revalidated"]), (3, False))
        self.assertIn("missing", out["error"])

    def test_paths_go_500_per_call(self):
        seen = self.hook(200)
        paths = [f"/firma/{n}" for n in range(1, 1202)]
        with mock.patch.object(suppress, "page_paths", return_value=paths):
            code, out = self.run_cli("add", "--cui", "1001", "--reason", "x", "--json")
        self.assertEqual(code, 0)
        self.assertEqual([len(body["paths"]) for body, _ in seen], [500, 500, 201])


class Slug(unittest.TestCase):
    # Expected values from the website's own slugify (lib/server/publicCompany.js)
    # run under node on 2026-10-26.
    CASES = [
        ("POPESCU ION PERSOANA FIZICA AUTORIZATA", "/firma/7-POPESCU-ION-PERSOANA-FIZICA-AUTORIZATA"),
        ("ȘTEFĂNESCU ȚESĂTORIE S.R.L.", "/firma/7-STEFANESCU-TESATORIE-S-R-L"),
        ("ŞTEFĂNESCU ŢESĂTORIE S.R.L.", "/firma/7-STEFANESCU-TESATORIE-S-R-L"),
        ('ÎNTREPRINDEREA "ÂNCĂ" S.A.', "/firma/7-INTREPRINDEREA-ANCA-S-A"),
        ("„Mărțișor” & Co. - S.R.L.", "/firma/7-MARTISOR-CO-S-R-L"),
        ("  --s.c. aaa bbb srl--  ", "/firma/7-S-C-AAA-BBB-SRL"),
        ("A" * 79 + " B", "/firma/7-" + "A" * 79),
        ("ABCDEFGHIJ" * 7 + "ABCDEFGHI.-XYZ " + "Q" * 30, "/firma/7-" + "ABCDEFGHIJ" * 7 + "ABCDEFGHI"),
        ("...!!!", "/firma/7"),
        ("", "/firma/7"),
        (None, "/firma/7"),
        ("Ølsen Straße ﬁrmă ı", "/firma/7-LSEN-STRASSE-FIRMA-I"),
    ]

    def test_matches_the_website(self):
        for name, path in self.CASES:
            self.assertEqual(suppress.firm_path(7, name), path, name)


class Routes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        d = tempfile.mkdtemp()
        build_fixtures(d)
        cls.dir = d
        cls.patches = [
            mock.patch.object(server, "DB_PATH", os.path.join(d, "onrc.db")),
            mock.patch.object(server, "FIN_PATH", os.path.join(d, "financials.db")),
            mock.patch.object(server, "CAEN_PATH", os.path.join(d, "caen.db")),
            mock.patch.object(server, "PUBLIC_INDEX_PATH", os.path.join(d, "public_index.db")),
            mock.patch.object(server, "REG_PATH", os.path.join(d, "absent.db")),
            mock.patch.object(server, "SUPPRESS_PATH", os.path.join(d, "absent.txt")),
            mock.patch.object(server, "API_KEY", KEY),
            mock.patch.object(server, "PERSON_KEY_SECRET", b"test-secret"),
            mock.patch.object(server, "resolve_geo", return_value=None),
            mock.patch.object(server, "fiscal_status", return_value=None),
            mock.patch.object(server, "refresh_fiscal", return_value=False),
            mock.patch.object(server, "fetch_bilant", side_effect=OSError("no network in tests")),
            mock.patch.object(server.Handler, "log_message", lambda *a: None),
            mock.patch.object(courts, "lookup"),
            mock.patch.object(courts, "ONRC_DB", os.path.join(d, "onrc.db")),
            mock.patch.object(courts, "FIN_DB", os.path.join(d, "financials.db")),
            mock.patch.object(flags, "STATE", os.path.join(d, "flags.json")),
        ]
        cls.mocks = [p.start() for p in cls.patches]
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        cls.hidden_key = server.person_identity("VASILE DAN", "03/04/1980", "Turda", "Cluj")[0]

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        for p in reversed(cls.patches):
            p.stop()

    def setUp(self):
        self.store = os.path.join(tempfile.mkdtemp(), "suppress.json")
        patcher = mock.patch.object(suppress, "STORE", self.store)
        patcher.start()
        self.addCleanup(patcher.stop)
        suppress._seen.update(stamp=None, entries=[], firms=frozenset(), people=frozenset())
        suppress.add("firm", PFA, "hidden", "Art. 17/21")
        suppress.add("person", self.hidden_key, "pending", "Art. 21, under review")
        for m in (courts.lookup, server.fetch_bilant, server.refresh_fiscal):
            m.reset_mock()

    def call(self, path, body=None):
        req = urllib.request.Request(self.base + path, headers={"X-Api-Key": KEY},
                                     data=None if body is None else json.dumps(body).encode())
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            return e.code, json.load(e)

    def assertNoTrace(self, payload):
        """Nothing that names or identifies the hidden person or firm."""
        text = json.dumps(payload, ensure_ascii=False)
        for trace in ("Turda", self.hidden_key, "POPESCU ION PERSOANA", str(PFA), "MUNTEANU"):
            self.assertNotIn(trace, text)

    def test_hidden_firm_card_and_every_subroute_404(self):
        for sub in ("", "/courts", "/contracts", "/fiscal", "/financials", "/balance/2024"):
            status, body = self.call(f"/api/company/{PFA}{sub}")
            self.assertEqual((status, body), (404, {"success": False, "error": "not found"}), sub)
        # The holder's name is never sent to the courts portal or ANAF.
        courts.lookup.assert_not_called()
        server.fetch_bilant.assert_not_called()
        server.refresh_fiscal.assert_not_called()

    def test_a_firm_the_register_no_longer_holds_gets_no_figures(self):
        # blocking.py deletes a struck-off sole trader's row (D8); its figures
        # must go with it.
        for sub in ("", "/courts", "/contracts", "/financials", "/balance/2024"):
            status, body = self.call(f"/api/company/4004{sub}")
            self.assertEqual((status, body), (404, {"success": False, "error": "not found"}), sub)
        courts.lookup.assert_not_called()
        server.fetch_bilant.assert_not_called()
        server.refresh_fiscal.assert_not_called()

    def test_fiscal_answers_beyond_the_register_but_not_for_a_hidden_firm_or_a_cnp(self):
        state = {"found": True, "vatRegistered": True, "checkedAt": "2026-10-26", "source": "ANAF"}
        server.fiscal_status.return_value = state
        self.addCleanup(setattr, server.fiscal_status, "return_value", None)
        for cui in (PFA, 1800101125803):
            status, body = self.call(f"/api/company/{cui}/fiscal")
            self.assertEqual((status, body), (404, {"success": False, "error": "not found"}), cui)
        server.refresh_fiscal.assert_not_called()
        # A firm newer than the monthly dump is checked for VAT here.
        self.assertEqual(self.call("/api/company/4004/fiscal"), (200, {"success": True, "data": state}))
        server.refresh_fiscal.assert_called_once_with(4004)

    def test_a_holders_cnp_gets_no_sub_route(self):
        cnp = 1800101125803
        con = sqlite3.connect(server.DB_PATH)
        con.execute("INSERT INTO firms VALUES ('F12/9/2005', 'STAN ION PF', ?, '2005-01-01', 'PF',"
                    " 'Cluj', 'Dej', NULL, '')", (cnp,))
        con.execute("INSERT INTO stare VALUES ('F12/9/2005', 'În funcțiune')")
        con.commit()

        def drop():
            con.execute("DELETE FROM firms WHERE cui = ?", (cnp,))
            con.execute("DELETE FROM stare WHERE reg = 'F12/9/2005'")
            con.commit()
            con.close()
        self.addCleanup(drop)
        for sub in ("/courts", "/contracts", "/fiscal", "/financials", "/balance/2024"):
            status, body = self.call(f"/api/company/{cnp}{sub}")
            self.assertEqual((status, body), (404, {"success": False, "error": "not found"}), sub)
        courts.lookup.assert_not_called()
        server.fetch_bilant.assert_not_called()
        server.refresh_fiscal.assert_not_called()
        # The card itself still answers, with the CNP swapped for a token.
        status, body = self.call(f"/api/company/{cnp}")
        self.assertEqual(status, 200)
        self.assertTrue(body["data"]["cui"].startswith("PF"))
        self.assertNotIn(str(cnp), json.dumps(body))

    def test_card_withholds_a_hidden_person(self):
        status, body = self.call(f"/api/company/{ALFA}")
        self.assertEqual(status, 200)
        admins = body["data"]["administrators"]
        self.assertIn({"name": None, "initials": "V. D.", "role": "Asociat", "hidden": True}, admins)
        self.assertIn("IONESCU MARIA", [a["name"] for a in admins])
        self.assertNoTrace(body)

    def test_initials_are_one_letter_per_word(self):
        self.assertEqual(identity.initials("MODEL DANA ELENA"), "M. D. E.")
        self.assertEqual(identity.initials("ȘTEFĂNESCU-ȚEPEȘ ion"), "Ș. Ț. I.")
        self.assertEqual(identity.initials("A B C D E F"), "A. B. C. D.")
        self.assertEqual(identity.initials(None), "")

    def test_card_keeps_a_visible_namesake(self):
        status, body = self.call(f"/api/company/{GAMA}")
        admins = body["data"]["administrators"]
        self.assertIn({"name": None, "initials": "V. D.", "role": "Administrator", "hidden": True}, admins)
        namesake = [a for a in admins if a["name"] == "VASILE DAN"]
        self.assertEqual([a["birthPlace"] for a in namesake], ["Arad, Arad"])
        self.assertNoTrace(body)

    def test_batch_drops_a_hidden_firm(self):
        status, body = self.call("/api/company/batch", {"cuis": [ALFA, PFA, GAMA]})
        self.assertEqual([c["cui"] for c in body["data"]["found"]], [ALFA, GAMA])
        self.assertNoTrace(body)

    def test_company_search(self):
        status, body = self.call("/api/search?q=construct")
        self.assertEqual({c["cui"] for c in body["data"]}, {ALFA, GAMA})
        for q in ("popescu", str(PFA)):
            self.assertEqual(self.call(f"/api/search?q={q}")[1]["data"], [], q)

    def test_person_search(self):
        people = self.call("/api/search/people?q=vasile%20dan")[1]["data"]
        self.assertEqual([p["birthPlace"] for p in people], ["Arad, Arad"])
        self.assertNoTrace(people)
        popescu = self.call("/api/search/people?q=popescu%20ion")[1]["data"]
        self.assertEqual([[c["companyCui"] for c in p["companies"]] for p in popescu], [[ALFA]])
        self.assertEqual(self.call("/api/search/people?q=munteanu%20ana")[1]["data"], [])

    def test_portfolio(self):
        groups = self.call("/api/person/portfolio?q=vasile%20dan")[1]["data"]
        self.assertEqual([g["birthPlace"] for g in groups], ["Arad, Arad"])
        self.assertEqual(self.call(f"/api/person/portfolio?q=vasile%20dan&key={self.hidden_key}")[1]["data"], [])
        groups = self.call("/api/person/portfolio?q=popescu%20ion")[1]["data"]
        self.assertEqual([[c["cui"] for c in g["companies"]] for g in groups], [[ALFA]])
        self.assertEqual(groups[0]["totals"]["turnover"], TURNOVER[ALFA])

    def test_advanced_search_pages_stay_exact(self):
        body = self.call("/api/search/advanced?year=2024")[1]["data"]
        self.assertEqual(([r["cui"] for r in body["rows"]], body["hasMore"]), ([ALFA, GAMA], False))
        first = self.call("/api/search/advanced?year=2024&limit=1")[1]["data"]
        self.assertEqual(([r["cui"] for r in first["rows"]], first["hasMore"]), ([ALFA], True))
        second = self.call("/api/search/advanced?year=2024&limit=1&offset=1")[1]["data"]
        self.assertEqual(([r["cui"] for r in second["rows"]], second["hasMore"]), ([GAMA], False))

    def test_companies_list(self):
        data = self.call("/api/companies/list?caen=4120&county=Cluj")[1]["data"]
        self.assertEqual(({r["cui"] for r in data["rows"]}, data["total"]), ({ALFA, GAMA}, 2))

    def test_public_company(self):
        self.assertEqual(self.call(f"/api/public/company/{PFA}")[0], 404)
        status, body = self.call(f"/api/public/company/{ALFA}")
        self.assertEqual(status, 200)
        data = body["data"]
        self.assertIn({"name": None, "initials": "V. D.", "role": "Asociat", "hidden": True}, data["administrators"])
        self.assertEqual([s["cui"] for s in data["similar"]], [GAMA])
        self.assertNotIn("personKey", json.dumps(body))
        self.assertNoTrace(body)

    def test_public_company_dates_its_data_by_the_index_build(self):
        os.utime(server.DB_PATH, (1790078400, 1790078400))   # 2026-09-22 12:00 UTC
        data = self.call(f"/api/public/company/{ALFA}")[1]["data"]
        self.assertEqual(data["dataAsOf"], "2026-09-22")

    def test_public_company_keeps_a_visible_namesake(self):
        admins = self.call(f"/api/public/company/{GAMA}")[1]["data"]["administrators"]
        self.assertIn({"name": None, "initials": "V. D.", "role": "Administrator", "hidden": True}, admins)
        self.assertIn({"name": "VASILE DAN", "role": "Administrator"}, admins)

    def test_legacy_name_list_still_hides(self):
        with open(server.SUPPRESS_PATH, "w", encoding="utf-8") as f:
            f.write("maria ionescu\n")
        self.addCleanup(os.remove, server.SUPPRESS_PATH)
        admins = self.call(f"/api/public/company/{ALFA}")[1]["data"]["administrators"]
        self.assertEqual(admins, [{"name": None, "initials": "V. D.", "role": "Asociat", "hidden": True},
                                  {"name": "POPESCU ION", "role": "Asociat"}])

    def test_sitemap_leaves_out_a_hidden_firm(self):
        rows = self.call("/api/public/cuis?page=0")[1]["data"]["rows"]
        self.assertEqual([r["cui"] for r in rows], [ALFA, GAMA])

    def test_courts_harvest_skips_a_hidden_firm(self):
        items = courts.worklist(argparse.Namespace(name=[], names_file=None, limit=10, min_year=2023))
        self.assertEqual({cui for _, cui in items}, {ALFA, GAMA})

    def test_removal_brings_the_firm_back(self):
        suppress.remove("firm", PFA)
        self.assertEqual(self.call(f"/api/public/company/{PFA}")[0], 200)
        self.assertEqual([c["cui"] for c in self.call("/api/search?q=popescu")[1]["data"]], [PFA])

    def test_a_store_broken_at_runtime_answers_500_not_data(self):
        with open(self.store, "w") as f:
            f.write("[{not json")
        for path in ("/api/search?q=construct", f"/api/company/{ALFA}", "/api/search/people?q=vasile",
                     f"/api/public/company/{ALFA}", "/api/public/cuis?page=0"):
            status, body = self.call(path)
            self.assertEqual((status, body["success"]), (500, False), path)
            self.assertNotIn("CONSTRUCT", json.dumps(body), path)


if __name__ == "__main__":
    unittest.main()
