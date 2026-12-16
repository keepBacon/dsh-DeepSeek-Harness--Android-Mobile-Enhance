package com.dshmobile.shell

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.*
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Native controls are private to Android. There is no extra WebView bridge. */
object AndroidLab {
  private const val PREF = "analysis-options"
  private val busy = AtomicBoolean()
  private val sampling = AtomicBoolean()
  // Only populated by an explicit tap on a completed reading. Consume once
  // on the next DSH foreground refresh, never request a measurement over MCP.
  private val nextUiRun = java.util.concurrent.atomic.AtomicReference<String?>(null)
  internal fun offerUiRun(value: JSONObject) { nextUiRun.set(value.toString()) }
  private val nextPressure = java.util.concurrent.atomic.AtomicReference<String?>(null)
  internal fun offerPressure(value: JSONObject) { nextPressure.set(value.toString()) }
  internal fun clearPressure() { nextPressure.set(null) }

  private fun folder(home: File): File {
    val directory = File(home, ".dsh-android-lab")
    require(!Files.isSymbolicLink(directory.toPath()) &&
      (directory.isDirectory || directory.mkdirs() || directory.isDirectory)) { "无法使用私有分析目录" }
    return directory
  }

  private fun save(home: File, name: String, data: JSONObject) {
    val dir = folder(home)
    val temp = File.createTempFile("lab-", ".tmp", dir)
    try {
      temp.writeText(data.toString())
      Files.move(temp.toPath(), File(dir, name).toPath(),
        StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    } finally { temp.delete() }
  }

  private fun load(home: File, name: String) = runCatching {
    val f = File(folder(home), name)
    require(!Files.isSymbolicLink(f.toPath()) && f.length() in 1L..65536L)
    JSONObject(f.readText())
  }.getOrElse { JSONObject() }

  fun refresh(context: Context, home: File) {
    if (!sampling.compareAndSet(false, true)) return
    val app = context.applicationContext
    Thread {
      try {
        val snapshot = ShizukuSupport.statusJson(app)
        val now = System.currentTimeMillis()
        val uiRun = nextUiRun.getAndSet(null)?.let { JSONObject(it) }
        if (uiRun != null && now - uiRun.optLong("sampledAtMs") in 0L..60000L) {
          snapshot.put("sharedUiRun", uiRun)
        }
        val reading = nextPressure.getAndSet(null)?.let { JSONObject(it) }
        if (reading != null && snapshot.getJSONObject("shizuku").optBoolean("canProbe") &&
            now - reading.optLong("sampledAtMs") in 0L..60000L) {
          snapshot.put("sharedPressure", reading)
        }
        save(home, "device.json", snapshot.put("sampledAtMs", now))
      } catch (_: Exception) {
        // An old sample is explicitly marked as stale in the MCP response.
      } finally { sampling.set(false) }
    }.start()
  }

  fun enabled(context: Context) =
    context.getSharedPreferences(PREF, Context.MODE_PRIVATE).getBoolean("workbench", false)

  fun controls(activity: Activity, home: File, root: LinearLayout, showWorkbench: () -> Unit) {
    val prefs = activity.getSharedPreferences(PREF, Context.MODE_PRIVATE)
    val launch = Button(activity).apply {
      text = "打开 APK 分析工作台"
      visibility = if (enabled(activity)) View.VISIBLE else View.GONE
      setOnClickListener { if (enabled(activity)) showWorkbench() }
    }
    root.addView(CheckBox(activity).apply {
      text = "显示 APK 分析工作台入口（即时生效）"
      isChecked = enabled(activity)
      setOnCheckedChangeListener { _, checked ->
        prefs.edit().putBoolean("workbench", checked).apply()
        launch.visibility = if (checked) View.VISIBLE else View.GONE
      }
    })
    root.addView(launch)
    root.addView(Button(activity).apply {
      text = "设备实验室 · Shizuku 与无障碍"
      setOnClickListener { activity.startActivity(Intent(activity, DeviceLabActivity::class.java)) }
    })
    root.addView(Button(activity).apply {
      text = "浏览器 · 本机或云端"
      setOnClickListener { browserSettings(activity, home) }
    })
    root.addView(CheckBox(activity).apply {
      text = "按需加载 APK 和性能工具（下次启动引擎生效）"
      isChecked = load(home, "options.json").optBoolean("compact")
      setOnCheckedChangeListener { button, checked ->
        try { save(home, "options.json", JSONObject().put("compact", checked)) }
        catch (_: Exception) {
          button.setOnCheckedChangeListener(null)
          button.isChecked = !checked
          button.isEnabled = false
          Toast.makeText(activity, "无法保存，请重新打开设置", Toast.LENGTH_LONG).show()
        }
      }
    })
  }

  private fun browserSettings(activity: Activity, home: File) {
    val current = load(home, "browser.json")
    val form = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      val pad = (18 * resources.displayMetrics.density).toInt()
      setPadding(pad, pad / 2, pad, 0)
    }
    val modes = RadioGroup(activity)
    val values = listOf("off", "local", "cloud")
    for ((i, label) in listOf("关闭", "本机 Chromium", "自有云端 Playwright").withIndex()) {
      modes.addView(RadioButton(activity).apply { id = View.generateViewId(); text = label })
      if (values[i] == current.optString("mode", "off")) modes.check(modes.getChildAt(i).id)
    }
    fun selected() = values.getOrNull(modes.indexOfChild(modes.findViewById<View>(modes.checkedRadioButtonId))) ?: "off"
    form.addView(modes)
    val site = EditText(activity).apply {
      hint = "允许访问的网站，如 https://example.org"
      setText(current.optString("origin"))
      setSingleLine()
    }
    val endpoint = EditText(activity).apply {
      hint = "Playwright 服务器 wss://…"
      setText(current.optString("endpoint"))
      setSingleLine()
    }
    form.addView(site)
    form.addView(endpoint)
    form.addView(TextView(activity).apply {
      text = "需要可用的 playwright-core 组件。本机模式需要独立 Chromium。云端模式会向指定服务器发送页面地址。仅允许一个 HTTPS 网站，不传递当前浏览器的登录数据。两种模式不会自动切换。"
    })
    fun visibleFields() {
      site.visibility = if (selected() == "off") View.GONE else View.VISIBLE
      endpoint.visibility = if (selected() == "cloud") View.VISIBLE else View.GONE
    }
    modes.setOnCheckedChangeListener { _, _ -> visibleFields() }
    visibleFields()
    val dialog = AlertDialog.Builder(activity).setTitle("浏览器运行位置")
      .setView(ScrollView(activity).apply { addView(form) })
      .setNegativeButton("取消", null).setPositiveButton("保存", null).show()
    dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
      try {
        val mode = selected()
        val data = JSONObject().put("mode", mode)
        fun url(field: EditText, scheme: String): Uri {
          val raw = field.text.toString().trim()
          val parsed = Uri.parse(raw)
          require(raw.length in 1..2048 && raw.none { it.isWhitespace() || it == '\\' } &&
            parsed.scheme == scheme && !parsed.host.isNullOrBlank() && parsed.userInfo == null &&
            parsed.query == null && parsed.fragment == null) { "请填写有效的 $scheme 地址，去掉用户信息、查询参数和片段" }
          return parsed
        }
        if (mode != "off" && site.text.isNotBlank()) {
          val target = url(site, "https")
          require(target.path.isNullOrEmpty() || target.path == "/") { "网站只填写协议和域名，可包含端口" }
          data.put("origin", target.toString().trimEnd('/'))
        }
        if (mode == "cloud") data.put("endpoint", url(endpoint, "wss").toString())
        save(home, "browser.json", data)
        dialog.dismiss()
      } catch (e: Exception) { Toast.makeText(activity, e.message ?: "保存失败", Toast.LENGTH_LONG).show() }
    }
  }

  /** One process per native request. Private files keep stdout independent of runtime warnings.
   * The runner re-checks file confinement and tool membership before invoking the backend. */
  fun run(context: Context, engine: EngineManager, workspace: File, name: String, args: JSONObject): JSONObject {
    check(enabled(context)) { "请先开启 APK 工作台" }
    check(!ShellState.safeModeEnabled(context)) { "安全模式暂停分析任务" }
    check(busy.compareAndSet(false, true)) { "已有分析任务正在运行" }
    try {
      val root = workspace.canonicalFile
      require(root.isDirectory && root.canRead() && root.parentFile != null) { "工作区不可用" }
      val usr = engine.usrDir
      val home = engine.homeDir
      val node = File(usr, "bin/node")
      val bridge = File(usr, "libexec/dsh-mobile/android-exec.sh")
      val script = File(usr, "libexec/dsh-mobile/toolbox-mcp.mjs")
      require(node.isFile && bridge.isFile && script.isFile) { "运行时未就绪，请检查内置工具" }
      val payload = JSONObject().put("name", name).put("args", args).toString().toByteArray()
      require(payload.size <= 65536) { "请求过大" }
      val out = File.createTempFile("lab-output-", ".json", context.cacheDir)
      try {
        val input = File.createTempFile("lab-input-", ".json", context.cacheDir)
        val proc = ProcessBuilder("/system/bin/sh", bridge.path, node.path, script.path, "--lab-request")
          .directory(root).redirectOutput(out).redirectError(File("/dev/null"))
        val env = proc.environment()
        env.clear()
        env.putAll(mapOf(
          "HOME" to home.path, "PREFIX" to usr.path, "TERMUX__PREFIX" to usr.path,
          "DSH_ANDROID_EXEC_BRIDGE" to bridge.path, "DSH_ANDROID_STANDALONE" to "1",
          "LD_LIBRARY_PATH" to File(usr, "lib").path, "PATH" to "/system/bin:" + File(usr, "bin").path,
          "TMPDIR" to File(home, "tmp").apply { mkdirs() }.path,
          "BASH_ENV" to File(usr, "libexec/dsh-mobile/android-bash-env.sh").path,
          "LANG" to "C.UTF-8", "NODE_NO_WARNINGS" to "1"
        ))
        val process = try {
          input.writeBytes(payload)
          proc.redirectInput(input).start()
        } finally { input.delete() }
        try {
          check(process.waitFor(65, TimeUnit.SECONDS)) { "分析超时，尝试缩小范围" }
          check(process.exitValue() == 0 && out.length() in 1L..2097152L) { "分析进程未返回有效结果，请检查运行时" }
          val result = JSONObject(out.readText())
          check(!result.has("error")) { result.optString("error") }
          return result.getJSONObject("data")
        } finally {
          if (process.isAlive) process.destroyForcibly()
        }
      } finally { out.delete() }
    } finally { busy.set(false) }
  }
}
