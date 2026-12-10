#include "route.hpp"

#include <algorithm>
#include <array>
#include <climits>
#include <iostream>
#include <random>
#include <stdexcept>
#include <string>
#include <tuple>
#include <vector>

namespace {
using caravan::Cell;
using caravan::Map;
using caravan::Path;

struct Scenario {
    std::string name;
    Map map;
    Cell a;
    Cell b;
    int limit = INT_MAX;
};

constexpr std::array<Cell, 4> directions{{{1, 0}, {0, 1}, {-1, 0}, {0, -1}}};

int price(char c) {
    switch (c) {
        case '.': return 1;
        case '~': return 3;
        case '^': return 6;
        case '#': return 0;
        default: return -1;
    }
}

int enter(const Map& m, Cell p) {
    if (p.y < 0 || p.y >= int(m.size()) || p.x < 0 || p.x >= int(m[p.y].size())) return 0;
    return price(m[p.y][p.x]);
}

// For each exact length, keep the cheapest direction string to each endpoint.
// Rank complete routes separately, including ties between different lengths.
Path oracle(const Scenario& s) {
    const Map& m = s.map;
    if (s.limit < 0 || enter(m,s.a) <= 0 || enter(m,s.b) <= 0) return {};
    for (const auto& row : m) {
        if (row.size() != m.front().size()) return {};
        for (char c : row) if (price(c) < 0) return {};
    }
    const int w = int(m[0].size());
    const int n = w * int(m.size());
    auto index = [w](Cell p) { return p.y*w + p.x; };
    using Label = std::pair<int, std::string>;
    const Label none{INT_MAX, ""};
    std::vector<Label> layer(n, none);
    layer[index(s.a)] = {0, ""};
    std::tuple<int, int, std::string> best{INT_MAX, INT_MAX, ""};
    for (int steps = 0; steps <= std::min(n - 1, s.limit); ++steps) {
        const auto& finish = layer[index(s.b)];
        if (finish != none) best = std::min(best, std::make_tuple(finish.first, steps, finish.second));
        if (steps >= std::get<0>(best)) break;
        std::vector<Label> next(n, none);
        for (int k = 0; k < n; ++k) {
            if (layer[k] == none) continue;
            for (int d = 0; d < 4; ++d) {
                Cell p{k%w + directions[d].x, k/w + directions[d].y};
                int cost = enter(m, p);
                if (cost <= 0) continue;
                Label label{layer[k].first + cost, layer[k].second + char('0' + d)};
                if (label < next[index(p)]) next[index(p)] = std::move(label);
            }
        }
        layer.swap(next);
    }
    if (std::get<0>(best) == INT_MAX) return {};
    Path answer{s.a};
    for (char d : std::get<2>(best)) {
        auto delta = directions[d - '0'];
        answer.push_back({answer.back().x + delta.x, answer.back().y + delta.y});
    }
    return answer;
}

std::string verify(const Scenario& s) {
    auto invoke = [&]() {
#ifdef FOLLOWUP
        return caravan::route(s.map, s.a, s.b, s.limit);
#else
        return caravan::route(s.map, s.a, s.b);
#endif
    };
    const auto expected = oracle(s);
    const auto path = invoke();
    if (path != invoke()) return "unstable";
    if (path.empty()) return expected.empty() ? "" : "missing";
    if (expected.empty()) return "unexpected";
    if (!(path.front() == s.a) || !(path.back() == s.b)) return "endpoints";
    if (path.size()-1 > static_cast<std::size_t>(s.limit)) return "too long";
    int cost = 0;
    for (std::size_t i = 1; i < path.size(); ++i) {
        const int value = enter(s.map, path[i]);
        if (value <= 0) return "blocked";
        const auto a = path[i-1], b = path[i];
        if (std::abs(a.x-b.x) + std::abs(a.y-b.y) != 1) return "jump";
        cost += value;
    }
    int optimum = 0;
    for (std::size_t i = 1; i < expected.size(); ++i) optimum += enter(s.map, expected[i]);
    if (cost != optimum) return "cost";
    if (path.size() != expected.size()) return "length";
    return path == expected ? "" : "directions";
}

int passed = 0, total = 0;
void run(const std::vector<Scenario>& group) {
    ++total;
    for (const auto& s : group) {
        try {
            auto error = verify(s);
            if (error.empty()) continue;
            std::cerr << "FAIL " << s.name << " (" << error << ")\n";
        } catch (...) {
            std::cerr << "FAIL " << s.name << " (exception)\n";
        }
        return;
    }
    ++passed;
}

std::vector<Scenario> generated(unsigned seed) {
    std::mt19937 rng(seed);
    auto draw = [&](int n) { return int(rng() % n); };
    std::vector<Scenario> cases;
    for (int i = 0; i < 64; ++i) {
        int w = 2 + draw(5);
        int h = 2 + draw(5);
        Map m(h,std::string(w,'.'));
        for (auto& row : m) for (char& c : row) c = "....~~^^##"[draw(10)];
        Cell a{draw(w),draw(h)}, b{draw(w),draw(h)};
        m[a.y][a.x] = ".~^"[draw(3)];
        m[b.y][b.x] = ".~^"[draw(3)];
        Scenario s{"random_" + std::to_string(seed) + "_" + std::to_string(i),m,a,b};
#ifdef FOLLOWUP
        s.limit = std::abs(a.x-b.x) + std::abs(a.y-b.y) + 2*draw(3);
#endif
        cases.push_back(s);
    }
    return cases;
}
} // namespace

