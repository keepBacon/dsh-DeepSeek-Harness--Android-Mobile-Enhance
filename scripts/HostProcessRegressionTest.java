package com.dshmobile.shell;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.concurrent.TimeUnit;

/** Runs the production process wrapper against real, bounded Linux children. */
public final class HostProcessRegressionTest {
  private static File testDir;
  private static String node;
  private static File preload;
  private static int parentPid;
  private static int parentUid;
  private static int passed;

  public static void main(String[] args) throws Exception {
    testDir = new File(args[0]);
    node = args[1];
    preload = new File(args[2]);
    check(preload.isFile(), "actual APK identity preload must exist");
    parentPid = ManagedHostProcess.parseIdentity(read(new File("/proc/self/stat"))).pid;
    parentUid = readUid(parentPid);

    run("proc command names may contain spaces and parentheses", () -> {
      String actual = read(new File("/proc/self/stat"));
      int begin = actual.indexOf('('), end = actual.lastIndexOf(')');
      ManagedHostProcess.Identity parsed = ManagedHostProcess.parseIdentity(
          actual.substring(0, begin) + "(worker ) (with spaces)" + actual.substring(end + 1));
      check(parsed.pid == parentPid, "parse actual PID");
      check(parsed.startTicks > 0, "parse actual start ticks");
    });

    run("TERM-resistant Host receives real KILL", () -> {
      try (Fixture f = new Fixture(true, true)) {
        f.managed.destroy();
        await(() -> lineCount(f.termLog) >= 1, "first TERM handler");
        // This wrapper deliberately inherits the default Java implementation,
        // reproducing Android's second-TERM destroyForcibly behavior on Linux.
        f.androidLike.destroyForcibly();
        await(() -> lineCount(f.termLog) >= 2, "second TERM handler");
        check(f.real.isAlive(), "two TERM requests do not force an exit");
        f.managed.destroyForcibly();
        check(f.managed.waitFor(3, TimeUnit.SECONDS), "explicit KILL exits Host");
        check(f.signals.calls == 1 && f.signals.lastPid == f.pid, "signal exact owned child");
        check(f.managed.getForceStopStatus().startsWith("SIGKILL sent"), "accurate signal diagnostic");
        check(!f.identity.exists(), "remove identity after confirmed force exit");
        check(f.inheritedCheck.isFile(), "identity preload precedes inherited preloads");
        check(f.descendantCheck.isFile(), "descendant Node does not rewrite Host identity");
      }
    });

    run("normal TERM exit and dead-process no-op", () -> {
      try (Fixture f = new Fixture(false, false)) {
        f.managed.destroy();
        check(f.managed.waitFor(3, TimeUnit.SECONDS), "normal child exits after TERM");
        check(!f.identity.exists(), "normal exit cleans identity");
        write(f.identity, f.originalIdentity);
        f.managed.destroyForcibly();
        check(f.signals.calls == 0, "already-dead child never signalled");
        check(!f.identity.exists(), "dead child removes leftover marker");
      }
    });

    run("missing marker fails closed", () -> {
      try (Fixture f = new Fixture(true, false)) {
        Files.delete(f.identity.toPath());
        reject(f, false);
      }
    });
    run("truncated marker fails closed", () -> {
      try (Fixture f = new Fixture(true, false)) {
        write(f.identity, f.pid + " (node) S " + parentPid);
        reject(f, true);
      }
    });
    run("oversized marker fails closed", () -> {
      try (Fixture f = new Fixture(true, false)) {
        char[] text = new char[5000]; Arrays.fill(text, 'x');
        write(f.identity, new String(text));
        reject(f, true);
      }
    });
    run("changed birth time prevents PID reuse", () -> {
      try (Fixture f = new Fixture(true, false)) {
        long ticks = ManagedHostProcess.parseIdentity(f.originalIdentity).startTicks;
        write(f.identity, replaceSuffix(f.originalIdentity, 19, Long.toString(ticks + 1)));
        reject(f, true);
      }
    });
    run("changed parent prevents signalling", () -> {
      try (Fixture f = new Fixture(true, false)) {
        write(f.identity, replaceSuffix(f.originalIdentity, 1, Integer.toString(parentPid + 1)));
        reject(f, true);
      }
    });
    run("changed UID prevents signalling", () -> {
      try (Fixture f = new Fixture(true, false)) {
        f.signals.uidOverride = parentUid + 1;
        reject(f, true);
      }
    });
    run("app PID cannot be signalled", () -> {
      try (Fixture f = new Fixture(true, false)) {
        write(f.identity, read(new File("/proc/self/stat")));
        reject(f, true);
      }
    });
    run("foreign PID cannot be signalled", () -> {
      try (Fixture f = new Fixture(true, false)) {
        write(f.identity, read(new File("/proc/1/stat")));
        reject(f, true);
      }
    });
    run("negative and group PIDs cannot be signalled", () -> {
      for (int unsafe : new int[] {-1, 0, 1}) {
        try (Fixture f = new Fixture(true, false)) {
          write(f.identity, unsafe + f.originalIdentity.substring(f.originalIdentity.indexOf(' ')));
          reject(f, true);
        }
      }
    });
    run("native signal failure preserves identity and liveness", () -> {
      try (Fixture f = new Fixture(true, false)) {
        f.signals.failKill = true;
        expectFailure(f.managed);
        check(f.signals.calls == 1, "verified native signal attempted");
        check(f.real.isAlive() && f.identity.isFile(), "failed stop retains Host and marker");
        check(f.managed.getForceStopStatus().startsWith("SIGKILL failed"), "failed syscall diagnostic");
      }
    });
    run("signal success alone does not discard live identity", () -> {
      try (Fixture f = new Fixture(true, false)) {
        f.signals.noopKill = true;
        f.managed.destroyForcibly();
        check(!f.managed.waitFor(80, TimeUnit.MILLISECONDS), "still-live child not reported stopped");
        check(f.identity.isFile(), "identity retained until actual exit");
      }
    });
    System.out.println("[DSH] " + passed + " Host process regressions passed: real TERM/KILL, "
        + "preload order/inheritance, identity validation and exit-confirmed cleanup");
  }

