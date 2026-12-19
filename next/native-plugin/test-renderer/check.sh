#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
build=$(mktemp -d)
trap 'rm -rf "$build"' EXIT
java -m jdk.compiler/com.sun.tools.javac.Main -source 21 -target 21 -d "$build" \
    "$here/fixture/org/bukkit/Material.java" "$here/../src/icu/jiangjiangze/dafeiyunative/VoxelRenderer.java" "$here/RendererCheck.java"
java -Djava.awt.headless=true -cp "$build" icu.jiangjiangze.dafeiyunative.RendererCheck "$@"
