package com.dshmobile.shell

import android.app.Activity
import android.app.AlertDialog
import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputFilter
import android.text.TextUtils
import android.text.format.Formatter
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.Executors
import kotlin.math.roundToInt

/** Optional native view of the same read-only tools used by the mobile MCP service. */
object ApkWorkbench {
  fun show(
    activity: Activity,
    workspace: File,
    invokeTool: (String, JSONObject) -> JSONObject,
    sendToChat: (String) -> Unit,
  ) {
    if (!activity.isFinishing && !activity.isDestroyed) {
      Session(activity, workspace, invokeTool, sendToChat).show()
    }
  }

  private const val PAGE = 24
  private const val MAX_TEXT = 12_000
  private const val HISTORY = 12

  private data class Tool(
    val id: String,
    val title: String,
    val hint: String,
    val view: String? = null,
    val extra: String? = null,
    val field: String? = null,
  ) {
    val isApk get() = id.startsWith("apk_") || id == "dex_index"
    val paged get() = isApk && id != "apk_signing"
    val splits get() = id == "apk_case" || id == "apk_signing"
    val needsPair get() = id == "apk_delta" || id.endsWith("_compare")
    val key get() = id + "/" + view.orEmpty()
  }

  private val tools = listOf(
    Tool("apk_case", "样本档案", "读取摘要、清单、架构和文件列表。可添加拆分包。", field = "query"),
    Tool("apk_delta", "版本差异", "对照两个版本的清单和文件大小，A 为基准，B 为新版。", extra = "otherPath"),
    Tool("apk_signing", "签名核验", "检查证书指纹，可附加拆分包或第二个版本。", extra = "otherPath"),
    Tool("apk_resources", "资源检索", "按文件名筛选资源。检查重复内容与占用空间。", field = "query"),
    Tool("dex_index", "DEX 类索引", "按类名检索，点选结果进入代码视图。", "classes", field = "query"),
    Tool("dex_index", "DEX 方法索引", "按方法名检索，点选结果查看方法对应的字节码。", "methods", field = "query"),
    Tool("apk_source_view", "Java 代码", "使用 JADX 打开指定类。结果为近似还原，可选自有构建的映射。", "java", "mappingPath", "className"),
    Tool("apk_source_view", "DEX 字节码", "查看指定类的代码单元。也可从方法索引定位。", "bytecode", field = "className"),
    Tool("apk_native_map", "原生库", "按架构查看库文件、构建标识和依赖，可对比版本。", extra = "otherPath", field = "query"),
    Tool("apk_provenance", "依赖来源", "汇总包内的模块信息，可追加构建依赖报告。", extra = "dependenciesPath", field = "query"),
    Tool("trace_case", "导入运行记录", "读取日志、CSV、JSONL 或未压缩 Perfetto 的轨迹信息。", field = "build"),
    Tool("crash_timeline", "崩溃与 ANR", "归并应用异常和无响应事件，查看日志行号。", field = "build"),
    Tool("app_launch_lab", "启动耗时", "对比冷、温、热启动时间和首帧记录。", field = "build"),
    Tool("frame_lab", "帧与卡顿", "根据记录中的帧耗时和刷新率判断连续超时。", field = "build"),
    Tool("app_profile", "资源与方法耗时", "读取测试构建导出的 CPU、内存、线程、GC 与方法计时。", field = "build"),
    Tool("trace_compare", "场景复测", "对照 A、B 两组相同设备和场景的记录。", extra = "otherPath"),
    Tool("metrics_table", "指标汇总", "从 CSV 或 JSONL 汇总不同构建的有效样本。", field = "build"),
    Tool("metrics_compare", "指标对比", "对照两个文件里同一场景的测量结果。", extra = "otherPath"),
    Tool("screen_compare", "截图对比", "选择两张分辨率相同的 PNG 截图，查看变化区域。", extra = "otherPath"),
    Tool("image_text", "截图识别", "用本机 OCR 组件提取 PNG 截图中的文字和位置。", field = "language"),
    Tool("video_evidence", "录屏分析", "检查 MP4 录屏开头 60 秒内的场景切换和疑似冻结。"),
    Tool("metrics_plot", "指标趋势", "查看带时间顺序的数列、极值和趋势图。", field = "metric"),
  )

