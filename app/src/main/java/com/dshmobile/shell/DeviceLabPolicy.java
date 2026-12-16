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

  /** One command per transition, using monotonic time. A stopped trial can never issue another click. */
  static final class Trial {
    enum Action { WAIT, CLICK, VERIFY, EXPIRED, LOST, UNEXPECTED, STOPPED }
    private final long started, connection;
    private final int initial;
    private long sentAt = -1, changedAt = -1;
    private boolean stopped;

    Trial(long now, long connection, int count) {
      started = now;
      this.connection = connection;
      initial = count;
    }

    void cancel() { stopped = true; }

    Action poll(long now, long epoch, boolean ready, int count) {
      if (stopped) return Action.STOPPED;
      if (!ready || epoch != connection) return finish(Action.LOST);
      if (now < started || now - started >= 5000L) return finish(Action.EXPIRED);
      if (sentAt < 0) {
        if (count != initial) return finish(Action.UNEXPECTED);
        if (now - started < 1200L) return Action.WAIT;
        sentAt = now;
        return Action.CLICK;
      }
      if (now - sentAt >= 2400L) return finish(Action.EXPIRED);
      if (count == initial && changedAt < 0) return Action.WAIT;
      if ((long)count - initial != 1L) return finish(Action.UNEXPECTED);
      if (changedAt < 0) changedAt = now;
      return now - changedAt >= 300L ? finish(Action.VERIFY) : Action.WAIT;
    }

    private Action finish(Action action) {
      stopped = true;
      return action;
    }
  }

  // The inputs are in-memory drawings of the single test widget, never window captures.
  static int changedPixels(int[] before, int[] after) {
    if (before == null || after == null || before.length != after.length ||
        before.length == 0 || before.length > 360 * 128) return -1;
    int count = 0;
    for (int i = 0; i < before.length; i++) if (before[i] != after[i]) count++;
    return count;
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
