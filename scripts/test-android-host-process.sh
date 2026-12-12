#!/usr/bin/env bash
set -euo pipefail
DSH_HOST_TEST_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DSH_HOST_TEST_TMP="$(mktemp -d)"
trap 'rm -rf "$DSH_HOST_TEST_TMP"' EXIT
DSH_HOST_TEST_NODE="$(command -v node)"

# Some CI images expose the compiler module without installing a javac launcher.
java -m jdk.compiler/com.sun.tools.javac.Main -source 8 -target 8 -Xlint:-options -d "$DSH_HOST_TEST_TMP/classes" \
  "$DSH_HOST_TEST_ROOT/app/src/main/java/com/dshmobile/shell/ManagedHostProcess.java" \
  "$DSH_HOST_TEST_ROOT/scripts/HostProcessRegressionTest.java"
timeout 45s java -cp "$DSH_HOST_TEST_TMP/classes" com.dshmobile.shell.HostProcessRegressionTest \
  "$DSH_HOST_TEST_TMP" "$DSH_HOST_TEST_NODE" \
  "$DSH_HOST_TEST_ROOT/app/src/main/assets/dsh-host-identity.cjs"
