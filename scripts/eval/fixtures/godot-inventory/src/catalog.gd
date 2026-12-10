extends RefCounted

const LIMITS = {"ore": 5, "herb": 8, "map": 1}

static func limit(item: String) -> int:
	return LIMITS[item]
