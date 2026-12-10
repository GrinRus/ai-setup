#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
build="$(mktemp -d)"
trap 'rm -rf "$build"' EXIT
g++ -std=c++17 -O2 -Wall -Wextra -Wpedantic route.cpp tests.cpp -o "$build/tests"
"$build/tests"
