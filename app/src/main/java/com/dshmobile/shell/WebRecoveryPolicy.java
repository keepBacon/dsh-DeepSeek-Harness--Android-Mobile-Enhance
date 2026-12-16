package com.dshmobile.shell;

/** Main-thread state for the Activity. Switching tabs or resuming does not renew retry budgets. */
final class WebRecoveryPolicy {
  private static final long RETRY_WINDOW_MS = 60_000;
  private long nextRendererRetry;
  private long nextHostReconnect;
  private boolean failed;
  private boolean authRetried;

  boolean allowRendererRetry(long now) {
    if (now < nextRendererRetry) return false;
    nextRendererRetry = now + RETRY_WINDOW_MS;
    return true;
  }

  // A Host can exit in the gap between a successful probe and navigation.
  // Keep page-triggered boots bounded independently of the Service watchdog.
  boolean allowHostReconnect(long now) {
    if (now < nextHostReconnect) return false;
    nextHostReconnect = now + RETRY_WINDOW_MS;
    return true;
  }

  void navigationStarted() {
    failed = false;
  }

  void navigationFailed() {
    failed = true;
  }

  boolean allowAuthRetry() {
    if (authRetried) return false;
    authRetried = true;
    return true;
  }

  // Chromium can send onPageFinished even for a 401 or a network error.
  boolean finishNavigation() {
    if (failed) return false;
    authRetried = false;
    return true;
  }

  void userRetry() {
    authRetried = false;
    nextRendererRetry = 0;
    nextHostReconnect = 0;
  }
}
