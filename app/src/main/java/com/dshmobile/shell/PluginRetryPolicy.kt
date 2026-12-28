package com.dshmobile.shell

import java.util.concurrent.TimeUnit

/** A failed package lifecycle may already have changed files or launched a build.
 * Never replay the whole add/update solely because its log mentions a socket. */
internal object PluginRetryPolicy {
  private val buildMarker = Regex(
    """\b(?:preinstall|postinstall|prepare|install|prepublish|pnpm-install)(?:\s*\$|:)|\b(?:ELIFECYCLE|ERR_PNPM_PREPARE_PACKAGE|ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL)\b""",
    RegexOption.IGNORE_CASE,
  )
  private val transport = Regex(
    """\b(?:ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_TIMEOUT)\b|socket hang up|Could not resolve host""",
    RegexOption.IGNORE_CASE,
  )

  fun allow(kind: String?, output: String): Boolean =
    kind == "network" && !buildMarker.containsMatchIn(output) && transport.containsMatchIn(output)

  fun remaining(startNs: Long, budgetMinutes: Long, nowNs: Long = System.nanoTime()): Long =
    (TimeUnit.MINUTES.toMillis(budgetMinutes) -
      TimeUnit.NANOSECONDS.toMillis(nowNs - startNs)).coerceAtLeast(0L)
}