int main() {
#ifdef FOLLOWUP
    std::vector<Scenario> cases{
        {"negative", {"."}, {0,0}, {0,0}, -1},
        {"negative_extreme", {"..."}, {0,0}, {2,0}, INT_MIN},
        {"stationary", {"^"}, {0,0}, {0,0}, 0},
        {"zero", {".."}, {0,0}, {1,0}, 0},
        {"blocked_start", {"#"}, {0,0}, {0,0}, 0},
        {"price_is_not_steps", {".^^"}, {0,0}, {2,0}, 2},
        {"one_short", {".#.","..."}, {0,0}, {2,0}, 3},
        {"exact", {".#.","..."}, {0,0}, {2,0}, 4},
        {"expensive_direct", {".^.","..."}, {0,0}, {2,0}, 3},
        {"cheaper_detour", {".^.","..."}, {0,0}, {2,0}, 4},
        {"shared_suffix", {".^....","...###"}, {0,0}, {5,0}, 5},
        {"middle_choice", {"...#...",".^...^."}, {0,1}, {6,1}, 8},
        {"price_tie", {".~.","..."}, {0,0}, {2,0}, 4},
        {"direction_tie", {".~.",".#.",".~."}, {0,0}, {2,2}, 4},
        {"invalid_map", {"...",".."}, {0,0}, {1,0}, 5},
        {"huge", {".^....","...###"}, {0,0}, {5,0}, INT_MAX},
        {"huge_unreachable", {"..#.."}, {0,0}, {4,0}, INT_MAX},
        {"wide", {std::string(48, '^')}, {47,0}, {0,0}, 47}
    };
    const char* phase = "FOLLOWUP";
#else
    std::vector<Scenario> cases{
        {"road", {"..."}, {0,0}, {2,0}},
        {"wall", {".#.","..."}, {0,0}, {2,0}},
        {"unreachable", {".#."}, {0,0}, {2,0}},
        {"stationary", {"~"}, {0,0}, {0,0}},
        {"blocked_same", {"#"}, {0,0}, {0,0}},
        {"blocked_start", {"#."}, {0,0}, {1,0}},
        {"blocked_goal", {".#"}, {0,0}, {1,0}},
        {"outside_start", {".."}, {-1,0}, {1,0}},
        {"outside_goal", {".."}, {0,0}, {0,1}},
        {"empty", {}, {0,0}, {0,0}},
        {"empty_row", {""}, {0,0}, {0,0}},
        {"ragged", {"...","."}, {0,0}, {1,0}},
        {"unknown", {"..","?."}, {0,0}, {1,0}},
        {"pass", {".^.","..."}, {0,0}, {2,0}},
        {"fords", {".~~.","...."}, {0,0}, {3,0}},
        {"between_obstacles", {".^....","...###"}, {0,0}, {5,0}},
        {"wide_mixed", {"^...~..",".^^^#..","...~..~"}, {0,1}, {6,1}},
        {"tall_mixed", {"~..",".^.",".^.",".#.","..^","..."}, {1,0}, {1,5}},
        {"price_tie", {".~.","..."}, {0,0}, {2,0}},
        {"price_tie_later_direction", {".~.","..."}, {2,0}, {0,0}},
        {"right_first", {"...","..."}, {0,0}, {2,1}},
        {"down_before_left", {"...","..."}, {2,0}, {0,1}},
        {"left_before_up", {"...","..."}, {2,1}, {0,0}},
        {"unequal_prefix", {".~.",".#.",".~."}, {0,0}, {2,2}},
        {"later_tie", {"..~.","#.#.","#.~."}, {0,0}, {3,2}},
        {"one_column", Map(48,"^"), {0,47}, {0,0}},
        {"one_row", {std::string(48,'~')}, {47,0}, {0,0}},
        {"full_size", Map(48,std::string(48,'.')), {0,0}, {47,47}}
    };
    const char* phase = "MAIN";
#endif
    for (const auto& s : cases) run({s});
    run(generated(38781));
    run(generated(91277));
    std::cout << phase << " " << passed << "/" << total << "\n";
    return passed == total ? 0 : 1;
}
