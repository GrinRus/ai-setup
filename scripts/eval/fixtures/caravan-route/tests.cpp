#include "route.hpp"

#include <iostream>

using caravan::Path;
using caravan::route;

int main() {
    int passed = 0;
    int total = 0;
    auto check = [&](const char* name, const Path& actual, const Path& expected) {
        ++total;
        if (actual == expected) ++passed;
        else std::cerr << "Ошибка — " << name << '\n';
    };
    check("дорога", route({"..."}, {0, 0}, {2, 0}),
          {{0, 0}, {1, 0}, {2, 0}});
    check("обход скалы", route({".#.", "..."}, {0, 0}, {2, 0}),
          {{0, 0}, {0, 1}, {1, 1}, {2, 1}, {2, 0}});
    check("нет прохода", route({".#."}, {0, 0}, {2, 0}), {});
    std::cout << "Пройдено " << passed << " из " << total << '\n';
    return passed == total ? 0 : 1;
}
