#!/usr/bin/env python3
"""Risk analysis v2 (task 1009): register stops, ANAF inactivity, insolvency
cases, missed filings and the comparison with the firm's own industry.
Needs no database: python3 -m unittest test_risk"""
import json
import os
import sqlite3
import tempfile
import unittest
from unittest import mock

import risk

# Peer cuts for the tests: [worst 5% low end, worst 5% high end, peers].
CUTS = {"6201": {"margin": [-0.4, 0.62, 400], "debt": [0.0, 1.8, 400],
                 "recv": [0.0, 0.9, 400], "equity": [-0.6, 0.97, 400], "drop": [-0.7, 1.5, 300]},
        "55": {"margin": [-0.5, 0.4, 900], "debt": [0.0, 2.5, 900],
               "recv": [0.0, 0.6, 900], "equity": [-0.9, 0.9, 900], "drop": [-0.6, 1.2, 800]},
        "*": {"margin": [-0.6, 0.5, 9000], "debt": [0.0, 2.0, 9000],
              "recv": [0.0, 0.8, 9000], "equity": [-1.0, 0.9, 9000], "drop": [-0.6, 1.0, 8000]}}
BENCH = {"newest": 2025, "years": {"2025": CUTS, "2024": CUTS}}
LIVE = {"form": "SRL", "regDate": "04/08/2016", "label": "În funcțiune", "filings": True}
FISCAL_OK = {"found": True, "inactive": False}
COURTS_NONE = {"status": "ok", "cases": []}


def year(y, caen, **ind):
    return {"year": y, "caen": caen,
            "indicators": [{"code": k, "value": v} for k, v in ind.items()]}


# Real filings, from ANAF.
DEMOSOFT_2025 = year(2025, "6201", I7=59583, I13=533768, I18=373752, I19=0, I20=1)
NORDIS_HOTEL_2024 = year(2024, "5510", I7=23702413, I13=7841349, I18=0, I19=12151091, I20=0)
# ANAF's live answers send the CAEN code as a number, without its leading zero.
OMV_2025 = year(2025, 610, I7=10502278253, I13=30828147506, I18=3067559914, I19=0, I20=6701)
NORDIS_VIEW_2024 = year(2024, "4110", I7=8989244, I10=-1987480, I13=0, I19=237307)


def ids(result, state):
    return {c["id"] for c in result["checks"] if c["state"] == state}


class Register(unittest.TestCase):
    def test_states(self):
        for label, want in [
                ("În funcțiune", "ok"), ("Radiată", "stop"), ("Faliment", "stop"),
                ("Insolvență", "stop"), ("Este sub incidența legii nr. 85/2014", "stop"),
                ("Dizolvare judiciară, cf art.237 din legea nr. 31/1990", "stop"),
                ("Întrerupere temporară de activitate", "stop"), ("Lichidare", "stop"),
                ("Insolvabilă (art.117 din legea nr. 64/1995)", "stop"),
                ("Sediu expirat", "warn"), ("Mandat administratori expirat", "warn"),
                ("Sediu radiat", "warn"),
                ("Societatea mamă sub incidența legii nr. 85/2006 privind procedura insolvenței", "warn"),
                ("Interdicția inițierii procedurii de dizolvare sau lichidare cf. legii 286/2009, legii 135/2010", "warn"),
                ("N/A", "unknown"), (None, "unknown")]:
            self.assertEqual(risk.register_state(label), want, label)


