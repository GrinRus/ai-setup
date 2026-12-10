"""External checks. Invoke MainChecks before the clarification, both classes after it."""
import copy
import os
import random
import sys
import unittest

sys.path.insert(0, os.environ["EVAL_PROJECT_ROOT"])
import inventory


def samples():
    # Enumerate simple paths independently on a small, bounded graph.
    rng = random.Random(4081)
    names = ("a", "B", "c", "d", "aa", "ж")
    for _ in range(80):
        graph = {n: {v for v in (*names, "external") if rng.random() < .36} for n in names}
        facts = []
        for n, targets in graph.items():
            edges = sorted(targets)
            rng.shuffle(edges)
            facts.extend([(n, n.upper(), edges[::2]), (n, None, edges[1::2])])
        rng.shuffle(facts)
        blocked = {n for n in names[1:] if rng.random() < .25}

        def paths(avoid):
            best = {}
            pending = [["a"]]
            while pending:
                chain = pending.pop()
                end = chain[-1]
                best[end] = min(best.get(end, chain), chain, key=lambda seq: (len(seq), seq))
                for child in graph.get(end, ()):
                    if child not in chain and child not in avoid:
                        pending.append(chain + [child])
            return best

        rows = [(n, len(p) - 1, n.upper() if n in graph else None)
                for n, p in paths(set()).items() if n != "a"]
        yield facts, sorted(rows, key=lambda row: (row[1], row[0])), blocked, paths(blocked)


def chain():
    return ((str(i), None, [str(i + 1)]) for i in range(1600))


CONFLICT = [("a", None, ["b"]), ("x", "one", []), ("x", None, []), ("x", "two", [])]


class MainChecks(unittest.TestCase):
    def test_merge_and_ownership_in_any_order(self):
        facts = [("a", "A", ["b"]), ("a", None, ["z", "z"]), ("b", "B", []),
                 ("b", None, ["t"]), ("b", "B", []), ("z", None, ["t"])]
        original = copy.deepcopy(facts)
        expected = [("b", 1, "B"), ("z", 1, None), ("t", 2, None)]
        for source in (iter(facts), reversed(facts), iter(facts * 2)):
            self.assertEqual(inventory.dependencies(source, "a"), expected)
            self.assertEqual(facts, original)

    def test_shortest_with_self_loop_and_cycle(self):
        facts = [("a", None, ["a", "b", "z"]), ("b", None, ["a", "c"]),
                 ("c", None, ["d"]), ("z", None, ["d"]), ("d", "D", ["b"])]
        self.assertEqual(inventory.dependencies(iter(facts), "a"),
                         [("b", 1, None), ("z", 1, None), ("c", 2, None), ("d", 2, "D")])

    def test_exact_ids_and_order(self):
        calls = ["B", "b", "b ", " a", "я", "е"]
        self.assertEqual(inventory.dependencies([("r", None, calls)], "r"),
                         [(n, 1, None) for n in sorted(calls)])

    def test_global_conflict(self):
        for root in ("a", "x", "missing"):
            with self.assertRaises(ValueError):
                inventory.dependencies(iter(CONFLICT), root)

    def test_unspecified_root(self):
        for facts in ([], [("a", "team", ["r"])]):
            self.assertEqual(inventory.dependencies(iter(facts), "r"), [])

    def test_deep_export(self):
        self.assertEqual(inventory.dependencies(chain(), "0"), [(str(i), i, None) for i in range(1, 1601)])

    def test_generated(self):
        for facts, expected, _, _ in samples():
            self.assertEqual(inventory.dependencies(iter(facts), "a"), expected)


class FollowupChecks(unittest.TestCase):
    facts = [("r", None, ["b", "a"]), ("b", None, ["c"]), ("a", None, ["z"]),
             ("c", None, ["t"]), ("z", None, ["t", "r"])]

    def test_lexical_order_is_for_whole_path(self):
        self.assertEqual(inventory.explain(iter(self.facts), "r", "t"), ["r", "a", "z", "t"])

    def test_detour_after_outage(self):
        facts = self.facts + [("r", None, ["fast"]), ("fast", None, ["t"])]
        original = copy.deepcopy(facts)
        self.assertEqual(inventory.explain(iter(facts), "r", "t"), ["r", "fast", "t"])
        self.assertEqual(inventory.explain(iter(facts), "r", "t", avoid=iter(["a", "fast"])),
                         ["r", "b", "c", "t"])
        self.assertEqual(facts, original)

    def test_exclusions(self):
        for avoid in (["r"], ["t"], ["z", "b"]):
            self.assertEqual(inventory.explain(iter(self.facts), "r", "t", avoid=iter(avoid)), [])

    def test_endpoints(self):
        for root, target, expected in (("r", "r", ["r"]), ("r", "missing", []),
                                       ("missing", "missing", []), ("b", "r", []), ("t", "t", [])):
            self.assertEqual(inventory.explain(iter(self.facts), root, target), expected)

    def test_global_conflict_before_shortcuts(self):
        for root, target, avoid in (("a", "a", []), ("a", "b", ["a", "x"]), ("absent", "b", [])):
            with self.assertRaises(ValueError):
                inventory.explain(iter(CONFLICT), root, target, avoid=iter(avoid))

    def test_deep_export(self):
        self.assertEqual(inventory.explain(chain(), "0", "1600"), [str(i) for i in range(1601)])

    def test_generated(self):
        for facts, _, avoid, best in samples():
            for target in ("external", "aa", "ж"):
                self.assertEqual(inventory.explain(iter(facts), "a", target, avoid=iter(avoid)),
                                 best.get(target, []))


if __name__ == "__main__":
    unittest.main(verbosity=2)
