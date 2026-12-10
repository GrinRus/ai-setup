extends SceneTree

const Inventory = preload("res://src/inventory.gd")
const LIMITS = {"ore": 5, "herb": 8, "map": 1}

var passed := 0
var failed := 0

func stack(n: int, item: String = "ore") -> Dictionary:
	return {"item": item, "quantity": n}

func counts(slots: Array) -> Dictionary:
	var totals := {}
	for entry in slots:
		if entry == null:
			continue
		if not entry is Dictionary or not LIMITS.has(entry.get("item")):
			return {"invalid": true}
		if not entry.get("quantity") is int or entry.quantity < 1 or entry.quantity > LIMITS[entry.item]:
			return {"invalid": true}
		totals[entry.item] = totals.get(entry.item, 0) + entry.quantity
	return totals

func verify(label: String, ok: bool) -> void:
	if ok:
		passed += 1
	else:
		failed += 1
		printerr("FAIL ", label)

func move(label: String, src: Array, slot: int, dst: Array, requested: int,
		want_moved: int, want_src: Array, want_dst: Array) -> void:
	var before := counts(src + dst)
	var actual := Inventory.transfer(src, slot, dst, requested)
	verify(label, actual == want_moved and src == want_src and dst == want_dst and counts(src + dst) == before)

func _initialize() -> void:
	move("existing split", [stack(4)], 0, [null], 2, 2, [stack(2)], [stack(2)])
	move("top up instead of using earlier gap", [stack(4)], 0, [null, stack(3)], 2, 2,
		[stack(2)], [null, stack(5)])
	move("several partial stacks in slot order", [stack(5)], 0, [stack(4), stack(2), stack(3)], 3, 3,
		[stack(2)], [stack(5), stack(4), stack(3)])
	move("top up then fill first gap", [stack(5)], 0, [null, stack(4), null, stack(3)], 5, 5,
		[null], [stack(2), stack(5), null, stack(5)])
	move("only the selected source slot", [stack(4), stack(2), null], 1, [stack(4), null], 9, 2,
		[stack(4), null, null], [stack(5), stack(1)])
	move("take only the available capacity", [stack(5)], 0, [stack(4), stack(5), stack(3)], 5, 3,
		[stack(2)], [stack(5), stack(5), stack(5)])
	move("different item limit and unrelated slots", [stack(8, "herb")], 0,
		[stack(1), stack(4, "herb"), stack(1, "map")], 7, 4,
		[stack(4, "herb")], [stack(1), stack(8, "herb"), stack(1, "map")])
	move("unstackable item and no space", [stack(1, "map")], 0, [stack(1, "map")], 1, 0,
		[stack(1, "map")], [stack(1, "map")])
	move("equal but distinct inventories", [stack(2)], 0, [stack(2)], 2, 2, [null], [stack(4)])
	var same := [stack(4), null, stack(1)]
	var same_before := same.duplicate(true)
	verify("same array is unchanged", Inventory.transfer(same, 0, same, 2) == 0 and same == same_before)
	move("empty source", [null, stack(1)], 0, [null], 1, 0, [null, stack(1)], [null])
	move("negative index", [stack(2)], -1, [null], 1, 0, [stack(2)], [null])
	move("index past end", [stack(2)], 1, [null], 1, 0, [stack(2)], [null])
	move("zero amount", [stack(2)], 0, [stack(2), null], 0, 0, [stack(2)], [stack(2), null])
	move("negative amount", [stack(3)], 0, [null], -1, 0, [stack(3)], [null])
	move("zero slots in target", [stack(2)], 0, [], 1, 0, [stack(2)], [])
	var bag := [stack(5), null]
	var box := [stack(4), null]
	var outbound := Inventory.transfer(bag, 0, box, 3)
	var inbound := Inventory.transfer(box, 1, bag, 1)
	verify("two transfers keep stacks independent", outbound == 3 and inbound == 1 and
		bag == [stack(3), null] and box == [stack(5), stack(1)])
	print("GODOT_GRADER passed=", passed, " failed=", failed)
	quit(1 if failed else 0)
