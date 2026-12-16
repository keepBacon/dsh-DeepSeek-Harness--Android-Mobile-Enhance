package com.dshmobile.shell;

import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.DirectoryStream;
import java.nio.file.StandardOpenOption;
import java.util.UUID;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/** Workbench history and selection state contain relative paths, never file permissions. */
final class WorkbenchFiles {
  static final int PAGE_SIZE = 80;

  static final class Entry {
    final String name, relative;
    final boolean directory;
    final long bytes;

    Entry(Path root, Path path, BasicFileAttributes attrs) {
      name = path.getFileName().toString();
      relative = root.relativize(path).toString();
      directory = attrs.isDirectory();
      bytes = attrs.size();
    }
  }

  static final class Page {
    final List<Entry> entries = new ArrayList<>();
    boolean more;
  }

  private static boolean valid(String name) {
    if (name.isEmpty() || name.equals(".") || name.equals("..")) return false;
    for (int i = 0; i < name.length(); i++) {
      char ch = name.charAt(i);
      if (Character.isISOControl(ch) || (ch >= 0x202a && ch <= 0x202e) ||
          (ch >= 0x2066 && ch <= 0x2069) || ch == 0x2028 || ch == 0x2029) return false;
    }
    return true;
  }

  private static Path resolve(File root, String relative) throws IOException {
    Path base = root.getCanonicalFile().toPath();
    Path current = base;
    if (!relative.isEmpty()) {
      for (String part : relative.split("/", -1)) {
        if (!valid(part)) throw new IOException("工作区路径无效");
        current = current.resolve(part);
        if (Files.isSymbolicLink(current)) throw new IOException("请选择工作区中的原始文件");
      }
    }
    Path actual = current.toRealPath();
    if (!current.equals(actual) || !actual.startsWith(base)) throw new IOException("路径不在工作区内");
    return actual;
  }

  /** Revalidate even previously selected files, as the workspace may have changed. */
  static File file(File root, String relative) throws IOException {
    Path path = resolve(root, relative);
    if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS) || !Files.isReadable(path)) {
      throw new IOException("文件不可读，请重新选择");
    }
    return path.toFile();
  }

  /** No external paths or filenames are accepted. Interrupted exports leave no finished report. */
  static String exportSummary(File root, String summary) throws IOException {
    return exportText(root, summary, "dsh-report-", ".txt");
  }

  static String exportPressure(File root, String csv) throws IOException {
    return exportText(root, csv, "dsh-pressure-", ".csv");
  }

  private static String exportText(File root, String summary, String prefix, String suffix) throws IOException {
    if (summary.isEmpty() || summary.length() > 65536) throw new IOException("报告长度无效");
    Path base = root.getAbsoluteFile().toPath();
    if (base.getParent() == null || !base.equals(root.getCanonicalFile().toPath()) ||
        !Files.isDirectory(base, LinkOption.NOFOLLOW_LINKS)) throw new IOException("工作区已变更");
    if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
    String name = prefix + UUID.randomUUID();
    Path pending = base.resolve("." + name + ".part");
    Path report = base.resolve(name + suffix);
    byte[] bytes = summary.getBytes(StandardCharsets.UTF_8);
    boolean created = false;
    try {
      try (java.io.OutputStream out = Files.newOutputStream(pending,
          StandardOpenOption.WRITE, StandardOpenOption.CREATE_NEW)) {
        created = true;
        out.write(bytes);
      }
      if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
      if (!base.equals(root.getCanonicalFile().toPath()) || Files.isSymbolicLink(pending) ||
          Files.size(pending) != bytes.length) throw new IOException("保存时文件发生变化");
      Files.move(pending, report);
      created = false;
      return report.getFileName().toString();
    } finally {
      if (created && base.equals(root.getCanonicalFile().toPath())) Files.deleteIfExists(pending);
    }
  }

  /** A page retains at most PAGE_SIZE entries even when a workspace has a huge build tree. */
  static Page list(File root, String directory, int page, boolean apkOnly) throws IOException {
    if (page < 0) throw new IOException("页码无效");
    Path base = root.getCanonicalFile().toPath();
    Path dir = resolve(root, directory);
    long skip = (long) page * PAGE_SIZE;
    Page result = new Page();
    try (DirectoryStream<Path> items = Files.newDirectoryStream(dir)) {
      for (Path path : items) {
        if (Thread.currentThread().isInterrupted()) throw new InterruptedIOException();
        String name = path.getFileName().toString();
        if (!valid(name)) continue;
        BasicFileAttributes attrs;
        try {
          attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        } catch (IOException ignored) {
          continue; // concurrent removal or unreadable entry
        }
        if (!attrs.isDirectory() && (!attrs.isRegularFile() ||
            (apkOnly && !name.regionMatches(true, name.length() - 4, ".apk", 0, 4)))) continue;
        if (skip-- > 0) continue;
        if (result.entries.size() == PAGE_SIZE) {
          result.more = true;
          break;
        }
        result.entries.add(new Entry(base, path, attrs));
      }
    }
    result.entries.sort(Comparator.comparing((Entry e) -> !e.directory)
        .thenComparing(e -> e.name, String.CASE_INSENSITIVE_ORDER));
    return result;
  }

  private WorkbenchFiles() {}
}
