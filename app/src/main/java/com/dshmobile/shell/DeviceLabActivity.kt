package com.dshmobile.shell

import android.app.Activity
import android.app.KeyguardManager
import android.content.ComponentName
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Rect
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.TypedValue
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import rikka.shizuku.Shizuku
import kotlin.concurrent.thread

/** Standalone native UI. No permission prompt, probe or control action runs on entry. */
class DeviceLabActivity : Activity() {
  private val main = Handler(Looper.getMainLooper())
  private lateinit var body: LinearLayout
  private lateinit var profile: TextView
  private lateinit var permission: TextView
  private lateinit var request: Button
  private lateinit var probe: Button
  private lateinit var probeOutput: TextView
  private lateinit var sharePressure: Button
  private var lastReading: JSONObject? = null
  private lateinit var serviceState: TextView
  private lateinit var testResult: TextView
  private lateinit var target: Button
  private lateinit var disable: Button
  private var foreground = false
  private var counter = 0
  private val session = DeviceLabPolicy.Request()
  private var connection: ServiceConnection? = null
  private val args by lazy {
    Shizuku.UserServiceArgs(ComponentName(this, DeviceLabProbe::class.java))
      .daemon(false).processNameSuffix("dsh_lab").tag("device-lab").version(2)
  }
  private val received = Shizuku.OnBinderReceivedListener { refresh() }
  private val died = Shizuku.OnBinderDeadListener {
    cancelProbe("Shizuku 连接已断开，请重新自测")
    refresh()
  }
  private val permissionResult = Shizuku.OnRequestPermissionResultListener { code, result ->
    if (code == REQUEST_CODE) {
      val granted = result == PackageManager.PERMISSION_GRANTED
      ShizukuSupport.recordPermission(this, granted)
      if (!granted) cancelProbe("未获授权，已停止")
      probeOutput.text = if (granted) "已授权，可手动启动一次自测" else "未获授权，其他功能仍可使用"
      refresh()
    }
  }
  private val timeout = Runnable { cancelProbe("超过 8 秒，已停止。请检查 Shizuku 服务状态") }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    title = "DSH 设备自测"
    val pad = (resources.displayMetrics.density * 18).toInt()
    body = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(pad, pad, pad, pad)
    }
    setContentView(ScrollView(this).apply { addView(body) })
    action("返回 DSH") { finish() }
    label("设备自测", 26f)
    label("两项服务均可选，离开本页即停止自测。设备信息只在本机读取。")
    profile = label("")
    action("刷新设备与授权状态") { refresh() }

    label("Shizuku", 21f)
    permission = label("")
    request = action("申请 Shizuku 授权") {
      if (!visible() || !ShizukuSupport.inspect(this).canRequest) {
        refresh()
      } else {
        runCatching { Shizuku.requestPermission(REQUEST_CODE) }
          .onFailure { probeOutput.text = "申请失败，请检查服务后重试" }
      }
    }
    label("每次只读一次整机内存和资源等待情况，并检查内核和 Perfetto 文件。不会录制轨迹或运行命令。")
    probe = action("启动一次独立进程自测") { beginProbe() }
    action("停止独立进程自测") { cancelProbe("已手动停止") }
    probeOutput = label("尚未自测").apply { setTextIsSelectable(true) }
    sharePressure = action("将本次压力读数提供给 MCP") {
      val reading = lastReading
      if (reading != null && visible() && ShizukuSupport.inspect(this).canProbe &&
          System.currentTimeMillis() - reading.optLong("sampledAtMs") in 0L..60000L) {
        AndroidLab.offerPressure(reading)
        sharePressure.text = "已选择，返回 DSH 后可查询"
      } else {
        sharePressure.text = "读数已失效，请重新自测"
      }
      sharePressure.isEnabled = false
    }.apply { isEnabled = false }
    label("仅在点选后，下一次返回 DSH 的设备快照才会保存这组整机读数。MCP 客户端可在采样后 60 秒内通过 shizuku_status 读取。")

    label("无障碍自测", 21f)
    label(getString(R.string.device_lab_accessibility_description))
    serviceState = label("")
    action("打开系统无障碍设置") {
      runCatching { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
        .onFailure { serviceState.text = "无法打开，请从系统设置进入无障碍菜单" }
    }
    disable = action("关闭 DSH 自测服务") {
      DeviceLabAccessibilityService.stop()
      refresh()
      testResult.text = "已停止服务"
    }
    action("检查下方按钮") { test(false) }
    action("确认单击下方测试按钮一次") { test(true) }
    target = action("测试按钮 · 0 次") {
      if (canRunTest()) {
        counter++
        target.text = "测试按钮 · $counter 次"
      }
    }.apply { id = R.id.device_lab_target }
    testResult = label("点击测试只改变此页的计数")
    Shizuku.addBinderReceivedListenerSticky(received, main)
    Shizuku.addBinderDeadListener(died, main)
    Shizuku.addRequestPermissionResultListener(permissionResult, main)
  }

  private fun action(label: String, block: () -> Unit): Button {
    val button = Button(this).apply {
      text = label
      isAllCaps = false
      filterTouchesWhenObscured = true
      setOnClickListener { block() }
    }
    body.addView(button, LinearLayout.LayoutParams(-1, -2))
    return button
  }

  private fun label(value: String, sp: Float = 15f): TextView {
    val line = TextView(this).apply {
      text = value
      setTextSize(TypedValue.COMPLEX_UNIT_SP, sp)
      setTextColor(0xff183346.toInt())
      setLineSpacing(3f, 1.1f)
      setPadding(4, if (sp > 16) 28 else 14, 4, 14)
    }
    body.addView(line)
    return line
  }

  override fun onResume() {
    super.onResume()
    foreground = true
    refresh()
  }

  override fun onPause() {
    foreground = false
    cancelProbe("页面已离开，已停止自测")
    super.onPause()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus) cancelProbe("已切换前台窗口，已停止自测")
  }

  override fun onDestroy() {
    cancelProbe("已停止")
    Shizuku.removeBinderReceivedListener(received)
    Shizuku.removeBinderDeadListener(died)
    Shizuku.removeRequestPermissionResultListener(permissionResult)
    main.removeCallbacksAndMessages(null)
    super.onDestroy()
  }

  private fun visible() = foreground && hasWindowFocus() && !isFinishing && !isDestroyed &&
    getSystemService(KeyguardManager::class.java)?.isKeyguardLocked == false

  internal fun canRunTest() = visible() && target.isShown && target.getGlobalVisibleRect(Rect())

  private fun test(click: Boolean) {
    refresh()
    val start = SystemClock.elapsedRealtime()
    val result = DeviceLabAccessibilityService.check(this, click)
    val elapsed = SystemClock.elapsedRealtime() - start
    val visibleArea = Rect()
    val area = if (canRunTest() && target.getGlobalVisibleRect(visibleArea)) {
      val density = resources.displayMetrics.density
      val width = (visibleArea.width() / density).toInt()
      val height = (visibleArea.height() / density).toInt()
      val clipped = visibleArea.width() < target.width || visibleArea.height() < target.height
      "　可见区域 $width × $height dp" + if (clipped) "（部分被裁剪）" else ""
    } else ""
    testResult.text = "$result\n检查请求用时 $elapsed ms$area"
  }

  private fun refresh() {
    if (!foreground || isFinishing || isDestroyed) return
    val info = ShizukuSupport.deviceProfile(this)
    profile.text = buildString {
      append("Android ${info.optString("android")} · API ${info.optInt("sdk")}")
      append(" · ${info.optJSONArray("abis")?.optString(0)}\n")
      append("${info.optInt("widthPx")} × ${info.optInt("heightPx")} px · ${info.optString("refreshHz", "—")} Hz\n")
      append("可用 / 总内存  ${info.optString("availableMiB", "—")} / ${info.optString("totalMiB", "—")} MiB\n")
      append("应用堆上限  ${info.optString("appHeapMiB", "—")} MiB")
      if (info.optBoolean("lowMemory")) append(" · 内存不足")
      if (info.optBoolean("powerSave")) append(" · 省电模式")
    }
    val state = ShizukuSupport.inspect(this)
    if (!state.canProbe) {
      lastReading = null
      sharePressure.isEnabled = false
      AndroidLab.clearPressure()
    }
    if (!state.canProbe && session.pending()) {
      cancelProbe("授权或服务状态已变化，已停止")
      return
    }
    permission.text = state.message
    request.isEnabled = state.canRequest
    probe.isEnabled = state.canProbe && !session.pending()
    val enabled = DeviceLabAccessibilityService.connected
    serviceState.text = if (enabled) "服务已连接，等待手动自测" else "服务未连接"
    disable.isEnabled = enabled
  }

  private fun pressureSummary(current: JSONObject, previous: JSONObject?): String = buildString {
    fun mib(name: String) = if (current.has(name)) (current.getLong(name) / 1024).toString() else "—"
    fun psi(key: String, seconds: Int): String {
      val percent = current.optDouble(key + seconds)
      return if (percent.isFinite()) "%.2f%%".format(java.util.Locale.ROOT, percent) else "—"
    }
    append("\n可用 / 总内存  ${mib("memAvailableKiB")} / ${mib("memTotalKiB")} MiB")
    if (previous != null && previous.has("memAvailableKiB") && current.has("memAvailableKiB")) {
      val diff = (current.getLong("memAvailableKiB") - previous.getLong("memAvailableKiB")) / 1024
      append("（较上次 ${if (diff > 0) "+" else ""}$diff MiB）")
    }
    append("\n可用 / 总交换空间  ${mib("swapFreeKiB")} / ${mib("swapTotalKiB")} MiB")
    append("\n整机资源等待占比（PSI some）\n近 10 / 60 / 300 秒，— 表示不可读")
    for ((key, title) in listOf("cpuSome" to "CPU", "memorySome" to "内存", "ioSome" to "I/O")) {
      append("\n$title  " + listOf(10, 60, 300).joinToString(" / ") { psi(key, it) })
    }
  }

  private fun beginProbe() {
    if (session.pending() || !visible() || !ShizukuSupport.inspect(this).canProbe) {
      refresh()
      return
    }
    val previous = lastReading?.optJSONObject("pressure")
    sharePressure.isEnabled = false
    sharePressure.text = "将本次压力读数提供给 MCP"
    AndroidLab.clearPressure()
    val id = session.begin()
    val start = SystemClock.elapsedRealtime()
    probeOutput.text = "连接独立进程中…"
    probe.isEnabled = false
    val listener = object : ServiceConnection {
      override fun onServiceConnected(name: ComponentName, binder: IBinder) {
        main.post {
          if (!session.current(id)) return@post
          if (!visible() || !ShizukuSupport.inspect(this@DeviceLabActivity).canProbe) {
            cancelProbe("授权或前台窗口变化，已停止")
            return@post
          }
          thread(name = "dsh-device-lab") {
            val result = runCatching {
              val raw = IDeviceLabProbe.Stub.asInterface(binder).sample()
              val sample = JSONObject(raw)
              val elapsed = SystemClock.elapsedRealtime() - start
              val perfetto = if (sample.getBoolean("perfettoExecutable")) "存在可执行文件" else "不可用"
              val pressure = sample.optJSONObject("pressure") ?: JSONObject()
              val reading = JSONObject().put("sampledAtMs", System.currentTimeMillis()).put("pressure", pressure)
              val message = "独立进程往返 $elapsed ms · ${sample.getString("backend")}\n" +
                "内核 ${sample.getString("kernel")} · ${sample.getInt("cpuCount")} 核\n" +
                "内存页 ${sample.getLong("pageBytes")} B · Perfetto $perfetto"
              Pair(message + pressureSummary(pressure, previous), reading)
            }.getOrNull()
            main.post {
              if (session.current(id)) {
                when {
                  !visible() || !ShizukuSupport.inspect(this@DeviceLabActivity).canProbe -> cancelProbe("已停止，结果已丢弃")
                  result == null -> cancelProbe("独立进程未返回有效结果")
                  else -> {
                    lastReading = result.second
                    sharePressure.isEnabled = result.second.getJSONObject("pressure").length() > 0
                    cancelProbe(result.first)
                  }
                }
              }
            }
          }
        }
      }

      override fun onServiceDisconnected(name: ComponentName) {
        main.post { if (session.current(id)) cancelProbe("独立进程已断开") }
      }
    }
    connection = listener
    main.postDelayed(timeout, 8000L)
    runCatching { Shizuku.bindUserService(args, listener) }
      .onFailure { cancelProbe("无法启动独立进程，请检查授权") }
  }

  private fun cancelProbe(message: String) {
    if (!session.pending()) return
    session.cancel()
    main.removeCallbacks(timeout)
    val previous = connection
    connection = null
    if (previous != null) runCatching { Shizuku.unbindUserService(args, previous, true) }
    probeOutput.text = message
    refresh()
  }

  private companion object {
    const val REQUEST_CODE = 6810
  }
}
