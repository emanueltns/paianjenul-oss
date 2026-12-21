#!/usr/bin/env python3
"""The county list is read once per onrc.db file, not once per request:
ThreadingHTTPServer gives every request a fresh thread, and on the live
3.4M firms the scan costs 0.7 s of CPU (2026-11-25). Needs no real
database: python3 -m unittest test_counties"""
import os
import shutil
import sqlite3
import tempfile
import threading
import unittest
from unittest import mock

import server

SCAN = "SELECT DISTINCT county FROM firms"


def build_onrc(path, counties):
    con = sqlite3.connect(path)
    con.execute("CREATE TABLE IF NOT EXISTS firms (cui INTEGER, county TEXT)")
    con.executemany("INSERT INTO firms (county) VALUES (?)", [(c,) for c in counties])
    con.commit()
    con.close()


def on_request_thread(fn):
    """Runs fn the way a request does: on a new thread, whose connections
    are closed when it ends (Handler.finish)."""
    out = {}

    def run():
        try:
            out["value"] = fn()
        finally:
            con = server._local.__dict__.pop("caen", None)
            if con is not None:
                con.close()

    t = threading.Thread(target=run)
    t.start()
    t.join()
    return out["value"]


class CountyList(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.dir)
        self.onrc = os.path.join(self.dir, "onrc.db")
        caen = os.path.join(self.dir, "caen.db")
        build_onrc(self.onrc, ["Timiş", "Bucureşti", "Timiş", None])
        sqlite3.connect(caen).close()
        self.scans = []
        real_connect = sqlite3.connect

        def counting_connect(*args, **kwargs):
            con = real_connect(*args, **kwargs)
            con.set_trace_callback(lambda sql: self.scans.append(sql) if SCAN in sql else None)
            return con

        for p in (mock.patch.object(server, "_counties", {"file": None, "names": {}}),
                  mock.patch.object(server, "DB_PATH", self.onrc),
                  mock.patch.object(server, "CAEN_PATH", caen),
                  mock.patch.object(server, "FIN_PATH", os.path.join(self.dir, "absent.db")),
                  mock.patch.object(server.sqlite3, "connect", counting_connect)):
            p.start()
            self.addCleanup(p.stop)

    def test_page_requests_do_not_scan_firms(self):
        for _ in range(3):
            self.assertIsNotNone(on_request_thread(server.caen_db))
        self.assertEqual(self.scans, [])

    def test_county_lookup_scans_once_across_requests(self):
        lookup = lambda: server.county_names(server.caen_db())
        first, second = on_request_thread(lookup), on_request_thread(lookup)
        self.assertEqual(first, {"timis": "Timiş", "bucuresti": "Bucureşti"})
        self.assertEqual(second, first)
        self.assertEqual(len(self.scans), 1)

    def test_a_refreshed_onrc_db_is_read_again(self):
        lookup = lambda: server.county_names(server.caen_db())
        on_request_thread(lookup)
        build_onrc(self.onrc, ["Cluj"])
        st = os.stat(self.onrc)
        os.utime(self.onrc, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000_000))
        self.assertEqual(on_request_thread(lookup).get("cluj"), "Cluj")
        self.assertEqual(len(self.scans), 2)


if __name__ == "__main__":
    unittest.main()
