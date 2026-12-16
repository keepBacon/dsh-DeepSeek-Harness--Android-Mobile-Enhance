package com.dshmobile.shell;

import java.io.File;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;

/** Exercises the production reader with a file bigger than the test JVM heap. */
public final class HostLogRegressionTest {
  private static void check(boolean valid, String test) {
    if (!valid) throw new AssertionError(test);
  }

  public static void main(String[] args) throws Exception {
    File file = new File(args[0], "engine.log");
    String first = "http://127.0.0.1:3080/?token=first-fixture";
    String second = "http://[::1]:3080/?token=second-fixture";
    check(HostLog.startupUrl(file) == null, "missing log");
    check(HostLog.diagnosticTail(file, 6000).isEmpty(), "missing diagnostics");
    try (RandomAccessFile out = new RandomAccessFile(file, "rw")) {
      check(HostLog.startupUrl(file) == null, "empty log");
      out.writeBytes("dsh web: " + first + "\n");
      out.seek(64L * 1024 * 1024);
      String suffix = "最后一行 ✅\n";
      out.write(suffix.getBytes(StandardCharsets.UTF_8));
      check(first.equals(HostLog.startupUrl(file)), "launch at head of large log");
      check(suffix.equals(HostLog.diagnosticTail(file, suffix.length())), "UTF-8 suffix");
      check(HostLog.diagnosticTail(file, Integer.MAX_VALUE).length() <= 65536, "bounded output");
      out.writeBytes("dsh web: " + second + ").\n");
      check(second.equals(HostLog.startupUrl(file)), "recent launch overrides older URL");
      out.seek(out.length() + 1024 * 1024);
      out.writeBytes("plugin messages\n");
      check(second.equals(HostLog.startupUrl(file)), "late launch after log growth");
      out.setLength(0);
      out.seek(0);
      out.writeBytes("https://example.org:3080/?token=ignore\n");
      check(HostLog.startupUrl(file) == null, "no stale login retained after restart");
      out.writeBytes("http://localhost:4444/?token=ignore\n");
      check(HostLog.startupUrl(file) == null, "ignore other local services");
      out.seek(3L * 128 * 1024 - 7);
      out.writeBytes(first + "\n");
      out.seek(out.length() + 512 * 1024);
      out.writeBytes("noisy boot\n");
      check(first.equals(HostLog.startupUrl(file)), "first attach with URL spanning middle chunks");
      out.writeBytes(first + "\n");
      check(first.equals(HostLog.startupUrl(file)), "new Host launch");
      check(!HostLog.diagnosticTail(file, 8000).contains("first-fixture"), "URL redacted");
      check(!HostLog.diagnosticTail(file, 9).contains("fixture"), "clipped URL redacted");
      out.write("👍".getBytes(StandardCharsets.UTF_8));
      check(HostLog.diagnosticTail(file, 1).isEmpty(), "no split surrogate");
      check(HostLog.diagnosticTail(file, 0).isEmpty(), "empty suffix");
    }
    Files.delete(file.toPath());
    System.out.println("[DSH] Host log bounds, launch rediscovery, UTF-8 and redaction OK");
  }
}
