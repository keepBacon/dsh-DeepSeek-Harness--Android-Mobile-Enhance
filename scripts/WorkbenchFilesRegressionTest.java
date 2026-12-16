package com.dshmobile.shell;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.Set;

public final class WorkbenchFilesRegressionTest {
  private static void check(boolean pass) {
    if (!pass) throw new AssertionError();
  }

  private static void rejected(File root, String path) throws IOException {
    try {
      WorkbenchFiles.file(root, path);
      throw new AssertionError("Selected invalid file " + path);
    } catch (IOException expected) {}
  }

  public static void main(String[] args) throws Exception {
    Path tmp = Path.of(args[0]);
    Path root = Files.createDirectory(tmp.resolve("app"));
    Path sibling = Files.createDirectory(tmp.resolve("app2"));
    Path other = Files.writeString(sibling.resolve("test.apk"), "outside");
    Path folder = Files.createDirectory(root.resolve("版本 1"));
    Path apk = Files.writeString(folder.resolve("安卓.APK"), "sample");
    Files.writeString(folder.resolve("trace.log"), "data");
    Files.writeString(folder.resolve("fake\u202e.apk"), "data");
    Files.createSymbolicLink(root.resolve("outside"), sibling);
    Files.createSymbolicLink(root.resolve("redirect.apk"), other);
    Files.createSymbolicLink(root.resolve("inside"), folder);
    check(WorkbenchFiles.file(root.toFile(), "版本 1/安卓.APK").equals(apk.toFile()));
    check(WorkbenchFiles.list(root.toFile(), "", 0, true).entries.size() == 1);
    WorkbenchFiles.Page page = WorkbenchFiles.list(root.toFile(), "版本 1", 0, true);
    check(page.entries.size() == 1 && page.entries.get(0).relative.equals("版本 1/安卓.APK"));
    check(WorkbenchFiles.list(root.toFile(), "版本 1", 0, false).entries.size() == 2);
    for (String bad : new String[]{"", "版本 1", "../app2/test.apk", "outside/test.apk", "redirect.apk",
        "inside/安卓.APK", other.toString(), "版本 1/fake\u202e.apk"}) {
      rejected(root.toFile(), bad);
    }
    Files.delete(apk);
    Files.createSymbolicLink(apk, other);
    rejected(root.toFile(), "版本 1/安卓.APK");

    for (int i = 0; i < 185; i++) Files.createFile(folder.resolve("s" + i + ".apk"));
    Set<String> names = new HashSet<>();
    for (int i = 0; i < 3; i++) {
      page = WorkbenchFiles.list(root.toFile(), "版本 1", i, true);
      check(page.entries.size() <= WorkbenchFiles.PAGE_SIZE);
      check(page.more == (i < 2));
      for (WorkbenchFiles.Entry e : page.entries) check(names.add(e.relative));
    }
    check(names.size() == 185);
    Thread.currentThread().interrupt();
    try {
      WorkbenchFiles.list(root.toFile(), "版本 1", 0, false);
      throw new AssertionError("Ignored cancellation");
    } catch (java.io.InterruptedIOException expected) {
      Thread.interrupted();
    }
    System.out.println("Workbench file filtering, scope, replacement, paging and cancellation OK");
  }
}
