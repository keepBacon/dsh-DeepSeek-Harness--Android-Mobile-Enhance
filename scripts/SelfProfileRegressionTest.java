package com.dshmobile.shell;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.List;

public final class SelfProfileRegressionTest {
  static void check(boolean value) {
    if (!value) throw new AssertionError();
  }

  static void expectFailure(SelfProfileData r, File dir) throws Exception {
    try {
      r.save(dir, "mixed", "phone");
      throw new AssertionError("Unexpected save");
    } catch (IOException expected) {}
  }

  public static void main(String[] args) throws Exception {
    File root = new File(args[0]).getCanonicalFile();
    try {
      new SelfProfileData(300, true);
      throw new AssertionError("Invalid duration");
    } catch (IllegalArgumentException expected) {}

    SelfProfileData cancelled = new SelfProfileData(10, true);
    cancelled.resources(0, 0, 90, 2, 0);
    cancelled.cancel();
    check(!cancelled.collecting() && !cancelled.finish());
    expectFailure(cancelled, root);

    SelfProfileData abandoned = new SelfProfileData(30, false);
    abandoned.frame(0, 0, 60);
    abandoned.frame(9, 9_000_000, 60);
    check(abandoned.finish());
    abandoned.cancel();
    expectFailure(abandoned, root);

    SelfProfileData redirected = new SelfProfileData(10, false);
    redirected.resources(0, 0, 0, 5, 0);
    redirected.finish();
    Path alias = Files.createSymbolicLink(root.toPath().resolve("redirect"), root.toPath());
    expectFailure(redirected, alias.toFile());
    Files.delete(alias);

    SelfProfileData run = new SelfProfileData(30, true);
    check(run.durationMs == 30000);
    run.frame(0, 0, 60);
    run.frame(16, 16_000_000L, 60);
    run.frame(15, 15_000_000L, 60);
    run.frame(64, 64_000_000L, 60);
    run.frame(80, 80_000_000L, 120);
    run.frame(30001, 30001_000_000L, 120);
    run.resources(0, 100, 1048576, 8, 4);
    run.resources(0, 400, 2097152, 1, 20);
    run.resources(500, 850, 2097152, 9, 7);
    run.resources(1000, 10, 0, -1, 1);
    run.resources(1500, 30, 0, 12, -1);
    check(run.finish() && !run.finish());
    run.resources(2000, 500, 1, 901, 2);
    run.frame(100, 100_000_000, 120);
    check(!run.collecting() && run.frameCount() == 3 && run.sampleCount() == 4);
    Path dst = run.save(root, "DSH-1", "Android-1,\r\nphone").toPath();
    expectFailure(run, root);
    List<String> csv = Files.readAllLines(dst);
    check(csv.size() == 8);
    long prior = -1;
    for (String line : csv.subList(1, csv.size())) {
      String[] cols = line.split(",", -1);
      check(cols.length == 11 && cols[3].equals("foreground-main"));
      long time = Long.parseLong(cols[0]);
      check(time >= prior);
      prior = time;
    }
    check(csv.get(1).endsWith("dsh-process-java-heap,,,,1.0,8,"));
    check(csv.get(4).endsWith("dsh-choreographer,16.0,,,,,"));
    check(csv.get(5).endsWith("dsh-process-java-heap,,,150.0,2.0,9,3"));
    check(csv.get(6).endsWith("dsh-process-java-heap,,,,0.0,,"));
    check(csv.get(7).endsWith("dsh-process-java-heap,,,4.0,0.0,12,"));
    Files.move(dst, root.toPath().resolve("sample.csv"));

    // Maximal callback density stays inside the JS 30,000-record and 6 MiB limits.
    SelfProfileData max = new SelfProfileData(60, false);
    for (int i = 0; i < 40000; i++) {
      max.frame(i, i * 1000000L, 120);
      max.resources(i, 1, 1, 1, 1);
    }
    check(max.frameCapReached() && max.frameCount() == 18000 && max.sampleCount() == 121);
    check(max.finish());
    File maxFile = max.save(root, "X".repeat(140), "Y".repeat(140));
    check(maxFile.length() > 0 && maxFile.length() < 6 * 1024 * 1024);
    Files.move(maxFile.toPath(), root.toPath().resolve("max.csv"));
    try (var files = Files.list(root.toPath())) {
      check(files.count() == 2);
    }
    System.out.println("Android foreground sampling counters, lifecycle, CSV and input bounds passed");
  }
}
