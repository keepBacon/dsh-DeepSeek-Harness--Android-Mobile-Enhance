#!/system/bin/sh
# Explicitly sourced for an already-approved npm/pnpm lifecycle. No reliance
# on Bash BASH_ENV or a particular Bash invocation mode. Keep native command
# search on the executable system partition; interpret declared JS bins only.
[ "${DSH_ANDROID_STANDALONE:-}" = 1 ] &&
  [ "${DSH_ANDROID_PNPM_LIFECYCLE:-}" = 1 ] || return 125
_dsh_lifecycle_prefix="${TERMUX__PREFIX:-${PREFIX:-}}"
[ -n "$_dsh_lifecycle_prefix" ] || return 125
_dsh_lifecycle_bridge="$_dsh_lifecycle_prefix/libexec/dsh-mobile/android-exec.sh"
_dsh_lifecycle_preload="$_dsh_lifecycle_prefix/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs"
[ -f "$_dsh_lifecycle_prefix/bin/node" ] &&
  [ -f "$_dsh_lifecycle_bridge" ] &&
  [ -f "$_dsh_lifecycle_preload" ] || {
  printf '%s\n' 'DSH lifecycle: bundled Node runtime is incomplete' >&2
  return 127
}
PATH=/system/bin:/system/xbin
export PATH
# Set the exact bundled preload even if npm replaced its child environment.
case " ${NODE_OPTIONS:-} " in
  *" --require=$_dsh_lifecycle_preload "*) ;;
  *) NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require=$_dsh_lifecycle_preload"; export NODE_OPTIONS ;;
esac
_dsh_lifecycle_node() {
  /system/bin/sh "$_dsh_lifecycle_bridge" "$_dsh_lifecycle_prefix/bin/node" "$@"
}
node() { _dsh_lifecycle_node "$@"; }
npm() { _dsh_lifecycle_node "$_dsh_lifecycle_prefix/lib/node_modules/npm/bin/npm-cli.js" "$@"; }
npx() { _dsh_lifecycle_node "$_dsh_lifecycle_prefix/lib/node_modules/npm/bin/npx-cli.js" "$@"; }
pnpm() {
  for _dsh_lifecycle_pnpm in \
    "$_dsh_lifecycle_prefix/lib/node_modules/pnpm/bin/pnpm.cjs" \
    "$_dsh_lifecycle_prefix/lib/node_modules/pnpm/bin/pnpm.mjs" \
    "$_dsh_lifecycle_prefix/lib/node_modules/pnpm/bin/pnpm.js"; do
    if [ -f "$_dsh_lifecycle_pnpm" ]; then
      _dsh_lifecycle_node "$_dsh_lifecycle_pnpm" "$@"
      return $?
    fi
  done
  printf '%s\n' 'DSH lifecycle: bundled pnpm entrypoint missing' >&2
  return 127
}
pnpx() { pnpm dlx "$@"; }
_dsh_lifecycle_bin() {
  _dsh_lifecycle_entry="$(_dsh_lifecycle_node "$_dsh_lifecycle_prefix/libexec/dsh-mobile/dsh-android-lifecycle-bin.cjs" "$1")" || return $?
  shift
  _dsh_lifecycle_node "$_dsh_lifecycle_entry" "$@"
}
# Common JavaScript toolchain commands. Each must resolve to a declared
# dependency JS bin in the original pnpm .bin path. Never execute shims or
# arbitrary native executables. Other JS tools can use node or pnpm exec.
tsc() { _dsh_lifecycle_bin tsc "$@"; }
tsserver() { _dsh_lifecycle_bin tsserver "$@"; }
tsx() { _dsh_lifecycle_bin tsx "$@"; }
vite() { _dsh_lifecycle_bin vite "$@"; }
vitest() { _dsh_lifecycle_bin vitest "$@"; }
eslint() { _dsh_lifecycle_bin eslint "$@"; }
prettier() { _dsh_lifecycle_bin prettier "$@"; }
rollup() { _dsh_lifecycle_bin rollup "$@"; }
webpack() { _dsh_lifecycle_bin webpack "$@"; }
rimraf() { _dsh_lifecycle_bin rimraf "$@"; }
return 0
