package com.dshmobile.shell;

import java.io.ByteArrayInputStream;
import java.util.Map;

public final class DevicePressureRegressionTest {
  private static void check(boolean ok) {
    if (!ok) throw new AssertionError("Device pressure contract failed");
  }
  public static void main(String[] args) throws Exception {
    String mem = "MemTotal:  16528640 kB\nMemAvailable:\t4253420 kB\n" +
        "SwapTotal:     0 kB\nSwapFree: 0 kB\nCached: 210000 kB\n";
    String psi = "some avg10=0.01 avg60=2.18 avg300=100.00 total=4567\n" +
        "full avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
    Map<String,Number> map = DevicePressure.parse(mem, psi, psi, psi);
    check(map.size() == 13);
    check(map.get("memTotalKiB").longValue() == 16528640);
    check(map.get("memAvailableKiB").longValue() == 4253420);
    check(map.get("swapTotalKiB").longValue() == 0 && map.get("swapFreeKiB").longValue() == 0);
    for (String prefix : new String[] {"cpu", "io", "memory"}) {
      check(map.get(prefix + "Some10").doubleValue() == 0.01);
      check(map.get(prefix + "Some60").doubleValue() == 2.18);
      check(map.get(prefix + "Some300").doubleValue() == 100);
    }
    check(DevicePressure.parse(null, "", null, null).isEmpty());
    check(DevicePressure.parse("MemTotal: -2 kB\nSwapTotal: 8 MB\nSwapFree: ???\n" +
        "MemAvailable: 99999999999999999999 kB\n", "some avg10=NaN avg60=2e3 avg300=100.1", null,
        "full avg10=0\nsome avg10=1 avg10=2").isEmpty());
    Map<String,Number> limited = DevicePressure.parse(
        "SwapTotal: 1 kB\nSwapFree: 2 kB\nMemTotal: 123 kB\nMemTotal: 124 kB\n",
        null, "some avg60=1.20 avg10=0 total=9", psi + "x".repeat(1025));
    check(limited.size() == 3 && limited.containsKey("swapTotalKiB") &&
          limited.containsKey("ioSome60") && limited.containsKey("ioSome10"));
    check(DevicePressure.bounded(new ByteArrayInputStream(new byte[8192]), 8192).length() == 8192);
    ByteArrayInputStream stream = new ByteArrayInputStream(new byte[4096]);
    check(DevicePressure.bounded(stream, 1024) == null && stream.available() == 4096 - 1025);
    // A kernel with neither PSI nor readable meminfo is valid.
    for (String key : DevicePressure.sample().keySet()) check(map.containsKey(key));
    System.out.println("Device pressure counters, missing data and bounded reads passed");
  }
}