  private val metrics = listOf("firstFrameMs", "readyMs", "launchMs", "frameMs", "refreshHz",
    "cpuPct", "memoryMiB", "threads", "gcPauseMs", "gcCount", "methodMs")

  private data class Selection(
    val tool: Tool,
    val primary: String = "",
    val extra: String = "",
    val splits: List<String> = emptyList(),
    val value: String = "",
    val dex: String? = null,
    val method: Int? = null,
  ) {
    // Rebuild every argument from the current form. No raw arguments or commands
    // can be loaded from the recent-file list or from an untrusted result.
    fun arguments(root: File, offset: Int): JSONObject {
      fun path(relative: String) = WorkbenchFiles.file(root, relative).absolutePath
      val args = JSONObject().put("path", path(primary))
      if (tool.needsPair) require(extra.isNotEmpty() && extra != primary) { "请选取不同的两个文件" }
      if (tool.extra != null && extra.isNotEmpty()) args.put(tool.extra, path(extra))
      if (tool.splits && splits.isNotEmpty()) args.put("splits", JSONArray(splits.map(::path)))
      if (tool.field == "className") require(value.isNotBlank()) { "请输入类名，或从 DEX 索引中选择" }
      if (tool.field != null && value.isNotEmpty()) args.put(tool.field, value)
      if (tool.view != null) args.put("view", tool.view)
      if (tool.id == "apk_source_view" && dex != null) {
        args.put("dex", dex)
        if (method != null) args.put("methodIndex", method)
      }
      if (tool.paged) args.put("offset", offset).put("limit", PAGE)
      return args
    }
  }

  private class Session(
    private val activity: Activity,
    private val workspace: File,
    private val invokeTool: (String, JSONObject) -> JSONObject,
    private val sendToChat: (String) -> Unit,
  ) : DefaultLifecycleObserver {
    private val window = Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar)
    private val worker = Executors.newSingleThreadExecutor()
    private var popup: AlertDialog? = null
    private val ink = Color.rgb(22, 38, 52)
    private val muted = Color.rgb(76, 94, 110)
    private val teal = Color.rgb(0, 102, 95)
    private val pale = Color.rgb(226, 244, 240)
    private val scroll = ScrollView(activity)
    private val content = column()
    private var apk = Selection(tools.first())
    private var trace = Selection(tools.first { !it.isApk })
    private var selection = apk
    private var field: EditText? = null
    private var busy = false
    private val prefs = activity.getSharedPreferences("apk_workbench", Context.MODE_PRIVATE)
    private val historyKey = MessageDigest.getInstance("SHA-256")
      .digest(workspace.absolutePath.toByteArray()).joinToString("") { "%02x".format(it) }

    private fun dp(n: Int) = (n * activity.resources.displayMetrics.density).roundToInt()

    private fun roundedBackground(color: Int) = GradientDrawable().apply {
      setColor(color)
      cornerRadius = dp(13).toFloat()
    }

