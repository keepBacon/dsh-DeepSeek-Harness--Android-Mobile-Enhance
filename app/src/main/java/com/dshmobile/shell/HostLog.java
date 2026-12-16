package com.dshmobile.shell;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Bounded reads from the active Host's combined stdout/stderr file. */
final class HostLog {
  private static final int WINDOW = 128 * 1024;
  private static final int LOOKAHEAD = 4096;
  private static final Pattern STARTUP = Pattern.compile(
      "https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):3080/\\?token=\\S{1,2048}(?=\\s|$)");
  private static final Pattern TOKEN = Pattern.compile("([?&]token=)\\S+");
  // A noisy plugin can push the launch line well past the first window.
  // Remember only where to look. Every launch truncates and reuses this file.
  private static volatile long lastWindow;

  private HostLog() {}

  static String startupUrl(File file) {
    if (!file.isFile()) return null;
    try (RandomAccessFile log = new RandomAccessFile(file, "r")) {
      long size = log.length();
      long tail = Math.max(0, size - WINDOW);
      String url = findUrl(log, tail, size);
      if (url != null || tail == 0) return url;
      long previous = lastWindow;
      if (previous > 0 && previous < tail) {
        url = findUrl(log, previous, size);
        if (url != null) return url;
      }
      url = findUrl(log, 0, size);
      if (url != null) return url;
      // First attach after a long background boot: noisy plugins can bury
      // the login line in the middle. This lookup runs on a worker only.
      for (long pos = WINDOW; pos < tail; pos += WINDOW) {
        url = findUrl(log, pos, size);
        if (url != null) return url;
      }
      return null;
    } catch (IOException ignored) {
      return null; // Missing or truncated during a concurrent Host restart.
    }
  }

  private static String findUrl(RandomAccessFile log, long offset, long size) throws IOException {
    // Include the end of URLs crossing the window boundary as the log grows.
    int count = (int) Math.min(size - offset, WINDOW + LOOKAHEAD);
    String text = read(log, offset, count);
    Matcher matcher = STARTUP.matcher(text);
    String url = null;
    while (matcher.find()) {
      if (matcher.end() == text.length() && offset + count < size) break;
      url = matcher.group().replaceFirst("[.,;)\\]}]+$", "");
    }
    if (url != null) lastWindow = offset;
    return url;
  }

  static String diagnosticTail(File file, int maxChars) {
    if (maxChars <= 0 || !file.isFile()) return "";
    int limit = Math.min(maxChars, 64 * 1024);
    try (RandomAccessFile log = new RandomAccessFile(file, "r")) {
      long size = log.length();
      // Keep context before the requested UTF-8 suffix to redact launch URLs
      // even when the display boundary falls in the middle of a token.
      int count = (int) Math.min(size, limit * 4 + LOOKAHEAD);
      String raw = read(log, size - count, count);
      int cutoff = Math.max(0, raw.length() - limit);
      Matcher token = TOKEN.matcher(raw);
      while (token.find() && token.start() < cutoff) {
        if (token.end() > cutoff) cutoff = token.start();
      }
      String text = TOKEN.matcher(raw.substring(cutoff)).replaceAll("$1[redacted]");
      int start = Math.max(0, text.length() - limit);
      if (!text.isEmpty() && Character.isLowSurrogate(text.charAt(start))) start++;
      return text.substring(start);
    } catch (IOException ignored) {
      return "";
    }
  }

  private static String read(RandomAccessFile log, long offset, int count) throws IOException {
    byte[] bytes = new byte[count];
    log.seek(offset);
    log.readFully(bytes);
    return new String(bytes, StandardCharsets.UTF_8);
  }
}
