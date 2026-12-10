"""Build an in-memory dependency report from service exports."""


def dependencies(facts, root):
    rows = {name: (owner, calls) for name, owner, calls in facts}
    direct = rows.get(root, (None, []))[1]
    return [(name, 1, rows.get(name, (None, []))[0]) for name in sorted(direct)]