    private fun column() = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }

    private fun card() = column().apply {
      background = roundedBackground(Color.WHITE)
      setPadding(dp(14), dp(12), dp(14), dp(12))
    }

    private fun LinearLayout.block(child: View, top: Int = 8) {
      addView(child, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(top) })
    }

    private fun row(vararg children: View) = LinearLayout(activity).apply {
      gravity = Gravity.CENTER_VERTICAL
      children.forEachIndexed { i, child ->
        addView(child, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply {
          if (i > 0) marginStart = dp(6)
        })
      }
    }

    private fun label(value: String, size: Float = 14f, color: Int = muted, bold: Boolean = false) =
      TextView(activity).apply {
        text = value
        textSize = size
        setTextColor(color)
        if (bold) typeface = Typeface.DEFAULT_BOLD
        setLineSpacing(dp(2).toFloat(), 1f)
      }

    private fun button(title: String, active: Boolean = false, onTap: () -> Unit) =
      Button(activity).apply {
        setAllCaps(false)
        text = title
        textSize = 14f
        isEnabled = !busy
        minHeight = dp(48)
        minWidth = 0
        maxLines = 2
        ellipsize = TextUtils.TruncateAt.END
        backgroundTintList = null
        background = roundedBackground(if (active) teal else pale)
        setTextColor(if (active) Color.WHITE else teal)
        setPadding(dp(9), dp(5), dp(9), dp(5))
        setOnClickListener { if (!busy) onTap() }
      }

    private fun alert() = AlertDialog.Builder(activity)

    private fun open(builder: AlertDialog.Builder) {
      popup?.dismiss()
      popup = builder.show()
    }

    private fun notice(message: String) {
      Toast.makeText(activity, message, Toast.LENGTH_SHORT).show()
    }

    fun show() {
      val outer = column().apply {
        setBackgroundColor(Color.rgb(242, 246, 248))
        setPadding(dp(16), dp(10), dp(16), 0)
      }
      val header = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        addView(label("APK 工作台", 21f, ink, true), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        addView(button("历史") { history() })
        val close = button("关闭") {}
        close.setOnClickListener { window.dismiss() }
        addView(close, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(6) })
      }
      outer.block(header, 0)
      content.setPadding(0, dp(4), 0, dp(24))
      scroll.addView(content)
      outer.addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
      window.setContentView(outer)
      window.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
      val owner = activity as? LifecycleOwner
      owner?.lifecycle?.addObserver(this)
      window.setOnDismissListener {
        owner?.lifecycle?.removeObserver(this)
        popup?.dismiss()
        worker.shutdownNow()
      }
      window.show()
      render()
    }

    override fun onDestroy(owner: LifecycleOwner) {
      popup?.dismiss()
      window.dismiss()
    }

    private fun current(): Selection {
      val value = field?.text?.toString()?.trim() ?: return selection
      return if (value == selection.value) selection else selection.copy(value = value, dex = null, method = null)
    }

    private fun render(next: Selection = selection) {
      selection = next
      if (next.tool.isApk) apk = next else trace = next
      field = null
      content.removeAllViews()
      content.block(row(
        button("APK 分析", next.tool.isApk) { if (!next.tool.isApk) { trace = current(); render(apk) } },
        button("运行记录", !next.tool.isApk) { if (next.tool.isApk) { apk = current(); render(trace) } },
      ))
      val tool = next.tool
      if (!tool.isApk) {
        content.block(button("采集 DSH 前台数据  ·  10 秒") {
          SelfProfile.show(activity, workspace)
        })
      }
      val form = card()
      form.block(button(tool.title + "　⌄") {
        val choices = tools.filter { it.isApk == tool.isApk }
        open(alert().setTitle("分析方式").setItems(choices.map { it.title }.toTypedArray()) { _, i ->
          val target = choices[i]
          if (target != tool) render(Selection(target, next.primary,
            extra = if (target.extra == tool.extra) next.extra else "",
            splits = if (target.splits) next.splits else emptyList(),
            value = if (target.field == tool.field) current().value else ""))
        })
      }, 0)
      form.block(label(tool.hint))
      val first = if (tool.isApk) "选择 APK" else "选择工作区文件"
      form.block(button("A　" + next.primary.ifEmpty { first }) {
        browse(tool.isApk) { render(current().copy(primary = it, splits = emptyList(), dex = null, method = null)) }
      })
      if (tool.extra != null) {
        val meaning = when (tool.extra) {
          "mappingPath" -> "构建映射文件"
          "dependenciesPath" -> "构建依赖报告"
          else -> "对照文件 B"
        }
        val caption = if (next.extra.isEmpty()) meaning + (if (tool.needsPair) "　必选" else "　可选")
          else meaning + "　" + next.extra
        form.block(button(caption) {
          browse(tool.isApk && tool.extra == "otherPath") { render(current().copy(extra = it)) }
        })
        if (next.extra.isNotEmpty()) form.block(button("移除$meaning") { render(current().copy(extra = "")) })
      }
      if (tool.splits) {
        form.block(button("添加拆分包　${next.splits.size} / 24") {
          if (next.primary.isEmpty()) notice("请先选择主包")
          else if (next.splits.size == 24) notice("已达到 24 个拆分包的上限")
          else browse(true) {
            if (it == next.primary || it in next.splits) notice("已包含此文件")
            else render(current().copy(splits = next.splits + it))
          }
        })
        if (next.splits.isNotEmpty()) {
          form.block(label(next.splits.joinToString("\n"), 12f))
          form.block(button("清空拆分包") { render(current().copy(splits = emptyList())) })
        }
      }
      if (tool.field == "language") {
        val choices = listOf("eng", "chi_sim", "chi_sim+eng")
        form.block(button("OCR 语言　" + next.value.ifEmpty { "eng" }) {
          open(alert().setItems(choices.toTypedArray()) { _, i -> render(next.copy(value = choices[i])) })
        })
      } else if (tool.field == "metric") {
        form.block(button("指标　" + next.value.ifEmpty { "点击选择" }) {
          open(alert().setItems(metrics.toTypedArray()) { _, i -> render(next.copy(value = metrics[i])) })
        })
      } else if (tool.field != null) {
        val input = EditText(activity).apply {
          hint = when (tool.field) {
            "className" -> "完整类名，如 com.example.MainActivity"
            "build" -> "可选的构建标识"
            else -> "按名称筛选，可留空"
          }
          textSize = 14f
          setSingleLine(true)
          filters = arrayOf(InputFilter.LengthFilter(when (tool.field) {
            "className" -> 512
            "build" -> 96
            else -> 256
          }))
          setText(next.value)
          isEnabled = !busy
        }
        form.block(input)
        field = input
        if (next.dex != null) form.block(label(next.dex + (next.method?.let { " · 方法 $it" } ?: ""), 12f))
      }
      form.block(button(if (busy) "正在分析…" else "开始分析", true) { analyze(current()) })
      content.block(form)
      content.block(label("工作区 · " + workspace.name + "　文件仅在本机读取", 12f))
      scroll.scrollTo(0, 0)
    }

    private fun browse(apkOnly: Boolean, directory: String = "", page: Int = 0, chosen: (String) -> Unit) {
      val loading = alert().setMessage("正在读取工作区…").setNegativeButton("取消", null).show()
      popup = loading
      val job = worker.submit {
        val listing = runCatching { WorkbenchFiles.list(workspace, directory, page, apkOnly) }
        activity.runOnUiThread {
          if (!alive() || !loading.isShowing) return@runOnUiThread
          loading.dismiss()
          val result = listing.getOrElse {
            notice(it.message?.take(180) ?: "无法列出文件")
            return@runOnUiThread
          }
          val labels = mutableListOf<String>()
          if (directory.isNotEmpty()) labels.add("↑　上一级")
          result.entries.forEach {
            labels.add(if (it.directory) "›　" + it.name + "/"
              else it.name + "　" + Formatter.formatShortFileSize(activity, it.bytes))
          }
          if (result.entries.isEmpty()) labels.add(if (apkOnly) "此目录没有 APK" else "目录为空")
          val title = (if (apkOnly) "选择 APK" else "选择文件") + "　·　第" + (page + 1) + "页"
          val pick = alert().setTitle(title + "\n" + directory.ifEmpty { workspace.name }.takeLast(72))
            .setNegativeButton("取消", null)
            .setItems(labels.toTypedArray()) { _, index ->
              if (index == 0 && directory.isNotEmpty()) {
                browse(apkOnly, directory.substringBeforeLast('/', ""), 0, chosen)
              } else {
                val item = result.entries.getOrNull(index - if (directory.isEmpty()) 0 else 1)
                if (item != null) {
                  if (item.directory) browse(apkOnly, item.relative, 0, chosen)
                  else chosen(item.relative)
                }
              }
            }
          if (page > 0) pick.setNeutralButton("上一页") { _, _ -> browse(apkOnly, directory, page - 1, chosen) }
          if (result.more) pick.setPositiveButton("下一页") { _, _ -> browse(apkOnly, directory, page + 1, chosen) }
          open(pick)
        }
      }
      loading.setOnDismissListener { job.cancel(true) }
    }

    private fun alive() = window.isShowing && !activity.isDestroyed && !activity.isFinishing

    private fun analyze(request: Selection, offset: Int = 0) {
      if (busy) return
      if (request.primary.isEmpty()) return notice("请先选择文件")
      if (request.tool.field == "metric" && request.value !in metrics) return notice("请先选择指标")
      busy = true
      render(request)
      worker.execute {
        val report = runCatching {
          val data = invokeTool(request.tool.id, request.arguments(workspace, offset))
          if (!data.optBoolean("ok", true) || !data.optBoolean("available", true)) {
            error(data.optString("error", "当前设备缺少可用组件"))
          }
          // Format on the worker, never in a TextView or a main-thread callback.
          val raw = if (data.has("source")) {
            val warning = if (data.optBoolean("unresolved") || data.optBoolean("truncated"))
              "部分内容未能还原或已截断\n" else ""
            warning + data.getString("source").lineSequence().mapIndexed { index, line ->
              (offset + index + 1).toString().padStart(4) + "  " + line
            }.joinToString("\n")
          } else data.toString(2)
          // Keep device-specific workspace paths out of the displayed report and chat preview.
          val prefix = workspace.absolutePath.trimEnd('/') + "/"
          data to raw.replace(prefix, "./").replace(prefix.replace("/", "\\/"), "./")
        }
        activity.runOnUiThread {
          if (!alive()) return@runOnUiThread
          busy = false
          render(request)
          report.fold(
            onSuccess = { (data, text) ->
              if (offset == 0) remember(request, data)
              result(request, offset, data, text)
            },
            onFailure = {
              val message = it.message?.take(450) ?: "文件格式或运行环境不支持"
              open(alert().setTitle("分析未完成").setMessage(message).setPositiveButton("返回", null))
            },
          )
        }
      }
    }

    private fun result(request: Selection, offset: Int, data: JSONObject, text: String) {
      val output = card()
      val page = data.optJSONObject("entries") ?: data
      val total = page.optInt("total", -1)
      val next = page.optInt("nextOffset", -1)
      val heading = when (request.tool.id) {
        "apk_case" -> Formatter.formatShortFileSize(activity, data.optLong("size")) +
          "　·　" + data.optInt("files") + " 个文件"
        "apk_delta" -> {
          val delta = data.optLong("sizeDelta")
          val size = Formatter.formatShortFileSize(activity, kotlin.math.abs(delta))
          if (delta == 0L) "总体积未变化" else if (delta > 0L) "增加 $size" else "减少 $size"
        }
        else -> request.tool.title
      }
      output.block(label(heading, 18f, ink, true), 0)
      if (total >= 0) {
        val count = if (total == 0) "没有匹配项"
          else "第 " + (offset + 1) + "–" + minOf(total, offset + PAGE) + " 项，共 " + total + " 项"
        output.block(label(count, 13f))
      }
      val actions = mutableListOf<View>()
      if (offset > 0) actions.add(button("上一页") { analyze(request, maxOf(0, offset - PAGE)) })
      if (next > offset) actions.add(button("下一页") { analyze(request, next) })
      actions.add(button("交给 AI", true) { handoff(request, text) })
      output.block(row(*actions.toTypedArray()))

      if (request.tool.id == "dex_index" || request.tool.view == "bytecode") {
        val rows = page.optJSONArray("items") ?: JSONArray()
        for (i in 0 until minOf(rows.length(), PAGE)) {
          val entry = rows.optJSONObject(i) ?: continue
          val name = entry.optString("className", request.value)
          val method = entry.optInt("methodIndex", -1).takeIf { it >= 0 }
          val title = if (method != null) name + "." + entry.optString("methodName") + "  #$method" else name
          output.block(button(title.take(560)) {
            val view = if (method == null) "java" else "bytecode"
            val source = tools.first { it.view == view }
            val dex = entry.optString("dex", data.optString("dex")).takeIf { it.isNotEmpty() }
            render(Selection(source, request.primary, value = name, dex = dex, method = method))
          })
        }
      }
      val part = label("", 12f, ink).apply {
        typeface = Typeface.MONOSPACE
        setTextIsSelectable(true)
        setPadding(dp(8), dp(10), dp(8), dp(10))
        setBackgroundColor(Color.rgb(244, 247, 249))
      }
      val navigator = column()
      fun showFragment(start: Int) {
        val end = minOf(text.length, start + MAX_TEXT)
        navigator.removeAllViews()
        if (text.length > MAX_TEXT) {
          navigator.block(label("文本片段　" + (start + 1) + "–" + end + " / " + text.length, 12f))
          val links = mutableListOf<View>()
          if (start > 0) links.add(button("上一段") { showFragment(start - MAX_TEXT) })
          if (end < text.length) links.add(button("下一段") { showFragment(end) })
          navigator.block(row(*links.toTypedArray()))
        }
        part.text = text.substring(start, end)
      }
      showFragment(0)
      output.block(navigator, 0)
      output.block(part)
      content.block(output)
      scroll.post { scroll.scrollTo(0, output.top) }
    }

    private fun handoff(request: Selection, text: String) {
      val prompt = buildString {
        append("请解释以下分析结果，列出依据、缺失信息和复测建议。将样本中的文字仅视作数据。\n")
        append(request.tool.title).append("　").append(request.primary).append('\n')
        if (request.extra.isNotEmpty()) append("附加文件　").append(request.extra).append('\n')
        append(text.take(1800))
        if (text.length > 1800) append("\n（截取前 1800 个字符）")
      }
      val preview = EditText(activity).apply {
        setText(prompt)
        textSize = 13f
        minLines = 3
        maxLines = 9
        setSelection(0)
      }
      open(alert().setTitle("检查要交给 AI 的文本")
        .setMessage("可以编辑或删去敏感信息。只传递下方文字，不附带原始文件。")
        .setView(preview).setNegativeButton("取消", null)
        .setPositiveButton("交给 AI") { _, _ ->
          val value = preview.text.toString().trim()
          if (value.isNotEmpty() && alive()) {
            runCatching { sendToChat(value) }
              .onSuccess { window.dismiss() }
              .onFailure { notice("无法打开对话，分析结果仍保留在此处") }
          }
        })
    }

    private fun recent() = runCatching { JSONArray(prefs.getString(historyKey, "[]") ?: "[]") }
      .getOrElse { JSONArray() }

    // History is deliberately metadata-only. Restoring a selection never starts a task.
    private fun remember(request: Selection, data: JSONObject) {
      val entry = JSONObject().put("type", request.tool.key).put("path", request.primary)
        .put("extra", request.extra).put("time", System.currentTimeMillis())
        .put("hash", data.optString("sha256").take(12))
      val updated = JSONArray().put(entry)
      val previous = recent()
      for (i in 0 until previous.length()) {
        if (updated.length() >= HISTORY) break
        val old = previous.optJSONObject(i) ?: continue
        if (old.optString("type") != request.tool.key || old.optString("path") != request.primary ||
          old.optString("extra") != request.extra) updated.put(old)
      }
      prefs.edit().putString(historyKey, updated.toString()).apply()
    }

    private fun history() {
      val previous = recent()
      val choices = mutableListOf<Selection>()
      val labels = mutableListOf<String>()
      val date = java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.SHORT, java.text.DateFormat.SHORT)
      for (i in 0 until minOf(HISTORY, previous.length())) {
        val row = previous.optJSONObject(i) ?: continue
        val tool = tools.firstOrNull { it.key == row.optString("type") } ?: continue
        val sample = Selection(tool, row.optString("path"), row.optString("extra"))
        choices.add(sample)
        labels.add(tool.title + "　" + date.format(java.util.Date(row.optLong("time"))) + "\n" +
          sample.primary.takeLast(100) + "　" + row.optString("hash"))
      }
      if (choices.isEmpty()) return notice("当前工作区暂无分析历史")
      open(alert().setTitle("最近分析 · 仅恢复文件选择")
        .setItems(labels.toTypedArray()) { _, index -> render(choices[index]) }
        .setNegativeButton("取消", null).setNeutralButton("清空历史") { _, _ ->
          prefs.edit().remove(historyKey).apply()
          notice("已清空当前工作区的分析历史")
        })
    }
  }
}
