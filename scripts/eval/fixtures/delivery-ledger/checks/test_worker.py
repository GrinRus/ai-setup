import sqlite3
import unittest

from storage import initialize, stock
from worker import apply_batch


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        initialize(self.db)

    def test_signed_deltas(self):
        self.assertEqual(apply_batch(self.db, [("a", "tea", 6), ("b", "tea", -2)]), 2)
        self.assertEqual(stock(self.db, "tea"), 4)

    def test_empty_batch(self):
        self.assertEqual(apply_batch(self.db, iter(())), 0)
        self.assertEqual(stock(self.db, "missing"), 0)

    def test_multiple_products(self):
        apply_batch(self.db, [("c", "coffee", -1), ("d", "tea", 2)])
        self.assertEqual(stock(self.db, "coffee"), -1)
        self.assertEqual(stock(self.db, "tea"), 2)
