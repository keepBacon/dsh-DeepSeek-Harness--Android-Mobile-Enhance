# DSH 0.3.0-rc.4 Android migration candidate

Target: official tag `dsh-v0.3.0-rc.4`, commit `22a53e17f6b4c38096bfa655da76c46f2f9887b3`.

This branch deliberately keeps the existing signed Android production runtime on main unchanged until the migration gates pass. It upgrades the build's immutable source pin, generated DSH package family and expanded upstream vendor inventory, Node engine requirement, runtime metadata and APK verification expectations. It keeps pnpm 11.28.5 and existing exact-version Android native-addon checks.

## Required acceptance before release

1. Resolve and install the complete published npm dependency graph without install scripts, verify all DSH and vendor versions and the Cordis singleton.
2. Run the real upstream plugin/slot, MCP, subagent and Android patch-anchor tests. Do not waive an anchor failure: migrate the patch to the new upstream boundary.
3. Assemble ARM64/Bionic runtime; reject unavailable or mismatched native addons, unsupported Node versions and inconsistent metadata.
4. Verify signed APK package identity, versionCode 46, runtime hash and exact release family. Manual builds do not publish releases by default.
5. On device, preserve user chats, profiles, credentials and disabled plugins; test boot, install from npm and valid Git HTTPS, update/remove plugins, reconnect MCP, model streaming, and context compaction.

Current scope: source/build migration candidate, not a packaged or device-validated upgrade. Node's official engine range is `^24.22.3 || >=26.13.1`; native ABI and full published dependency graph remain CI acceptance gates.
