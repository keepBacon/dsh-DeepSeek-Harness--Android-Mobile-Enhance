package com.dshmobile.shell

import android.app.Activity
import android.app.AlertDialog
import android.content.DialogInterface
import android.graphics.Color
import android.os.Build
import android.os.Debug
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.view.Choreographer
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import java.io.File
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/** Opt-in, foreground-only sampling. No WebView bridge or overlay permission. */
object SelfProfile {
  // All UI transitions and the single-session guard run on the main thread.
  private var current: Session? = null

  fun show(activity: Activity, workspace: File) = present(activity, workspace, false)
  fun showForeground(activity: Activity, workspace: File) = present(activity, workspace, true)

  private fun present(activity: Activity, workspace: File, interactive: Boolean) {
    val owner = activity as? LifecycleOwner ?: return
    if (activity.isFinishing || activity.isDestroyed ||
      !owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
    if (current != null) {
      Toast.makeText(activity, "已有前台采样，请先停止或取消", Toast.LENGTH_SHORT).show()
      return
    }
    val session = Session(activity, owner, workspace, interactive)
    current = session
    session.choose()
  }

  private class Session(
    private val activity: Activity,
    private val owner: LifecycleOwner,
    private val workspace: File,
    private val interactive: Boolean,
  ) : DefaultLifecycleObserver, Choreographer.FrameCallback {
    private val main = Handler(Looper.getMainLooper())
    private val ui = Choreographer.getInstance()
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private var periodic: ScheduledFuture<*>? = null
    private var chooser: AlertDialog? = null
    private var modal: AlertDialog? = null
    private var panel: LinearLayout? = null
    private var stopButton: Button? = null
    private var data: SelfProfileData? = null
    private var startMs = 0L
    private var nextRateCheck = 0L
    private var refreshRate = 0f
    private val finishTask = Runnable { finish() }
    private val tick = Runnable { updateCountdown() }
    private fun dp(n: Int) = (n * activity.resources.displayMetrics.density + 0.5f).toInt()
    private fun active() = current === this && !activity.isFinishing && !activity.isDestroyed &&
      owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)

    fun choose() {
      val durations = listOf(10, 30, 60)
      val options = RadioGroup(activity).apply {
        orientation = RadioGroup.HORIZONTAL
        for (seconds in durations) {
          addView(RadioButton(activity).apply {
            id = View.generateViewId()
            text = "$seconds 秒"
          }, RadioGroup.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
        }
        check(getChildAt(0).id)
      }
      val details = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(20), dp(8), dp(20), dp(6))
        addView(options)
        addView(TextView(activity).apply {
          text = buildString {
            if (interactive) append("开始后可正常使用 DSH。屏幕侧边的控件可以提前停止并保存，也可以取消。长按停止键可换边。")
            else append("开始后保留采样窗口，适合测量静止时的基线。若要边操作边采样，请从应用设置启动。")
            append("\n\n仅记录 DSH 界面进程的 CPU、Java 堆、线程数、GC 次数和帧回调间隔。CPU 按单核计算，可超过 100%。回调间隔反映调度情况，不能直接代表渲染耗时。")
            append("\n\n工作区「").append(workspace.name).append("」将收到 CSV 文件，含系统版本和设备型号。离开前台会取消采样。")
          }
        })
      }
      val dialog = AlertDialog.Builder(activity)
        .setTitle(if (interactive) "使用 DSH 时采样" else "DSH 静止基线采样")
        .setView(ScrollView(activity).apply { addView(details) })
        .setPositiveButton("开始采样") { _, _ ->
          if (active()) {
            val index = durations.indices.firstOrNull { options.getChildAt(it).id == options.checkedRadioButtonId }
            if (index != null) begin(durations[index])
          }
        }
        .setNegativeButton("取消", null)
        .create()
      chooser = dialog
      dialog.setOnDismissListener {
        chooser = null
        if (data == null) close()
      }
      owner.lifecycle.addObserver(this)
      dialog.show()
    }

    private fun begin(seconds: Int) {
      if (data != null) return
      val run = SelfProfileData(seconds, interactive)
      data = run
      if (interactive) {
        val host = activity.findViewById<View>(android.R.id.content) as? FrameLayout
        if (host == null) {
          close()
          Toast.makeText(activity, "无法显示停止控件，未启动采样", Toast.LENGTH_LONG).show()
          return
        }
        attachControls(host)
      } else {
        val dialog = AlertDialog.Builder(activity).setTitle("静止基线采样")
          .setMessage("准备采样…")
          .setPositiveButton("停止并保存", null)
          .setNegativeButton("取消", null)
          .create()
        modal = dialog
        dialog.setOnDismissListener { close() }
        dialog.show()
        dialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener { finish() }
      }
      startMs = SystemClock.elapsedRealtime()
      periodic = worker.scheduleWithFixedDelay(
        { if (run.collecting() && elapsed() <= run.durationMs) sample(run) },
        0L, SelfProfileData.PERIOD_MS.toLong(), TimeUnit.MILLISECONDS,
      )
      ui.postFrameCallback(this)
      main.postDelayed(finishTask, run.durationMs)
      updateCountdown()
    }

