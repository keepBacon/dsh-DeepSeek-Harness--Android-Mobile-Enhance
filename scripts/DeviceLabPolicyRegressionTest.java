package com.dshmobile.shell;

import com.dshmobile.shell.DeviceLabPolicy.Trial;
import com.dshmobile.shell.DeviceLabPolicy.Trial.Action;

public final class DeviceLabPolicyRegressionTest {
  private static void require(boolean value, String message) {
    if (!value) throw new AssertionError(message);
  }

  private static String state(boolean online, int version, boolean granted, boolean deniedForever, boolean deniedBefore) {
    return DeviceLabPolicy.permission(online, version, granted, deniedForever, deniedBefore);
  }

  public static void main(String[] args) {
    Trial trial = new Trial(100, 7, 3);
    require(trial.poll(1299, 7, true, 3) == Action.WAIT, "hold before click");
    require(trial.poll(1300, 7, true, 3) == Action.CLICK, "one click");
    require(trial.poll(1400, 7, true, 3) == Action.WAIT, "wait for callback");
    require(trial.poll(1500, 7, true, 4) == Action.WAIT, "wait for stability");
    require(trial.poll(1799, 7, true, 4) == Action.WAIT, "no early verification");
    require(trial.poll(1800, 7, true, 4) == Action.VERIFY, "verify stable count");
    require(trial.poll(1801, 7, true, 4) == Action.STOPPED, "no replay");
    for (boolean afterClick : new boolean[] {false, true}) {
      for (Action ending : new Action[] {Action.LOST, Action.STOPPED, Action.UNEXPECTED, Action.EXPIRED}) {
        trial = new Trial(0, 1, 0);
        if (afterClick) require(trial.poll(1200, 1, true, 0) == Action.CLICK, "dispatch");
        if (ending == Action.STOPPED) trial.cancel();
        require(trial.poll(ending == Action.EXPIRED ? (afterClick ? 3600 : 5000) : 1350,
            ending == Action.LOST ? 2 : 1, true, ending == Action.UNEXPECTED ? 2 : 0) == ending,
            "unexpected trial result " + ending);
        require(trial.poll(5400, 1, true, 0) == Action.STOPPED, "stale state must not replay");
      }
    }
    trial = new Trial(0, 1, 0);
    require(trial.poll(1200, 1, false, 0) == Action.LOST, "hidden window stops before dispatch");
    require(trial.poll(1201, 1, true, 0) == Action.STOPPED, "re-entering window does not click");
    require(DeviceLabPolicy.changedPixels(new int[]{0, 12, 30}, new int[]{0, 21, 30}) == 1, "visual diff");
    require(DeviceLabPolicy.changedPixels(new int[]{0}, new int[]{0}) == 0, "stable drawing");
    require(DeviceLabPolicy.changedPixels(new int[]{0}, new int[2]) == -1, "dimension mismatch");
    require(DeviceLabPolicy.changedPixels(null, null) == -1, "missing drawing");
    require(DeviceLabPolicy.changedPixels(new int[46081], new int[46081]) == -1, "drawing too large");
    System.out.println("One-shot checks, deadlines, disconnects and in-memory widget comparison passed");
    require(state(false, 13, true, false, false).equals("offline"), "stale grants while offline");
    require(state(true, -1, false, false, false).equals("unsupported"), "old API");
    require(state(true, 13, false, false, true).equals("denied"), "denied");
    require(state(true, 13, false, true, false).equals("manage_permission"), "do not ask again");
    require(state(true, 13, false, false, false).equals("needs_permission"), "not requested");
    require(state(true, 13, true, false, true).equals("granted"), "authorized after earlier denial");
    require(!DeviceLabPolicy.canProbe(12, "granted"), "older server");
    require(!DeviceLabPolicy.canProbe(13, "denied"), "unauthorized server");
    require(DeviceLabPolicy.canProbe(13, "granted"), "available service");
    for (int bits = 0; bits < 128; bits++) {
      boolean decision = DeviceLabPolicy.acceptsButton("app", 22, "test_button",
          (bits & 1) == 0 ? "app" : "foreign",
          (bits & 2) == 0 ? 22 : 23,
          (bits & 4) == 0 ? "test_button" : "another_button",
          (bits & 8) == 0, (bits & 16) == 0, (bits & 32) == 0, (bits & 64) != 0);
      require(decision == (bits == 0), "scope bitmask " + bits);
    }
    require(!DeviceLabPolicy.acceptsButton("app", -1, "test_button", "app", -1,
        "test_button", true, true, true, false), "missing window");
    DeviceLabPolicy.Request request = new DeviceLabPolicy.Request();
    int first = request.begin();
    require(request.current(first), "first request");
    request.cancel();
    request.cancel();
    require(!request.current(first) && !request.pending(), "cancellation");
    int next = request.begin();
    require(!request.current(first) && request.current(next), "late callback from earlier attempt");
    System.out.println("Device lab permission, session and self-test policy passed");
  }
}
