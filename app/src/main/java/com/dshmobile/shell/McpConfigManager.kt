package com.dshmobile.shell

import android.content.Context
import android.util.Log
import java.io.File
import java.net.URI
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

data class McpServerConfig(
  val id: String,
  val serverName: String,
  val transport: String,
  val command: String = "",
  val args: List<String> = emptyList(),
  val cwd: String = "",
  val url: String = "",
  val bearerAuth: Boolean = false,
  // Names only. Values are encrypted in Android Keystore, never stored in
  // mobile/mcp-servers.json, the generated Cordis patch, or diagnostic logs.
  val envKeys: List<String> = emptyList(),
  val headerKeys: List<String> = emptyList(),
  val enabled: Boolean = true,
  val preset: String = "generic",
  val startupTimeoutMs: Int = 12000,
  val toolCallTimeoutMs: Int = 60000,
)

class McpConfigManager(
  private val context: Context,
  private val dataDir: File,
  private val usrDir: File,
  private val homeDir: File,
) {
  private val configFile = File(dataDir, "mobile/mcp-servers.json")
  private val tag = "McpConfigManager"
  private val labDir = File(context.filesDir, "mcp/lab")
  private val probeActive = java.util.concurrent.atomic.AtomicBoolean(false)
  private val patchFile = File(context.filesDir, "mcp/android-mcp.patch.yml")
  private val toolboxFile = File(usrDir, "libexec/dsh-mobile/toolbox-mcp.mjs")
  private val basicToolboxFile = File(usrDir, "libexec/dsh-mobile/basic-toolbox-mcp.mjs")

  /** Both built-in services share an ESM module tree. Verify transitively:
   * one absent indirect import can crash startup and lose a whole namespace. */
  private fun missingToolboxModules(): List<String> {
    val importPattern = Regex("""(?:from\s+|import\s*\(\s*|import\s+)['"]\./([A-Za-z0-9._-]+\.mjs)['"]""")
    val bridge = File(usrDir, "libexec/dsh-mobile/android-exec.sh")
    val missing = mutableListOf<String>()
    if (!bridge.isFile) missing += bridge.name
    val pending = ArrayDeque<File>()
    pending.add(toolboxFile)
    pending.add(basicToolboxFile)
    val visited = mutableSetOf<String>()
    while (pending.isNotEmpty()) {
      val entry = pending.removeFirst()
      if (!visited.add(entry.absolutePath)) continue
      if (!entry.isFile) {
        missing += entry.name
        continue
      }
      val source = try { entry.readText() } catch (_: Throwable) {
        missing += entry.name + " (unreadable)"
        continue
      }
      for (match in importPattern.findAll(source)) {
        pending.add(File(entry.parentFile, match.groupValues[1]))
      }
    }
    return missing.distinct()
  }

  fun toolboxEnabled(): Boolean = readRootSafe().optBoolean("toolboxEnabled", true)
  fun listServers(): List<McpServerConfig> = readServersForRuntime(readRootSafe())

  fun configurationIssue(): String? {
    if (!configFile.isFile) return null
    return try { readServers(JSONObject(configFile.readText())); null } catch (t: Throwable) { t.message ?: t.javaClass.simpleName }
  }

  @Synchronized fun setToolboxEnabled(enabled: Boolean) {
    val root = readRootStrictForMutation()
    root.put("toolboxEnabled", enabled)
    writeRoot(root)
  }

  @Synchronized fun upsert(server: McpServerConfig) {
    validate(server)
    val root = readRootStrictForMutation()
    val current = readServers(root).filterNot { it.id == server.id }.toMutableList()
    require(current.none { it.serverName == server.serverName }) { "MCP 工具命名空间重复" }
    current += server
    writeServers(root, current)
    // Replacing credentials invalidates even a server with unchanged metadata.
    probeFile(server).delete()
  }

  /** Edit only the budgets. Preserve credentials and the last working directory. */
  @Synchronized fun setServerTimeouts(id: String, startupTimeoutMs: Int, toolCallTimeoutMs: Int) {
    val root = readRootStrictForMutation()
    var found = false
    val next = readServers(root).map { server ->
      if (server.id != id) server else {
        found = true
        server.copy(startupTimeoutMs = startupTimeoutMs, toolCallTimeoutMs = toolCallTimeoutMs)
          .also { validate(it) }
      }
    }
    require(found) { "找不到 MCP 服务器" }
    writeServers(root, next)
  }

  @Synchronized fun setServerEnabled(id: String, enabled: Boolean) {
    val root = readRootStrictForMutation()
    var found = false
    val next = readServers(root).map { server ->
      if (server.id == id) { found = true; server.copy(enabled = enabled) } else server
    }
    require(found) { "找不到 MCP 服务器" }
    writeServers(root, next)
  }

  @Synchronized fun remove(id: String) {
    val root = readRootStrictForMutation()
    val old = readServers(root)
    val next = old.filterNot { it.id == id }
    require(next.size != old.size) { "找不到 MCP 服务器" }
    writeServers(root, next)
    old.firstOrNull { it.id == id }?.let { probeFile(it).delete() }
  }

  fun secretEnvironment(): Map<String, String> {
    val result = linkedMapOf<String, String>()
    for (server in listServers()) {
      if (!server.enabled || server.transport != HTTP || !server.bearerAuth) continue
      SecureCredentialStore.mcpBearerToken(context, server.id)?.let { result[tokenEnvName(server.id)] = it }
    }
    for (server in listServers().filter { it.enabled }) {
      for (key in server.envKeys) {
        SecureCredentialStore.mcpField(context, server.id, "env", key)?.let {
          result[fieldEnvName(server.id, "env", key)] = it
        }
      }
      for (key in server.headerKeys) {
        SecureCredentialStore.mcpField(context, server.id, "header", key)?.let {
          result[fieldEnvName(server.id, "header", key)] = it
        }
      }
    }
    return result
  }

  @Synchronized fun ensureRuntimePatch(safeMode: Boolean = false): File {
    val rows = mutableListOf<String>()
    val inventory = JSONArray()
    fun registerSnapshot(server: McpServerConfig, blocked: Boolean) {
      inventory.put(JSONObject().put("name", server.serverName).put("id", probeId(server))
        .put("revision", probeRevision(server)).put("transport", server.transport)
        .put("startupTimeoutMs", server.startupTimeoutMs)
        .put("toolCallTimeoutMs", server.toolCallTimeoutMs)
        .put("enabled", server.enabled).put("blocked", blocked))
    }
    // Read one consistent configuration generation for all MCP services.
    val root = readRootSafe()
    if (!safeMode) {
      if (root.optBoolean("toolboxEnabled", true)) {
        // A broken built-in namespace must not prevent the Web Gateway,
        // sessions, and separately configured external MCP servers from
        // booting. Preserve all user configuration and report the missing
        // runtime files in the existing diagnostics until runtime repair.
        val missing = missingToolboxModules()
        if (missing.isEmpty()) {
          rows += toolboxRow()
          rows += basicToolboxRow()
        } else {
          Log.e(tag, "Skipping unavailable built-in MCP toolboxes: " +
            missing.joinToString(", "))
        }
      }
      readServersForRuntime(root).filter { it.enabled }.forEach { server ->
        val issue = externalStdioLaunchIssue(server)
        registerSnapshot(server, issue != null)
        if (issue == null) {
          rows += serverRow(server)
        } else {
          // A stale external Android/Termux path must not poison DSH startup.
          // Keep the persisted server definition untouched for later repair.
          Log.w(tag, "Skipping unavailable MCP ${server.serverName}: $issue")
        }
      }
    }
    val text = if (rows.isEmpty()) {
      "[]\n"
    } else {
      buildString {
        append("- insert:\n")
        for (row in rows) {
          for (line in row.lines()) { append("    ").append(line).append('\n') }
        }
      }
    }
    // Failure to update an optional diagnostic snapshot cannot hold up boot.
    runCatching {
      // Disabled servers are shown in the catalog only. Never preflight
      // them or inspect their credentials during registration.
      if (!safeMode && (root.optJSONArray("servers")?.length() ?: 0) > inventory.length()) {
        readServersForRuntime(root).filterNot { it.enabled }.forEach { registerSnapshot(it, false) }
      }
      writeFileAtomically(File(labDir, "servers.json"),
        JSONObject().put("schema", 1).put("servers", inventory).toString())
    }.onFailure {
      File(labDir, "servers.json").delete()
      Log.w(tag, "MCP diagnostic inventory unavailable")
    }
    writeFileAtomically(patchFile, text)
    return patchFile
  }

  /**
   * Never rewrite/delete legacy MCP definitions as part of a Host boot.
   * Stdio entrypoints with missing absolute local files cannot be executed
   * by the embedded Android Host; silently retrying them crashes or floods
   * the log with MODULE_NOT_FOUND on every restart.
   */
  private fun externalStdioLaunchIssue(server: McpServerConfig): String? {
    if (!server.enabled) return null
    if (server.transport == HTTP && server.bearerAuth &&
        !SecureCredentialStore.hasMcpBearerToken(context, server.id))
      return "Bearer credential missing in Android Keystore"
    for (key in server.envKeys) {
      if (SecureCredentialStore.mcpField(context, server.id, "env", key).isNullOrEmpty())
        return "environment credential missing: " + key
    }
    for (key in server.headerKeys) {
      if (SecureCredentialStore.mcpField(context, server.id, "header", key).isNullOrEmpty())
        return "HTTP header credential missing: " + key
    }
    if (server.transport != STDIO) return null
    val paths = mutableListOf(server.command)
    // Only examine executable-like script arguments, not arbitrary positional
    // arguments such as output locations or URLs.
    paths += server.args.filter { arg ->
      arg.startsWith("/") &&
        (arg.endsWith(".js") || arg.endsWith(".mjs") ||
         arg.endsWith(".cjs") || arg.endsWith(".ts"))
    }
    for (path in paths) {
      if (!path.startsWith("/")) continue
      if (!File(path).isFile) return "missing/unreadable executable or script"
    }
    val (launchCommand, launchArgs) = externalStdioLaunch(server)
    if (launchCommand == "/system/bin/sh" &&
        launchArgs.firstOrNull()?.endsWith("/libexec/dsh-mobile/android-exec.sh") == true &&
        !File(usrDir, "libexec/dsh-mobile/android-exec.sh").isFile) {
      return "embedded Android executable bridge missing"
    }
    if (server.cwd.isNotBlank() && server.cwd.startsWith("/") && !File(server.cwd).isDirectory)
      return "missing/unreadable working directory"
    return null
  }

  /** Read-only report: active choices remain in mcp-servers.json. */
  fun unavailableExternalServers(): List<String> =
    readServersForRuntime(readRootSafe()).filter { it.enabled }
      .mapNotNull { server ->
        externalStdioLaunchIssue(server)?.let { server.serverName + ": " + it }
      }

  fun runtimeSummary(): String {
    // Read once: settings rendering must not parse the same JSON repeatedly.
    val root = readRootSafe()
    val servers = readServersForRuntime(root)
    val enabled = root.optBoolean("toolboxEnabled", true)
    val mobilePresent = toolboxFile.isFile
    val basicPresent = basicToolboxFile.isFile
    val missingModules = missingToolboxModules()
    val builtIn = when {
      !enabled -> "已关闭"
      mobilePresent && basicPresent && missingModules.isEmpty() -> "已配置（2/2 入口）"
      missingModules.isNotEmpty() -> "依赖缺失：" + missingModules.joinToString(", ")
      else -> "入口缺失（mobile=" + mobilePresent + ", basic=" + basicPresent + "）"
    }
    val binary = if (File(usrDir, "libexec/dsh/wrappers/readelf").exists() && File(usrDir, "libexec/dsh/wrappers/objdump").exists()) " · Binutils" else ""
    val skipped = unavailableExternalServers().size
    val diagnostic = (if (configurationIssue() == null) "" else " · MCP 配置异常（查看诊断）") +
      (if (skipped == 0) "" else " · 启动时跳过失效外部入口 $skipped 个（原配置保留）")
    return "内置 MCP " + builtIn + " · 外部 " + servers.count { it.enabled } + "/" + servers.size + binary + diagnostic
  }

  private fun probeId(server: McpServerConfig) =
    UUID.fromString(server.id).toString().replace("-", "")

  private fun probeFile(server: McpServerConfig) = File(labDir, probeId(server) + ".json")

  private fun probeRevision(server: McpServerConfig): String {
    // Retain compatibility with snapshots made before timeouts were added.
    // Timing budgets alter neither the endpoint nor the provider identity.
    val suffix = ", startupTimeoutMs=${server.startupTimeoutMs}, toolCallTimeoutMs=${server.toolCallTimeoutMs})"
    val identity = server.toString().removeSuffix(suffix) + ")"
    return java.security.MessageDigest.getInstance("SHA-256")
      .digest(identity.toByteArray(Charsets.UTF_8))
      .joinToString("") { "%02x".format(it.toInt() and 0xff) }
  }

  /**
   * An explicit action in native settings. The selected definition must still
   * match the enabled server. Probe a separate short-lived connection, never
   * the live Cordis session. Neither tools/call nor retries are permitted.
   */
  fun probeServer(server: McpServerConfig): String {
    if (!probeActive.compareAndSet(false, true)) return "已有目录检测正在进行，请稍后重试。"
    try {
      if (ShellState.safeModeEnabled(context)) return "安全模式下暂停 MCP 检测。"
      if (!server.enabled || server !in listServers()) return "服务已停用或发生变化，请重新打开管理页面。"
      val unavailable = externalStdioLaunchIssue(server)
      val result = if (unavailable != null) probeError("preflight") else runProbe(server)
      return synchronized(this) {
        if (server !in listServers() || ShellState.safeModeEnabled(context)) {
          "配置已变化，检测结果已丢弃。"
        } else {
          saveProbe(server, result)
        }
      }
    } catch (_: Exception) {
      return "无法完成检测，请检查当前运行时与服务设置。"
    } finally {
      probeActive.set(false)
    }
  }

  private fun probeError(reason: String) = JSONObject()
    .put("ok", false).put("stage", "launch").put("reason", reason)

  private fun runProbe(server: McpServerConfig): JSONObject {
    val bridge = File(usrDir, "libexec/dsh-mobile/android-exec.sh")
    val script = File(usrDir, "libexec/dsh-mobile/dsh-mcp-lab.mjs")
    val node = File(usrDir, "bin/node")
    if (!listOf(bridge, script, node).all { it.isFile }) return probeError("launch")
    val runtime = mapOf(
      "TERMUX__PREFIX" to usrDir.absolutePath,
      "PREFIX" to usrDir.absolutePath,
      "LD_LIBRARY_PATH" to File(usrDir, "lib").absolutePath,
      "HOME" to homeDir.absolutePath,
      "PATH" to (File(usrDir, "libexec/dsh/wrappers").absolutePath + ":" +
        File(usrDir, "bin").absolutePath + ":/system/bin"),
      "BASH_ENV" to File(usrDir, "libexec/dsh-mobile/android-bash-env.sh").absolutePath,
      "TMPDIR" to File(homeDir, "tmp").absolutePath,
      "GIT_CONFIG_SYSTEM" to File(usrDir, "etc/gitconfig").absolutePath,
      "GIT_TERMINAL_PROMPT" to "0",
      "SSL_CERT_FILE" to File(usrDir, "etc/tls/cert.pem").absolutePath,
      "NODE_EXTRA_CA_CERTS" to File(usrDir, "etc/tls/cert.pem").absolutePath,
    )
    val spec = JSONObject().put("transport", server.transport)
      .put("startupTimeoutMs", server.startupTimeoutMs)
    // Use the same per-server keys as the Android Host. No other server's
    // values, raw stderr, endpoint or command line are part of the report.
    val sensitive = JSONArray()
    if (server.transport == STDIO) {
      val (command, args) = externalStdioLaunch(server)
      val env = JSONObject().apply { runtime.forEach { (name, value) -> put(name, value) } }
      for (key in server.envKeys) {
        val value = SecureCredentialStore.mcpField(context, server.id, "env", key)
          ?: return probeError("preflight")
        env.put(key, value)
        sensitive.put(value)
      }
      spec.put("command", command).put("args", JSONArray(args)).put("env", env)
        .put("cwd", server.cwd.ifBlank { homeDir.absolutePath })
    } else {
      val headers = JSONObject()
      for (key in server.headerKeys) {
        val value = SecureCredentialStore.mcpField(context, server.id, "header", key)
          ?: return probeError("preflight")
        headers.put(key, value)
        sensitive.put(value)
      }
      if (server.bearerAuth) {
        val token = SecureCredentialStore.mcpBearerToken(context, server.id)
          ?: return probeError("preflight")
        headers.put("Authorization", "Bearer " + token)
        sensitive.put(token)
      }
      spec.put("url", server.url).put("headers", headers)
    }
    val request = spec.put("sensitive", sensitive).toString().toByteArray(Charsets.UTF_8)
    if (request.size > 128 * 1024) return probeError("response_limit")
    val output = File.createTempFile("dsh-mcp-probe-", ".json", context.cacheDir)
    try {
      val builder = ProcessBuilder("/system/bin/sh", bridge.absolutePath, node.absolutePath,
        script.absolutePath, "--dsh-mcp-probe")
        .directory(homeDir).redirectOutput(output).redirectError(File("/dev/null"))
      builder.environment().apply { clear(); putAll(runtime) }
      val child = builder.start()
      try {
        // Keep a stalled child from blocking a potentially full stdin pipe.
        kotlin.concurrent.thread(isDaemon = true, name = "mcp-probe-input") {
          runCatching { child.outputStream.use { it.write(request) } }
          request.fill(0)
        }
        if (!child.waitFor(12, java.util.concurrent.TimeUnit.SECONDS)) return probeError("timeout")
        if (child.exitValue() != 0 || output.length() !in 1L..(96L * 1024)) return probeError("launch")
        return JSONObject(output.readText())
      } finally {
        if (child.isAlive) child.destroyForcibly()
      }
    } catch (_: Exception) {
      return probeError("launch")
    } finally {
      output.delete()
    }
  }

  private fun saveProbe(server: McpServerConfig, report: JSONObject): String {
    val file = probeFile(server)
    val revision = probeRevision(server)
    val old = runCatching {
      if (file.length() in 1L..(192L * 1024)) JSONObject(file.readText()) else null
    }.getOrNull()?.takeIf { it.optString("revision") == revision }
    val oldCatalog = old?.optJSONObject("success")
    val now = System.currentTimeMillis()
    val names = report.remove("names") as? JSONArray
    val complete = report.optBoolean("ok") && names != null
    val entry = JSONObject().put("revision", revision)
    report.put("at", now).put("startupTimeoutMs", server.startupTimeoutMs)
    if (complete && names != null) {
      entry.put("success", JSONObject().put("at", now).put("names", names))
      report.put("toolCount", names.length())
    } else if (oldCatalog != null) {
      entry.put("success", oldCatalog)
    }

    // Optional directories have independent failure states. Never duplicate
    // potentially large lists in the rolling diagnostic history.
    val directories = JSONObject()
    val capabilities = listOf("resources", "prompts")
    val features = report.optJSONArray("features") ?: JSONArray()
    val advertised = List(features.length()) { features.optString(it) }
    for (kind in capabilities) {
      val section = report.optJSONObject("optional")?.optJSONObject(kind)
      val labels = section?.remove("names") as? JSONArray
      if (complete && section?.optBoolean("ok") == true && labels != null) {
        directories.put(kind, JSONObject().put("at", now).put("names", labels)
          .put("truncated", section.optBoolean("truncated")).put("hidden", section.optInt("hidden")))
      } else if (!complete || kind in advertised) {
        old?.optJSONObject("directories")?.optJSONObject(kind)?.let { directories.put(kind, it) }
      }
    }
    entry.put("latest", report).put("directories", directories)
    val previous = old?.optJSONArray("history")
    val history = JSONArray()
    if (previous != null) {
      for (i in maxOf(0, previous.length() - 7) until previous.length()) {
        previous.optJSONObject(i)?.let { history.put(it) }
      }
    } else {
      old?.optJSONObject("latest")?.let { history.put(it) }
    }
    entry.put("history", history.put(report))
    writeFileAtomically(file, entry.toString())
    return buildString {
      append("独立探测，不影响正在使用的 Host。\n")
      val successes = (0 until history.length()).count { history.optJSONObject(it)?.optBoolean("ok") == true }
      append("最近 ").append(history.length()).append(" 次探测，工具目录成功 ").append(successes).append(" 次\n")
      val failures = (history.length() - 1 downTo 0).takeWhile {
        history.optJSONObject(it)?.optBoolean("ok") == false
      }.size
      if (failures >= 3) {
        append("连续失败 ").append(failures).append(" 次。项目目录默认暂时隐藏该服务，单独检测成功后恢复。\n")
        append("服务开关不变，未重试工具调用。可用 mcp_recovery 查看检测建议。\n")
      }
      append("本次探测上限 ").append(minOf(server.startupTimeoutMs, 9000)).append(" ms\n")
      if (complete && names != null) {
        append("工具 ").append(names.length()).append(" 个 · ").append(report.optInt("pages")).append(" 页\n")
        if (server.transport == STDIO) append("进程创建 ").append(report.optLong("launchMs")).append(" ms · ")
        append("握手 ").append(report.optLong("handshakeMs")).append(" ms · 目录 ")
          .append(report.optLong("discoveryMs")).append(" ms\n")
        val labels = List(features.length()) { index ->
          when (features.optString(index)) {
            "tools" -> "工具"
            "prompts" -> "提示模板"
            "resources" -> "资源"
            else -> "其他"
          }
        }
        append("能力 ").append(labels.joinToString("、").ifEmpty { "未声明" }).append("\n")
        for (kind in capabilities) {
          if (kind !in advertised) continue
          val section = report.optJSONObject("optional")?.optJSONObject(kind)
          append(if (kind == "resources") "资源" else "提示模板")
          if (section?.optBoolean("ok") == true) {
            append(" ").append(section.optInt("count")).append(" 项")
            if (section.optBoolean("truncated")) append("（已截断）")
            if (section.optInt("hidden") > 0) append("（部分名称已隐藏）")
          } else {
            append("目录读取失败")
            if (directories.has(kind)) append("，保留上次结果")
          }
          append('\n')
        }
        for (i in 0 until minOf(20, names.length())) append("\n").append(names.getString(i))
        if (names.length() > 20) append("\n其余工具可通过 mcp_inventory 分页查看。")
      } else {
        val reason = when (report.optString("reason")) {
          "timeout" -> "超时，请检查服务是否就绪"
          "preflight" -> "请检查启动路径和授权配置"
          "launch" -> "请检查运行时及启动命令"
          "auth" -> "服务拒绝访问，请检查授权"
          "protocol" -> "协议版本或能力声明不兼容"
          "http" -> "HTTP 响应异常"
          "response_limit" -> "目录或响应超出检测上限"
          "cursor_loop" -> "目录返回重复游标"
          "invalid_response", "rpc" -> "服务返回错误或不完整的响应"
          else -> "连接失败或服务已断开"
        }
        append("失败阶段 ").append(report.optString("stage")).append(" · ").append(reason)
        if (oldCatalog != null) append("\n保留上次成功的目录，已标记过期。")
      }
    }
  }

  private fun newRoot(): JSONObject = JSONObject().put("schema", 1).put("toolboxEnabled", true).put("servers", JSONArray())

  private fun readRootSafe(): JSONObject {
    if (!configFile.isFile) return newRoot()
    return try { JSONObject(configFile.readText()) } catch (_: Throwable) { newRoot() }
  }

  private fun readRootStrictForMutation(): JSONObject {
    if (!configFile.isFile) return newRoot()
    return JSONObject(configFile.readText())
  }

  /**
   * Runtime registration is resilient per server: one malformed external entry
   * must not suppress unrelated working MCP servers. The settings diagnostic
   * still uses strict readServers() and reports the configuration problem.
   */
  private fun readSecretKeys(obj: JSONObject, field: String): List<String> {
    if (!obj.has(field)) return emptyList()
    val array = obj.optJSONArray(field)
      ?: throw IllegalArgumentException(field + " must be a list")
    require(array.length() <= 32) { field + " has too many values" }
    return List(array.length()) { index -> array.getString(index) }
  }

  private fun timeout(obj: JSONObject, key: String, fallback: Int): Int {
    if (!obj.has(key)) return fallback
    val raw = obj.opt(key)
    require(raw is Int) { "MCP 超时必须为整数毫秒" }
    return raw
  }

  private fun readServersForRuntime(root: JSONObject): List<McpServerConfig> {
    if (root.optInt("schema", 1) != 1) {
      Log.w(tag, "Unsupported MCP config schema; external servers not loaded")
      return emptyList()
    }
    val array = root.optJSONArray("servers") ?: return emptyList()
    val result = mutableListOf<McpServerConfig>()
    val names = mutableSetOf<String>()
    val ids = mutableSetOf<String>()
    for (i in 0 until minOf(array.length(), 32)) {
      try {
        val obj = array.optJSONObject(i) ?: throw IllegalArgumentException("entry is not an object")
        val rawArgs = obj.optJSONArray("args") ?: JSONArray()
        val server = McpServerConfig(
          id = obj.getString("id"),
          serverName = obj.getString("serverName"),
          transport = obj.getString("transport"),
          command = obj.optString("command", ""),
          args = MutableList(rawArgs.length()) { index -> rawArgs.getString(index) },
          cwd = obj.optString("cwd", ""),
          url = obj.optString("url", ""),
          bearerAuth = obj.optBoolean("bearerAuth", false),
          envKeys = readSecretKeys(obj, "envKeys"),
          headerKeys = readSecretKeys(obj, "headerKeys"),
          enabled = obj.optBoolean("enabled", true),
          preset = obj.optString("preset", "generic"),
          startupTimeoutMs = timeout(obj, "startupTimeoutMs", 12000),
          toolCallTimeoutMs = timeout(obj, "toolCallTimeoutMs", 60000),
        )
        validate(server)
        if (server.serverName in names || server.id in ids)
          throw IllegalArgumentException("duplicate MCP server name or id")
        names.add(server.serverName)
        ids.add(server.id)
        result += server
      } catch (t: Exception) {
        Log.w(tag, "Skipping invalid MCP server entry #${i + 1}: ${t.message}")
      }
    }
    return result
  }

  private fun readServers(root: JSONObject): List<McpServerConfig> {
    require(root.optInt("schema", 1) == 1) { "不支持的 MCP 配置版本" }
    val array = root.optJSONArray("servers") ?: JSONArray()
    require(array.length() <= 32) { "MCP 服务器过多" }
    val result = mutableListOf<McpServerConfig>()
    for (i in 0 until array.length()) {
      val obj = array.getJSONObject(i)
      val rawArgs = obj.optJSONArray("args") ?: JSONArray()
      val args = MutableList(rawArgs.length()) { index -> rawArgs.getString(index) }
      val server = McpServerConfig(
        id = obj.getString("id"),
        serverName = obj.getString("serverName"),
        transport = obj.getString("transport"),
        command = obj.optString("command", ""),
        args = args,
        cwd = obj.optString("cwd", ""),
        url = obj.optString("url", ""),
        bearerAuth = obj.optBoolean("bearerAuth", false),
        envKeys = readSecretKeys(obj, "envKeys"),
        headerKeys = readSecretKeys(obj, "headerKeys"),
        enabled = obj.optBoolean("enabled", true),
        preset = obj.optString("preset", "generic"),
        startupTimeoutMs = timeout(obj, "startupTimeoutMs", 12000),
        toolCallTimeoutMs = timeout(obj, "toolCallTimeoutMs", 60000),
      )
      validate(server)
      result += server
    }
    require(result.map { it.serverName }.distinct().size == result.size) { "MCP 工具命名空间重复" }
    require(result.map { it.id }.distinct().size == result.size) { "MCP 服务器 ID 重复" }
    return result
  }

  private fun writeServers(root: JSONObject, servers: List<McpServerConfig>) {
    val array = JSONArray()
    for (server in servers) {
      array.put(JSONObject()
        .put("id", server.id)
        .put("serverName", server.serverName)
        .put("transport", server.transport)
        .put("command", server.command)
        .put("args", JSONArray(server.args))
        .put("cwd", server.cwd)
        .put("url", server.url)
        .put("bearerAuth", server.bearerAuth)
        .put("envKeys", JSONArray(server.envKeys))
        .put("headerKeys", JSONArray(server.headerKeys))
        .put("enabled", server.enabled)
        .put("preset", server.preset)
        .put("startupTimeoutMs", server.startupTimeoutMs)
        .put("toolCallTimeoutMs", server.toolCallTimeoutMs))
    }
    root.put("servers", array)
    writeRoot(root)
  }

  private fun writeRoot(root: JSONObject) {
    writeFileAtomically(configFile, root.toString(2) + "\n")
  }

  /** Switch complete generations without a missing-file window. */
  private fun writeFileAtomically(target: File, content: String) {
    target.parentFile?.mkdirs()
    if (target.isFile && target.readText() == content) return
    val temp = File(target.parentFile, ".${target.name}.tmp-${UUID.randomUUID()}")
    try {
      temp.writeText(content)
      try {
        java.nio.file.Files.move(temp.toPath(), target.toPath(),
          java.nio.file.StandardCopyOption.ATOMIC_MOVE,
          java.nio.file.StandardCopyOption.REPLACE_EXISTING)
      } catch (_: java.nio.file.AtomicMoveNotSupportedException) {
        java.nio.file.Files.move(temp.toPath(), target.toPath(),
          java.nio.file.StandardCopyOption.REPLACE_EXISTING)
      }
    } finally {
      if (temp.exists()) temp.delete()
    }
  }

  private fun validate(server: McpServerConfig) {
    UUID.fromString(server.id)
    require(server.startupTimeoutMs in 1000..12000) { "启动超时应在 1 至 12 秒之间" }
    require(server.toolCallTimeoutMs in 1000..300000) { "工具调用超时应在 1 至 300 秒之间" }
    require(Regex("^[A-Za-z0-9_-]{1,32}$").matches(server.serverName) && server.serverName !in BUILTIN_NAMES) { "MCP 命名空间无效" }
    require(server.envKeys.size <= 32 && server.envKeys.distinct().size == server.envKeys.size &&
      server.envKeys.all { Regex("^[A-Za-z_][A-Za-z0-9_]{0,127}$").matches(it) }) {
      "stdio 环境变量名称无效或重复"
    }
    require(server.headerKeys.size <= 32 &&
      server.headerKeys.map { it.lowercase() }.distinct().size == server.headerKeys.size &&
      server.headerKeys.all { Regex("^[A-Za-z0-9!#\\$%&'*+.^_`|~-]{1,128}$").matches(it) }) {
      "HTTP Header 名称无效或重复"
    }
    when (server.transport) {
      STDIO -> {
        require(server.command.isNotBlank() && !server.command.contains('\n') && server.args.size <= 64) { "stdio 配置无效" }
        require(server.headerKeys.isEmpty()) { "stdio 不支持 HTTP Headers" }
      }
      HTTP -> {
        val uri = URI(server.url)
        require((uri.scheme == "http" || uri.scheme == "https") && !uri.host.isNullOrBlank() && uri.rawUserInfo == null) { "MCP URL 无效" }
        require(server.envKeys.isEmpty()) { "HTTP 不支持 stdio 环境变量" }
        require(!server.bearerAuth || server.headerKeys.none { it.equals("Authorization", ignoreCase = true) }) {
          "Bearer 与自定义 Authorization Header 不能同时配置"
        }
      }
      else -> error("不支持的 MCP transport")
    }
  }

  private fun toolboxRow(): String = buildString {
    append("- id: android-mcp-mobile-tools\n")
    append("  name: '@deepseek-ai/dsh-mcp-client'\n")
    append("  config:\n")
    append("    serverName: mobile_tools\n")
    append("    transport: stdio\n")
    // MCP client child_process uses execve; Android app-private Node is
    // not directly executable on all devices. Start via the system-shell
    // bridge exactly as the DSH Host does for its own Node process.
    append("    command: ").append(JSONObject.quote("/system/bin/sh")).append('\n')
    append("    args: ").append(JSONArray(listOf(
      File(usrDir, "libexec/dsh-mobile/android-exec.sh").absolutePath,
      File(usrDir, "bin/node").absolutePath,
      toolboxFile.absolutePath
    )).toString()).append('\n')
    append("    env:\n")
    append("      DSH_MCP_LAB: ").append(JSONObject.quote(labDir.absolutePath)).append('\n')
    append("      TERMUX__PREFIX: ").append(JSONObject.quote(usrDir.absolutePath)).append('\n')
    append("      PREFIX: ").append(JSONObject.quote(usrDir.absolutePath)).append('\n')
    append("      LD_LIBRARY_PATH: ").append(JSONObject.quote(File(usrDir, "lib").absolutePath)).append('\n')
    append("      BASH_ENV: ").append(JSONObject.quote(File(usrDir, "libexec/dsh-mobile/android-bash-env.sh").absolutePath)).append('\n')
    append("      PATH: ").append(JSONObject.quote(File(usrDir, "libexec/dsh/wrappers").absolutePath + ":" + File(usrDir, "bin").absolutePath + ":/system/bin")).append('\n')
    append("      HOME: ").append(JSONObject.quote(homeDir.absolutePath)).append('\n')
    append("      TMPDIR: ").append(JSONObject.quote(File(homeDir, "tmp").absolutePath)).append('\n')
    append("      GIT_EXEC_PATH: ").append(JSONObject.quote(File(usrDir, "libexec/git-core").absolutePath)).append('\n')
    append("      GIT_TEMPLATE_DIR: ").append(JSONObject.quote(File(usrDir, "share/git-core/templates").absolutePath)).append('\n')
    append("      GIT_CONFIG_SYSTEM: ").append(JSONObject.quote(File(usrDir, "etc/gitconfig").absolutePath)).append('\n')
    append("      GIT_TERMINAL_PROMPT: \"0\"\n")
    append("      GIT_PAGER: \"cat\"\n")
    append("      PAGER: \"cat\"\n")
    append("      NO_COLOR: \"1\"\n")
    append("      SSL_CERT_FILE: ").append(JSONObject.quote(File(usrDir, "etc/tls/cert.pem").absolutePath)).append('\n')
    append("      NODE_EXTRA_CA_CERTS: ").append(JSONObject.quote(File(usrDir, "etc/tls/cert.pem").absolutePath)).append('\n')
    append("    cwd: ").append(JSONObject.quote(homeDir.absolutePath)).append('\n')
    append("    toolCallTimeoutMs: 60000\n")
    // MCP apply() awaits connection.ready even if failOnStartupError=false.
    // Bound handshake + initial tools/list so one stuck server cannot hold the
    // whole Cordis plugin tree before the Web Gateway binds its listener.
    append("    startupTimeoutMs: 12000\n")
    append("    failOnStartupError: false")
  }

  private fun basicToolboxRow(): String = buildString {
    append("- id: android-mcp-basic-tools\n")
    append("  name: '@deepseek-ai/dsh-mcp-client'\n")
    append("  config:\n")
    append("    serverName: basic_tools\n")
    append("    transport: stdio\n")
    append("    command: ").append(JSONObject.quote("/system/bin/sh")).append('\n')
    append("    args: ").append(JSONArray(listOf(
      File(usrDir, "libexec/dsh-mobile/android-exec.sh").absolutePath,
      File(usrDir, "bin/node").absolutePath,
      basicToolboxFile.absolutePath
    )).toString()).append('\n')
    append("    env:\n")
    append("      TERMUX__PREFIX: ").append(JSONObject.quote(usrDir.absolutePath)).append('\n')
    append("      PREFIX: ").append(JSONObject.quote(usrDir.absolutePath)).append('\n')
    append("      LD_LIBRARY_PATH: ").append(JSONObject.quote(File(usrDir, "lib").absolutePath)).append('\n')
    append("      BASH_ENV: ").append(JSONObject.quote(File(usrDir, "libexec/dsh-mobile/android-bash-env.sh").absolutePath)).append('\n')
    append("      PATH: ").append(JSONObject.quote(File(usrDir, "libexec/dsh/wrappers").absolutePath + ":" + File(usrDir, "bin").absolutePath + ":/system/bin")).append('\n')
    append("      HOME: ").append(JSONObject.quote(homeDir.absolutePath)).append('\n')
    append("      TMPDIR: ").append(JSONObject.quote(File(homeDir, "tmp").absolutePath)).append('\n')
    append("      GIT_EXEC_PATH: ").append(JSONObject.quote(File(usrDir, "libexec/git-core").absolutePath)).append('\n')
    append("      GIT_TEMPLATE_DIR: ").append(JSONObject.quote(File(usrDir, "share/git-core/templates").absolutePath)).append('\n')
    append("      GIT_CONFIG_SYSTEM: ").append(JSONObject.quote(File(usrDir, "etc/gitconfig").absolutePath)).append('\n')
    append("      GIT_TERMINAL_PROMPT: \"0\"\n")
    append("      NO_COLOR: \"1\"\n")
    append("      SSL_CERT_FILE: ").append(JSONObject.quote(File(usrDir, "etc/tls/cert.pem").absolutePath)).append('\n')
    append("      NODE_EXTRA_CA_CERTS: ").append(JSONObject.quote(File(usrDir, "etc/tls/cert.pem").absolutePath)).append('\n')
    append("    cwd: ").append(JSONObject.quote(homeDir.absolutePath)).append('\n')
    append("    toolCallTimeoutMs: 300000\n")
    // MCP apply() awaits connection.ready even if failOnStartupError=false.
    // Bound handshake + initial tools/list so one stuck server cannot hold the
    // whole Cordis plugin tree before the Web Gateway binds its listener.
    append("    startupTimeoutMs: 12000\n")
    append("    failOnStartupError: false")
  }

  /**
   * User-configured stdio MCP servers run inside the same embedded Android
   * runtime as the built-in tools. App-private ELF binaries are not execve-able
   * on several Android versions (noexec); launch them via android-exec.sh.
   *
   * Only commands installed inside our own private runtime are rewritten.
   * Explicit /system commands, external binaries and HTTP servers retain the
   * user's requested command/argv, without shell concatenation or eval.
   */
  private fun externalStdioLaunch(server: McpServerConfig): Pair<String, List<String>> {
    val command = server.command
    val localBin = if (Regex("[A-Za-z0-9_.+-]{1,128}").matches(command)) {
      File(usrDir, "bin/$command").takeIf { it.isFile }
    } else null
    val requested = localBin ?: when {
      command.startsWith("/") -> File(command)
      // Relative executable paths in user MCP configuration are resolved
      // against the same cwd that the DSH MCP client receives. Android's
      // noexec app-private filesystem requires the linker bridge for these,
      // just like absolute app-private binaries.
      command.contains('/') -> File(server.cwd.ifBlank { homeDir.absolutePath }, command)
      else -> null
    }
    val privateRoot = context.filesDir.canonicalFile.toPath()
    val local = try {
      requested?.takeIf { it.isFile && it.canonicalFile.toPath().startsWith(privateRoot) }
    } catch (_: Exception) { null }
    if (local == null) return command to server.args

    val bridge = File(usrDir, "libexec/dsh-mobile/android-exec.sh")
    // Missing bridge must surface as unavailable, not as an opaque ENOENT
    // after Host startup. externalStdioLaunchIssue() checks this separately.
    return "/system/bin/sh" to
      (listOf(bridge.absolutePath, local.absolutePath) + server.args)
  }

  private fun serverRow(server: McpServerConfig): String = buildString {
    append("- id: android-mcp-").append(server.id.replace("-", "")).append('\n')
    append("  name: '@deepseek-ai/dsh-mcp-client'\n")
    append("  config:\n")
    append("    serverName: ").append(JSONObject.quote(server.serverName)).append('\n')
    append("    transport: ").append(server.transport).append('\n')
    if (server.transport == STDIO) {
      val (launchCommand, launchArgs) = externalStdioLaunch(server)
      append("    command: ").append(JSONObject.quote(launchCommand)).append('\n')
      append("    args: ").append(JSONArray(launchArgs).toString()).append('\n')
      // Even external stdio tools need the embedded runtime namespace:
      // otherwise PATH can resolve to Android system or stale Termux binaries,
      // and a /system/bin/sh bridge cannot find TERMUX__PREFIX.
      append("    env:\n")
      append("      TERMUX__PREFIX: ").append(JSONObject.quote(usrDir.absolutePath)).append('\n')
      append("      PREFIX: ").append(JSONObject.quote(usrDir.absolutePath)).append('\n')
      append("      LD_LIBRARY_PATH: ").append(JSONObject.quote(File(usrDir, "lib").absolutePath)).append('\n')
    append("      BASH_ENV: ").append(JSONObject.quote(File(usrDir, "libexec/dsh-mobile/android-bash-env.sh").absolutePath)).append('\n')
      append("      PATH: ").append(JSONObject.quote(File(usrDir, "libexec/dsh/wrappers").absolutePath + ":" + File(usrDir, "bin").absolutePath + ":/system/bin")).append('\n')
      append("      HOME: ").append(JSONObject.quote(homeDir.absolutePath)).append('\n')
      append("      TMPDIR: ").append(JSONObject.quote(File(homeDir, "tmp").absolutePath)).append('\n')
      append("      SSL_CERT_FILE: ").append(JSONObject.quote(File(usrDir, "etc/tls/cert.pem").absolutePath)).append('\n')
      append("      NODE_EXTRA_CA_CERTS: ").append(JSONObject.quote(File(usrDir, "etc/tls/cert.pem").absolutePath)).append('\n')
      append("      GIT_CONFIG_SYSTEM: ").append(JSONObject.quote(File(usrDir, "etc/gitconfig").absolutePath)).append('\n')
      append("      GIT_TERMINAL_PROMPT: \"0\"\n")
      // Published dsh-mcp-client merges these values with its scrubbed
      // ambient environment. Only the encrypted-value reference is written.
      for (key in server.envKeys) {
        append("      ").append(JSONObject.quote(key)).append(": !!js 'process.env.")
          .append(fieldEnvName(server.id, "env", key)).append(" ?? \"\"'\n")
      }
      append("    cwd: ").append(JSONObject.quote(server.cwd.ifBlank { homeDir.absolutePath })).append('\n')
    } else {
      append("    url: ").append(JSONObject.quote(server.url)).append('\n')
      if (server.bearerAuth || server.headerKeys.isNotEmpty()) {
        append("    headers:\n")
        for (key in server.headerKeys) {
          append("      ").append(JSONObject.quote(key)).append(": !!js 'process.env.")
            .append(fieldEnvName(server.id, "header", key)).append(" ?? \"\"'\n")
        }
        if (server.bearerAuth) {
          append("      Authorization: !!js '`Bearer \${process.env.")
          append(tokenEnvName(server.id))
          append(" ?? \"\"}`'\n")
        }
      } else {
        append("    headers: {}\n")
      }
    }
    append("    toolCallTimeoutMs: ").append(server.toolCallTimeoutMs).append('\n')
    // MCP apply() awaits connection.ready even if failOnStartupError=false.
    // Bound handshake + initial tools/list so one stuck server cannot hold the
    // whole Cordis plugin tree before the Web Gateway binds its listener.
    if (server.startupTimeoutMs == 12000) append("    startupTimeoutMs: 12000\n")
    else append("    startupTimeoutMs: ").append(server.startupTimeoutMs).append('\n')
    append("    failOnStartupError: false")
  }

  companion object {
    const val STDIO = "stdio"
    const val HTTP = "streamable-http"
    const val BUILTIN = "mobile_tools"
    const val BUILTIN_BASIC = "basic_tools"
    val BUILTIN_NAMES = setOf(BUILTIN, BUILTIN_BASIC)
    fun tokenEnvName(id: String): String = "DSH_ANDROID_MCP_TOKEN_" + id.uppercase().replace(Regex("[^A-Z0-9]"), "_")
    fun fieldEnvName(id: String, kind: String, name: String): String {
      val hash = java.security.MessageDigest.getInstance("SHA-256")
        .digest((kind + ":" + name).toByteArray(Charsets.UTF_8))
        .take(12).joinToString("") { "%02X".format(it.toInt() and 0xff) }
      return "DSH_ANDROID_MCP_FIELD_" + id.uppercase().replace(Regex("[^A-Z0-9]"), "_") + "_" + hash
    }
  }
}
