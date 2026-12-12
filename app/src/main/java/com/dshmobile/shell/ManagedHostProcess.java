package com.dshmobile.shell;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.Objects;
import java.util.concurrent.TimeUnit;

/** A Host child whose forced stop uses a verified native SIGKILL on Android. */
public final class ManagedHostProcess extends Process {
  public interface NativeSignals {
    int uidOf(int pid) throws Exception;
    void kill(int pid) throws Exception;
  }

  private final Process delegate;
  private final File identityFile;
  private final int expectedParentPid;
  private final int expectedUid;
  private final NativeSignals signals;
  private volatile String forceStopStatus = "SIGKILL not requested";

  public ManagedHostProcess(Process delegate, File identityFile, int expectedParentPid,
      int expectedUid, NativeSignals signals) {
    this.delegate = Objects.requireNonNull(delegate, "delegate");
    this.identityFile = Objects.requireNonNull(identityFile, "identityFile");
    if (expectedParentPid <= 1 || expectedUid < 0) {
      throw new IllegalArgumentException("Invalid Host owner identity");
    }
    this.expectedParentPid = expectedParentPid;
    this.expectedUid = expectedUid;
    this.signals = Objects.requireNonNull(signals, "signals");
  }

  @Override public OutputStream getOutputStream() { return delegate.getOutputStream(); }
  @Override public InputStream getInputStream() { return delegate.getInputStream(); }
  @Override public InputStream getErrorStream() { return delegate.getErrorStream(); }

  @Override public int waitFor() throws InterruptedException {
    int code = delegate.waitFor();
    deleteExitedIdentity();
    return code;
  }

  @Override public boolean waitFor(long timeout, TimeUnit unit) throws InterruptedException {
    boolean exited = delegate.waitFor(timeout, unit);
    if (exited) deleteExitedIdentity();
    return exited;
  }

  @Override public int exitValue() {
    int code = delegate.exitValue();
    deleteExitedIdentity();
    return code;
  }

  @Override public boolean isAlive() {
    boolean alive = delegate.isAlive();
    if (!alive) deleteExitedIdentity();
    return alive;
  }

  @Override public void destroy() {
    delegate.destroy();
    if (!delegate.isAlive()) deleteExitedIdentity();
  }

  /**
   * Android UNIXProcess inherits Process.destroyForcibly(), which calls
   * destroy() again and can therefore send a second SIGTERM. Never delegate
   * this method: the caller supplies the platform's explicit SIGKILL syscall.
   * The marker belongs to one launch and records /proc/self/stat before any
   * DSH imports. PID, parent, start time and UID must still match at signal time.
   */
  @Override public synchronized Process destroyForcibly() {
    if (alreadyExited()) return this;
    boolean attempted = false;
    try {
      Identity saved = readIdentity(identityFile);
      requireOwnedIdentity(saved);
      if (signals.uidOf(saved.pid) != expectedUid) {
        throw new IdentityException("Host UID no longer matches");
      }
      // Read current birth identity after the UID lookup, immediately before
      // signalling. Reused PIDs and stale or truncated records fail closed.
      Identity current = readIdentity(new File("/proc/" + saved.pid + "/stat"));
      requireOwnedIdentity(current);
      if (saved.pid != current.pid || saved.startTicks != current.startTicks) {
        throw new IdentityException("Host PID birth identity no longer matches");
      }
      if (alreadyExited()) return this;
      attempted = true;
      signals.kill(saved.pid);
      forceStopStatus = "SIGKILL sent to verified Host pid=" + saved.pid;
      if (!delegate.isAlive()) deleteExitedIdentity();
      return this;
    } catch (Exception failure) {
      // A child can exit while its proc record is being checked. That is a
      // confirmed exit, not a failed stop, and requires no further signal.
      if (alreadyExited()) return this;
      String reason = failure instanceof IdentityException
          ? failure.getMessage() : failure.getClass().getSimpleName();
      forceStopStatus = (attempted ? "SIGKILL failed: " : "SIGKILL not sent: ") + reason;
      throw new IllegalStateException(forceStopStatus, failure);
    }
  }

  public String getForceStopStatus() { return forceStopStatus; }

  private boolean alreadyExited() {
    if (delegate.isAlive()) return false;
    forceStopStatus = "Host already exited; no SIGKILL needed";
    deleteExitedIdentity();
    return true;
  }

  private void requireOwnedIdentity(Identity identity) {
    if (identity.pid <= 1 || identity.pid == expectedParentPid
        || identity.parentPid != expectedParentPid || identity.startTicks <= 0) {
      throw new IdentityException("Host process ownership does not match");
    }
  }

  private void deleteExitedIdentity() {
    // Only callers which have confirmed exit reach this method. In particular,
    // a failed signal must retain the record for a later recovery attempt.
    try { identityFile.delete(); } catch (SecurityException ignored) { }
  }

  private static Identity readIdentity(File file) throws IOException {
    byte[] bytes = new byte[4096];
    int used = 0;
    try (InputStream input = new FileInputStream(file)) {
      while (used < bytes.length) {
        int count = input.read(bytes, used, bytes.length - used);
        if (count < 0) break;
        used += count;
      }
      if (used == bytes.length && input.read() != -1) {
        throw new IdentityException("Host identity record is too large");
      }
    }
    return parseIdentity(new String(bytes, 0, used, StandardCharsets.UTF_8));
  }

  static Identity parseIdentity(String record) {
    try {
      String text = record.trim();
      int open = text.indexOf('(');
      int close = text.lastIndexOf(')');
      if (open <= 0 || close <= open || close + 2 >= text.length()) {
        throw new IllegalArgumentException();
      }
      int pid = Integer.parseInt(text.substring(0, open).trim());
      String[] fields = text.substring(close + 1).trim().split("\\s+");
      // stat field 3 (state) is suffix index 0; field 22 is starttime.
      if (fields.length < 20 || fields[0].length() != 1) {
        throw new IllegalArgumentException();
      }
      int parentPid = Integer.parseInt(fields[1]);
      long startTicks = Long.parseLong(fields[19]);
      return new Identity(pid, parentPid, startTicks);
    } catch (RuntimeException malformed) {
      throw new IdentityException("Host identity record is malformed");
    }
  }

  static final class Identity {
    final int pid;
    final int parentPid;
    final long startTicks;

    Identity(int pid, int parentPid, long startTicks) {
      this.pid = pid;
      this.parentPid = parentPid;
      this.startTicks = startTicks;
    }
  }

  private static final class IdentityException extends IllegalStateException {
    IdentityException(String message) { super(message); }
  }
}
