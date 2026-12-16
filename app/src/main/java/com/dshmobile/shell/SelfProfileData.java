package com.dshmobile.shell;

import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InterruptedIOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicReference;

/** Bounded foreground-process measurements. No Android dependencies, tested on the JVM. */
final class SelfProfileData {
  static final int PERIOD_MS = 500;
  private enum State { ACTIVE, FINISHED, WRITING, COMMITTING, SAVED, CANCELLED }
  private final AtomicReference<State> state = new AtomicReference<>(State.ACTIVE);
  final long durationMs;
  private final String scenario;
  // Reuse primitives on the main thread. At 300 Hz for 60 s this occupies 360 KB.
  private final long[] frameMs, intervalNs;
  private final float[] hz;
  private int frames, samples;
  private long previousNs = -1, lastFrameMs = -1;
  private float previousRate;
  private boolean capped;
  private final long[] sampleMs, heap, cpu, gc;
  private final int[] threads;

  SelfProfileData(int seconds, boolean interactive) {
    if (seconds != 10 && seconds != 30 && seconds != 60) {
      throw new IllegalArgumentException("Unsupported recording duration");
    }
    durationMs = seconds * 1000L;
    scenario = interactive ? "foreground-main" : "foreground-dialog";
    frameMs = new long[seconds * 300];
    intervalNs = new long[frameMs.length];
    hz = new float[frameMs.length];
    sampleMs = new long[seconds * 1000 / PERIOD_MS + 1];
    heap = new long[sampleMs.length];
    cpu = new long[sampleMs.length];
    gc = new long[sampleMs.length];
    threads = new int[sampleMs.length];
  }

  boolean collecting() { return state.get() == State.ACTIVE; }
  int frameCount() { return frames; }
  int sampleCount() { return samples; }
  boolean frameCapReached() { return capped; }

  // Frame callbacks and finish run on the main thread. Reject timestamps that
  // move backwards. A refresh-rate transition has no single reliable budget.
  void frame(long elapsedMs, long nanos, float rate) {
    if (!collecting() || elapsedMs < 0 || elapsedMs > durationMs || elapsedMs < lastFrameMs ||
        nanos < 0 || nanos <= previousNs) return;
    if (frames == frameMs.length) { capped = true; return; }
    if (previousNs >= 0) {
      frameMs[frames] = elapsedMs;
      intervalNs[frames] = nanos - previousNs;
      if (rate == previousRate && rate > 0 && rate <= 2000) hz[frames] = rate;
      frames++;
    }
    lastFrameMs = elapsedMs;
    previousNs = nanos;
    previousRate = rate;
  }

  // Resource counters and export share a single background worker. A negative
  // counter means unavailable. No process data are collected here or persisted
  // until the caller explicitly starts a session.
  synchronized void resources(long ms, long cpuMs, long heapBytes, int threadCount, long gcCount) {
    if (!collecting() || ms < 0 || ms > durationMs || samples == sampleMs.length ||
        (samples > 0 && ms <= sampleMs[samples - 1])) return;
    sampleMs[samples] = ms;
    heap[samples] = heapBytes;
    cpu[samples] = cpuMs;
    threads[samples] = threadCount;
    gc[samples] = gcCount;
    samples++;
  }

  synchronized boolean finish() { return state.compareAndSet(State.ACTIVE, State.FINISHED); }

  void cancel() {
    State s;
    do {
      s = state.get();
      if (s == State.SAVED || s == State.COMMITTING || s == State.CANCELLED) return;
    } while (!state.compareAndSet(s, State.CANCELLED));
  }

  private void checkWriting() throws IOException {
    if (state.get() != State.WRITING || Thread.currentThread().isInterrupted()) {
      throw new InterruptedIOException("Recording cancelled");
    }
  }

  private static String label(String value) {
    return value.substring(0, Math.min(90, value.length())).replaceAll("[^A-Za-z0-9. _-]", "_");
  }

  private void write(BufferedWriter out, String group) throws IOException {
    out.write("timestampMs,build,device,scenario,source,frameMs,refreshHz,cpuPct,memoryMiB,threads,gcCount\n");
    int f = 0, s = 0;
    while (f < frames || s < samples) {
      if (((f + s) & 63) == 0) checkWriting();
      if (s == samples || (f < frames && frameMs[f] <= sampleMs[s])) {
        String refresh = hz[f] > 0 ? Float.toString(hz[f]) : "";
        out.write(frameMs[f] + group + "dsh-choreographer," + intervalNs[f] / 1_000_000.0 +
            "," + refresh + ",,,,\n");
        f++;
      } else {
        String usage = "", delta = "";
        if (s > 0 && cpu[s - 1] >= 0 && cpu[s] >= cpu[s - 1]) {
          usage = Double.toString(100.0 * (cpu[s] - cpu[s - 1]) / (sampleMs[s] - sampleMs[s - 1]));
        }
        if (s > 0 && gc[s - 1] >= 0 && gc[s] >= gc[s - 1]) {
          delta = Long.toString(gc[s] - gc[s - 1]);
        }
        out.write(sampleMs[s] + group + "dsh-process-java-heap,,," + usage + "," +
            (heap[s] >= 0 ? Double.toString(heap[s] / 1048576.0) : "") + "," +
            (threads[s] > 0 ? Integer.toString(threads[s]) : "") + "," + delta + "\n");
        s++;
      }
    }
  }

  File save(File workspace, String build, String device) throws IOException {
    if (!state.compareAndSet(State.FINISHED, State.WRITING)) {
      throw new IOException("Session closed or already saved");
    }
    Path dir = workspace.toPath();
    if (!dir.isAbsolute() || dir.getParent() == null || !Files.isDirectory(dir) ||
        !dir.equals(dir.toRealPath()) || frames + samples == 0) {
      throw new IOException("No samples or invalid workspace");
    }
    checkWriting();
    Path destination = dir.resolve("dsh-self-" + UUID.randomUUID() + ".csv");
    Path temp = Files.createTempFile(dir, ".dsh-sampling-", ".part");
    try {
      try (BufferedWriter out = Files.newBufferedWriter(temp)) {
        write(out, "," + label(build) + "," + label(device) + "," + scenario + ",");
      }
      checkWriting();
      if (!dir.equals(dir.toRealPath()) || Files.isSymbolicLink(temp) ||
          !state.compareAndSet(State.WRITING, State.COMMITTING)) {
        throw new IOException("Workspace changed or session cancelled");
      }
      Files.move(temp, destination); // Same directory, no replacement.
      state.set(State.SAVED);
      return destination.toFile();
    } finally {
      Files.deleteIfExists(temp);
    }
  }
}
