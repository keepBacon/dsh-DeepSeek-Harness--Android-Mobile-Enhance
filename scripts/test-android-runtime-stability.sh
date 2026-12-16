#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$root"
sources=()
for name in HostLog HostRestartPolicy WebRecoveryPolicy; do
  sources+=("app/src/main/java/com/dshmobile/shell/$name.java" "scripts/${name}RegressionTest.java")
done
java -m jdk.compiler/com.sun.tools.javac.Main -encoding UTF-8 -d "$work/classes" "${sources[@]}"
for name in HostLog HostRestartPolicy WebRecoveryPolicy; do
  timeout 30s java -Xmx16m -cp "$work/classes" "com.dshmobile.shell.${name}RegressionTest" "$work"
done
node scripts/test-android-engine-probe.mjs
node scripts/test-android-runtime-stability.mjs
