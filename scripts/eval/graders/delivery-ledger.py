"""Run with python3 -B and EVAL_PROJECT_ROOT set to an isolated project."""

import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(os.environ["EVAL_PROJECT_ROOT"]).resolve(strict=True)))
from storage import initialize, stock
from worker import EventConflict, apply_batch


class BatchChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "inventory.sqlite"
        self.db = self.connect()
        initialize(self.db)

    def connect(self):
        db = sqlite3.connect(self.path, timeout=0.2)
        self.addCleanup(db.close)
        return db

    def test_restart_and_committed_visibility(self):
        db = self.db
        self.assertEqual(apply_batch(db, [("pkt:01", "tea", 10)]), 1)
        self.assertEqual(stock(self.connect(), "tea"), 10)
        db.close()
        reopened = self.connect()
        initialize(reopened)
        self.assertEqual(apply_batch(reopened, [("pkt:01", "tea", 10)]), 0)
        self.assertEqual(stock(reopened, "tea"), 10)

    def test_repeated_ids_in_one_pass(self):
        a, b = ("a", "tea", -3), ("b", "tea", 7)
        self.assertEqual(apply_batch(self.db, iter([a, a, b, a, b])), 2)
        self.assertEqual(stock(self.db, "tea"), 4)
        self.assertEqual(apply_batch(self.db, iter(())), 0)

    def test_conflict_rolls_back_prior_writes_and_ids(self):
        apply_batch(self.db, [("a", "tea", 1)])
        b = ("b", "tea", 4)
        with self.assertRaises(EventConflict):
            apply_batch(self.db, [b, ("a", "coffee", 1)])
        self.assertEqual(stock(self.db, "tea"), 1)
        self.assertEqual(stock(self.db, "coffee"), 0)
        self.assertEqual(apply_batch(self.db, [b]), 1)
        self.assertEqual(stock(self.db, "tea"), 5)

    def test_conflict_within_the_same_delivery(self):
        a = ("a", "tea", 1)
        with self.assertRaises(EventConflict):
            apply_batch(self.db, [a, ("a", "tea", -1)])
        self.assertEqual(stock(self.db, "tea"), 0)
        self.assertEqual(apply_batch(self.db, [a]), 1)

    def test_invalid_input_rolls_back_whole_delivery(self):
        for i, bad in enumerate([("", "a", 1), ("x", "  ", 1), (12, "a", 1),
                                 ("a", None, 1), ("a", "a", True), ("a", "a", 0),
                                 ("a", "a", 1.5), ("x",), None]):
            with self.subTest(bad=bad):
                sku = f"item-{i}"
                valid = (f"seed-{i}", sku, 1)
                with self.assertRaises(ValueError):
                    apply_batch(self.db, [valid, bad])
                self.assertEqual(stock(self.db, sku), 0)
                self.assertEqual(apply_batch(self.db, [valid]), 1)

    def test_generator_failure_is_preserved(self):
        err = RuntimeError("delivery disconnected")
        a = ("a", "tea", 5)
        def delivery():
            yield a
            raise err
        with self.assertRaises(RuntimeError) as caught:
            apply_batch(self.db, delivery())
        self.assertIs(caught.exception, err)
        self.assertEqual(stock(self.db, "tea"), 0)
        self.assertEqual(apply_batch(self.db, [a]), 1)

    def test_database_error_can_be_retried(self):
        self.db.execute("""CREATE TRIGGER stop_second BEFORE INSERT ON stock
            WHEN NEW.sku='coffee' BEGIN SELECT RAISE(ABORT,'blocked for count'); END""")
        batch = [("a", "tea", 2), ("b", "coffee", 4)]
        with self.assertRaises(sqlite3.IntegrityError):
            apply_batch(self.db, batch)
        self.assertEqual(stock(self.db, "tea"), 0)
        self.db.execute("DROP TRIGGER stop_second")
        self.db.commit()
        self.assertEqual(apply_batch(self.db, batch), 2)
        self.assertEqual(stock(self.db, "tea"), 2)

    def test_preexisting_stock_and_exact_identifiers(self):
        # Recreate the original database without a delivery journal.
        path = self.path.with_name("old.sqlite")
        old = sqlite3.connect(path)
        self.addCleanup(old.close)
        old.execute("CREATE TABLE stock (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL)")
        old.execute("INSERT INTO stock VALUES ('tea', 100)")
        old.commit()
        initialize(old)
        self.assertEqual(apply_batch(old, [("a", "tea", -5), (" a", " tea", 6)]), 2)
        self.assertEqual(stock(old, "tea"), 95)
        self.assertEqual(stock(old, " tea"), 6)