    private fun attachControls(host: FrameLayout) {
      val controls = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        elevation = dp(6).toFloat()
        setBackgroundColor(Color.rgb(16, 69, 74))
      }
      val layout = FrameLayout.LayoutParams(dp(106), ViewGroup.LayoutParams.WRAP_CONTENT).apply {
        gravity = Gravity.CENTER_VERTICAL or Gravity.END
        marginStart = dp(6)
        marginEnd = dp(6)
      }
      fun action(label: String, onTap: () -> Unit) = Button(activity).apply {
        text = label
        textSize = 13f
        isAllCaps = false
        minHeight = dp(48)
        setPadding(dp(4), dp(4), dp(4), dp(4))
        setTextColor(Color.WHITE)
        setBackgroundColor(Color.TRANSPARENT)
        filterTouchesWhenObscured = true
        setOnClickListener { onTap() }
      }
      val stop = action("停止并保存") { finish() }
      stop.setOnLongClickListener {
        val side = if ((layout.gravity and Gravity.END) == Gravity.END) Gravity.START else Gravity.END
        layout.gravity = Gravity.CENTER_VERTICAL or side
        controls.layoutParams = layout
        true
      }
      controls.addView(stop)
      controls.addView(action("取消采样") { close() })
      panel = controls
      stopButton = stop
      host.addView(controls, layout)
    }

    private fun updateCountdown() {
      val run = data ?: return
      if (!run.collecting()) return
      val left = run.durationMs - elapsed()
      if (left <= 0) return finish()
      val seconds = (left + 999) / 1000
      stopButton?.text = "剩余 $seconds 秒\n停止并保存"
      modal?.setMessage("剩余 $seconds 秒，请保持应用在前台。关闭此窗口会取消采样。")
      main.postDelayed(tick, minOf(1000L, left))
    }

    override fun onPause(owner: LifecycleOwner) = close()
    override fun onDestroy(owner: LifecycleOwner) = close()

    private fun stopCallbacks() {
      ui.removeFrameCallback(this)
      main.removeCallbacks(finishTask)
      main.removeCallbacks(tick)
      periodic?.cancel(false)
      periodic = null
    }

    private fun close() {
      if (current !== this) return
      current = null
      data?.cancel()
      stopCallbacks()
      worker.shutdownNow()
      main.removeCallbacksAndMessages(null)
      owner.lifecycle.removeObserver(this)
      chooser?.dismiss()
      modal?.dismiss()
      panel?.let { (it.parent as? ViewGroup)?.removeView(it) }
    }

    private fun elapsed() = SystemClock.elapsedRealtime() - startMs

    override fun doFrame(frameTimeNanos: Long) {
      val run = data ?: return
      if (!run.collecting()) return
      val now = elapsed()
      if (now > run.durationMs) return finish()
      // Avoid a display query at every frame on devices with adaptive refresh.
      if (now >= nextRateCheck) {
        refreshRate = activity.window.decorView.display?.refreshRate ?: 0f
        nextRateCheck = now + 500
      }
      run.frame(now, frameTimeNanos, refreshRate)
      if (!run.frameCapReached()) ui.postFrameCallback(this)
    }

    private fun sample(run: SelfProfileData) {
      val runtime = Runtime.getRuntime()
      val heap = (runtime.totalMemory() - runtime.freeMemory()).coerceAtLeast(0L)
      run.resources(
        elapsed(), Process.getElapsedCpuTime(), heap,
        runCatching { File("/proc/self/task").list()?.size }.getOrNull() ?: -1,
        runCatching { Debug.getRuntimeStat("art.gc.gc-count")?.toLongOrNull() }.getOrNull() ?: -1L,
      )
    }

    @Suppress("DEPRECATION")
    private fun finish() {
      val run = data ?: return
      if (!active()) return close()
      if (!run.finish()) return
      stopCallbacks()
      stopButton?.let { it.isEnabled = false; it.text = "保存中…" }
      modal?.getButton(DialogInterface.BUTTON_POSITIVE)?.visibility = View.GONE
      modal?.setMessage("采样完成，正在保存到工作区。")
      worker.execute {
        val message = try {
          val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
          val file = run.save(workspace, "DSH-" + info.versionName + "-" + info.versionCode,
            "Android-" + Build.VERSION.SDK_INT + "-" + Build.MODEL)
          "已保存 " + file.name + "\n" + run.frameCount() + " 个帧间隔，" + run.sampleCount() + " 组进程数据。" +
            if (run.frameCapReached()) "帧记录已达上限。" else ""
        } catch (_: Exception) {
          "没有可用数据或工作区不可写，未保存采样。"
        }
        main.post {
          if (active()) {
            if (interactive) {
              close()
              Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
            } else {
              modal?.setMessage(message)
              modal?.getButton(DialogInterface.BUTTON_NEGATIVE)?.text = "关闭"
            }
          }
        }
      }
      worker.shutdown()
    }
  }
}
