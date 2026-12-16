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
  private lateinit var capture: Button
  private lateinit var saveCapture: Button
  private lateinit var finishCapture: Button
  private lateinit var sharePressure: Button
  private var nextSample: Runnable? = null
  private var endCapture: Runnable? = null
  private var recording: PressureSeries? = null
  private var completedCsv: String? = null
  private var lastReading: JSONObject? = null
  private lateinit var serviceState: TextView
  private lateinit var testResult: TextView
  private lateinit var target: Button
  private lateinit var buttonTrial: DeviceButtonTrial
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
    label("单次自测或限时采集整机内存和资源等待情况。采样约每秒一次，离开本页即取消。仅检查 Perfetto 文件，不录制系统轨迹。")
    probe = action("启动一次独立进程自测") { beginProbe() }
    val durations = listOf(10, 30, 60)
    val length = android.widget.Spinner(this).apply {
      adapter = android.widget.ArrayAdapter(this@DeviceLabActivity,
        android.R.layout.simple_spinner_dropdown_item, durations.map { "采集 $it 秒" })
    }
    body.addView(length)
    capture = action("开始整机压力采样") { beginProbe(durations.getOrElse(length.selectedItemPosition) { 10 }) }
    finishCapture = action("提前结束并保留读数") { finishRecording() }.apply { isEnabled = false }
    action("停止并丢弃本次自测") { cancelProbe("已手动停止") }
    saveCapture = action("将已完成的采样保存为工作区 CSV") { saveRecording() }.apply { isEnabled = false }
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
      buttonTrial.cancel("已关闭自测服务")
      DeviceLabAccessibilityService.stop()
      refresh()
      serviceState.text = "已停止服务"
    }
    label("单次复测会定位测试按钮，等待 1.2 秒，点击一次并核对计数。只对比该按钮在内存中的绘制结果。再次点复测按钮可停止。")
    action("检查下方按钮") { test(false) }
    action("确认单击下方测试按钮一次") { test(true) }
    val repeatTest = action("启动单次复测（点击一次）") {}
    target = action("测试按钮 · 0 次") {
      if (canRunTest()) {
        counter++
        target.text = "测试按钮 · $counter 次"
      }
    }.apply { id = R.id.device_lab_target }
    testResult = label("点击测试只改变此页的计数").apply { setTextIsSelectable(true) }
    val provide = action("将本次复测结果提供给 MCP") {}
    label("仅在点选后，下一次返回 DSH 的快照才会记录步骤、结果、耗时、尺寸和计数。MCP 可在复测后 60 秒内读取，不包含图像和界面文字。")
    buttonTrial = DeviceButtonTrial(this, target, repeatTest, provide, testResult) { counter }
    target.setOnTouchListener { _, event ->
      if (event.actionMasked == android.view.MotionEvent.ACTION_DOWN) buttonTrial.cancel("手动触碰了测试按钮")
      false
    }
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
    buttonTrial.cancel("自测页已离开前台")
    cancelProbe("页面已离开，已停止自测")
    super.onPause()
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus && ::buttonTrial.isInitialized) buttonTrial.cancel("前台窗口变化")
    if (!hasFocus) cancelProbe("已切换前台窗口，已停止自测")
  }

  override fun onDestroy() {
    buttonTrial.cancel("自测页已关闭")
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
    if (buttonTrial.running) return
    buttonTrial.clearReport()
    refresh()
    val start = SystemClock.elapsedRealtime()
    val result = DeviceLabAccessibilityService.check(this, click).message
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
    capture.isEnabled = probe.isEnabled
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

  private fun saveRecording() {
    val csv = completedCsv ?: return
    val path = ShellState.lastWorkspacePath(this)?.takeIf { it.isNotBlank() }
    if (path == null) {
      probeOutput.text = "没有打开可写工作区，无法保存"
      return
    }
    saveCapture.isEnabled = false
    thread(name = "dsh-pressure-export") {
      val message = runCatching {
        val name = WorkbenchFiles.exportPressure(java.io.File(path).canonicalFile, csv)
        "已保存 $name，可在工作台的指标趋势中打开"
      }.getOrElse { "保存失败，请检查工作区和剩余空间" }
      main.post {
        if (visible() && completedCsv === csv) {
          probeOutput.text = message
          saveCapture.isEnabled = true
        }
      }
    }
  }

  private fun finishRecording() {
    val run = recording ?: return
    if (!session.pending() || !visible() || !ShizukuSupport.inspect(this).canProbe) {
      cancelProbe("没有授权或已离开，读数已丢弃")
      return
    }
    val last = run.last
    if (last == null) {
      cancelProbe("没有可用的压力读数")
      return
    }
    completedCsv = run.asCsv()
    lastReading = last
    saveCapture.isEnabled = true
    sharePressure.isEnabled = true
    cancelProbe("完成 ${run.size} 组读数，可保存 CSV 或仅分享最后一组。" +
      pressureSummary(last.getJSONObject("pressure"), run.firstPressure))
  }

  private fun beginProbe(seconds: Int = 0) {
    if (session.pending() || !visible() || !ShizukuSupport.inspect(this).canProbe) {
      refresh()
      return
    }
    val previous = lastReading?.optJSONObject("pressure")
    capture.isEnabled = false
    if (seconds > 0) {
      saveCapture.isEnabled = false
      completedCsv = null
    }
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
          val service = IDeviceLabProbe.Stub.asInterface(binder)
          val run = if (seconds > 0) PressureSeries() else null
          recording = run
          val begin = SystemClock.elapsedRealtime()
          if (run != null) {
            endCapture = Runnable { if (session.current(id)) finishRecording() }
            main.postDelayed(requireNotNull(endCapture), seconds * 1000L)
          }
          val reader = object : Runnable {
            override fun run() {
              if (!session.current(id)) return
              if (!visible() || !ShizukuSupport.inspect(this@DeviceLabActivity).canProbe) {
                cancelProbe("授权或前台窗口变化，已停止")
                return
              }
              val requested = SystemClock.elapsedRealtime()
              thread(name = "dsh-device-lab") {
                val result = runCatching {
                  val sample = JSONObject(service.sample())
                  val pressure = sample.optJSONObject("pressure") ?: JSONObject()
                  val reading = JSONObject().put("sampledAtMs", System.currentTimeMillis()).put("pressure", pressure)
                    .put("perfettoExecutable", sample.getBoolean("perfettoExecutable"))
                  val perfetto = if (reading.getBoolean("perfettoExecutable")) "存在可执行文件" else "不可用"
                  val message = "独立进程往返 ${SystemClock.elapsedRealtime() - start} ms · ${sample.getString("backend")}\n" +
                    "内核 ${sample.getString("kernel")} · ${sample.getInt("cpuCount")} 核\n" +
                    "内存页 ${sample.getLong("pageBytes")} B · Perfetto $perfetto"
                  Pair(message + pressureSummary(pressure, previous), reading)
                }.getOrNull()
                main.post applyReading@{
                  if (!session.current(id)) return@applyReading
                  main.removeCallbacks(timeout)
                  when {
                    !visible() || !ShizukuSupport.inspect(this@DeviceLabActivity).canProbe -> cancelProbe("已停止，结果已丢弃")
                    result == null -> cancelProbe("独立进程未返回有效结果")
                    run == null -> {
                      lastReading = result.second
                      sharePressure.isEnabled = result.second.getJSONObject("pressure").length() > 0
                      cancelProbe(result.first)
                    }
                    else -> {
                      val now = SystemClock.elapsedRealtime()
                      if (now - begin <= seconds * 1000L) run.add(now - begin, result.second)
                      finishCapture.isEnabled = run.size > 0
                      probeOutput.text = "已采集 ${run.size} 组 · 剩余 ${(seconds - (now - begin) / 1000).coerceAtLeast(0L)} 秒"
                      if (now - begin >= seconds * 1000L) finishRecording()
                      else {
                        main.postDelayed(timeout, 8000L)
                        nextSample?.let { main.postDelayed(it, (1000L - (now - requested)).coerceAtLeast(50L)) }
                      }
                    }
                  }
                }
              }
            }
          }
          nextSample = reader
          reader.run()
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
    nextSample?.let { main.removeCallbacks(it) }
    endCapture?.let { main.removeCallbacks(it) }
    nextSample = null
    endCapture = null
    recording = null
    finishCapture.isEnabled = false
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
