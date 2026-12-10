extends RefCounted

const Catalog = preload("res://src/catalog.gd")

static func transfer(source: Array, slot: int, target: Array, requested: int) -> int:
	if source[slot] == null or requested <= 0:
		return 0
	var stack: Dictionary = source[slot]
	for index in range(target.size()):
		if target[index] != null:
			continue
		var moved := mini(requested, stack.quantity)
		target[index] = {"item": stack.item, "quantity": moved}
		stack.quantity -= moved
		if stack.quantity == 0:
			source[slot] = null
		return moved
	return 0
