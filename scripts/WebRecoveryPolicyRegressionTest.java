package com.dshmobile.shell;

/** Replays Android callback sequences against the production policy. */
public final class WebRecoveryPolicyRegressionTest {
  private static void check(boolean ok, String what) {
    if (!ok) throw new AssertionError(what);
  }

  public static void main(String[] args) {
    WebRecoveryPolicy page = new WebRecoveryPolicy();
    page.navigationStarted();
    page.navigationFailed();
    check(page.allowAuthRetry(), "first 401 can renew");
    check(!page.finishNavigation(), "error-page completion cannot unlock another login");
    page.navigationStarted();
    page.navigationFailed();
    check(!page.allowAuthRetry(), "persistent 403 must not loop");
    check(!page.finishNavigation(), "do not attach to an error document");
    page.navigationStarted();
    check(page.finishNavigation(), "valid document");
    page.navigationStarted();
    page.navigationFailed();
    check(page.allowAuthRetry(), "new failure after recovery");

    check(page.allowRendererRetry(0), "first renderer loss");
    page.navigationStarted();
    check(page.finishNavigation(), "first reload worked");
    check(!page.allowRendererRetry(59_999), "crash shortly after page finish must be bounded");
    check(page.allowRendererRetry(60_000), "later reclaim may auto-recover");
    check(!page.allowRendererRetry(60_001), "no restart storm");
    check(page.allowHostReconnect(10), "initial disconnect");
    check(!page.allowHostReconnect(59_999), "page retries cannot bypass Host restart throttling");
    check(page.allowHostReconnect(60_010), "cooldown expires");
    page.userRetry();
    check(page.allowHostReconnect(60_011), "user can reconnect immediately");
    check(page.allowRendererRetry(60_002), "explicit retry");
    System.out.println("[DSH] Bounded renderer and login recovery, failed page completion OK");
  }
}
