package com.dshmobile.shell;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;

/** Drives the production policy with a monotonic clock, without sleeping. */
public final class HostRestartPolicyRegressionTest {
  private static void check(boolean ok, String message) {
    if (!ok) throw new AssertionError(message);
  }

  public static void main(String[] args) throws InterruptedException {
    testBackoffAndStability();
    testQueueAndForegroundRace();
    testManualOverride();
    System.out.println("[DSH] Host restart backoff, single pending retry, manual retry and recovery OK");
  }

  private static void testBackoffAndStability() {
    HostRestartPolicy policy = new HostRestartPolicy();
    long now = 0L;
    long[] delays = {5_000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000};
    for (int i = 0; i < 100; i++) {
      check(policy.reserveWatchdog(now), "retry should be available at " + now);
      check(policy.beginAttempt(now, false), "first attempt or retry at deadline");
      policy.releaseWatchdog();
      check(policy.repeatedExits() == (i >= 2), "warn after three failed launches");
      now += delays[Math.min(i, delays.length - 1)];
      check(!policy.reserveWatchdog(now - 1), "no early dispatch");
      check(!policy.beginAttempt(now - 1, false), "no early foreground retry");
    }
    check(!policy.healthyProbe() && !policy.healthyProbe(), "brief success is not recovery");
    policy.failedProbe();
    check(!policy.healthyProbe() && !policy.healthyProbe(), "a missed probe interrupts recovery");
    check(policy.repeatedExits() && !policy.reserveWatchdog(now - 1), "keep warnings and delay");
    check(policy.healthyProbe(), "third consecutive verified response resets the policy");
    check(!policy.repeatedExits(), "clear warning");
    check(policy.beginAttempt(now - 1, false), "new outage may recover immediately");
    check(policy.beginAttempt(now + 4_999, false), "retry delay reset to five seconds");
  }

  private static void testQueueAndForegroundRace() throws InterruptedException {
    HostRestartPolicy policy = new HostRestartPolicy();
    AtomicInteger winners = new AtomicInteger();
    CountDownLatch go = new CountDownLatch(1);
    Thread[] workers = new Thread[12];
    for (int i = 0; i < workers.length; i++) {
      workers[i] = new Thread(() -> {
        try { go.await(); }
        catch (InterruptedException ex) { throw new AssertionError(ex); }
        if (policy.reserveWatchdog(0)) winners.incrementAndGet();
      });
      workers[i].start();
    }
    go.countDown();
    for (Thread worker : workers) worker.join();
    check(winners.get() == 1, "exactly one pending watchdog job");
    check(!policy.reserveWatchdog(300_000), "slow preflight must not build a backlog");
    policy.releaseWatchdog(); // stale generation or executor rejected dispatch
    check(policy.reserveWatchdog(300_000), "cancelled work consumes no budget");
    check(policy.beginAttempt(300_001, false), "foreground ensure ran first");
    check(!policy.beginAttempt(300_002, false), "queued launch must recheck deadline");
    policy.releaseWatchdog();
    check(policy.reserveWatchdog(305_001), "resume retries after cooldown");
  }

  private static void testManualOverride() {
    HostRestartPolicy policy = new HostRestartPolicy();
    check(policy.beginAttempt(0, false), "initial launch");
    check(policy.beginAttempt(1, true), "explicit retry bypasses the cooldown");
    check(!policy.beginAttempt(10_000, false), "manual retry does not erase backoff");
    check(policy.beginAttempt(10_001, false), "automatic recovery still enabled");
  }
}
