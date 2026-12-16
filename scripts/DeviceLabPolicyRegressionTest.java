package com.dshmobile.shell;

public final class DeviceLabPolicyRegressionTest {
  private static void require(boolean value, String message) {
    if (!value) throw new AssertionError(message);
  }

  private static String state(boolean online, int version, boolean granted, boolean deniedForever, boolean deniedBefore) {
    return DeviceLabPolicy.permission(online, version, granted, deniedForever, deniedBefore);
  }

  public static void main(String[] args) {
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