  private static final class Fixture implements AutoCloseable {
    final File identity, termLog, inheritedCheck, descendantCheck;
    final Process real;
    final TermOnlyProcess androidLike;
    final RecordingSignals signals;
    final ManagedHostProcess managed;
    final int pid;
    final String originalIdentity;

    Fixture(boolean ignoreTerm, boolean checkInheritance) throws Exception {
      File dir = Files.createTempDirectory(testDir.toPath(), "Host path with spaces ").toFile();
      identity = new File(dir, "host identity.stat");
      termLog = new File(dir, "term.log");
      inheritedCheck = new File(dir, "inherited.ok");
      descendantCheck = new File(dir, "descendant.ok");
      File ready = new File(dir, "ready");
      File privatePreload = new File(dir, "identity preload.cjs");
      Files.copy(preload.toPath(), privatePreload.toPath());
      File laterPreload = new File(dir, "following preload.cjs");
      write(laterPreload,
          "const fs = require('fs');\n"
          + "if (!fs.existsSync(process.env.DSH_TEST_IDENTITY)) throw Error('identity not ready');\n"
          + "if (process.env.DSH_ANDROID_HOST_IDENTITY_FILE !== undefined || "
          + "process.env.DSH_ANDROID_HOST_PARENT_PID !== undefined) throw Error('handshake env leaked');\n"
          + "fs.writeFileSync(process.env.DSH_TEST_INHERITED, 'ok');\n");
      String fixture = "const fs=require('fs');\n"
          + (ignoreTerm ? "process.on('SIGTERM',()=>fs.appendFileSync(process.env.DSH_TEST_TERMS,'TERM\\n'));\n" : "")
          + (checkInheritance
              ? "const before=fs.readFileSync(process.env.DSH_TEST_IDENTITY,'utf8');\n"
                + "const c=require('child_process').spawnSync(process.execPath,['-e','process.exit(0)'],{timeout:2000});\n"
                + "if(c.status!==0) throw Error('descendant preload failed');\n"
                + "if(before!==fs.readFileSync(process.env.DSH_TEST_IDENTITY,'utf8')) throw Error('descendant overwrote identity');\n"
                + "fs.writeFileSync(process.env.DSH_TEST_DESCENDANT,'ok');\n" : "")
          + "fs.writeFileSync(process.env.DSH_TEST_READY,'ready');\n"
          + "setInterval(()=>{},1000);\n";
      ProcessBuilder builder = new ProcessBuilder(node, "-e", fixture);
      builder.redirectErrorStream(true).redirectOutput(new File(dir, "child.log"));
      builder.environment().put("DSH_ANDROID_HOST_IDENTITY_FILE", identity.getAbsolutePath());
      builder.environment().put("DSH_ANDROID_HOST_PARENT_PID", Integer.toString(parentPid));
      builder.environment().put("DSH_TEST_IDENTITY", identity.getAbsolutePath());
      builder.environment().put("DSH_TEST_TERMS", termLog.getAbsolutePath());
      builder.environment().put("DSH_TEST_INHERITED", inheritedCheck.getAbsolutePath());
      builder.environment().put("DSH_TEST_DESCENDANT", descendantCheck.getAbsolutePath());
      builder.environment().put("DSH_TEST_READY", ready.getAbsolutePath());
      builder.environment().put("NODE_OPTIONS", "--require=" + jsonQuote(privatePreload.getAbsolutePath())
          + " --require=" + jsonQuote(laterPreload.getAbsolutePath()));
      real = builder.start();
      try {
        await(() -> ready.isFile() || !real.isAlive(), "Node fixture boot");
        check(ready.isFile() && real.isAlive(), "fixture failed: " + read(new File(dir, "child.log")));
        originalIdentity = read(identity);
        pid = ManagedHostProcess.parseIdentity(originalIdentity).pid;
        androidLike = new TermOnlyProcess(real);
        signals = new RecordingSignals(pid);
        managed = new ManagedHostProcess(androidLike, identity, parentPid, parentUid, signals);
      } catch (Exception | AssertionError failure) {
        stopFixture(real);
        throw failure;
      }
    }

