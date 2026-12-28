package com.dshmobile.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.TimeUnit

class PluginRetryPolicyTest {
  @Test fun retryOnlyConfirmedTransportFailures() {
    for (msg in listOf("ERR_PNPM_FETCH_503", "read ECONNRESET", "EAI_AGAIN", "socket hang up")) {
      assertTrue(PluginRetryPolicy.allow("network", msg))
      assertFalse(PluginRetryPolicy.allow("git-auth", msg))
    }
    assertFalse(PluginRetryPolicy.allow("network", "unable to access"))
    assertFalse(PluginRetryPolicy.allow("tls", "ETIMEDOUT"))
  }

  @Test fun neverReplayFailedInstallScripts() {
    for (marker in listOf("postinstall$ node install.js", "pnpm-install: Failed",
        "[ELIFECYCLE]", "prepare: Failed", "ERR_PNPM_PREPARE_PACKAGE")) {
      assertFalse(PluginRetryPolicy.allow("network", "read ECONNRESET\n$marker"))
    }
  }

  @Test fun allAttemptsShareOneBudget() {
    val start = TimeUnit.SECONDS.toNanos(5)
    assertEquals(60000L, PluginRetryPolicy.remaining(start, 1L, start))
    assertEquals(100L, PluginRetryPolicy.remaining(start, 1L, start + TimeUnit.MILLISECONDS.toNanos(59900)))
    assertEquals(0L, PluginRetryPolicy.remaining(start, 1L, start + TimeUnit.SECONDS.toNanos(75)))
  }
}
