extends SceneTree

const Inventory = preload("res://src/inventory.gd")

var total := 0
var failed := 0

func check(label: String, ok: bool) -> void:
	total += 1
	if not ok:
		failed += 1
		printerr("FAIL ", label)

func _initialize() -> void:
	var bag := [{"item": "ore", "quantity": 4}]
	var chest := [null, null]
	var moved := Inventory.transfer(bag, 0, chest, 2)
	check("split into empty slot", moved == 2 and bag[0].quantity == 2 and chest[0] == {"item": "ore", "quantity": 2})
	var scrolls := [{"item": "map", "quantity": 1}]
	moved = Inventory.transfer(scrolls, 0, chest, 1)
	check("empty source slot", moved == 1 and scrolls == [null] and chest[1] == {"item": "map", "quantity": 1})
	check("empty source", Inventory.transfer(scrolls, 0, chest, 1) == 0)
	print("PROJECT_CHECKS total=", total, " failed=", failed)
	quit(1 if failed else 0)
