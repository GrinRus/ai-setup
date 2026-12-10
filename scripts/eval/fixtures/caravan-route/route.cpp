#include "route.hpp"

#include <algorithm>
#include <queue>

namespace caravan {

Path route(const Map& map, Cell start, Cell goal) {
    if (map.empty() || map.front().empty()) return {};
    for (const auto& row : map) {
        if (row.size() != map.front().size() ||
            row.find_first_not_of(".~^#") != std::string::npos) return {};
    }

    const int w = static_cast<int>(map.front().size());
    const int h = static_cast<int>(map.size());
    auto open = [&](Cell p) {
        return p.x >= 0 && p.y >= 0 && p.x < w && p.y < h && map[p.y][p.x] != '#';
    };
    if (!open(start) || !open(goal)) return {};

    const Cell moves[] = {{1, 0}, {0, 1}, {-1, 0}, {0, -1}};
    std::vector<std::vector<Cell>> parent(h, std::vector<Cell>(w, {-1, -1}));
    std::queue<Cell> frontier;
    parent[start.y][start.x] = start;
    frontier.push(start);

    while (!frontier.empty()) {
        Cell p = frontier.front();
        frontier.pop();
        if (p == goal) {
            Path path{goal};
            while (!(p == start)) {
                p = parent[p.y][p.x];
                path.push_back(p);
            }
            std::reverse(path.begin(), path.end());
            return path;
        }
        for (Cell d : moves) {
            Cell next{p.x + d.x, p.y + d.y};
            if (!open(next) || parent[next.y][next.x].x != -1) continue;
            parent[next.y][next.x] = p;
            frontier.push(next);
        }
    }
    return {};
}

} // namespace caravan
