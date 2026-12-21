#!/usr/bin/env python3
"""Checks for the person search order (task 1385): a person whose name is
exactly the searched words comes before longer names that only contain or
start with them, and the 2000-row cap never drops such a person. Needs no
onrc.db: python3 -m unittest test_people_search"""
import sqlite3
import unittest
from unittest import mock

import server
import suppress


def make_db(people):
    """people: (person, birth_date) rows, each given a firm of its own."""
    con = sqlite3.connect(":memory:")
    con.row_factory = sqlite3.Row
    con.executescript("""
        CREATE TABLE firms (reg TEXT, name TEXT, cui INTEGER);
        CREATE TABLE stare (reg TEXT, label TEXT);
        CREATE TABLE reps (reg TEXT, person TEXT, role TEXT, birth_date TEXT,
            birth_locality TEXT, birth_county TEXT);
        CREATE VIRTUAL TABLE fts_reps USING fts5(person, content='reps', content_rowid='rowid');
    """)
    for i, (person, birth_date) in enumerate(people, start=1):
        reg = f"J12/{i}/2020"
        con.execute("INSERT INTO firms VALUES (?, ?, ?)", (reg, f"FIRMA {i} SRL", 1000 + i))
        con.execute("INSERT INTO reps VALUES (?, ?, 'administrator', ?, 'Dej', 'Cluj')",
                    (reg, person, birth_date))
    con.execute("INSERT INTO fts_reps(fts_reps) VALUES ('rebuild')")
    return con


class PeopleSearchOrder(unittest.TestCase):
    def setUp(self):
        self.patches = [mock.patch.object(suppress, "hidden_firms", lambda: set()),
                        mock.patch.object(suppress, "hidden_people", lambda: set())]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def names(self, people, q, limit):
        return [p["name"] for p in server.search_people(make_db(people), q, limit)]

    def test_exact_name_comes_before_longer_names_stored_earlier(self):
        people = [(f"MUNTEAN PETRU-IOAN", f"0{d}/01/1970") for d in range(1, 10)]
        people += [("MUNTEANU PETRUTA", "01/02/1980"), ("MUNTEAN PETRU", "05/05/1975")]
        self.assertEqual(self.names(people, "Muntean Petru", 1), ["MUNTEAN PETRU"])

    def test_word_order_does_not_matter_for_an_exact_name(self):
        people = [("MUNTEAN PETRU-IOAN", "01/01/1970"), ("PETRU MUNTEAN", "05/05/1975"),
                  ("MUNTEAN PETRU", "06/06/1976")]
        self.assertEqual(sorted(self.names(people, "muntean petru", 2)),
                         ["MUNTEAN PETRU", "PETRU MUNTEAN"])

    def test_whole_words_come_before_longer_words(self):
        people = [("MUNTEANU PETRUTA", "01/02/1980"), ("MUNTEANU PETRU IOAN", "02/02/1980"),
                  ("MUNTEAN PETRU VASILE", "03/03/1981"), ("MUNTEAN PETRU", "05/05/1975")]
        self.assertEqual(self.names(people, "Muntean Petru", 10),
                         ["MUNTEAN PETRU", "MUNTEAN PETRU VASILE", "MUNTEANU PETRUTA",
                          "MUNTEANU PETRU IOAN"])

    def test_diacritics_do_not_demote_an_exact_name(self):
        people = [("SERBANESCU STEFANIA", "01/02/1980"), ("ŞERBAN ŞTEFAN", "05/05/1975")]
        self.assertEqual(self.names(people, "serban stefan", 1), ["ŞERBAN ŞTEFAN"])

    def test_the_row_cap_keeps_the_exact_name(self):
        people = [("POP IOANA", f"{d % 28 + 1:02d}/{d % 12 + 1:02d}/{1950 + d // 336}")
                  for d in range(2100)]
        people.append(("POP IOAN", "05/05/1975"))
        self.assertEqual(self.names(people, "Pop Ioan", 1), ["POP IOAN"])

    def test_a_person_with_two_firms_is_still_one_result(self):
        people = [("MUNTEAN PETRU", "05/05/1975"), ("MUNTEAN PETRU", "05/05/1975")]
        found = server.search_people(make_db(people), "Muntean Petru", 10)
        self.assertEqual([len(p["companies"]) for p in found], [2])


class PortfolioOfACommonName(unittest.TestCase):
    """The portfolio picks one person out of the namesakes by key or by
    firm, so it must look past the first 30 of them."""

    def setUp(self):
        people = [("POP IOAN", f"{d % 28 + 1:02d}/{d % 12 + 1:02d}/{1950 + d}") for d in range(40)]
        self.con = make_db(people)
        self.last_key = server.person_identity("POP IOAN", people[-1][1], "Dej", "Cluj")[0]
        self.patches = [mock.patch.object(suppress, "hidden_firms", lambda: set()),
                        mock.patch.object(suppress, "hidden_people", lambda: set()),
                        mock.patch.object(server, "db", lambda: self.con),
                        mock.patch.object(server, "fin_db", lambda: None),
                        mock.patch.object(server, "local_bilant", lambda cui, year: None),
                        mock.patch.object(server, "fetch_bilant", mock.Mock(side_effect=OSError)),
                        mock.patch.object(server, "get_company", lambda con, cui: None)]
        for p in self.patches:
            p.start()
            self.addCleanup(p.stop)

    def test_person_key_finds_the_fortieth_namesake(self):
        found = server.person_portfolio("Pop Ioan", None, self.last_key)
        self.assertEqual([g["personKey"] for g in found], [self.last_key])

    def test_anchor_firm_finds_the_fortieth_namesake(self):
        found = server.person_portfolio("Pop Ioan", 1040)
        self.assertEqual([g["companies"][0]["cui"] for g in found], [1040])

    def test_no_filter_still_answers_at_most_five_people(self):
        self.assertEqual(len(server.person_portfolio("Pop Ioan", None)), 5)


if __name__ == "__main__":
    unittest.main()
