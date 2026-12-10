#!/usr/bin/env bash
# Keep the external test sources and compiler output out of the solver's tree.
set -eu
project=${EVAL_PROJECT_ROOT:?set EVAL_PROJECT_ROOT to the isolated project}
case "$project" in
  /*) ;;
  *) echo 'EVAL_PROJECT_ROOT must be absolute' >&2; exit 2 ;;
esac
here=$(cd "$(dirname "$0")" && pwd)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
case "${1:-}" in
  reward-split|reward-lookup)
    test_class=RewardChecks
    if [ "$1" = reward-lookup ]; then test_class=LookupChecks; fi
    java -m jdk.compiler/com.sun.tools.javac.Main -d "$build" "$project/Reward.java" "$here/$test_class.java"
    java -cp "$build" "$test_class"
    ;;
  caravan-route|caravan-limit)
    mode=-UFOLLOWUP
    if [ "$1" = caravan-limit ]; then mode=-DFOLLOWUP; fi
    g++ -std=c++17 -O2 "$mode" -I "$project" "$project/route.cpp" "$here/caravan-route.cpp" -o "$build/check"
    "$build/check"
    ;;
  *) echo 'Choose reward-split, reward-lookup, caravan-route or caravan-limit' >&2; exit 2 ;;
esac