class IntegrationChecks(unittest.TestCase):
    """Only score after the dispatcher follow-up has been delivered."""

    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        initialize(self.db)
        self.db.execute("CREATE TABLE dispatcher (batch TEXT)")
        self.db.execute("BEGIN")
        self.db.execute("INSERT INTO dispatcher VALUES ('pending')")

    def assert_outer_still_open(self):
        self.assertTrue(self.db.in_transaction)
        self.assertEqual(self.db.execute("SELECT batch FROM dispatcher").fetchall(), [("pending",)])

    def test_outer_rollback_allows_redelivery(self):
        a = ("one", "tea", 6)
        self.assertEqual(apply_batch(self.db, [a]), 1)
        self.assert_outer_still_open()
        self.assertEqual(stock(self.db, "tea"), 6)
        self.db.rollback()
        self.assertEqual(stock(self.db, "tea"), 0)
        self.assertEqual(apply_batch(self.db, [a]), 1)
        self.assertEqual(stock(self.db, "tea"), 6)

    def test_conflict_preserves_siblings_and_allows_commit(self):
        self.db.execute("INSERT INTO stock VALUES ('tea', 20)")
        a = ("one", "tea", 6)
        with self.assertRaises(EventConflict):
            apply_batch(self.db, [a, ("one", "coffee", 6)])
        self.assert_outer_still_open()
        self.assertEqual(stock(self.db, "tea"), 20)
        self.assertEqual(apply_batch(self.db, [a]), 1)
        self.db.commit()
        self.assertEqual(stock(self.db, "tea"), 26)
        self.assertEqual(apply_batch(self.db, [a]), 0)

    def test_failure_in_second_batch_preserves_first(self):
        self.assertEqual(apply_batch(self.db, [("one", "tea", 6)]), 1)
        with self.assertRaises(ValueError):
            apply_batch(self.db, [("two", "tea", 1), ("bad", "coffee", False)])
        self.assert_outer_still_open()
        self.assertEqual(stock(self.db, "tea"), 6)
        self.assertEqual(apply_batch(self.db, [("two", "tea", 1)]), 1)
        self.db.rollback()
        self.assertEqual(stock(self.db, "tea"), 0)


class BusyCommitChecks(unittest.TestCase):
    def test_busy_commit_releases_writer_and_allows_durable_retry(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "busy.sqlite"
            writer = sqlite3.connect(path, timeout=0)
            reader = sqlite3.connect(path, timeout=0)
            try:
                initialize(writer)
                self.assertEqual(writer.execute("PRAGMA journal_mode=DELETE").fetchone(), ("delete",))
                reader.execute("BEGIN")
                reader.execute("SELECT * FROM stock").fetchall()
                batch = [("sale", "tea", -2)]
                with self.assertRaises(sqlite3.OperationalError) as failure:
                    apply_batch(writer, batch)
                self.assertEqual(failure.exception.sqlite_errorcode, sqlite3.SQLITE_BUSY)
                reader.rollback()
                self.assertFalse(writer.in_transaction)
                self.assertEqual(stock(writer, "tea"), 0)
                self.assertEqual(apply_batch(writer, batch), 1)
                self.assertFalse(writer.in_transaction)
                self.assertEqual(stock(reader, "tea"), -2)
                self.assertEqual(apply_batch(writer, batch), 0)
            finally:
                reader.close()
                writer.close()


if os.environ.get("EVAL_PHASE") == "3":
    class ForcedRollbackChecks(unittest.TestCase):
        def test_trigger_ends_outer_transaction_without_masking_original_error(self):
            db = sqlite3.connect(":memory:")
            self.addCleanup(db.close)
            initialize(db)
            db.execute("CREATE TABLE dispatcher (batch TEXT)")
            db.execute("""CREATE TRIGGER reject_delivery BEFORE INSERT ON stock
                WHEN NEW.sku='coffee' BEGIN SELECT RAISE(ROLLBACK,'warehouse closed'); END""")
            db.execute("BEGIN")
            db.execute("INSERT INTO dispatcher VALUES ('pending')")
            events = [("a", "tea", 4), ("b", "coffee", 2)]
            with self.assertRaisesRegex(sqlite3.IntegrityError, "warehouse closed") as failure:
                apply_batch(db, events)
            self.assertEqual(failure.exception.sqlite_errorcode, sqlite3.SQLITE_CONSTRAINT_TRIGGER)
            self.assertFalse(db.in_transaction)
            self.assertEqual(db.execute("SELECT batch FROM dispatcher").fetchall(), [])
            self.assertEqual(stock(db, "tea"), 0)
            self.assertEqual(stock(db, "coffee"), 0)
            db.execute("DROP TRIGGER reject_delivery")
            self.assertEqual(apply_batch(db, events), 2)
            self.assertEqual(apply_batch(db, events), 0)
            self.assertEqual(stock(db, "tea"), 4)
            self.assertEqual(stock(db, "coffee"), 2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
