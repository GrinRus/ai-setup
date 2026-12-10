import unittest

from inventory import dependencies


class DependencyTests(unittest.TestCase):
    def test_direct_dependencies(self):
        facts = [("cart", "shop", ["stock", "price"]), ("stock", "warehouse", [])]
        self.assertEqual(
            dependencies(facts, "cart"),
            [("price", 1, None), ("stock", 1, "warehouse")],
        )

    def test_unknown_service(self):
        self.assertEqual(dependencies([("search", "team", [])], "cart"), [])


if __name__ == "__main__":
    unittest.main()
