package com.dshmobile.shell

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Rect
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.WindowManager
import android.widget.Button
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject

/** A fixed, foreground-only test. The only action goes through the service's single-button checks. */
internal class DeviceButtonTrial(
  private val activity: DeviceLabActivity,
  private val target: Button,
  private val toggle: Button,
  private val share: Button,
  private val output: TextView,
  private val count: () -> Int,
) {
  private val handler = Handler(Looper.getMainLooper())
  private val tick = Runnable { advance() }
  private var trial: DeviceLabPolicy.Trial? = null
  private var report: JSONObject? = null
  private var baseline: Drawing? = null
  private var initial = 0
  private var epoch = 0L
  private var step = 0
  private var started = 0L
  private var rows = JSONArray()
  private val lines = StringBuilder()
  private val ids = listOf("query", "wait", "click", "counter", "verify")
  private val titles = listOf("定位测试按钮", "等待页面稳定", "请求单击", "核对计数", "复查按钮")
  private val launchLabel = toggle.text
  private val shareLabel = share.text

  val running get() = trial != null

  init {
    toggle.setOnClickListener {
      if (running) cancel("已手动停止") else begin()
    }
    share.isEnabled = false
    share.setOnClickListener {
      val summary = report ?: return@setOnClickListener
      share.text = if (System.currentTimeMillis() - summary.optLong("sampledAtMs") in 0L..60000L) {
        AndroidLab.offerUiRun(summary)
        "已选择，返回 DSH 后可查询"
      } else "报告已过期，请重新复测"
      share.isEnabled = false
    }
  }

  fun cancel(reason: String) {
    if (running) record(false, reason)
  }

  fun clearReport() {
    report = null
    share.isEnabled = false
    share.text = shareLabel
  }

  private fun ready(): Boolean {
    val bounds = Rect()
    return activity.canRunTest() && target.isEnabled && target.isClickable &&
      target.getGlobalVisibleRect(bounds) && bounds.width() == target.width &&
      bounds.height() == target.height && DeviceLabAccessibilityService.connected &&
      DeviceLabAccessibilityService.epoch == epoch
  }

  private fun begin() {
    epoch = DeviceLabAccessibilityService.epoch
    initial = count()
    started = SystemClock.elapsedRealtime()
    rows = JSONArray()
    step = 0
    clearReport()
    lines.clear()
    trial = DeviceLabPolicy.Trial(started, epoch, initial)
    if (!ready()) return cancel("请先启用自测服务，并让整个测试按钮保持可见")
    val query = DeviceLabAccessibilityService.check(activity, false)
    if (!query.passed) return cancel(query.message)
    if (!ready()) return cancel("按钮或连接已变化")
    baseline = drawButton()
    if (!running) return
    record(true, "已找到唯一目标，计数 $initial")
    // Even a slow binder query must leave the whole cancellation interval available.
    trial = DeviceLabPolicy.Trial(started, epoch, initial)
    toggle.text = "停止复测"
    handler.postDelayed(tick, 60L)
  }

  private fun advance() {
    val current = trial ?: return
    val now = SystemClock.elapsedRealtime()
    when (current.poll(now, DeviceLabAccessibilityService.epoch, ready(), count())) {
      DeviceLabPolicy.Trial.Action.CLICK -> {
        record(true, "计数与连接保持稳定")
        if (!ready() || count() != initial) return cancel("页面已变化，未发出点击")
        val result = DeviceLabAccessibilityService.check(activity, true)
        if (!result.passed) return cancel(result.message)
        record(true, "系统已接受，等待回调")
      }
      DeviceLabPolicy.Trial.Action.VERIFY -> {
        record(true, "$initial → ${count()}，稳定至少 300 ms")
        val result = DeviceLabAccessibilityService.check(activity, false)
        if (!result.passed) return cancel(result.message)
        if (!ready() || count() != initial + 1) return cancel("复查期间按钮或计数变化")
        val before = baseline
        val after = if (before == null) null else drawButton()
        val changed = if (before != null && after != null && before.width == after.width &&
          before.height == after.height) DeviceLabPolicy.changedPixels(before.pixels, after.pixels) else -1
        val total = before?.pixels?.size ?: 0
        val note = if (changed >= 0) "控件绘制像素变化 $changed / $total（可能含动画）"
          else "控件绘制不可用或尺寸改变，跳过像素对比"
        return record(true, "仍可点击。$note", changed, total)
      }
      DeviceLabPolicy.Trial.Action.UNEXPECTED -> return cancel("计数异常，初始 $initial，当前 ${count()}")
      DeviceLabPolicy.Trial.Action.EXPIRED -> return cancel("等待超时，未重试点击")
      DeviceLabPolicy.Trial.Action.LOST -> return cancel("服务、前台窗口或可见区域已变化")
      DeviceLabPolicy.Trial.Action.STOPPED -> return
      DeviceLabPolicy.Trial.Action.WAIT -> Unit
    }
    if (trial === current) handler.postDelayed(tick, 60L)
  }

  private fun record(passed: Boolean, message: String, changed: Int = -1, total: Int = 0) {
    if (!running) return
    val now = SystemClock.elapsedRealtime()
    val elapsed = now - started
    val row = JSONObject().put("name", ids[step]).put("passed", passed)
      .put("elapsedMs", elapsed).put("count", count())
    if (passed && (step == 0 || step == ids.lastIndex)) {
      val density = target.resources.displayMetrics.density
      val width = (target.width / density).toInt()
      val height = (target.height / density).toInt()
      row.put("widthDp", width).put("heightDp", height)
      if (step == 0) lines.append("device_lab_target　$width × $height dp\n")
    }
    if (changed >= 0) row.put("changedPixels", changed).put("totalPixels", total)
    rows.put(row)
    lines.append("${step + 1}. ${titles[step]}　$elapsed ms\n$message\n")
    step++
    started = now
    if (passed && step < ids.size) {
      output.text = lines.toString() + "正在${titles[step]}…"
      return
    }
    handler.removeCallbacks(tick)
    trial?.cancel()
    trial = null
    baseline = null
    toggle.text = launchLabel
    val status = if (passed) "复测通过" else "复测在第 $step 步停止"
    output.text = "$status\n$lines"
    // Exclude user-facing text, pixels and identifiers from the optional MCP payload.
    report = JSONObject().put("sampledAtMs", System.currentTimeMillis())
      .put("passed", passed).put("steps", rows)
    share.isEnabled = true
  }

  private data class Drawing(val width: Int, val height: Int, val pixels: IntArray)

  private fun drawButton(): Drawing? {
    if ((activity.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE) != 0) return null
    if (!ready() || target.id != R.id.device_lab_target) return null
    return runCatching {
      val w = target.width.coerceIn(1, 360)
      val h = target.height.coerceIn(1, 128)
      val frame = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
      try {
        val canvas = Canvas(frame)
        canvas.scale(w.toFloat() / target.width, h.toFloat() / target.height)
        target.draw(canvas)
        val pixels = IntArray(w * h)
        frame.getPixels(pixels, 0, w, 0, 0, w, h)
        Drawing(target.width, target.height, pixels)
      } finally { frame.recycle() }
    }.getOrNull()
  }
}
