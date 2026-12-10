import unittest

from backfill_replaced_by import chain_end, check_pair, find_cycle, parse_mapping, summarize

P = "https://w3id.org/okn/i/mint/"


def row(owner="alice", software="s1", replaced_by=None):
    return {"owner": owner, "software": software, "replaced_by": replaced_by}


class BackfillChecks(unittest.TestCase):
    def test_short_ids_are_expanded_and_bad_entries_refused(self):
        self.assertEqual(parse_mapping([{"from": "a", "to": "b"}]), [(P + "a", P + "b")])
        for bad in ([], [{"from": "a"}], [{"from": "a", "to": "a"}],
                    [{"from": "a", "to": "b"}, {"from": "a", "to": "c"}], "x"):
            with self.assertRaises(ValueError):
                parse_mapping(bad)

    def test_cycle_across_the_mapping(self):
        self.assertIsNone(find_cycle([("a", "b"), ("b", "c")]))
        self.assertIsNotNone(find_cycle([("a", "b"), ("b", "c"), ("c", "a")]))

    def test_chain_end_follows_the_mapping(self):
        self.assertEqual(chain_end("a", {"a": "b", "b": "c"}), ("c", 2))
        self.assertEqual(chain_end("c", {"a": "b"}), ("c", 0))

    def test_pair_decisions(self):
        self.assertEqual(check_pair(row(), row(), "n"), ("set", None))
        self.assertEqual(check_pair(row(replaced_by="n"), row(), "n"), ("skip", "already set"))
        self.assertEqual(check_pair(row(replaced_by="x"), row(), "n")[0], "refuse")
        self.assertEqual(check_pair(row(), row(owner="bob"), "n")[0], "refuse")
        self.assertEqual(check_pair(row(), row(software="s2"), "n")[0], "refuse")
        self.assertEqual(check_pair(row(software=None), row(software=None), "n")[0], "refuse")
        # The API does not expose the owner: the trigger and the PUT permission hold it.
        self.assertEqual(check_pair(row(owner=None), row(owner=None), "n"), ("set", None))

    def test_summary_reads_the_api_shape(self):
        config = {"id": "a", "softwareVersion": [{"id": "v1"}], "replacedBy": [P + "b"]}
        self.assertEqual(
            summarize(config, lambda version: "s1"),
            {"id": "a", "owner": None, "software": "s1", "replaced_by": P + "b"},
        )
        self.assertIsNone(summarize({"id": "a"}, lambda version: "s1")["software"])


if __name__ == "__main__":
    unittest.main()
