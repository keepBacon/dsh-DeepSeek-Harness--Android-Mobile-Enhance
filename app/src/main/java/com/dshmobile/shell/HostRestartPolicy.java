package com.dshmobile.shell;

/**
 * Shared by the watchdog and the serialized lifecycle worker. All times are
 * elapsed-realtime milliseconds. Reserving work does not consume an attempt:
 * a Stop, maintenance, or a recovered Host may invalidate it before dispatch.
 */
final class HostRestartPolicy {
  private static final int HEALTHY_PROBES = 3;
  private static final long MAX_DELAY_MS = 120_000L;
  private boolean watchdogPending;
  private long retryAtMs;
  private int attempts;
  private int healthy;

  synchronized boolean reserveWatchdog(long nowMs) {
    if (watchdogPending || nowMs < retryAtMs) return false;
    watchdogPending = true;
    return true;
  }

  synchronized void releaseWatchdog() {
    watchdogPending = false;
  }

  /** Recheck at launch: a foreground ensure may have run ahead of queued work. */
  synchronized boolean beginAttempt(long nowMs, boolean manual) {
    if (!manual && nowMs < retryAtMs) return false;
    healthy = 0;
    retryAtMs = nowMs + Math.min(5_000L << attempts, MAX_DELAY_MS);
    attempts = Math.min(attempts + 1, 6);
    return true;
  }

  /** Called only after the Host has been observed dead again. */
  synchronized boolean repeatedExits() {
    return attempts >= 3;
  }

  synchronized void failedProbe() {
    healthy = 0;
  }

  /** A brief HTTP success between crashes must not reset the retry interval. */
  synchronized boolean healthyProbe() {
    healthy = Math.min(healthy + 1, HEALTHY_PROBES);
    if (healthy < HEALTHY_PROBES) return false;
    attempts = 0;
    retryAtMs = 0;
    return true;
  }
}
