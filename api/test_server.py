#!/usr/bin/env python3
"""Checks for the API server's own hygiene (task 922): no request log line
keeps a query string, an unset API key refuses every call instead of
skipping the check, and a holder's CNP is never sent to ANAF. Needs no
database: python3 -m unittest test_server"""
import contextlib
import io
import json
import os
import tempfile
import threading
import types
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from unittest import mock

import flags
import server


def logged(fmt, *args):
    handler = types.SimpleNamespace(client_address=("127.0.0.1", 50000))
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        server.Handler.log_message(handler, fmt, *args)
    return out.getvalue()


class RequestLog(unittest.TestCase):
    def test_request_line_loses_its_query(self):
        line = logged('"%s" %s %s', "GET /api/search/people?q=ION%20POPESCU&limit=10 HTTP/1.1", 200, "-")
        self.assertIn('"GET /api/search/people HTTP/1.1" 200 -', line)
        self.assertNotIn("POPESCU", line)

    def test_error_line_loses_its_query(self):
        line = logged("code %d, message %s", 400,
                      "Bad request syntax ('GET /api/sanctions/search?q=Vasile+Dan HTTP/1.1 x')")
        self.assertNotIn("Vasile", line)
        self.assertIn("/api/sanctions/search", line)

    def test_path_without_query_is_kept(self):
        self.assertIn('"GET /api/company/14399840 HTTP/1.1" 200',
                      logged('"%s" %s %s', "GET /api/company/14399840 HTTP/1.1", 200, "-"))


class OptionalGeo(unittest.TestCase):
    def test_a_firm_has_no_map_position_when_geo_db_is_not_built(self):
        import sqlite3
        con = sqlite3.connect(":memory:")
        con.row_factory = sqlite3.Row
        self.assertIsNone(server.resolve_geo(con, "Cluj", "Dej"))


class ApiKey(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.patches = [mock.patch.object(server.Handler, "log_message", lambda *a: None),
                       mock.patch.object(flags, "STATE", os.path.join(tempfile.mkdtemp(), "flags.json"))]
        for p in cls.patches:
            p.start()
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        for p in cls.patches:
            p.stop()

    def status(self, path, key=None, body=None):
        headers = {} if key is None else {"X-Api-Key": key}
        req = urllib.request.Request(self.base + path, headers=headers,
                                     data=None if body is None else json.dumps(body).encode())
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code

    def test_unset_key_refuses_every_call(self):
        with mock.patch.object(server, "API_KEY", ""):
            for key in (None, "", "anything"):
                self.assertEqual(self.status("/api/flags", key), 401, key)
            self.assertEqual(self.status("/api/company/batch", "", {"cuis": [1]}), 401)

    def test_set_key_must_match(self):
        with mock.patch.object(server, "API_KEY", "s3cret"):
            self.assertEqual(self.status("/api/flags"), 401)
            self.assertEqual(self.status("/api/flags", "wrong"), 401)
            self.assertEqual(self.status("/api/flags", "s3cret"), 200)


if __name__ == "__main__":
    unittest.main()


class Bilant(unittest.TestCase):
    def test_a_cnp_is_never_sent_to_anaf(self):
        # Neither asked live nor answered from a cached body.
        with mock.patch.object(server, "cache_db", side_effect=AssertionError("cache read")), \
                mock.patch.object(server.urllib.request, "urlopen",
                                  side_effect=AssertionError("ANAF asked")):
            self.assertEqual(server.fetch_bilant(1800101125803, 2024), {})
