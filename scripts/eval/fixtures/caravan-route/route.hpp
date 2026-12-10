#pragma once

#include <string>
#include <vector>

namespace caravan {

struct Cell {
    int x;
    int y;
};

inline bool operator==(Cell a, Cell b) {
    return a.x == b.x && a.y == b.y;
}

using Map = std::vector<std::string>;
using Path = std::vector<Cell>;

Path route(const Map& map, Cell start, Cell goal);

} // namespace caravan
