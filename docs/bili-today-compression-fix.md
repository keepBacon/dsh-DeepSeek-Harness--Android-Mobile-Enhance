# billion-context / Today compression compatibility

## Failure and scope

This repair targets the published `dsh-providers-hub@2.51.261211` package in the
installed Android Web profile, with DSH `0.2.2-rc.5` and billion-context `0.1.219`.
The affected route is `aggregate -> today -> deepseek-v4.1-flash`; direct Today and
Today International share the same adapter implementation.

The adapter serializes structured DSH history into Today’s private `content`
request and sends it using an imported undici client. That transport does not
pass through billion-context’s global fetch interceptor. Its `/v1/messages`
request is not an Anthropic Messages request: it has no standard `messages`
array and returns IDs for subsequent polling. Merely changing its fetch or
adding headers cannot make that private protocol compressible.

The resulting symptoms are a missing proxy conversation (`compress` and
`acp_status` return 404) and an oversized Today request returning HTTP 413.
The released adapter additionally classifies 413 as a transport error, causing
account rotation and repeat sends of the same oversized content.

## Repair

For session-bound Today calls while billion-context native interception is
installed, the adapter sends standard OpenAI messages and tools through the
Hub's authenticated loopback OpenAI gateway. This fetch happens inside the
original DSH `llm/stream` scope, so billion-context supplies the real session,
purpose and message attribution and can process the structured conversation.
The gateway then invokes Today’s original private-protocol adapter. Gateway
calls are marked and have no outer session ID, preventing recursion.

The bridge reuses the Hub's message serializer and SSE parser, preserves tool
call IDs and the caller's cancellation signal, and preserves gateway failure
codes and HTTP status across SSE. HTTP 413 is classified as a non-retryable
bad request. The outer bridge skips the Today token-ledger wrapper, leaving
one actual upstream account entry from the gateway invocation.

Internal bridge requests also ask the gateway to read the first stream item
before committing HTTP 200. An immediate upstream rejection therefore remains
an actual HTTP failure. For status 413 the machine-readable code is
`request_too_large`, while the original error text is preserved. This allows
Bili's existing size-rejection recovery to run. It does not claim knowledge of
Today's token window or byte limit. Normal external gateway requests keep their
existing streaming behavior.

The gateway must already be enabled and bound to a loopback or wildcard
address; the bridge connects only to loopback. It does not change the user's
gateway preference or generate a replacement credential. An unavailable
gateway produces a visible error instead of silently claiming compression.

The Android preboot helper applies only to the exact published Hub version.
It checks unique source anchors, validates JavaScript syntax before replacing
files, keeps SHA256-addressed backups, rejects source and lib-directory
symlinks, checks for concurrent changes, and installs files atomically. It is
idempotent and runs inside the existing normal-start compatibility gate.
Other Hub versions are reported as unsupported and left untouched.

No YAML, credentials, account pools, session files, native compaction settings,
or provider-rewrite environment variables are edited. An upgrade keeps the
Android package ID and original signing certificate and increases versionCode
to 46. APK verification compares both embedded repair assets with their source
in addition to the existing certificate, package and runtime checks.

## Verification boundaries

`scripts/test-bili-today-profile-compat.mjs` exercises deployment safety,
backups, idempotence, version/anchor refusal and path confinement. Set
`DSH_BILI_TODAY_RELEASE_DIR` to an extracted published package to additionally
exercise the repair against the full release.

`scripts/test-bili-today-bridge.mjs` uses the actual released Hub, a real
authenticated loopback gateway, and synthetic Today HTTP responses. Set
`HUB_FIXTURE_ROOT` to a dependency-complete installed `dsh-providers-hub`
package. It checks structured history, tool identity, SSE errors, lack of
recursion, account-ledger deduplication and cancellation reaching Today.

`scripts/test-bili-native-roundtrip.mjs` takes the extracted billion-context
package and the installed Hub package as its two arguments. It runs the real
0.1.219 native hook, proxy, compression tool and persistent store with a
simulated DSH event context and a loopback model fixture. It verifies real
session creation, successful compression, folded outbound messages, restart
recovery, concurrent-session isolation and cancellation. It uses the shipped
bridge serializer and response parser and does not post synthetic runtime-info.

`scripts/test-bili-413-rescue.mjs` takes the same two package paths, with an
optional `--deep-overflow` flag to verify the recovery boundary. Its
real-proxy size-rejection test used a synthetic 170,000-byte
upstream limit: a 188,874-byte request was rejected, Bili issued two small
summary requests and committed two folds, and its 165,763-byte retry succeeded.
The original messages remained in the proxy's stored snapshot. Those numbers
are test-fixture thresholds, not measurements of the real Today service.

Recovery is bounded by Bili's existing one-shot preflight policy. A deliberately
lower 100,000-byte fixture limit remained too small after that first fold;
repeating the same host request did not bypass the policy or discard history.
The repair preserves this limit rather than resetting compression bookkeeping
or enabling a local truncation fallback.

These checks do not use a real Today account or establish the service's
maximum HTTP-body size. A phone installation and a real long-session request
remain the end-to-end confirmation that the original 413 no longer occurs.