    @Override public void close() throws Exception { stopFixture(real); }
  }

  private static final class RecordingSignals implements ManagedHostProcess.NativeSignals {
    final int allowedPid;
    int calls, lastPid;
    Integer uidOverride;
    boolean failKill, noopKill;
    RecordingSignals(int allowedPid) { this.allowedPid = allowedPid; }
    @Override public int uidOf(int pid) throws Exception {
      return uidOverride == null ? readUid(pid) : uidOverride;
    }
    @Override public void kill(int pid) throws Exception {
      calls++;
      lastPid = pid;
      // Harness guard: even a regression must never signal the JVM or another
      // process. Production verification must reject those before this callback.
      check(pid == allowedPid, "attempted signal outside the fixture child");
      if (failKill) throw new IOException("synthetic native signal failure");
      if (noopKill) return;
      Process kill = new ProcessBuilder("/bin/kill", "-KILL", Integer.toString(pid)).start();
      try {
        check(kill.waitFor(2, TimeUnit.SECONDS) && kill.exitValue() == 0, "native KILL failed");
      } finally { stopFixture(kill); }
    }
  }

  /** Intentionally does not override Process.destroyForcibly(). */
  private static final class TermOnlyProcess extends Process {
    final Process child;
    TermOnlyProcess(Process child) { this.child = child; }
    @Override public OutputStream getOutputStream() { return child.getOutputStream(); }
    @Override public InputStream getInputStream() { return child.getInputStream(); }
    @Override public InputStream getErrorStream() { return child.getErrorStream(); }
    @Override public int waitFor() throws InterruptedException { return child.waitFor(); }
    @Override public boolean waitFor(long n, TimeUnit u) throws InterruptedException { return child.waitFor(n, u); }
    @Override public int exitValue() { return child.exitValue(); }
    @Override public boolean isAlive() { return child.isAlive(); }
    @Override public void destroy() { child.destroy(); }
  }

  private static void reject(Fixture f, boolean markerShouldRemain) throws Exception {
    String before = markerShouldRemain ? read(f.identity) : null;
    expectFailure(f.managed);
    check(f.signals.calls == 0, "invalid identity must not reach native KILL");
    check(f.real.isAlive(), "invalid identity leaves the child managed and alive");
    if (markerShouldRemain) check(before.equals(read(f.identity)), "failed stop preserves marker");
    check(f.managed.getForceStopStatus().startsWith("SIGKILL not sent"), "non-signal diagnostic");
  }

  private static void expectFailure(ManagedHostProcess process) {
    try { process.destroyForcibly(); }
    catch (IllegalStateException expected) { return; }
    throw new AssertionError("unsafe or unavailable forced stop must report failure");
  }

  private static void stopFixture(Process process) throws InterruptedException {
    if (process.isAlive()) process.destroyForcibly();
    check(process.waitFor(2, TimeUnit.SECONDS), "fixture cleanup timed out");
  }

  private static int readUid(int pid) throws IOException {
    for (String line : read(new File("/proc/" + pid + "/status")).split("\\n")) {
      if (line.startsWith("Uid:")) return Integer.parseInt(line.substring(4).trim().split("\\s+")[0]);
    }
    throw new IOException("proc UID unavailable");
  }

  private static String replaceSuffix(String stat, int index, String value) {
    int close = stat.lastIndexOf(')');
    String[] fields = stat.substring(close + 1).trim().split("\\s+");
    fields[index] = value;
    return stat.substring(0, close + 1) + " " + String.join(" ", fields) + "\n";
  }

  private static int lineCount(File file) throws IOException {
    return file.isFile() ? read(file).split("\\n").length : 0;
  }
  private static String jsonQuote(String value) {
    return "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\"";
  }
  private static String read(File file) throws IOException {
    return new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8);
  }
  private static void write(File file, String text) throws IOException {
    Files.write(file.toPath(), text.getBytes(StandardCharsets.UTF_8));
  }
  private static void check(boolean ok, String message) {
    if (!ok) throw new AssertionError(message);
  }
  private interface Test { void run() throws Exception; }
  private interface Condition { boolean get() throws Exception; }
  private static void run(String name, Test test) throws Exception {
    try { test.run(); passed++; }
    catch (Exception | AssertionError failure) { throw new AssertionError(name, failure); }
  }
  private static void await(Condition condition, String label) throws Exception {
    long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(4);
    while (!condition.get()) {
      check(System.nanoTime() < deadline, label + " timed out");
      Thread.sleep(10);
    }
  }
}
