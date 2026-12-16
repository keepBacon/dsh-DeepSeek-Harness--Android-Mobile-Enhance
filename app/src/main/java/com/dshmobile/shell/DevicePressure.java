package com.dshmobile.shell;

import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Single device-wide snapshot. No process list, caller-provided path, polling or subprocess. */
final class DevicePressure {
  private DevicePressure() {}
  private static final Pattern MEMORY = Pattern.compile(
      "(MemTotal|MemAvailable|SwapTotal|SwapFree):[ \\t]+([0-9]{1,16})[ \\t]+kB");
  private static final Pattern STALL = Pattern.compile(
      "avg(10|60|300)=([0-9]{1,3}(?:\\.[0-9]{1,6})?)");

  static Map<String, Number> sample() {
    return parse(read("/proc/meminfo", 8192), read("/proc/pressure/cpu", 1024),
        read("/proc/pressure/io", 1024), read("/proc/pressure/memory", 1024));
  }

  private static String read(String path, int maxBytes) {
    try (InputStream in = new FileInputStream(path)) {
      return bounded(in, maxBytes);
    } catch (IOException | SecurityException ignored) {
      return null; // Optional kernel feature or device policy. Do not guess a zero.
    }
  }

  // procfs exports often have a reported file length of zero. Reject oversized
  // input rather than interpreting a partial counter at the end of a buffer.
  static String bounded(InputStream in, int limit) throws IOException {
    if (limit < 1 || limit > 8192) return null;
    byte[] bytes = new byte[limit + 1];
    int size = 0;
    while (size < bytes.length) {
      int n = in.read(bytes, size, bytes.length - size);
      if (n < 0) return new String(bytes, 0, size, StandardCharsets.US_ASCII);
      if (n == 0) return null;
      size += n;
    }
    return null;
  }

  static Map<String, Number> parse(String memory, String cpu, String io, String ram) {
    Map<String, Number> out = new LinkedHashMap<>();
    if (memory != null && memory.length() <= 8192) {
      Set<String> seen = new HashSet<>();
      for (String line : memory.split("\n")) {
        Matcher m = MEMORY.matcher(line.trim());
        if (!m.matches()) continue;
        String name = m.group(1);
        String field = Character.toLowerCase(name.charAt(0)) + name.substring(1) + "KiB";
        long value = Long.parseLong(m.group(2));
        if (!seen.add(field) || value > 9007199254740991L || ("MemTotal".equals(name) && value == 0)) {
          out.remove(field);
        } else {
          out.put(field, value);
        }
      }
      checkPair(out, "memTotalKiB", "memAvailableKiB");
      checkPair(out, "swapTotalKiB", "swapFreeKiB");
    }
    pressure(out, "cpu", cpu);
    pressure(out, "io", io);
    pressure(out, "memory", ram);
    return out;
  }

  private static void checkPair(Map<String, Number> out, String total, String free) {
    if (out.containsKey(total) && out.containsKey(free) &&
        out.get(free).longValue() > out.get(total).longValue()) out.remove(free);
  }

  private static void pressure(Map<String, Number> out, String kind, String raw) {
    if (raw == null || raw.length() > 1024) return;
    Set<String> seen = new HashSet<>();
    for (String line : raw.split("\n")) {
      String[] fields = line.trim().split("[ \\t]+");
      if (!"some".equals(fields[0])) continue;
      for (int i = 1; i < fields.length; i++) {
        Matcher m = STALL.matcher(fields[i]);
        if (!m.matches()) continue;
        String key = kind + "Some" + m.group(1);
        double pct = Double.parseDouble(m.group(2));
        if (pct > 100 || !seen.add(key)) out.remove(key);
        else out.put(key, pct);
      }
    }
  }
}
