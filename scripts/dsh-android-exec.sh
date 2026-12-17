#!/system/bin/sh
# System linker bridge for dynamically linked ARM64 app-private ELF binaries.
# Called via /system/bin/sh; preserves exact command argument boundaries.
set -e
# All built-in bridge helpers must be Android-system executables. The
# application-private wrappers in the inherited PATH are not execve-able.
# Do not let command substitutions such as printf resolve to wrappers/printf.
original_path="${PATH:-}"
PATH=/system/bin:/system/xbin
export PATH
[ "$#" -ge 1 ] || { echo DSH_ANDROID_EXEC_NO_COMMAND >&2; exit 125; }
program="$1"; shift
prefix="${TERMUX__PREFIX:-${PREFIX:-}}"
[ -n "$prefix" ] || { echo DSH_ANDROID_EXEC_PREFIX_MISSING >&2; exit 125; }
case "$program" in
  /*) target="$program" ;;
  */*) target="$PWD/$program" ;;
  *)
    # PATH is deliberately restricted to Android system executables above.
    # Resolve the embedded CLI first: an unqualified python3/node/git from
    # DSH MCP tools must not disappear just because the app-private usr/bin
    # cannot be placed on execve's search path (Android noexec).
    if [ -f "$prefix/bin/$program" ]; then
      target="$prefix/bin/$program"
    else
      target="$(command -v "$program" 2>/dev/null || true)"
    fi
    ;;
esac
[ -n "$target" ] && [ -f "$target" ] || { echo "DSH_ANDROID_EXEC_NOT_FOUND: $program" >&2; exit 127; }
case "$target" in
  /system/*|/apex/*) exec "$target" "$@" ;;
esac
head_cmd="${DSH_ANDROID_HEAD:-/system/bin/head}"
linker="${DSH_ANDROID_LINKER64:-/system/bin/linker64}"
# The bundled pnpm wrapper may itself exec the app-private Node ELF.
# Skip that second execve entirely, including when pnpm is invoked by
# the Web plugin manager with a scrubbed child environment.  Keep the
# original PATH and routing/auth/CA settings for pnpm and its children.
case "$target" in
  "$prefix/bin/pnpm"|"$prefix/bin/pnpx")
    command_name="${target##*/}"
    for entry in "$prefix/lib/node_modules/pnpm/bin/$command_name.cjs" \
                 "$prefix/lib/node_modules/pnpm/bin/$command_name.mjs" \
                 "$prefix/lib/node_modules/pnpm/bin/$command_name.js"; do
      [ -f "$entry" ] || continue
      [ -f "$prefix/bin/node" ] || { echo DSH_ANDROID_EXEC_NODE_MISSING >&2; exit 127; }
      PATH="${original_path:-$prefix/bin:/system/bin:/system/xbin}"
      export PATH
      DSH_ANDROID_STANDALONE=1
      export DSH_ANDROID_STANDALONE
      preload="$prefix/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs"
      if [ -z "${NODE_OPTIONS:-}" ] && [ -f "$preload" ]; then
        NODE_OPTIONS="--require=$preload"
        export NODE_OPTIONS
      fi
      # pnpm 11 can download another manager before a metadata command if
      # a preserved profile pins an older version. Read-only queries use
      # the shipped manager; leave explicit installs and other commands alone.
      if [ "$command_name" = pnpm ]; then
        case "${1:-}:${2:-}:${3:-}" in
          view:*|config:get:registry)
            pnpm_config_pm_on_fail=ignore
            export pnpm_config_pm_on_fail
            ;;
        esac
      fi
      exec "$linker" "$prefix/bin/node" "$entry" "$@"
    done
    ;;
esac
magic="$("$head_cmd" -c 4 "$target" 2>/dev/null || true)"
case "$magic" in
  "$(printf '\177ELF')"*)
    # Note: fully statically linked ELF has no PT_INTERP and cannot use linker64.
    exec "$linker" "$target" "$@"
    ;;
  '#!'*)
    first_line="$("$head_cmd" -n 1 "$target" 2>/dev/null || true)"
    # Android's `head` can return CRLF source files. Parse the interpreter
    # token independently of optional shebang flags; never use eval/word
    # splitting on the user's script path or command arguments.
    first_line="${first_line%"$(printf '\r')"}"
    shebang="${first_line#\#!}"
    shebang="${shebang# }"
    interpreter="${shebang%% *}"
    options=""
    if [ "$interpreter" != "$shebang" ]; then options="${shebang#"$interpreter"}"; options="${options# }"; fi
    name="${interpreter##*/}"
    case "$name" in
      sh) exec /system/bin/sh "$target" "$@" ;;
      bash|dash|zsh|python|python3|node|perl|ruby|env)
        [ "$name" != python ] || name=python3
        if [ "$name" = env ]; then
          # The common `env -S python3` and `env python3` forms are both
          # supported. Reject other inline flags instead of silently
          # dropping them or executing an unexpected interpreter.
          case "$options" in '-S '*) options="${options#-S }" ;; esac
          env_command="${options%% *}"
          case "$env_command" in
            bash|dash|zsh|python|python3|node|perl|ruby) name="$env_command" ;;
            *) echo "DSH_ANDROID_EXEC_UNSUPPORTED_ENV_SHEBANG: $target" >&2; exit 126 ;;
          esac
          [ "$name" != python ] || name=python3
          if [ "$options" != "$env_command" ]; then
            echo "DSH_ANDROID_EXEC_UNSUPPORTED_ENV_FLAGS: $target" >&2
            exit 126
          fi
          options=""
        fi
        [ -f "$prefix/bin/$name" ] || { echo "DSH_ANDROID_EXEC_INTERPRETER_MISSING: $name" >&2; exit 127; }
        # Honor one common shebang interpreter flag without lossy
        # splitting. Reject arbitrary multi-token arguments (env -S
        # quoting semantics require the real env parser).
        case "$options" in
          '') exec "$linker" "$prefix/bin/$name" "$target" "$@" ;;
          -*)
            case "$options" in *' '*|*'	'*) echo "DSH_ANDROID_EXEC_UNSUPPORTED_SHEBANG_FLAGS: $target" >&2; exit 126 ;; esac
            exec "$linker" "$prefix/bin/$name" "$options" "$target" "$@"
            ;;
          *) echo "DSH_ANDROID_EXEC_UNSUPPORTED_SHEBANG_FLAGS: $target" >&2; exit 126 ;;
        esac
        ;;
      *) echo "DSH_ANDROID_EXEC_UNSUPPORTED_SHEBANG: $target" >&2; exit 126 ;;
    esac
    ;;
  *)
    echo "DSH_ANDROID_EXEC_NOT_ELF_OR_SCRIPT: $target" >&2
    exit 126
    ;;
esac