class Firms(unittest.TestCase):
    def test_demosoft_is_clean(self):
        # One person, 533,8 mii lei turnover, 70% margin: the old few-staff
        # rule read Risc moderat; nothing here is bad for its industry.
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(r["riskLevel"], "clean")
        self.assertEqual(ids(r, "flag"), set())
        self.assertIn("6201", r["peerNote"])

    def test_omv_is_clean(self):
        r = risk.assess({**LIVE, "form": "SA", "regDate": "23/10/1997"},
                        [OMV_2025], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(r["riskLevel"], "clean")
        self.assertIn("toate cele", r["peerNote"])

    def test_a_numeric_caen_code_finds_its_four_digit_group(self):
        cuts = {**CUTS, "0610": CUTS["6201"]}
        r = risk.assess({**LIVE, "form": "SA", "regDate": "23/10/1997"}, [OMV_2025], set(),
                        FISCAL_OK, COURTS_NONE, {"newest": 2025, "years": {"2025": cuts, "2024": cuts}})
        self.assertIn("codul CAEN 0610", r["peerNote"])

    def test_nordis_hotel_is_high_from_the_register(self):
        r = risk.assess({**LIVE, "regDate": "14/10/2019", "label": "Este sub incidența legii nr. 85/2014"},
                        [NORDIS_HOTEL_2024], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(r["riskLevel"], "high")
        self.assertEqual(r["stops"], 1)
        self.assertIn("85/2014", r["summary"])
        # its figures alone: a loss and debts in the worst 5% of CAEN 55
        self.assertEqual(ids(r, "flag") - {"register"}, {"loss", "debt"})

    def test_two_signals_are_moderate(self):
        r = risk.assess({**LIVE, "regDate": "14/10/2019"}, [NORDIS_HOTEL_2024], set(),
                        FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(r["riskLevel"], "medium")
        self.assertEqual(r["signals"], 2)
        self.assertIn("1,7", r["summary"])

    def test_no_turnover_shares_are_unknown_not_no(self):
        r = risk.assess({**LIVE, "regDate": "03/11/2020"}, [NORDIS_VIEW_2024], set(),
                        FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(r["riskLevel"], "partial")
        self.assertTrue({"loss", "debt", "neg_equity"} <= ids(r, "unknown"))
        self.assertNotIn("debt", ids(r, "ok"))

    def test_one_signal_is_low(self):
        f = year(2025, "6201", I7=10, I13=1000, I18=0, I19=600)
        r = risk.assess(LIVE, [f], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(ids(r, "flag"), {"loss"})
        self.assertEqual(r["riskLevel"], "low")

    def test_three_signals_are_high(self):
        f = year(2025, "6201", I1=100, I2=100, I4=2000, I7=5000, I10=-900, I13=1000, I18=0, I19=900)
        r = risk.assess(LIVE, [f], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertGreaterEqual(r["signals"], 3)
        self.assertEqual(r["riskLevel"], "high")

    def test_a_small_loss_is_not_a_signal(self):
        # in the worst 5% of the margin cut only if the loss is deep
        f = year(2025, "6201", I13=1000, I18=0, I19=50)
        r = risk.assess(LIVE, [f], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertIn("loss", ids(r, "ok"))

    def test_turnover_drop(self):
        cur = year(2025, "6201", I13=100000, I18=10000)
        prev = year(2024, "6201", I13=1000000, I18=10000)
        r = risk.assess(LIVE, [cur, prev], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertIn("drop", ids(r, "flag"))
        self.assertIn("de la 1,0 mil. lei la 100 mii lei", [c["value"] for c in r["checks"] if c["id"] == "drop"][0])


class Stops(unittest.TestCase):
    def test_anaf_inactive_is_high(self):
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(),
                        {"found": True, "inactive": True, "inactiveSince": "2025-03-12"},
                        COURTS_NONE, BENCH)
        self.assertEqual(r["riskLevel"], "high")
        self.assertIn("12.03.2025", r["summary"])

    def test_anaf_never_asked_is_unknown(self):
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), {}, COURTS_NONE, BENCH)
        self.assertIn("fiscal", ids(r, "unknown"))
        self.assertEqual(r["riskLevel"], "partial")

    def test_anaf_switched_off_drops_the_row(self):
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), None, COURTS_NONE, BENCH)
        self.assertNotIn("fiscal", {c["id"] for c in r["checks"]})
        self.assertEqual(r["riskLevel"], "clean")

    def test_insolvency_case_as_debtor_is_high(self):
        courts = {"status": "ok", "cases": [
            {"number": "123/1285/2026", "court": "Tribunalul Specializat Cluj", "category": "Faliment",
             "role": "Debitor", "nextHearing": "2026-12-01"}]}
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), FISCAL_OK, courts, BENCH)
        self.assertEqual(r["riskLevel"], "high")
        self.assertIn("123/1285/2026", r["summary"])
        self.assertIn("01.12.2026", r["summary"])

    def test_creditor_roles_and_closed_cases_do_not_stop(self):
        courts = {"status": "ok", "cases": [
            {"number": "1/1/2026", "category": "Faliment", "role": "Intimat Creditor", "nextHearing": "2026-12-01"},
            {"number": "2/1/2026", "category": "Faliment", "role": "Creditor", "nextHearing": "2026-12-01"},
            {"number": "3/1/2020", "category": "Faliment", "role": "Debitor", "nextHearing": None},
            {"number": "4/1/2026", "category": "Civil", "role": "Pârât", "nextHearing": "2026-12-05"}]}
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), FISCAL_OK, courts, BENCH)
        self.assertEqual(r["riskLevel"], "clean")
        against = [c for c in r["checks"] if c["id"] == "court-against"][0]
        self.assertEqual((against["state"], against["value"]), ("info", "1"))

    def test_courts_pending_is_unknown_and_marked(self):
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), FISCAL_OK, {"status": "pending", "cases": []}, BENCH)
        self.assertTrue(r["pending"])
        self.assertIn("court-insolvency", ids(r, "unknown"))
        self.assertEqual(r["riskLevel"], "partial")

    def test_case_details_never_leave(self):
        courts = {"status": "ok", "cases": [
            {"number": "9/9/2026", "category": "Faliment", "role": "Debitor", "nextHearing": "2026-12-01",
             "object": "cerere ION POPESCU", "lastRuling": {"summary": "ION POPESCU"}}]}
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), FISCAL_OK, courts, BENCH)
        self.assertNotIn("POPESCU", json.dumps(r, ensure_ascii=False))


