def initialize(db):
    db.execute("CREATE TABLE IF NOT EXISTS stock (sku TEXT PRIMARY KEY, qty INTEGER NOT NULL)")
    db.commit()


def stock(db, sku):
    row = db.execute("SELECT qty FROM stock WHERE sku = ?", (sku,)).fetchone()
    return row[0] if row else 0
