package com.dshmobile.shell;

/** Pure decisions shared by the native lab and its host-side regression tests. */
final class DeviceLabPolicy {
  private DeviceLabPolicy() {}

  static String permission(boolean online, int api, boolean granted,
                           boolean blocked, boolean previouslyDenied) {
    if (!online) return "offline";
    if (api < 11) return "unsupported";
    if (granted) return "granted";
    if (blocked) return "manage_permission";
    return previouslyDenied ? "denied" : "needs_permission";
  }

  static boolean canProbe(int api, String permission) {
    return api >= 13 && "granted".equals(permission);
  }

  static boolean acceptsButton(String ownPackage, int ownWindow, String expectedViewId,
                               String packageName, int windowId, String viewId,
                               boolean visible, boolean enabled, boolean clickable,
                               boolean sensitive) {
    return ownWindow >= 0 && windowId == ownWindow && ownPackage.equals(packageName)
        && expectedViewId.equals(viewId) && visible && enabled && clickable && !sensitive;
  }

  // One visible foreground request at a time. Losing focus invalidates any late callback.
  static final class Request {
    private int generation;
    private boolean pending;

    int begin() {
      pending = true;
      return ++generation;
    }

    boolean current(int id) {
      return pending && generation == id;
    }

    void cancel() {
      pending = false;
    }

    boolean pending() {
      return pending;
    }
  }
}