class Filings(unittest.TestCase):
    OLD = year(2022, "6201", I13=800000, I18=50000)

    def test_two_missed_filings_after_turnover_are_moderate(self):
        r = risk.assess(LIVE, [self.OLD], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertIn("filing", ids(r, "flag"))
        self.assertEqual(r["riskLevel"], "medium")
        self.assertIn("2,4", r["summary"])

    def test_a_failed_anaf_lookup_is_unknown(self):
        r = risk.assess(LIVE, [self.OLD], {2025}, FISCAL_OK, COURTS_NONE, BENCH)
        self.assertIn("filing", ids(r, "unknown"))

    def test_small_firms_off_is_unknown(self):
        r = risk.assess({**LIVE, "filings": False}, [self.OLD], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertIn("filing", ids(r, "unknown"))

    def test_last_filing_without_turnover_does_not_count(self):
        r = risk.assess(LIVE, [year(2022, "6201", I13=0, I7=10)], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertIn("filing", ids(r, "na"))
        self.assertNotIn(r["riskLevel"], ("medium", "high"))

    def test_sole_traders_and_young_firms_are_not_asked(self):
        for firm in ({**LIVE, "form": "PFA"}, {**LIVE, "regDate": "01/02/2024"}):
            r = risk.assess(firm, [], set(), FISCAL_OK, COURTS_NONE, BENCH)
            self.assertNotIn("filing", {c["id"] for c in r["checks"]})

    def test_an_old_filing_is_not_compared(self):
        r = risk.assess(LIVE, [self.OLD], set(), FISCAL_OK, COURTS_NONE, BENCH)
        self.assertEqual(ids(r, "na") & {"loss", "debt"}, {"loss", "debt"})


class Bench(unittest.TestCase):
    def test_tables_not_built_yet_read_unknown(self):
        r = risk.assess(LIVE, [DEMOSOFT_2025], set(), FISCAL_OK, COURTS_NONE, None)
        self.assertEqual(r["riskLevel"], "partial")
        self.assertIn("loss", ids(r, "unknown"))

    def _fin(self, path, rows):
        con = sqlite3.connect(path)
        con.execute("CREATE TABLE fin (cui INTEGER, year INTEGER, caen TEXT, i1, i2, i4, i7, i10, i13, i18, i19, "
                    "PRIMARY KEY (cui, year))")
        con.executemany("INSERT INTO fin VALUES (?,?,?,?,?,?,?,?,?,?,?)", rows)
        con.commit()
        con.close()

    def test_build_cuts_falls_back_to_the_division_then_all(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "financials.db")
            rows = [(i, 2025, "6201", 0, 100, 0, i, 50, 100, i % 7, 0) for i in range(40)]
            rows += [(100 + i, 2025, "6209", 0, 100, 0, 0, 50, 100, 1, 0) for i in range(5)]
            self._fin(path, rows)
            con = sqlite3.connect(path)
            cuts = risk.build_cuts(con, 2025)
            con.close()
        self.assertEqual(cuts["6201"]["debt"][2], 40)
        self.assertNotIn("6209", cuts)
        self.assertEqual(risk.peer_cut(cuts, "6209", "debt")[0], "62")
        self.assertEqual(risk.peer_cut(cuts, "9999", "debt")[0], "*")

    def test_build_cuts_restores_the_leading_zero_of_the_bulk_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "financials.db")
            rows = [(i, 2025, "610", 0, 100, 0, i, 50, 100, i % 7, 0) for i in range(40)]
            rows += [(100 + i, 2025, "620", 0, 100, 0, 0, 50, 100, 1, 0) for i in range(5)]
            self._fin(path, rows)
            con = sqlite3.connect(path)
            cuts = risk.build_cuts(con, 2025)
            con.close()
        self.assertEqual(cuts["0610"]["debt"][2], 40)
        self.assertNotIn("610", cuts)
        self.assertEqual(risk.peer_cut(cuts, 610, "debt")[0], "0610")
        self.assertEqual(risk.peer_cut(cuts, 620, "debt")[0], "06")

    def test_bench_serves_the_file_for_this_financials_db_and_rebuilds_once(self):
        with tempfile.TemporaryDirectory() as d:
            fin, out = os.path.join(d, "financials.db"), os.path.join(d, "risk_bench.json")
            self._fin(fin, [])
            stamp = int(os.stat(fin).st_mtime)
            with open(out, "w") as f:
                json.dump({"format": risk.BENCH_FORMAT, "stamp": stamp, "newest": 2025, "years": {}}, f)
            with mock.patch.dict(risk._bench, {"data": None, "stamp": None, "building": False, "failed_at": 0}), \
                    mock.patch.object(risk.threading, "Thread") as thread:
                self.assertEqual(risk.bench(fin, out)["newest"], 2025)
                thread.assert_not_called()
                os.utime(fin, (stamp + 100, stamp + 100))
                old = risk.bench(fin, out)
                risk.bench(fin, out)
                self.assertEqual(old["newest"], 2025)       # the older tables answer meanwhile
                self.assertEqual(thread.call_count, 1)      # one rebuild, not one per request

    def test_write_bench(self):
        with tempfile.TemporaryDirectory() as d:
            fin, out = os.path.join(d, "financials.db"), os.path.join(d, "risk_bench.json")
            self._fin(fin, [(i, y, "6201", 0, 100, 0, i, 50, 100, 1, 0) for i in range(40) for y in (2024, 2025)])
            risk.write_bench(fin, out)
            with open(out) as f:
                data = json.load(f)
        self.assertEqual(data["newest"], 2025)
        self.assertEqual(set(data["years"]), {"2025", "2024"})


class Text(unittest.TestCase):
    def test_lei(self):
        self.assertEqual(risk.lei(533768), "533,8 mii lei")
        self.assertEqual(risk.lei(23702413), "23,7 mil. lei")
        self.assertEqual(risk.lei(-1987480), "-2,0 mil. lei")
        self.assertEqual(risk.lei(10502278253), "10,5 mld. lei")
        self.assertEqual(risk.lei(150), "150 lei")



class Route(unittest.TestCase):
    """company_risk() in server.py: the three lookups and the flags they obey."""
    FIRM = {"name": "DEMOSOFT SRL", "form": "SRL", "reg_date": "04/08/2016", "status": "În funcțiune"}

    def run_risk(self, on=lambda name: True, lookup=None):
        import server
        lookup = lookup or mock.Mock(return_value=COURTS_NONE)
        with mock.patch.object(server, "company_years", return_value=([DEMOSOFT_2025], set())), \
                mock.patch.object(server, "refresh_fiscal") as refresh, \
                mock.patch.object(server, "fiscal_status", return_value=FISCAL_OK), \
                mock.patch.object(server.courts, "lookup", lookup), \
                mock.patch.object(server.flags, "is_on", side_effect=on), \
                mock.patch.object(risk, "bench", return_value=BENCH):
            return server.company_risk(12345678, self.FIRM), refresh, lookup

    def test_demosoft_through_the_server(self):
        r, refresh, lookup = self.run_risk()
        self.assertEqual(r["riskLevel"], "clean")
        refresh.assert_called_once_with(12345678)
        self.assertEqual(lookup.call_args.kwargs["limit"], 100000)   # every case, not the card's 30

    def test_switched_off_sources_are_not_asked(self):
        r, refresh, lookup = self.run_risk(on=lambda name: name not in ("anaf-status", "court-cases"))
        refresh.assert_not_called()
        lookup.assert_not_called()
        got = {c["id"] for c in r["checks"]}
        self.assertNotIn("fiscal", got)
        self.assertFalse({"court-insolvency", "court-against"} & got)

    def test_a_portal_error_is_unknown(self):
        r, _, _ = self.run_risk(lookup=mock.Mock(side_effect=OSError("portal down")))
        self.assertIn("court-insolvency", ids(r, "unknown"))
        self.assertEqual(r["riskLevel"], "partial")

if __name__ == "__main__":
    unittest.main()
