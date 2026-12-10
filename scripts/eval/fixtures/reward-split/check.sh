#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"
classes=$(mktemp -d)
trap 'rm -rf "$classes"' EXIT
java -m jdk.compiler/com.sun.tools.javac.Main -d "$classes" Reward.java RewardTest.java
java -cp "$classes" RewardTest
