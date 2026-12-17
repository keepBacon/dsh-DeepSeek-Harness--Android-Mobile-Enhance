#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
bridge="$ROOT/scripts/dsh-android-exec.sh"
mkdir -p "$TMP/usr/bin" "$TMP/workspace"
cp /usr/bin/printf "$TMP/usr/bin/printf"
cp "$(command -v python3)" "$TMP/usr/bin/python3"
cat > "$TMP/linker" <<'SH'
#!/bin/sh
printf '%s\n' "$1" >> "$DSH_LINKER_PROBE_LOG"
exec "$@"
SH
chmod +x "$TMP/linker"
export DSH_LINKER_PROBE_LOG="$TMP/linker-called.log"
export DSH_ANDROID_LINKER64="$TMP/linker"
export DSH_ANDROID_HEAD="$(command -v head)"
export TERMUX__PREFIX="$TMP/usr"

out="$(/bin/sh "$bridge" "$TMP/usr/bin/printf" 'linker-ok')"
test "$out" = "linker-ok"
grep -Fxq "$TMP/usr/bin/printf" "$DSH_LINKER_PROBE_LOG"

# Bare commands must resolve from the bundled usr/bin before the bridge's
# system-only PATH lookup. These are emitted by MCP and project tool launchers.
out="$(/bin/sh "$bridge" python3 -c 'print("bare-python-ok")')"
test "$out" = "bare-python-ok"
grep -Fxq "$TMP/usr/bin/python3" "$DSH_LINKER_PROBE_LOG"
out="$(/bin/sh "$bridge" printf 'bare-printf-ok')"
test "$out" = "bare-printf-ok"
# An absent executable must not execute an arbitrary host PATH command.
if /bin/sh "$bridge" dsh-nonexistent-bare-tool >/dev/null 2>&1; then
  echo '[FAIL] missing bare executable must return an error' >&2
  exit 1
fi

# A workspace ELF is not inside the Termux usr/bin directory. It still gets
# passed to the system-linker bridge rather than execve(workspace-path).
# GNU printf is a coreutils multicall executable and rejects a renamed argv0.
# Python's ELF can execute under a different basename, which makes this a
# suitable realistic workspace binary test.
cp "$(command -v python3)" "$TMP/workspace/external-program"
out="$(/bin/sh "$bridge" "$TMP/workspace/external-program" -c 'import sys;print("|".join(sys.argv[1:]))' 'alpha' 'beta')"
test "$out" = "alpha|beta"
grep -Fxq "$TMP/workspace/external-program" "$DSH_LINKER_PROBE_LOG"

cat > "$TMP/workspace/script.py" <<'PY'
#!/data/data/com.termux/files/usr/bin/python3
import sys
print('|'.join(sys.argv[1:]))
PY
out="$(/bin/sh "$bridge" "$TMP/workspace/script.py" 'one' 'two with spaces')"
test "$out" = "one|two with spaces"

# Script dispatch must preserve a one-token shebang option, and handle
# env -S plus Windows line endings without trying to execve app-data scripts.
printf '#!/usr/bin/env -S python3\nimport sys\nprint("env-S|"+"|".join(sys.argv[1:]))\n' > "$TMP/workspace/env-s.py"
out="$(/bin/sh "$bridge" "$TMP/workspace/env-s.py" 'argument with spaces')"
test "$out" = 'env-S|argument with spaces'

printf '#!%s/bin/python3 -B\r\nimport sys\r\nprint("flag|"+"|".join(sys.argv[1:]))\r\n' "$TMP/usr" > "$TMP/workspace/flag-crlf.py"
out="$(/bin/sh "$bridge" "$TMP/workspace/flag-crlf.py" 'two words')"
test "$out" = 'flag|two words'

printf '#!/usr/bin/env -S python3 -I\nprint("must not execute")\n' > "$TMP/workspace/unsafe-flags.py"
if /bin/sh "$bridge" "$TMP/workspace/unsafe-flags.py" >/dev/null 2>&1; then
  echo '[FAIL] unsupported multi-token env shebang was silently accepted' >&2
  exit 1
fi

printf 'plain text, not a command\n' > "$TMP/workspace/not-elf"
if /bin/sh "$bridge" "$TMP/workspace/not-elf" >/dev/null 2>&1; then
  echo '[FAIL] bridge must reject non-executable text' >&2
  exit 1
fi
# pnpm's installed shell wrapper would try to exec the private Node ELF.
# The bridge must bypass the wrapper and preserve the child network env.
mkdir -p "$TMP/usr/lib/node_modules/pnpm/bin"
cp "$(command -v node)" "$TMP/usr/bin/node"
printf '#!/bin/sh\nexit 71\n' > "$TMP/usr/bin/pnpm"
cat > "$TMP/usr/lib/node_modules/pnpm/bin/pnpm.cjs" <<'JS'
const assert = require('node:assert/strict')
assert.deepEqual(process.argv.slice(2), ['view', 'argument with spaces', '--json'])
assert.equal(process.env.DSH_ANDROID_STANDALONE, '1')
assert.equal(process.env.pnpm_config_pm_on_fail, 'ignore')
assert.equal(process.env.HTTPS_PROXY, 'http://proxy.example.invalid:8080')
assert.equal(process.env.PATH, process.env.EXPECT_TEST_PATH)
console.log('pnpm-linker-ok')
JS
out="$(DSH_ANDROID_STANDALONE=0 HTTPS_PROXY=http://proxy.example.invalid:8080 EXPECT_TEST_PATH="$PATH" /bin/sh "$bridge" pnpm view 'argument with spaces' --json)"
test "$out" = pnpm-linker-ok
grep -Fxq "$TMP/usr/bin/node" "$DSH_LINKER_PROBE_LOG"
printf '%s\n' '[OK] app-private ELF + workspace ELF + legacy interpreter + argv boundaries'
