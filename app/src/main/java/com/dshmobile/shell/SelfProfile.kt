package com.dshmobile.shell

import android.app.Activity
import android.app.AlertDialog
import android.content.DialogInterface
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.view.Choreographer
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import java.io.File
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Short, opt-in sample of this foreground Android process only. */
object SelfProfile {
  fun show(activity: Activity, workspace: File) {
    val owner = activity as? LifecycleOwner ?: return
    if (activity.isFinishing || activity.isDestroyed ||
      !owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
    Session(activity, owner, workspace).show()
  }

  private const val DURATION_MS = 10_000L

  private data class Frame(val ms: Long, val intervalMs: Double, val hz: Float?)
  private data class Resources(
    val ms: Long, val cpuMs: Long, val javaMiB: Double, val threads: Int?, val gc: Long?,
  )

  private class Session(
    private val activity: Activity,
    private val owner: LifecycleOwner,
    private val workspace: File,
  ) : DefaultLifecycleObserver, Choreographer.FrameCallback {
    private val main = Handler(Looper.getMainLooper())
    private val ui = Choreographer.getInstance()
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val cancelled = AtomicBoolean()
    private val frames = ArrayList<Frame>(1500) // Only accessed on main until finish.
    private val samples = ArrayList<Resources>(24) // Worker only.
    private var startMs = 0L
    private var previousNs = 0L
    private var recording = false
    private val finishTask = Runnable { finish() }
    private val dialog = AlertDialog.Builder(activity)
      .setTitle("DSH 前台采样 · 10 秒")
      .setMessage(
        "仅采集本应用界面进程的数据，包括主线程帧回调间隔、刷新率、进程 CPU、Java 堆、线程数和 GC 次数。多核 CPU 可超过 100%。\n\n" +
          "回调间隔可用于发现调度延迟，无法直接说明画面渲染耗时。数据不包含其他应用或独立引擎进程。\n\n" +
          "完成后将 CSV 保存在当前工作区。关闭窗口或离开前台会取消采样。"
      )
      .setPositiveButton("开始采样", null)
      .setNegativeButton("取消", null)
      .create()

    fun show() {
      dialog.setOnDismissListener { cancel() }
      dialog.show()
      owner.lifecycle.addObserver(this)
      dialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener {
        if (recording || cancelled.get()) return@setOnClickListener
        it.isEnabled = false
        dialog.setMessage("采样中，请保持应用在前台。关闭此窗口可取消。")
        startMs = SystemClock.elapsedRealtime()
        recording = true
        worker.scheduleWithFixedDelay({
          if (!cancelled.get() && elapsed() <= DURATION_MS) sample()
        }, 0L, 500L, TimeUnit.MILLISECONDS)
        ui.postFrameCallback(this)
        main.postDelayed(finishTask, DURATION_MS)
      }
    }

    override fun onPause(owner: LifecycleOwner) {
      cancel()
      dialog.dismiss()
    }

    private fun cancel() {
      if (!cancelled.compareAndSet(false, true)) return
      recording = false
      ui.removeFrameCallback(this)
      main.removeCallbacks(finishTask)
      worker.shutdownNow()
      owner.lifecycle.removeObserver(this)
    }

    private fun elapsed() = SystemClock.elapsedRealtime() - startMs

    override fun doFrame(frameTimeNanos: Long) {
      if (!recording) return
      val now = elapsed()
      if (now > DURATION_MS) return
      if (previousNs > 0L && frameTimeNanos > previousNs && frames.size < 5000) {
        val hz = dialog.window?.decorView?.display?.refreshRate?.takeIf { it.isFinite() && it > 0 }
        frames.add(Frame(now, (frameTimeNanos - previousNs) / 1_000_000.0, hz))
      }
      previousNs = frameTimeNanos
      ui.postFrameCallback(this)
    }

    private fun sample() {
      val runtime = Runtime.getRuntime()
      val heap = (runtime.totalMemory() - runtime.freeMemory()).coerceAtLeast(0L)
      samples.add(Resources(
        elapsed(), Process.getElapsedCpuTime(), heap / 1048576.0,
        runCatching { File("/proc/self/task").list()?.size }.getOrNull(),
        runCatching { Debug.getRuntimeStat("art.gc.gc-count")?.toLongOrNull() }.getOrNull()
      ))
    }

    private fun finish() {
      if (!recording || !dialog.isShowing || cancelled.get()) return
      recording = false
      ui.removeFrameCallback(this)
      dialog.setMessage("采样完成，正在保存到工作区。")
      worker.execute {
        val message = try {
          val file = save()
          "已保存 ${file.name}\n\n采集到 ${frames.size} 个帧间隔和 ${samples.size} 组进程数据。可在工作台选取该文件查看帧与资源趋势。"
        } catch (_: Exception) {
          "无法保存采样，请检查工作区是否可写以及剩余空间。"
        }
        main.post {
          if (dialog.isShowing && !cancelled.get()) {
            dialog.setMessage(message)
            dialog.getButton(DialogInterface.BUTTON_NEGATIVE).text = "关闭"
          }
        }
      }
      worker.shutdown()
    }

    private fun csvLabel(input: String): String =
      input.replace(Regex("[^A-Za-z0-9. _-]"), "_").take(90)

    @Suppress("DEPRECATION")
    private fun save(): File {
      check(!cancelled.get() && workspace.isDirectory && !Files.isSymbolicLink(workspace.toPath()))
      val root = workspace.canonicalFile
      val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
      val build = csvLabel("DSH-${info.versionName}-${info.versionCode}")
      val device = csvLabel("Android-${Build.VERSION.SDK_INT}-${Build.MODEL}")
      val group = "$build,$device,foreground-dialog"
      val destination = File(root, "dsh-self-${UUID.randomUUID()}.csv")
      val temp = Files.createTempFile(root.toPath(), ".dsh-sampling-", ".part")
      try {
        Files.newBufferedWriter(temp).use { out ->
          out.write("timestampMs,build,device,scenario,source,frameMs,refreshHz,cpuPct,memoryMiB,threads,gcCount\n")
          for (f in frames) {
            out.write("${f.ms},$group,dsh-choreographer,${f.intervalMs},${f.hz ?: ""},,,,\n")
          }
          var last: Resources? = null
          for (s in samples) {
            val prev = last
            val cpu = if (prev != null && s.ms > prev.ms && s.cpuMs >= prev.cpuMs) {
              100.0 * (s.cpuMs - prev.cpuMs) / (s.ms - prev.ms)
            } else null
            val gc = if (prev?.gc != null && s.gc != null && s.gc >= prev.gc) s.gc - prev.gc else null
            out.write("${s.ms},$group,dsh-process-java-heap,,,${cpu ?: ""},${s.javaMiB},${s.threads ?: ""},${gc ?: ""}\n")
            last = s
          }
        }
        check(!cancelled.get() && root == workspace.canonicalFile)
        Files.move(temp, destination.toPath())
        return destination
      } finally {
        Files.deleteIfExists(temp)
      }
    }
  }
}
