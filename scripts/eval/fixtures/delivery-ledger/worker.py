class EventConflict(ValueError):
    pass


def apply_batch(db, events):
    count = 0
    for event_id, sku, delta in events:
        db.execute(
            "INSERT INTO stock VALUES (?, ?) "
            "ON CONFLICT(sku) DO UPDATE SET qty = qty + excluded.qty",
            (sku, delta),
        )
        db.commit()
        count += 1
    return count
