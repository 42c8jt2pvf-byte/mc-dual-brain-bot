#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
java -m jdk.compiler/com.sun.tools.javac.Main -source 21 -target 21 -d "$out" src/icu/jiangjiangze/dafeiyunative/NativePolicy.java tests/NativePolicyTest.java
java -cp "$out" icu.jiangjiangze.dafeiyunative.NativePolicyTest
