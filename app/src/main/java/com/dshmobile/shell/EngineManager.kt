package com.dshmobile.shell

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Environment
import android.util.Log
import android.webkit.WebSettings
import android.webkit.WebView
import java.io.File
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.xz.XZCompressorInputStream

/** Result of a DSH plugin package-manager command executed inside the embedded runtime. */
data class PluginCommandResult(
  val ok: Boolean,
  val exitCode: Int,
  val output: String,
  /** Stable compatibility category used by the Android plugin manager. */
  val failureKind: String? = null,
  /** pnpm 11 build-script approvals waiting in pnpm-workspace.yaml. */
  val pendingBuilds: List<String> = emptyList(),
)

/** One dependency installed into a DSH profile and whether its bundle layer is active. */
data class PluginBundleInfo(
  val name: String,
  val version: String,
  val enabled: Boolean,
  val firstParty: Boolean,
  /** True only when the installed package declares dsh.bundle.patch. */
  val bundle: Boolean,
)

/** Health snapshot for the embedded runtime required to boot DSH Web. */
data class RuntimeHealth(
  val ok: Boolean,
  val missing: List<String>,
) {
  fun describe(): String = if (ok) "运行时完整" else "运行时缺少：" + missing.joinToString(", ")
}

/**
 * Owns the embedded Termux environment snapshot: first-launch extraction into
 * filesDir/usr and the dsh engine process lifecycle (PATH/LD_LIBRARY_PATH/HOME
 * injected explicitly — the snapshot is self-sufficient, no Termux app needed).
 */
class EngineManager(private val context: Context, private val pickToken: String? = null) {

  val usrDir = File(context.filesDir, "usr")
  val homeDir = File(context.filesDir, "home")

  /**
   * 公共持久化目录：/storage/emulated/0/Documents/dshdata。
   * 引擎 DSH_HOME 指向此处——个性化设置、插件配置、对话记录、附件等全部
   * 用户数据默认落公共目录（文件管理器可见、可备份、卸载重装不丢）。
   */
  val dshDataDir: File
    get() {
      val publicDocs = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOCUMENTS)
        ?: File(context.filesDir, "dshdata-fallback")
      return File(publicDocs, "dshdata")
    }
  private val nodeBin = File(usrDir, "bin/node")
  private val dshBin = File(usrDir, "lib/node_modules/@deepseek-ai/dsh/lib/bin.js")
  private val preloadBin = File(usrDir, "lib/libtermux-exec-ld-preload.so")
  private val engineLogFile = File(context.filesDir, "engine.log")
  private val bootStageFile = File(context.filesDir, "engine-boot-stage.txt")
  // Persist the actual launched profile independently of the last timeout stage.
  private val lastLaunchedModeFile = File(context.filesDir, "engine-last-launch-mode.txt")
  // Own Android-only boot workspace; never reads the normal user's global patches.
  private val safeDshHomeDir = File(context.filesDir, "dsh-safe-home")
  private var engineProcess: Process? = null
  private val pluginLogFile = File(context.filesDir, "plugin-install.log")
  private val profileCheckLogFile = File(context.filesDir, "profile-check.log")
  private val dshPackageFile = File(usrDir, "lib/node_modules/@deepseek-ai/dsh/package.json")
  private val compatManifestFile = File(usrDir, "etc/dsh-android-compat.json")
  private val runtimeIdMarker = File(context.filesDir, "runtime-version.txt")
  private val userHomeInitializedMarker = File(context.filesDir, "user-home-initialized")
  private val gitBin = File(usrDir, "bin/git")
  private val pluginGitPreload = File(usrDir, "libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs")
  private val sshBin = File(usrDir, "bin/ssh")
  private val npmBin = File(usrDir, "bin/npm")
  private val npxBin = File(usrDir, "bin/npx")
  private val gitExecDir = File(usrDir, "libexec/git-core")
  private val gitConfigFile = File(usrDir, "etc/gitconfig")
  private val sshConfigFile = File(usrDir, "etc/ssh/ssh_config")
  private val caBundleFile = File(usrDir, "etc/tls/cert.pem")
  private val nodeCacheDir = File(homeDir, ".cache").apply { mkdirs() }
  private val nodeCompileCacheDir = File(nodeCacheDir, "node-compile").apply { mkdirs() }
  private val mcpConfigManager by lazy { McpConfigManager(context, dshDataDir, usrDir, homeDir) }

  private fun bundledRuntimeId(): String = try {
    context.assets.open("runtime-version.txt").bufferedReader().use { it.readText().trim() }
  } catch (_: Throwable) { "legacy-bundled-runtime" }

  /** Public identity used by the signed OTA updater when committing a runtime marker. */
  fun bundledRuntimeIdentity(): String = bundledRuntimeId()

  private fun bundledDshVersion(): String? = Regex("""(?m)^dsh=([^\s]+)\s*$""")
    .find(bundledRuntimeId())?.groupValues?.getOrNull(1)

  private fun semverKey(value: String): IntArray? {
    val m = Regex("""^(\d+)\.(\d+)\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?""").find(value.trim()) ?: return null
    val stage = when (m.groupValues[4]) {
      "alpha" -> 0
      "beta" -> 1
      "rc" -> 2
      else -> 3
    }
    return intArrayOf(
      m.groupValues[1].toInt(), m.groupValues[2].toInt(), m.groupValues[3].toInt(),
      stage, m.groupValues[5].ifBlank { "0" }.toInt(),
    )
  }

  private fun versionAtLeast(value: String, floor: String): Boolean {
    val a = semverKey(value) ?: return false
    val b = semverKey(floor) ?: return false
    for (i in a.indices) {
      if (a[i] != b[i]) return a[i] > b[i]
    }
    return true
  }

  /**
   * A bundled runtime must match this APK's runtime identity. A signed OTA
   * runtime is also accepted when it was based on this bundle, or when its
   * actual embedded DSH version is not older than the new APK's bundled DSH.
   * This prevents a successful OTA from being overwritten on every relaunch,
   * while still letting an APK upgrade supersede an older OTA runtime.
   */
  private fun installedRuntimeAccepted(): Boolean {
    return try {
      if (!runtimeIdMarker.isFile) return false
      val marker = runtimeIdMarker.readText().trim()
      val bundleId = bundledRuntimeId()
      if (marker == bundleId || marker == "bundle:$bundleId") return true

      if (marker.startsWith("{")) {
        val root = JSONObject(marker)
        if (root.optString("kind") != "ota") return false
        val baseBundleId = root.optString("baseBundleId", "")
        if (baseBundleId == bundleId) return true
        val installed = dshVersion()
        val bundled = bundledDshVersion() ?: return false
        return versionAtLeast(installed, bundled)
      }

      // Compatibility with v0.13.1's plain OTA marker. Only accept when the
      // marker equals the actual installed DSH version and is not older than the
      // runtime bundled with this APK.
      val bundled = bundledDshVersion()
      marker == dshVersion() && bundled != null && versionAtLeast(marker, bundled)
    } catch (_: Throwable) {
      false
    }
  }


  fun dshVersion(): String = try {
    if (!dshPackageFile.isFile) "unknown"
    else JSONObject(dshPackageFile.readText()).optString("version", "unknown")
  } catch (_: Throwable) { "unknown" }

  /** Runtime capabilities relevant to community plugin installation. */
  fun pluginRuntimeSummary(): String {
    val gitHttps = gitBin.isFile && listOf(gitExecDir, File(usrDir, "lib/git-core"))
      .any { File(it, "git-remote-https").isFile } && caBundleFile.isFile && pluginGitPreload.isFile
    val ssh = sshBin.isFile
    val npmTools = npmBin.isFile && npxBin.isFile
    val sshKey = listOf("id_dsh", "id_ed25519", "id_rsa", "id_ecdsa").any { File(homeDir, ".ssh/$it").isFile }
    val pending = pendingPluginBuilds().size
    return buildString {
      append("pnpm 可用")
      append(" · npm/npx ").append(if (npmTools) "可用" else "不可用")
      append(" · Git/HTTPS ").append(if (gitHttps) "可用" else "不可用")
      append(" · SSH ").append(if (ssh) "可用" else "不可用")
      append(" · Python3 ").append(if (File(usrDir, "libexec/dsh/wrappers/python3").isFile) "可用" else "不可用")
      append(" · pkg/apt ").append(if (File(usrDir, "libexec/dsh/wrappers/pkg").isFile && File(usrDir, "libexec/dsh/wrappers/apt").isFile) "可用" else "不可用")
      if (gitHttps) append(" · CA 已内置")
      if (sshKey) append(" · SSH 密钥已配置")
      if (SecureCredentialStore.sshPassphrase(context) != null) append(" · SSH 口令已安全保存")
      if (SecureCredentialStore.gitCredential(context) != null) append(" · 私有 Git HTTPS 凭据已配置")
      if (pending > 0) append(" · 待授权构建 ").append(pending)
    }
  }

  fun mcpRuntimeSummary(): String = mcpConfigManager.runtimeSummary()
  fun probeMcpServer(server: McpServerConfig): String = mcpConfigManager.probeServer(server)
  fun listMcpServers(): List<McpServerConfig> = mcpConfigManager.listServers()
  fun mcpToolboxEnabled(): Boolean = mcpConfigManager.toolboxEnabled()
  fun mcpConfigurationIssue(): String? = mcpConfigManager.configurationIssue()
  fun hasMcpBearerToken(id: String): Boolean = try { SecureCredentialStore.hasMcpBearerToken(context, id) } catch (_: Throwable) { false }

  fun setMcpToolboxEnabled(enabled: Boolean): PluginCommandResult = try {
    mcpConfigManager.setToolboxEnabled(enabled)
    mcpConfigManager.ensureRuntimePatch(ShellState.safeModeEnabled(context))
    PluginCommandResult(true, 0, if (enabled) "已启用内置 mobile_tools + basic_tools MCP。" else "已关闭内置 MCP 工具箱。")
  } catch (t: Throwable) {
    PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
  }

  fun saveMcpServer(
    server: McpServerConfig, bearerToken: String? = null,
    envValues: Map<String, String> = emptyMap(), headerValues: Map<String, String> = emptyMap(),
  ): PluginCommandResult {
    val isNew = mcpConfigManager.listServers().none { it.id == server.id }
    var persisted = false
    return try {
      require(server.envKeys.toSet() == envValues.keys &&
        server.headerKeys.toSet() == headerValues.keys) { "MCP credential key mismatch" }
      if (!bearerToken.isNullOrBlank()) SecureCredentialStore.saveMcpBearerToken(context, server.id, bearerToken)
      for ((name, value) in envValues) SecureCredentialStore.saveMcpField(context, server.id, "env", name, value)
      for ((name, value) in headerValues) SecureCredentialStore.saveMcpField(context, server.id, "header", name, value)
      mcpConfigManager.upsert(server)
      persisted = true
      if (!server.bearerAuth) SecureCredentialStore.clearMcpBearerToken(context, server.id)
      mcpConfigManager.ensureRuntimePatch(ShellState.safeModeEnabled(context))
      PluginCommandResult(true, 0, "已保存 MCP：" + server.serverName)
    } catch (t: Throwable) {
      // A rejected new definition must not leave unreferenced credentials.
      // Never clear credentials for an already installed definition.
      if (isNew && !persisted) {
        SecureCredentialStore.clearMcpFields(context, server.id)
        SecureCredentialStore.clearMcpBearerToken(context, server.id)
      }
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  fun setMcpServerEnabled(id: String, enabled: Boolean): PluginCommandResult = try {
    mcpConfigManager.setServerEnabled(id, enabled)
    mcpConfigManager.ensureRuntimePatch(ShellState.safeModeEnabled(context))
    PluginCommandResult(true, 0, if (enabled) "MCP 已启用" else "MCP 已停用")
  } catch (t: Throwable) {
    PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
  }

  fun setMcpServerTimeouts(id: String, startMs: Int, callMs: Int): PluginCommandResult = try {
    mcpConfigManager.setServerTimeouts(id, startMs, callMs)
    mcpConfigManager.ensureRuntimePatch(ShellState.safeModeEnabled(context))
    PluginCommandResult(true, 0, "MCP 超时设置已更新")
  } catch (t: Throwable) {
    PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
  }

  fun removeMcpServer(id: String): PluginCommandResult = try {
    mcpConfigManager.remove(id)
    SecureCredentialStore.clearMcpBearerToken(context, id)
    SecureCredentialStore.clearMcpFields(context, id)
    mcpConfigManager.ensureRuntimePatch(ShellState.safeModeEnabled(context))
    PluginCommandResult(true, 0, "MCP 已删除")
  } catch (t: Throwable) {
    PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
  }

  /**
   * Execute one request from the Android mobile Tools surface.
   *
   * The category is allow-listed here rather than accepting arbitrary native
   * executable paths from WebView. Terminal is the only free-form command
   * surface; it still runs through the same embedded Termux namespace and cwd
   * used by DSH instead of through Android's app process shell.
   */
  fun runMobileToolRequest(category: String, command: String, workspacePath: String?): String {
    val normalized = category.trim().lowercase()
    return try {
      when (normalized) {
        "catalog" -> mobileToolCatalogJson()
        "terminal" -> {
          val value = command.trim()
          if (value.isEmpty()) {
            JSONObject()
              .put("ok", false)
              .put("category", normalized)
              .put("error", "命令不能为空")
              .toString()
          } else if (value.length > 4096) {
            JSONObject()
              .put("ok", false)
              .put("category", normalized)
              .put("error", "命令长度超过 4096 个字符")
              .toString()
          } else {
            runMobileToolShell(normalized, value, workspacePath, timeoutSeconds = 20)
          }
        }
        "files" -> mobileFilesSnapshot(workspacePath)
        "processes" -> mobileProcessesSnapshot(workspacePath)
        "packages" -> mobilePackagesSnapshot(workspacePath)
        "git" -> mobileGitSnapshot(workspacePath)
        "network" -> mobileNetworkSnapshot(workspacePath, command.trim() == "diagnose")
        "network-service-start" -> startLocalDevServer(command, workspacePath)
        "network-service-stop" -> stopLocalDevServer()
        "system" -> mobileSystemSnapshot(workspacePath)
        else -> JSONObject()
          .put("ok", false)
          .put("category", normalized)
          .put("error", "未知工具分类")
          .toString()
      }
    } catch (t: Throwable) {
      JSONObject()
        .put("ok", false)
        .put("category", normalized)
        .put("error", t.message ?: t.javaClass.simpleName)
        .toString()
    }
  }

  private fun mobileToolCategory(name: String): String {
    val terminal = setOf(
      "bash", "sh", "tmux", "fzf", "bat", "eza", "micro", "nvim", "ranger", "yazi",
      "glow", "gum", "dialog", "less", "which", "tree", "htop", "btop", "ncdu", "duf", "watch",
    )
    val files = setOf(
      "file", "fd", "find", "rg", "grep", "sed", "awk", "gawk", "jq", "yq", "rsync",
      "diff", "patch", "sd", "tar", "gzip", "bzip2", "xz", "zstd", "lz4", "cpio",
      "zip", "unzip", "7z",
    )
    val processes = setOf(
      "ps", "htop", "btop", "watch", "lsof", "strace", "ltrace", "gdb", "gdbserver",
      "frida", "frida-ps", "frida-trace", "frida-server", "rizin", "r2",
    )
    val packages = setOf(
      "pkg", "apt", "apt-get", "apt-cache", "apt-config", "dpkg", "dpkg-query", "dpkg-deb",
      "python", "python3", "pip", "pip3", "node", "npm", "npx", "pnpm",
    )
    val git = setOf("git", "git-lfs", "lazygit", "tig", "ssh", "scp", "sftp")
    val network = setOf(
      "curl", "wget", "aria2c", "http", "dig", "ip", "ss", "ifconfig", "nmap", "socat",
      "nc", "whois", "traceroute", "tcpdump", "adb",
    )
    return when (name) {
      in processes -> "processes"
      in packages -> "packages"
      in git -> "git"
      in network -> "network"
      in files -> "files"
      in terminal -> "terminal"
      else -> "system"
    }
  }

  /**
   * Return the command surface actually present in this installed APK runtime.
   *
   * Most names come from libexec/dsh/wrappers, which is generated from the
   * canonical Termux tool catalog during the full build. A small set of DSH
   * runtime commands (Node/npm/pnpm/Bash/OpenSSH/ripgrep) live directly under
   * usr/bin and are added only when the installed file really exists.
   */
  private fun mobileToolCatalogJson(): String {
    val names = linkedSetOf<String>()
    val validName = Regex("""^[A-Za-z0-9][A-Za-z0-9._+-]*$""")
    val wrappers = File(usrDir, "libexec/dsh/wrappers")
    wrappers.listFiles()?.forEach { entry ->
      // A dangling wrapper symlink used to be advertised as a working CLI.
      // Only expose a wrapper when its launcher and target executable exist.
      val targetName = when (entry.name) {
        "python" -> "python3"
        "termux-run" -> null // launcher lives in libexec, not usr/bin
        else -> entry.name
      }
      val targetExists = targetName == null ||
        File(usrDir, "bin/$targetName").canExecute() ||
        (targetName in setOf("ar", "addr2line", "c++filt", "nm", "objcopy",
          "objdump", "ranlib", "readelf", "size", "strings", "strip") &&
          File(usrDir, "bin/g$targetName").canExecute())
      if (validName.matches(entry.name) && entry.canExecute() && targetExists) {
        names += entry.name
      }
    }

    val directRuntimeCommands = listOf(
      "bash", "sh", "node", "npm", "npx", "pnpm", "rg",
      "git", "ssh", "scp", "sftp", "ps",
    )
    for (name in directRuntimeCommands) {
      val entry = File(usrDir, "bin/$name")
      if (entry.canExecute()) names += name
    }

    val categoryOrder = listOf("terminal", "files", "processes", "packages", "git", "network", "system")
    val grouped = categoryOrder.associateWith { mutableListOf<String>() }
    for (name in names.sorted()) {
      grouped.getValue(mobileToolCategory(name)).add(name)
    }

    val categories = JSONObject()
    for (id in categoryOrder) {
      val array = JSONArray()
      for (name in grouped.getValue(id)) array.put(name)
      categories.put(id, array)
    }

    val desktopCapabilities = JSONArray()
    for (name in listOf(
      "Bash", "文件", "文件搜索", "作业", "技能", "子代理",
      "工作流", "网页", "展示", "待办", "目标 / 计划",
    )) desktopCapabilities.put(name)

    return JSONObject()
      .put("ok", true)
      .put("runtime", "embedded-termux")
      .put("dshVersion", dshVersion())
      .put("total", names.size)
      .put("categories", categories)
      .put("desktopCapabilities", desktopCapabilities)
      .toString()
  }

  /**
   * Tool manager data comes from entrypoints and wrapper files actually installed
   * in this app, NOT a hard-coded list of advertised capabilities. Declarations
   * are marked as such: only the running DSH Host can confirm live MCP discovery.
   */
  fun toolManagementCatalogJson(): String {
    val appSafeMode = ShellState.safeModeEnabled(context)
    val toolboxConfigured = mcpConfigManager.toolboxEnabled()
    val mcpConfigured = toolboxConfigured && !appSafeMode
    val protocolTools = JSONArray()
    val reverseTools = JSONArray()
    val otherMobileTools = JSONArray()
    val basicTools = JSONArray()
    val mcpFiles = JSONObject()
    val toolPattern = Regex("""\{name:'([A-Za-z0-9_-]{1,160})',description:'((?:\\.|[^'\\])*)'""")

    fun declaredTools(fileName: String, provider: String, basic: Boolean) {
      val file = File(usrDir, "libexec/dsh-mobile/$fileName")
      val present = file.isFile && file.length() in 1L..2_000_000L
      mcpFiles.put(provider, present)
      if (!present) return
      val source = try { file.readText() } catch (t: Exception) {
        mcpFiles.put(provider, false)
        Log.w(TAG, "Cannot read installed MCP tool declarations: $fileName", t)
        return
      }
      if (!source.contains("const tools=[") && !source.contains("const codeTools=[") && !source.contains("const codeV3Tools=[") && !source.contains("const codeV4Tools=[") && !source.contains("const codeAstTools = [") && !source.contains("const codeWorkflowTools=[") && !source.contains("const workspaceTools=[") && !source.contains("const lspTools=[") && !source.contains("const projectFileTools=[") && !source.contains("const projectBuildTools=[") && !source.contains("const devPlanTools=[")) return
      val seen = HashSet<String>()
      for (match in toolPattern.findAll(source)) {
        val name = match.groupValues[1]
        if (!seen.add(name)) continue
        val item = JSONObject()
          .put("name", name)
          .put("description", match.groupValues[2].replace("\\'", "'"))
          .put("provider", provider)
          .put("kind", "mcp-declared")
          .put("configured", mcpConfigured)
        val target = when {
          basic -> basicTools
          name.startsWith("protocol_") || name == "http_request" -> protocolTools
          isReverseMcpTool(name) -> reverseTools
          else -> otherMobileTools
        }
        target.put(item)
      }
    }
    declaredTools("toolbox-mcp.mjs", "mobile_tools", false)
    declaredTools("dsh-inspector-tools.mjs", "mobile_tools", false)
    declaredTools("dsh-project-index.mjs", "mobile_tools", false)
    declaredTools("dsh-workspace-lsp.mjs", "mobile_tools", false)
    declaredTools("dsh-workspace-files.mjs", "mobile_tools", false)
    declaredTools("dsh-project-build.mjs", "mobile_tools", false)
    declaredTools("dsh-dev-plan.mjs", "mobile_tools", false)
    // Code Engine definitions live in a sibling runtime module.
    declaredTools("dsh-code-engine.mjs", "mobile_tools", false)
    declaredTools("dsh-code-engine-v3.mjs", "mobile_tools", false)
    declaredTools("dsh-code-engine-v4.mjs", "mobile_tools", false)
    declaredTools("dsh-code-engine-ast.mjs", "mobile_tools", false)
    declaredTools("dsh-code-engine-workflow.mjs", "mobile_tools", false)
    declaredTools("dsh-lua-tools.mjs", "mobile_tools", false)
    declaredTools("dsh-lua-case.mjs", "mobile_tools", false)
    // The lab schema helpers use tool(name, description, ...). No processes are
    // launched to populate this offline inventory, even when safe mode is active.
    val labPattern = Regex("""(?m)^\s*tool\('([a-z0-9_]+)',\s*'([^']*)'""")
    for (module in listOf("dsh-apk-lab", "dsh-trace-lab", "dsh-mcp-lab",
      "dsh-device-lab", "dsh-evidence-lab", "dsh-review-lab", "dsh-maintenance-lab", "dsh-remote-lab",
      "dsh-lab-core", "dsh-lab-project", "dsh-lab-browser")) {
      val entry = File(usrDir, "libexec/dsh-mobile/$module.mjs")
      if (!entry.isFile || entry.length() !in 1L..2_000_000L) continue
      val source = runCatching { entry.readText() }.getOrNull() ?: continue
      for (match in labPattern.findAll(source)) {
        val name = match.groupValues[1]
        val group = if (name.startsWith("apk_") || name == "dex_index") reverseTools else otherMobileTools
        group.put(JSONObject().put("name", name).put("description", match.groupValues[2])
          .put("provider", "mobile_tools").put("kind", "mcp-declared").put("configured", mcpConfigured))
      }
    }
    declaredTools("basic-toolbox-mcp.mjs", "basic_tools", true)

    // Reuse the native runtime inventory (wrappers + actual binaries). The
    // categorization is only presentation and NEVER enables/disables commands.
    val cliCatalog = JSONObject(mobileToolCatalogJson())
    val cliSource = cliCatalog.optJSONObject("categories") ?: JSONObject()
    val cliProtocol = JSONArray()
    val cliReverse = JSONArray()
    val cliOther = JSONObject()
    val cliProtocolNames = setOf(
      "adb", "curl", "wget", "aria2c", "http", "openssl", "dig",
      "ip", "ss", "ifconfig", "nmap", "socat", "nc", "whois",
      "traceroute", "tcpdump",
    )
    val cliReverseNames = setOf(
      "aapt2", "apksigner", "apktool", "jadx", "gdb", "gdbserver",
      "strace", "ltrace", "rizin", "r2", "frida", "frida-ps",
      "frida-trace", "frida-server", "readelf", "objdump", "nm",
      "strings", "addr2line", "objcopy", "strip", "file",
      "ctags", "cscope",
    )
    var cliTotal = 0
    val groups = listOf("terminal", "files", "processes", "packages", "git", "network", "system")
    for (category in groups) {
      val names = cliSource.optJSONArray(category) ?: JSONArray()
      val others = JSONArray()
      for (i in 0 until names.length()) {
        val name = names.optString(i)
        if (name.isBlank()) continue
        cliTotal++
        val item = JSONObject().put("name", name).put("category", category).put("kind", "cli-installed")
        when (name) {
          in cliProtocolNames -> cliProtocol.put(item)
          in cliReverseNames -> cliReverse.put(item)
          else -> others.put(item)
        }
      }
      if (others.length() > 0) cliOther.put(category, others)
    }
    return JSONObject()
      .put("ok", true)
      .put("runtime", "embedded-termux")
      .put("safeMode", appSafeMode)
      .put("mcpConfigured", mcpConfigured)
      .put("mcpFiles", mcpFiles)
      .put("protocolTools", protocolTools)
      .put("reverseTools", reverseTools)
      .put("otherMobileTools", otherMobileTools)
      .put("basicTools", basicTools)
      .put("cliProtocol", cliProtocol)
      .put("cliReverse", cliReverse)
      .put("cliOther", cliOther)
      .put("cliTotal", cliTotal)
      .put("declaredTotal", protocolTools.length() + reverseTools.length() +
        otherMobileTools.length() + basicTools.length())
      .toString()
  }

  private fun isReverseMcpTool(name: String): Boolean =
    listOf(
      "reverse_", "frida_", "debug_", "binary_", "il2cpp_",
      "process_", "memory_", "module_", "symbol_", "address_",
      "syscall_", "jni_", "native_", "runtime_", "self_runtime_",
      "adb_", "apk_", "lua_",
    ).any { name.startsWith(it) } ||
      name in setOf("child_strace", "no_root_capabilities", "package_process_info")

  private fun mobileToolCwd(workspacePath: String?): File {
    if (!workspacePath.isNullOrBlank()) {
      try {
        val workspace = File(workspacePath).canonicalFile
        if (workspace.isDirectory) return workspace
      } catch (_: Throwable) {}
    }
    homeDir.mkdirs()
    return homeDir
  }

  private fun mobileFilesSnapshot(workspacePath: String?): String {
    val cwd = mobileToolCwd(workspacePath)
    val workspaceAvailable = !workspacePath.isNullOrBlank() && try {
      File(workspacePath).canonicalFile == cwd
    } catch (_: Throwable) { false }
    if (!workspaceAvailable) {
      return JSONObject()
        .put("ok", false)
        .put("category", "files")
        .put("cwd", cwd.absolutePath)
        .put("error", "当前没有可用工作区")
        .toString()
    }

    val all = cwd.listFiles()?.toList().orEmpty()
      .sortedWith(compareBy<File>({ !it.isDirectory }, { it.name.lowercase() }))
    val limit = 250
    val output = buildString {
      append("Workspace: ").append(cwd.absolutePath).append('\n')
      append("Entries: ").append(all.size).append("\n\n")
      for (entry in all.take(limit)) {
        val name = entry.name.replace("\n", "⏎").replace("\t", " ")
        if (java.nio.file.Files.isSymbolicLink(entry.toPath())) {
          append("LINK  ").append(name).append('\n')
        } else if (entry.isDirectory) {
          append("DIR   ").append(name).append('/').append('\n')
        } else {
          append("FILE  ").append(entry.length()).append(" B  ").append(name).append('\n')
        }
      }
      if (all.size > limit) append("\n… ").append(all.size - limit).append(" more entries")
    }
    val items = JSONArray()
    for (entry in all.take(limit)) {
      val kind = when {
        java.nio.file.Files.isSymbolicLink(entry.toPath()) -> "link"
        entry.isDirectory -> "directory"
        else -> "file"
      }
      items.put(
        JSONObject()
          .put("name", entry.name)
          .put("kind", kind)
          .put("size", if (entry.isFile) entry.length() else 0L)
          .put("modified", entry.lastModified())
          .put("hidden", entry.name.startsWith("."))
      )
    }

    return JSONObject()
      .put("ok", true)
      .put("category", "files")
      .put("view", "files")
      .put("cwd", cwd.absolutePath)
      .put("exitCode", 0)
      .put("count", all.size)
      .put("truncated", all.size > limit)
      .put("items", items)
      .put("output", output)
      .toString()
  }

  private fun mobileProcessesSnapshot(workspacePath: String?): String {
    val raw = JSONObject(
      runMobileToolShell(
        "processes",
        "ps -A -o PID,PPID,USER,STAT,ETIME,NAME,ARGS 2>/dev/null || ps -A",
        workspacePath,
        timeoutSeconds = 8,
      )
    )
    if (!raw.optBoolean("ok", false)) return raw.toString()

    val rows = JSONArray()
    for (line in raw.optString("output").lineSequence()) {
      val trimmed = line.trim()
      if (trimmed.isEmpty() || trimmed.startsWith("PID ")) continue
      val parts = trimmed.split(Regex("""\s+"""), limit = 7)
      if (parts.size < 6 || parts[0].toIntOrNull() == null) continue
      rows.put(
        JSONObject()
          .put("pid", parts[0].toInt())
          .put("ppid", parts.getOrElse(1) { "" })
          .put("user", parts.getOrElse(2) { "" })
          .put("state", parts.getOrElse(3) { "" })
          .put("elapsed", parts.getOrElse(4) { "" })
          .put("name", parts.getOrElse(5) { "" })
          .put("args", parts.getOrElse(6) { "" })
      )
      if (rows.length() >= 400) break
    }
    return raw
      .put("view", "processes")
      .put("count", rows.length())
      .put("items", rows)
      .toString()
  }

  private fun mobilePackagesSnapshot(workspacePath: String?): String {
    val raw = JSONObject(
      runMobileToolShell(
        "packages",
        "dpkg-query -W -f='\${binary:Package}\\t\${Version}\\n' 2>/dev/null | sort | head -n 600",
        workspacePath,
        timeoutSeconds = 12,
      )
    )
    if (!raw.optBoolean("ok", false)) return raw.toString()

    val rows = JSONArray()
    for (line in raw.optString("output").lineSequence()) {
      val tab = line.indexOf('\t')
      if (tab <= 0) continue
      rows.put(
        JSONObject()
          .put("name", line.substring(0, tab))
          .put("version", line.substring(tab + 1))
      )
    }
    return raw
      .put("view", "packages")
      .put("count", rows.length())
      .put("items", rows)
      .toString()
  }

  private fun mobileGitSnapshot(workspacePath: String?): String {
    val script =
      "root=\"\$(git rev-parse --show-toplevel 2>/dev/null)\" || { echo 'Not a Git repository.'; exit 2; }; " +
        "printf '__DSH_ROOT__\\t%s\\n' \"\$root\"; " +
        "printf '__DSH_BRANCH__\\t'; git branch --show-current 2>/dev/null; " +
        "printf '__DSH_STATUS__\\n'; git status --porcelain=v1 2>/dev/null; " +
        "printf '__DSH_LOG__\\n'; git log -12 --date=short --pretty=format:'%h%x09%ad%x09%s' 2>/dev/null || true"
    val raw = JSONObject(runMobileToolShell("git", script, workspacePath, timeoutSeconds = 10))
    if (!raw.optBoolean("ok", false)) return raw.toString()

    var root = ""
    var branch = ""
    var section = ""
    val changes = JSONArray()
    val commits = JSONArray()
    for (line in raw.optString("output").lineSequence()) {
      when {
        line.startsWith("__DSH_ROOT__\t") -> root = line.substringAfter('\t')
        line.startsWith("__DSH_BRANCH__\t") -> branch = line.substringAfter('\t')
        line == "__DSH_STATUS__" -> section = "status"
        line == "__DSH_LOG__" -> section = "log"
        section == "status" && line.isNotBlank() -> {
          val code = line.take(2)
          val path = line.drop(3).trim()
          changes.put(JSONObject().put("code", code).put("path", path))
        }
        section == "log" && line.isNotBlank() -> {
          val parts = line.split('\t', limit = 3)
          if (parts.size == 3) {
            commits.put(
              JSONObject()
                .put("hash", parts[0])
                .put("date", parts[1])
                .put("subject", parts[2])
            )
          }
        }
      }
    }

    return raw
      .put("view", "git")
      .put("root", root)
      .put("branch", branch)
      .put("changes", changes)
      .put("commits", commits)
      .toString()
  }

  private data class AndroidNetworkRoute(
    val connected: Boolean, val validated: Boolean, val vpn: Boolean,
    val proxyMode: String, val environment: Map<String, String>, val fingerprint: String,
  ) {
    fun summary(): JSONObject = JSONObject()
      .put("connected", connected).put("validated", validated).put("vpn", vpn)
      .put("proxyMode", proxyMode)
      .put("changedSinceLaunch", ACTIVE_HOST_NETWORK_ROUTE.get()?.let { it != fingerprint } ?: false)
  }

  /** Query the app's actual default network; do not bind to another network
   *  or discover other apps' proxies. Only the OS-configured static HTTP proxy
   *  is inherited, and the user/OS's existing exclusions remain authoritative. */
  private fun androidNetworkRoute(): AndroidNetworkRoute {
    val manager = context.getSystemService(ConnectivityManager::class.java)
    val network = try { manager?.activeNetwork } catch (_: Exception) { null }
    val capabilities = try { network?.let { manager?.getNetworkCapabilities(it) } } catch (_: Exception) { null }
    val proxy = try { manager?.defaultProxy } catch (_: Exception) { null }
    val inherited = NetworkProxyPolicy.KEYS.mapNotNull { key ->
      System.getenv(key)?.let { key to it }
    }.toMap()
    val pac = proxy?.pacFileUrl?.toString()?.isNotEmpty() == true
    val host = proxy?.host
    val port = proxy?.port ?: -1
    val policy = NetworkProxyPolicy.environment(host, port, pac, proxy?.exclusionList?.toList() ?: emptyList(), inherited)
    val mode = NetworkProxyPolicy.mode(host, port, pac, inherited)
    // Fingerprint is process-local only; never print proxy addresses,
    // exclusions, inherited credentials or the network handle.
    val digest = java.security.MessageDigest.getInstance("SHA-256")
    val routeKey = "${network?.networkHandle ?: 0}|$mode|${(inherited + policy).toSortedMap()}"
    val fingerprint = digest.digest(routeKey.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    return AndroidNetworkRoute(network != null,
      capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true,
      capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_VPN) == true,
      mode, policy, fingerprint)
  }

  /** Explicit, bounded, credential-free connection diagnostics.  Run under
   *  the same embedded Node/CA/proxy settings as Host, not Android WebView. */
  private fun runPublicNetworkProbe(route: AndroidNetworkRoute): JSONArray {
    if (!NETWORK_PROBE_RUNNING.compareAndSet(false, true)) {
      return JSONArray().put(JSONObject().put("id", "network").put("reachable", false).put("error", "PROBE_BUSY"))
    }
    var helper: File? = null
    var log: File? = null
    var process: Process? = null
    return try {
      val script = File.createTempFile("network-probe-", ".mjs", context.filesDir)
      helper = script
      context.assets.open("dsh-network-check.mjs").use { input -> script.outputStream().use { input.copyTo(it) } }
      val output = File.createTempFile("network-probe-", ".log", context.filesDir)
      log = output
      val child = startWithArgsToFile(arrayOf(nodeBin.absolutePath, script.absolutePath, "--probe"),
        engineEnv(preloadBin, networkRoute = route), output)
      process = child
      if (!child.waitFor(12, TimeUnit.SECONDS)) {
        child.destroyForcibly()
        JSONArray().put(JSONObject().put("id", "network").put("reachable", false).put("error", "PROBE_TIMEOUT"))
      } else if (child.exitValue() != 0 || output.length() > 16384) {
        JSONArray().put(JSONObject().put("id", "network").put("reachable", false).put("error", "PROBE_UNAVAILABLE"))
      } else {
        // Node can print a local CA warning before JSON. Never expose stderr.
        val line = output.readLines().lastOrNull { it.trim().startsWith("[") }
        JSONArray(line ?: "[]")
      }
    } catch (_: Exception) {
      JSONArray().put(JSONObject().put("id", "network").put("reachable", false).put("error", "PROBE_UNAVAILABLE"))
    } finally {
      try { if (process?.isAlive == true) process?.destroyForcibly() } catch (_: Exception) {}
      helper?.delete()
      log?.delete()
      NETWORK_PROBE_RUNNING.set(false)
    }
  }

  private fun mobileNetworkSnapshot(workspacePath: String?, diagnose: Boolean = false): String {
    val raw = JSONObject(
      runMobileToolShell(
        "network",
        "printf '__DSH_ADDR__\\n'; (ip -brief addr 2>/dev/null || ifconfig 2>/dev/null); " +
          "printf '__DSH_LISTEN__\\n'; (ss -ltnp 2>/dev/null || ss -ltn 2>/dev/null || true)",
        workspacePath,
        timeoutSeconds = 10,
      )
    )

    val interfaces = JSONArray()
    val listeners = JSONArray()
    var section = ""
    for (line in raw.optString("output").lineSequence()) {
      when (line.trim()) {
        "__DSH_ADDR__" -> { section = "addr"; continue }
        "__DSH_LISTEN__" -> { section = "listen"; continue }
      }
      val trimmed = line.trim()
      if (trimmed.isEmpty()) continue
      if (section == "addr") {
        val parts = trimmed.split(Regex("""\s+"""), limit = 3)
        if (parts.isNotEmpty()) {
          interfaces.put(
            JSONObject()
              .put("name", parts.getOrElse(0) { "" })
              .put("state", parts.getOrElse(1) { "" })
              .put("addresses", parts.getOrElse(2) { "" })
          )
        }
      } else if (section == "listen") {
        if (trimmed.startsWith("State ") || trimmed.startsWith("Netid ")) continue
        val parts = trimmed.split(Regex("""\s+"""), limit = 7)
        if (parts.size < 4) continue
        val local = parts.getOrElse(3) { "" }
        val match = Regex("""^(.*):(\d+)$""").find(local) ?: continue
        val host = match.groupValues[1].trim('[', ']')
        val port = match.groupValues[2].toIntOrNull() ?: continue
        listeners.put(
          JSONObject()
            .put("protocol", "tcp")
            .put("state", parts.getOrElse(0) { "" })
            .put("host", host)
            .put("port", port)
            .put("local", local)
            .put("process", parts.getOrElse(6) { "" })
            .put("loopback", host == "127.0.0.1" || host == "::1" || host == "localhost")
        )
      }
    }

    val process = DEV_SERVER_PROCESS.get()
    val alive = try { process?.isAlive == true } catch (_: Throwable) { false }
    if (!alive && process != null) {
      DEV_SERVER_PROCESS.compareAndSet(process, null)
      DEV_SERVER_PORT.set(0)
      DEV_SERVER_ROOT.set("")
    }
    val port = if (alive) DEV_SERVER_PORT.get() else 0
    val devServer = JSONObject()
      .put("running", alive)
      .put("port", port)
      .put("url", if (alive && port > 0) "http://127.0.0.1:$port/" else "")
      .put("root", if (alive) DEV_SERVER_ROOT.get() else "")

    val route = androidNetworkRoute()
    return raw
      .put("view", "network")
      .put("route", route.summary())
      .put("publicConnectivity", if (diagnose) runPublicNetworkProbe(route) else JSONArray())
      .put("interfaces", interfaces)
      .put("listeners", listeners)
      .put("count", listeners.length())
      .put("devServer", devServer)
      .toString()
  }

  private fun startLocalDevServer(portText: String, workspacePath: String?): String {
    val port = portText.trim().toIntOrNull()
      ?: return JSONObject().put("ok", false).put("category", "network").put("error", "端口无效").toString()
    if (port !in 1024..65535) {
      return JSONObject().put("ok", false).put("category", "network").put("error", "端口必须位于 1024–65535").toString()
    }

    val cwd = mobileToolCwd(workspacePath)
    if (workspacePath.isNullOrBlank() || !cwd.isDirectory) {
      return JSONObject().put("ok", false).put("category", "network").put("error", "当前没有可用工作区").toString()
    }

    val current = DEV_SERVER_PROCESS.get()
    if (try { current?.isAlive == true } catch (_: Throwable) { false }) {
      val currentPort = DEV_SERVER_PORT.get()
      return JSONObject()
        .put("ok", false)
        .put("category", "network")
        .put("error", "本地开发服务器已在端口 $currentPort 运行")
        .toString()
    }

    val termuxRun = File(usrDir, "libexec/dsh/termux-run")
    if (!termuxRun.isFile) {
      return JSONObject().put("ok", false).put("category", "network").put("error", "内置 Termux 执行器不可用").toString()
    }

    val logDir = File(homeDir, ".dsh-mobile").apply { mkdirs() }
    val log = File(logDir, "dev-server.log")
    return try {
      if (log.length() > 512 * 1024) log.writeText("")
      val builder = ProcessBuilder(
        "/system/bin/sh",
        termuxRun.absolutePath,
        "python3",
        "-m",
        "http.server",
        port.toString(),
        "--bind",
        "127.0.0.1",
      )
      builder.environment().putAll(engineEnv(preloadBin))
      builder.directory(cwd)
      builder.redirectErrorStream(true)
      builder.redirectOutput(ProcessBuilder.Redirect.appendTo(log))
      val process = builder.start()
      if (process.waitFor(450, TimeUnit.MILLISECONDS)) {
        val tail = try { log.readText().takeLast(2000) } catch (_: Throwable) { "" }
        JSONObject()
          .put("ok", false)
          .put("category", "network")
          .put("error", "本地开发服务器启动后立即退出")
          .put("output", tail)
          .toString()
      } else {
        DEV_SERVER_PROCESS.set(process)
        DEV_SERVER_PORT.set(port)
        DEV_SERVER_ROOT.set(cwd.absolutePath)
        JSONObject()
          .put("ok", true)
          .put("category", "network")
          .put("url", "http://127.0.0.1:$port/")
          .put("port", port)
          .put("root", cwd.absolutePath)
          .put("output", "本地 Python HTTP 服务器已启动：127.0.0.1:$port")
          .toString()
      }
    } catch (t: Throwable) {
      JSONObject()
        .put("ok", false)
        .put("category", "network")
        .put("error", t.message ?: t.javaClass.simpleName)
        .toString()
    }
  }

  private fun stopLocalDevServer(): String {
    val process = DEV_SERVER_PROCESS.getAndSet(null)
    val port = DEV_SERVER_PORT.getAndSet(0)
    DEV_SERVER_ROOT.set("")
    if (process == null) {
      return JSONObject().put("ok", true).put("category", "network").put("output", "当前没有由应用管理的开发服务器").toString()
    }
    return try {
      if (process.isAlive) {
        process.destroy()
        if (!process.waitFor(1200, TimeUnit.MILLISECONDS) && process.isAlive) process.destroyForcibly()
      }
      JSONObject()
        .put("ok", true)
        .put("category", "network")
        .put("output", "已停止端口 $port 上的本地开发服务器")
        .toString()
    } catch (t: Throwable) {
      JSONObject()
        .put("ok", false)
        .put("category", "network")
        .put("error", t.message ?: t.javaClass.simpleName)
        .toString()
    }
  }

  private fun mobileSystemSnapshot(workspacePath: String?): String {
    val raw = JSONObject(
      runMobileToolShell(
        "system",
        "printf 'Kernel:\\n'; uname -a; printf '\\nIdentity:\\n'; id; " +
          "printf '\\nStorage:\\n'; df -h .; printf '\\nRuntime:\\n'; " +
          "printf 'SHELL=%s\\nTERM=%s\\nCOLORTERM=%s\\nHOME=%s\\nTMPDIR=%s\\n' " +
          "\"\$SHELL\" \"\$TERM\" \"\$COLORTERM\" \"\$HOME\" \"\$TMPDIR\"; " +
          "printf 'XDG_CONFIG_HOME=%s\\nXDG_DATA_HOME=%s\\nXDG_STATE_HOME=%s\\nXDG_CACHE_HOME=%s\\n' " +
          "\"\$XDG_CONFIG_HOME\" \"\$XDG_DATA_HOME\" \"\$XDG_STATE_HOME\" \"\$XDG_CACHE_HOME\"; " +
          "printf '\\nAndroid:\\n'; getprop ro.product.manufacturer 2>/dev/null; " +
          "getprop ro.product.model 2>/dev/null; getprop ro.build.version.release 2>/dev/null; " +
          "getprop ro.build.version.sdk 2>/dev/null",
        workspacePath,
        timeoutSeconds = 8,
      )
    )

    val provider = try { WebView.getCurrentWebViewPackage() } catch (_: Throwable) { null }
    val defaultUa = try { WebSettings.getDefaultUserAgent(context) } catch (_: Throwable) { "" }
    val browser = JSONObject()
      .put("engine", "Chromium WebView")
      .put("provider", provider?.packageName ?: "unknown")
      .put("version", provider?.versionName ?: "")
      .put("userAgent", defaultUa)
      .put("javascript", true)
      .put("domStorage", true)
      .put("cookies", true)
      .put("thirdPartyCookies", true)
      .put("safeBrowsing", true)
      .put("mixedContent", "never_allow")
      .put("fileAccess", false)

    val runtime = JSONObject()
      .put("shell", File(usrDir, "bin/bash").absolutePath)
      .put("home", homeDir.absolutePath)
      .put("prefix", usrDir.absolutePath)
      .put("xdgConfig", File(homeDir, ".config").absolutePath)
      .put("xdgData", File(homeDir, ".local/share").absolutePath)
      .put("xdgState", File(homeDir, ".local/state").absolutePath)
      .put("xdgCache", nodeCacheDir.absolutePath)
      .put("term", "xterm-256color")
      .put("colorTerm", "truecolor")

    return raw
      .put("view", "system")
      .put("browser", browser)
      .put("runtimeEnvironment", runtime)
      .toString()
  }

  private fun readMobileToolLog(file: File, maxBytes: Int = 128 * 1024): String {
    if (!file.isFile) return ""
    val length = file.length()
    val size = minOf(length, maxBytes.toLong()).toInt()
    val bytes = ByteArray(size)
    var offset = 0
    file.inputStream().use { input ->
      while (offset < size) {
        val read = input.read(bytes, offset, size - offset)
        if (read <= 0) break
        offset += read
      }
    }
    val text = String(bytes, 0, offset, Charsets.UTF_8)
    return if (length > maxBytes) text + "\n\n[output truncated]" else text
  }

  private fun runMobileToolShell(
    category: String,
    script: String,
    workspacePath: String?,
    timeoutSeconds: Long,
  ): String {
    val cwd = mobileToolCwd(workspacePath)
    val termuxRun = File(usrDir, "libexec/dsh/termux-run")
    if (!termuxRun.isFile) {
      return JSONObject()
        .put("ok", false)
        .put("category", category)
        .put("cwd", cwd.absolutePath)
        .put("error", "内置 Termux 执行器不可用")
        .toString()
    }

    val log = File.createTempFile("dsh-mobile-tool-", ".log", context.cacheDir)
    var process: Process? = null
    return try {
      val builder = ProcessBuilder(
        "/system/bin/sh",
        termuxRun.absolutePath,
        "bash",
        "-lc",
        script,
      )
      builder.environment().putAll(engineEnv(preloadBin))
      builder.directory(cwd)
      builder.redirectErrorStream(true)
      builder.redirectOutput(log)
      process = builder.start()

      val finished = process.waitFor(timeoutSeconds, TimeUnit.SECONDS)
      if (!finished) {
        process.destroy()
        if (!process.waitFor(500, TimeUnit.MILLISECONDS)) process.destroyForcibly()
      }
      val exitCode = if (finished) process.exitValue() else -2
      val output = readMobileToolLog(log)
      JSONObject()
        .put("ok", finished && exitCode == 0)
        .put("category", category)
        .put("cwd", cwd.absolutePath)
        .put("exitCode", exitCode)
        .put("timedOut", !finished)
        .put("output", output)
        .apply {
          if (!finished) put("error", "命令执行超时（$timeoutSeconds 秒）")
        }
        .toString()
    } catch (t: Throwable) {
      try { process?.destroyForcibly() } catch (_: Throwable) {}
      JSONObject()
        .put("ok", false)
        .put("category", category)
        .put("cwd", cwd.absolutePath)
        .put("exitCode", -3)
        .put("error", t.message ?: t.javaClass.simpleName)
        .put("output", readMobileToolLog(log))
        .toString()
    } finally {
      try { log.delete() } catch (_: Throwable) {}
    }
  }

  private fun compatibilityHint(text: String): String? = when {
    text.contains("node-addon-require-builtin", ignoreCase = true) ->
      "Android 兼容层缺少 require-builtin 回退；请用 v0.1 的兼容构建脚本重新生成 runtime。"
    text.contains("flock is not supported", ignoreCase = true) ->
      "检测到 Android flock 原生绑定不兼容；请重新生成已应用 single-process flock fallback 的 runtime。"
    text.contains("pty.node", ignoreCase = true) ->
      "node-pty 原生模块不可用；构建端需安装 clang/cmake/make/python 后重新构建。"
    text.contains("sharp", ignoreCase = true) && text.contains("android", ignoreCase = true) ->
      "Sharp Android 原生绑定不可用；v0.1 兼容构建会安装 @img/sharp-wasm32 回退。"
    text.contains("UNSUPPORTED_SCHEMA", ignoreCase = true) || text.contains("schema.type must be one of", ignoreCase = true) ->
      "检测到社区插件使用旧版工具输出 JSON Schema；Android 宿主会在工具注册边界做非破坏式兼容规范化，不改写插件源码或用户数据。"
    text.contains("duplicate loader entry id", ignoreCase = true) ->
      "检测到重复 loader entry id。Android 兼容层只会合并内容完全一致的重复声明；若同一 id 的两份声明内容不同，仍保持 DSH 原生 fail-loud，避免覆盖错误配置。插件、聊天和用户配置文件不会被自动删除。"
    text.contains("installSettingsSection", ignoreCase = true) || text.contains("settingsNamespace", ignoreCase = true) ->
      "检测到旧版社区插件 Settings API；请更新插件，或使用 v0.1 的 legacy settings compatibility shim。"
    text.contains("git", ignoreCase = true) && (text.contains("not found", ignoreCase = true) || text.contains("ENOENT", ignoreCase = true)) ->
      "Git/GitHub 插件安装需要 v0.1 的内置 Git runtime；请重新构建并确认日志显示 Git/SSH/CA runtime: OK。"
    text.contains("certificate", ignoreCase = true) || text.contains("SSL certificate", ignoreCase = true) ->
      "检测到 TLS/CA 错误；v0.1 会内置 CA bundle 并向 Git/curl/Node 显式注入证书路径。"
    else -> null
  }

  /** Human-readable recovery hint for plugin package-manager failures. */
  fun pluginCompatibilityAdvice(result: PluginCommandResult): String? = when (result.failureKind) {
    "build-blocked" -> if (result.pendingBuilds.isEmpty())
      "pnpm 阻止了安装期构建脚本。请只对可信插件授权其 prepare/install 脚本后重试。"
    else "pnpm 阻止了安装期构建脚本；可授权并重试：${result.pendingBuilds.joinToString(", ")}"
    "git-runtime" -> "内置 Git 无法由 pnpm/Node 子进程执行。已阻止安装，避免更改插件配置；请使用包含 Git noexec 修复的新 APK。"
    "network" -> "网络请求连续失败。已自动重试两次；检查 VPN、DNS、npm registry 或 GitHub 连通性。"
    "not-found" -> "注册表或远程仓库未找到该插件。检查包名、仓库地址、分支或私有仓库凭据。"
    "no-matching-version" -> "没有匹配的插件版本。检查版本范围，或改用插件作者明确支持的版本。"
    "workspace-protocol" -> "该源码包仍引用 monorepo 的 workspace: 依赖。优先安装作者发布的 npm 包或 pnpm pack 生成的 .tgz。"
    "unsupported-platform" -> "插件或其依赖未声明 Android/arm64 支持。预编译的 Linux/Windows/macOS 原生模块不能直接在 Android 使用。"
    "engine" -> "插件声明的 Node.js engine 与内置 Node 不兼容。"
    "native-build" -> "插件需要在安装时编译原生 Node 模块；APK 运行时不内置完整编译工具链，优先使用带 Android 预编译产物或纯 JS/WASM 的版本。"
    "integrity" -> "下载包完整性校验失败。清理该插件缓存后重试，或换用可信 tarball/npm 来源。"
    "disk-full" -> "应用私有存储空间不足，无法完成插件安装。"
    "permission" -> "插件安装遇到 Android 文件权限/执行权限限制。"
    "profile-invalid" -> "插件包已落盘，但其 DSH 配置层与当前稳定版不兼容；兼容层已尽量保持 Host 可启动。"
    "timeout" -> "插件安装超时；大型 Git 插件首次 prepare 构建可能较慢。"
    else -> compatibilityHint(result.output)
  }

  /** Runtime is ready only when every file startEngine() actually requires exists. */
  val engineReady: Boolean get() = runtimeHealth().ok

  fun runtimeHealth(): RuntimeHealth {
    val files = runtimeHealthFilesOnly()
    val missing = files.missing.toMutableList()
    if (missing.isEmpty() && !installedRuntimeAccepted()) missing += "runtime identity mismatch"
    return RuntimeHealth(missing.isEmpty(), missing)
  }

  /**
   * Mark the runtime for transactional replacement without deleting it first.
   *
   * A repair must never destroy the last runnable /usr before a replacement has
   * been completely extracted and validated. User HOME is never touched here.
   */
  fun clearBrokenRuntime() = synchronized(PROCESS_LIFECYCLE_LOCK) {
    // Never lose the process handle or invalidate the installed runtime while
    // a previous Host is still running or its exit has not been confirmed.
    if (isEngineProcessAlive()) {
      throw java.io.IOException("旧 DSH 进程仍在运行，已取消运行时替换；请先在 Android 设置中强行停止应用")
    }
    STOP_GENERATION.incrementAndGet()
    if (runtimeIdMarker.exists() && !runtimeIdMarker.delete()) {
      throw java.io.IOException("无法标记运行时以进行修复")
    }
    ACTIVE_PROCESS.set(null)
    engineProcess = null
  }

  /**
   * Token-bearing DSH Web URL printed by the current Host at startup. Newer
   * stable DSH releases protect the local UI with a one-time URL token; the
   * Android WebView must consume that URL once so the Host can issue its
   * session cookie. Falling back to the bare loopback URL keeps older DSH
   * releases working unchanged.
   */
  fun webStartupUrl(): String {
    val launch = HostLog.startupUrl(engineLogFile) ?: return EngineProbe.ENGINE_URL
    // Keep the WebView and its cookie on our one allowed origin even if Node
    // prints the loopback address as localhost or [::1].
    return EngineProbe.ENGINE_URL + "/?token=" + launch.substringAfter("?token=")
  }

  /** Android startup checkpoint, never includes config, credentials or prompts. */
  private fun recordBootStage(stage: String) {
    try {
      bootStageFile.writeText("stage=" + stage + "\n" +
        "epochMs=" + System.currentTimeMillis() + "\n")
    } catch (t: Throwable) {
      Log.w(TAG, "cannot write boot-stage log", t)
    }
  }

  /** Read-only source-level inventory. Never export config or manifest content. */
  private fun normalProfileLayerDiagnostics(): String {
    val root = File(homeDir, ".dsh")
    val web = File(root, "profiles/web")
    fun describe(file: File): String =
      if (!file.isFile) "absent" else "present bytes=" + file.length()
    val manifest = File(web, "package.json")
    val counts = try {
      val bundles = JSONObject(manifest.readText()).optJSONObject("dsh")
        ?.optJSONObject("profile")?.optJSONArray("bundles")
      var official = 0
      var extra = 0
      val extraNames = mutableListOf<String>()
      if (bundles != null) for (i in 0 until bundles.length()) {
        val name = bundles.optString(i)
        if (name.startsWith("@deepseek-ai/")) official++ else {
          extra++
          // Never emit raw git URLs, paths, tokens or arbitrary manifest text.
          // Only conventional npm package IDs are safe for copied diagnostics.
          if (name.matches(Regex("""(?:@[a-zA-Z0-9._-]+/)?[a-zA-Z0-9._-]{1,80}""")))
            extraNames += name
        }
      }
      "official=" + official + " additional=" + extra +
        " npmIds=" + (if (extraNames.isEmpty()) "none" else extraNames.joinToString(","))
    } catch (_: Throwable) { "unreadable" }
    return buildString {
      append("web manifest: ").append(describe(manifest)).append(" bundles: ").append(counts)
      append("\nweb patch (private): ").append(describe(File(web, "cordis.patch.yml")))
      append("\nweb patch (public): ").append(describe(File(dshDataDir, "profiles/web/cordis.patch.yml")))
      append("\nhome-global patch: ").append(describe(File(root, "cordis.patch.yml")))
      append("\nAndroid-managed MCP: ")
      append(if (ShellState.normalMcpDiagnosticEnabled(context)) "disabled-for-this-launch" else "normal")
      append("\nOfficial-only real-home probe: ").append(ShellState.officialOnlyDiagnosticEnabled(context))
      append("\nNormal Web preboot compatibility: ")
      append(if (ShellState.normalPrebootCompatDiagnosticEnabled(context)) "skipped-for-this-launch" else "normal")
      val lastRecovery = ShellState.lastPrebootTrialRecovery(context)
      if (lastRecovery.isNotBlank()) append("\nPrevious Web trial auto-recovery: ").append(lastRecovery)
      append("\n").append(profilePatchPathDiagnostics("web"))
    }
  }

  /** Only identify a process we started in this Android process. A saved
   * preference alone is not proof that the still-running Host changed mode. */
  private fun selectedHostMode(): String = when {
    ShellState.safeModeEnabled(context) -> "safe"
    ShellState.officialOnlyDiagnosticEnabled(context) -> "official-only"
    ShellState.normalMcpDiagnosticEnabled(context) -> "normal-no-mcp"
    ShellState.normalPrebootCompatDiagnosticEnabled(context) -> "normal-no-preboot-compat"
    else -> "normal"
  }

  fun isManagedHostModeMismatched(): Boolean {
    val live = ACTIVE_PROCESS.get() ?: return false
    return try {
      live.isAlive && ACTIVE_PROCESS_MODE.get()?.let { it != selectedHostMode() } == true
    } catch (_: Throwable) { false }
  }

  /**
   * One-tap, model-independent Android Shell diagnostic.
   *
   * This intentionally starts known read-only commands using Android's Java
   * ProcessBuilder. The model Shell may be completely broken; this diagnostic
   * can still tell us which native launch boundary fails without exposing
   * credentials, copying user files, changing profiles, or restarting Host.
   */
  fun nativeShellDiagnostics(): String {
    val runtime = engineEnv()
    val prefix = usrDir.absolutePath
    val bridge = File(usrDir, "libexec/dsh-mobile/android-exec.sh").absolutePath
    val sandbox = File(usrDir, "libexec/dsh-mobile/android-sandbox-runner.sh").absolutePath
    val bash = File(usrDir, "bin/bash").absolutePath
    val node = File(usrDir, "bin/node").absolutePath
    val scrubbedRuntime = runtime.filterKeys { name ->
      !name.startsWith("DSH_", ignoreCase = true) &&
        !Regex("KEY|PASSWORD|SECRET|TOKEN", RegexOption.IGNORE_CASE).containsMatchIn(name)
    }

    fun check(label: String, argv: List<String>, marker: String, envMode: String): Triple<String, Boolean, Boolean> {
      val startedAt = System.nanoTime()
      var child: Process? = null
      val captured = java.io.ByteArrayOutputStream()
      try {
        val builder = ProcessBuilder(argv).directory(homeDir).redirectErrorStream(true)
        if (envMode != "system") {
          val environment = builder.environment()
          val removed = environment.keys.filter { name ->
            name.startsWith("DSH_", ignoreCase = true) ||
              Regex("KEY|PASSWORD|SECRET|TOKEN", RegexOption.IGNORE_CASE).containsMatchIn(name)
          }
          for (name in removed) environment.remove(name)
          environment.putAll(scrubbedRuntime)
          // A Java child started with the full runtime environment is NOT
          // equivalent to a plain Android system shell: LD_PRELOAD and
          // LD_LIBRARY_PATH can affect /system/bin/sh, head and linker64.
          // Test those variables independently, without exposing their values.
          if (envMode == "no-preload" || envMode == "no-preload-no-libpath") {
            environment.remove("LD_PRELOAD")
          }
          if (envMode == "no-preload-no-libpath") environment.remove("LD_LIBRARY_PATH")
        }
        val active = builder.start()
        child = active
        val reader = Thread({
          try {
            active.inputStream.use { input ->
              val buffer = ByteArray(1024)
              while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                synchronized(captured) {
                  val room = 4096 - captured.size()
                  if (room > 0) captured.write(buffer, 0, minOf(n, room))
                }
              }
            }
          } catch (_: Throwable) {}
        }, "dsh-native-shell-probe-output")
        reader.isDaemon = true
        reader.start()
        val finished = active.waitFor(4500, TimeUnit.MILLISECONDS)
        if (!finished) {
          active.destroyForcibly()
          active.waitFor(900, TimeUnit.MILLISECONDS)
        }
        reader.join(300)
        val output = synchronized(captured) { captured.toString("UTF-8").take(4096).trim() }
        val durationMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startedAt)
        val exit = if (active.isAlive) "still-alive" else runCatching { active.exitValue().toString() }.getOrDefault("unknown")
        val passed = finished && exit == "0" && output.contains(marker)
        val report = buildString {
          append(label).append(": ").append(if (passed) "PASS" else "FAIL")
          append(" exit=").append(exit)
          append(" timeout=").append(!finished)
          append(" elapsedMs=").append(durationMs)
          if (output.isNotBlank()) append("\n  output: ").append(output.replace("\n", "\n  ").take(1600))
          else append("\n  output: (none)")
        }
        // Never spawn another native probe if Android did not reap this child
        // even after a forced kill; accumulating stuck children is unsafe.
        return Triple(report, passed, active.isAlive)
      } catch (t: Throwable) {
        return Triple(label + ": EXCEPTION " + t.javaClass.simpleName +
          " (" + (t.message ?: "").take(300) + ")", false, child?.isAlive == true)
      } finally {
        child?.let { active -> if (active.isAlive) runCatching { active.destroyForcibly() } }
      }
    }

    val nodeSubprocessProbe = """
      const { spawn } = require('node:child_process');
      const prefix = process.env.TERMUX__PREFIX;
      const runner = prefix + '/libexec/dsh-mobile/android-sandbox-runner.sh';
      const child = spawn('/system/bin/sh',
        [runner, 'read-only', process.env.HOME, '--', 'bash', '-c', 'printf NODE_SPAWN_OK'],
        {stdio:['ignore','pipe','pipe'],env:process.env});
      child.stdout.on('data', b => process.stdout.write(b));
      child.stderr.on('data', b => process.stderr.write(b));
      child.on('error', e => { console.error(e.message); process.exitCode=90; });
      child.on('exit', (code, signal) => {
        if (signal) console.error('child signal=' + signal);
        process.exitCode = code == null ? 91 : code;
      });
    """.trimIndent()
    // subprocess-local uses detached POSIX process groups. Android's process
    // group/session behavior may differ from ProcessBuilder or ordinary spawn.
    // Keep the non-detached probe as the control, then vary only detached.
    val nodeDetachedProbe = nodeSubprocessProbe
      .replace("stdio:['ignore','pipe','pipe'],env:process.env",
        "detached:true,stdio:['ignore','pipe','pipe'],env:process.env")
      .replace("NODE_SPAWN_OK", "NODE_DETACHED_OK")

    return buildString {
      append("DSH Android native Shell stage diagnostic (read-only)\n")
      append("This test does not invoke the model tool or modify the workspace.\n")
      append("Controlled environment experiment: runtime env vs LD_PRELOAD / LD_LIBRARY_PATH isolation.\n")
      var unreaped = false
      fun probe(label: String, argv: List<String>, marker: String, envMode: String): Boolean {
        if (unreaped) return false
        val (report, passed, stuck) = check(label, argv, marker, envMode)
        append(report).append("\n\n")
        if (stuck) {
          unreaped = true
          append("STOP: a child is still alive after forced termination. No more processes will be started.\n")
        }
        return passed
      }
      val systemArgv = listOf("/system/bin/sh", "-c", "printf ANDROID_SH_OK")
      probe("01 system-sh", systemArgv, "ANDROID_SH_OK", "system")
      if (!unreaped) probe("01a system-sh-runtime-no-preload-no-libpath", systemArgv,
        "ANDROID_SH_OK", "no-preload-no-libpath")
      if (!unreaped) probe("01b system-sh-runtime-no-preload", systemArgv,
        "ANDROID_SH_OK", "no-preload")
      if (!unreaped) {
        // -x is diagnostic only, and traces the bridge's fixed commands
        // (not user input). It pinpoints whether the bridge hangs before
        // head, during the ELF magic check, or at linker64 exec.
        val bridgeTrace = probe("02a bridge-bash-no-preload-trace",
          listOf("/system/bin/sh", "-x", bridge, bash, "-c", "printf BASH_TRACE_OK"),
          "BASH_TRACE_OK", "no-preload")
        if (!bridgeTrace && !unreaped) {
          probe("02b direct-linker-bash-no-preload",
            listOf("/system/bin/linker64", bash, "-c", "printf BASH_DIRECT_OK"),
            "BASH_DIRECT_OK", "no-preload")
        }
      }
      // The full environment is the only added difference from 01b. If
      // this stage hangs, a preloaded library is a stronger hypothesis than
      // Bash's own ELF, because Bash has not been launched in either stage.
      if (!unreaped) probe("01c system-sh-full-runtime", systemArgv,
        "ANDROID_SH_OK", "runtime")

      val bashReady = if (!unreaped) probe("02 linker-bash",
        listOf("/system/bin/sh", bridge, bash, "-c", "printf BASH_OK"),
        "BASH_OK", "runtime") else false
      if (bashReady && !unreaped) {
        probe("03 sandbox-bash", listOf("/system/bin/sh", sandbox, "read-only", homeDir.absolutePath,
          "--", "bash", "-c", "printf SANDBOX_OK"), "SANDBOX_OK", "runtime")
        if (!unreaped) probe("04 node-child-sandbox",
          listOf("/system/bin/sh", bridge, node, "-e", nodeSubprocessProbe), "NODE_SPAWN_OK", "runtime")
        if (!unreaped) probe("05 node-detached-sandbox",
          listOf("/system/bin/sh", bridge, node, "-e", nodeDetachedProbe), "NODE_DETACHED_OK", "runtime")
      } else if (!unreaped) {
        append("03–05 SKIPPED: the prerequisite full-runtime Bash bridge did not pass.\n")
      }
      append("\nInterpretation: 01b PASS + 01c FAIL implicates LD_PRELOAD; 01a PASS + 01b FAIL implicates LD_LIBRARY_PATH or its interaction. ")
      append("02a failure output identifies the bridge step; 02a FAIL + 02b PASS implicates the bridge itself.\n")
      append("Passing native probes does not prove model Shell registration or lifecycle correctness.")
    }
  }

  /** Last useful engine diagnostics for the recovery screen. */
  fun engineDiagnostics(maxChars: Int = 6000): String {
    val health = runtimeHealth()
    val tail = HostLog.diagnosticTail(engineLogFile, maxChars)
    return buildString {
      append("DSH ").append(dshVersion())
      if (compatManifestFile.isFile) append(" · Android compat runtime")
      if (!health.ok) append("\n").append(health.describe())
      append("\nSelected startup mode: ").append(selectedHostMode())
      val live = ACTIVE_PROCESS.get()
      if (live?.isAlive == true) {
        append("\nLive managed Host mode: ").append(ACTIVE_PROCESS_MODE.get() ?: "unknown")
        if (live is ManagedHostProcess) {
          append("\nHost force-stop: ").append(live.forceStopStatus)
        }
      }
      val spawned = try { lastLaunchedModeFile.readText().take(150).trim() } catch (_: Throwable) { "" }
      if (spawned.isNotBlank()) append("\nLast Host spawn: ").append(spawned.replace("\n", " "))
      val startError = LAST_START_ERROR
      if (startError.isNotBlank()) {
        if (isNotEmpty()) append('\n')
        append(startError)
      }
      val stage = try { bootStageFile.readText().take(300) } catch (_: Throwable) { "" }
      if (stage.isNotBlank()) {
        append("\n\n--- Android boot stage ---\n").append(stage.trim())
        if (!ShellState.safeModeEnabled(context)) {
          append("\n--- Normal web profile layers (redacted) ---\n")
          append(normalProfileLayerDiagnostics())
        }
      }
      if (tail.isNotBlank()) {
        if (isNotEmpty()) append("\n\n--- engine.log ---\n")
        append(tail)
      }
      compatibilityHint(startError + "\n" + tail)?.let { hint ->
        append("\n\n--- Android compatibility ---\n").append(hint)
      }
    }.trim()
  }

  /** 进程级启动守卫（MainActivity 与 EngineService 各自 new EngineManager，
   *  实例字段互不可见——双启动竞态必须用 companion 级 CAS）。 */
  private val starting: Boolean
    get() = STARTING.get()

  /**
   * Extract the bundled snapshot archive into filesDir. Runs on any thread;
   * callers own the progress UI.
   * @param onProgress bytesDone, bytesTotal.
   * @returns true on success.
   */
  /**
   * Runtime archives can contain a bootstrap home/. That tree is install-time
   * seed data, not an upgrade payload. Once a prior runtime/user profile exists,
   * HOME is authoritative and must survive APK replacement and runtime repair.
   */
  private fun shouldPreserveUserHome(): Boolean {
    if (userHomeInitializedMarker.isFile || runtimeIdMarker.isFile) return true
    if (File(dshDataDir, ".migrated-from").isFile) return true
    val dsh = File(homeDir, ".dsh")
    val webProfile = File(dsh, "profiles/web")
    return File(dsh, ".credentials.yaml").isFile ||
      File(dsh, "sessions").exists() ||
      File(dsh, "storages").exists() ||
      File(dsh, "attachments").exists() ||
      File(dsh, "skills").exists() ||
      File(webProfile, "package.json").isFile ||
      File(webProfile, "pnpm-lock.yaml").isFile ||
      File(webProfile, "node_modules").isDirectory
  }

  private fun runtimeHealthFilesAt(rootUsr: File): RuntimeHealth {
    val required = listOf(
      File(rootUsr, "bin/node") to "usr/bin/node",
      // Fail installation/repair if the embedded Node toolchain is partial:
      // model Bash and in-Web plugin installation need all three CLIs.
      File(rootUsr, "bin/npm") to "usr/bin/npm",
      File(rootUsr, "bin/npx") to "usr/bin/npx",
      File(rootUsr, "bin/pnpm") to "usr/bin/pnpm",
      File(rootUsr, "lib/node_modules/npm/bin/npm-cli.js") to "usr/lib/node_modules/npm/bin/npm-cli.js",
      File(rootUsr, "lib/node_modules/npm/bin/npx-cli.js") to "usr/lib/node_modules/npm/bin/npx-cli.js",
      File(rootUsr, "lib/node_modules/pnpm/package.json") to "usr/lib/node_modules/pnpm/package.json",
      File(rootUsr, "lib/node_modules/@deepseek-ai/dsh/lib/bin.js") to "@deepseek-ai/dsh/lib/bin.js",
      File(rootUsr, "lib/libtermux-exec-ld-preload.so") to "usr/lib/libtermux-exec-ld-preload.so",
      File(rootUsr, "bin/bash") to "usr/bin/bash",
      File(rootUsr, "libexec/dsh-mobile/android-sandbox-runner.sh") to "usr/libexec/dsh-mobile/android-sandbox-runner.sh",
      File(rootUsr, "libexec/dsh-mobile/android-exec.sh") to "usr/libexec/dsh-mobile/android-exec.sh",
      File(rootUsr, "libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs") to "usr/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs",
      File(rootUsr, "libexec/dsh-mobile/toolbox-mcp.mjs") to "usr/libexec/dsh-mobile/toolbox-mcp.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-inspector-tools.mjs") to "usr/libexec/dsh-mobile/dsh-inspector-tools.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-project-language.mjs") to "usr/libexec/dsh-mobile/dsh-project-language.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-project-index.mjs") to "usr/libexec/dsh-mobile/dsh-project-index.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-workspace-lsp.mjs") to "usr/libexec/dsh-mobile/dsh-workspace-lsp.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lsp-session.mjs") to "usr/libexec/dsh-mobile/dsh-lsp-session.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-workspace-files.mjs") to "usr/libexec/dsh-mobile/dsh-workspace-files.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-project-build.mjs") to "usr/libexec/dsh-mobile/dsh-project-build.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-dev-plan.mjs") to "usr/libexec/dsh-mobile/dsh-dev-plan.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-android-tool-spawn.mjs") to "usr/libexec/dsh-mobile/dsh-android-tool-spawn.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-bounded-spawn.mjs") to "usr/libexec/dsh-mobile/dsh-bounded-spawn.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-dev-process.mjs") to "usr/libexec/dsh-mobile/dsh-dev-process.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-dev-tasks.mjs") to "usr/libexec/dsh-mobile/dsh-dev-tasks.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-apk-lab.mjs") to "usr/libexec/dsh-mobile/dsh-apk-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-device-lab.mjs") to "usr/libexec/dsh-mobile/dsh-device-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-evidence-lab.mjs") to "usr/libexec/dsh-mobile/dsh-evidence-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-review-lab.mjs") to "usr/libexec/dsh-mobile/dsh-review-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-maintenance-lab.mjs") to "usr/libexec/dsh-mobile/dsh-maintenance-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-remote-lab.mjs") to "usr/libexec/dsh-mobile/dsh-remote-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-trace-lab.mjs") to "usr/libexec/dsh-mobile/dsh-trace-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-mcp-lab.mjs") to "usr/libexec/dsh-mobile/dsh-mcp-lab.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lab-browser.mjs") to "usr/libexec/dsh-mobile/dsh-lab-browser.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lab-project.mjs") to "usr/libexec/dsh-mobile/dsh-lab-project.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lab-core.mjs") to "usr/libexec/dsh-mobile/dsh-lab-core.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-web-page-reader.mjs") to "usr/libexec/dsh-mobile/dsh-web-page-reader.mjs",
      File(rootUsr, "share/dsh-modsearch-recovery/node_modules/@liustack/modsearch/dist/main.js") to "usr/share/dsh-modsearch-recovery/node_modules/@liustack/modsearch/dist/main.js",
      File(rootUsr, "libexec/dsh-mobile/dsh-code-engine.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-code-engine-v3.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-v3.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-code-engine-v4.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-v4.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-code-engine-ast.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-ast.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-code-engine-workflow.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-workflow.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-code-engine-journal.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-journal.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lua-tools.mjs") to "usr/libexec/dsh-mobile/dsh-lua-tools.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lua-case.mjs") to "usr/libexec/dsh-mobile/dsh-lua-case.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-lua-analysis-core.mjs") to "usr/libexec/dsh-mobile/dsh-lua-analysis-core.mjs",
      File(rootUsr, "libexec/dsh-mobile/dsh-luau-runner.mjs") to "usr/libexec/dsh-mobile/dsh-luau-runner.mjs",
      File(rootUsr, "libexec/dsh-mobile/basic-toolbox-mcp.mjs") to "usr/libexec/dsh-mobile/basic-toolbox-mcp.mjs",
      File(rootUsr, "libexec/dsh/wrappers/python3") to "usr/libexec/dsh/wrappers/python3",
      File(rootUsr, "libexec/dsh/wrappers/pip3") to "usr/libexec/dsh/wrappers/pip3",
      File(rootUsr, "libexec/dsh/wrappers/pkg") to "usr/libexec/dsh/wrappers/pkg",
      File(rootUsr, "libexec/dsh/wrappers/apt") to "usr/libexec/dsh/wrappers/apt",
      File(rootUsr, "libexec/dsh/wrappers/dpkg") to "usr/libexec/dsh/wrappers/dpkg",
      File(rootUsr, "bin/proot") to "usr/bin/proot",
    )
    val missing = required.filterNot { it.first.isFile }.map { it.second }.toMutableList()
    if (listOf("pnpm.cjs", "pnpm.mjs", "pnpm.js").none { entry ->
        File(rootUsr, "lib/node_modules/pnpm/bin/$entry").isFile
      }) {
      missing.add("usr/lib/node_modules/pnpm/bin/<pnpm entrypoint>")
    }
    return RuntimeHealth(missing.isEmpty(), missing)
  }

  private fun seedHomeFromStage(stageHome: File) {
    if (!stageHome.isDirectory) return
    if (shouldPreserveUserHome()) return
    if (!homeDir.exists()) {
      if (!stageHome.renameTo(homeDir)) {
        homeDir.mkdirs()
        copyTree(stageHome, homeDir, emptySet(), overwrite = false)
      }
      return
    }
    // A pre-existing HOME may contain user-created files even without an old
    // marker. Never replace it; only seed files that do not already exist.
    copyTree(stageHome, homeDir, emptySet(), overwrite = false)
  }

  // Multiple Activity instances can overlap during recreation. Only one may
  // install /usr, and a delayed second request must reuse the completed install.
  fun extractSnapshot(onProgress: (Long, Long) -> Unit): Boolean = synchronized(RUNTIME_INSTALL_LOCK) {
    if (engineReady) return@synchronized true
    if (STARTING.get() || isEngineProcessAlive()) {
      LAST_START_ERROR = "引擎正在启动或运行，已取消运行时替换"
      return@synchronized false
    }
    installSnapshot(onProgress)
  }

  private fun installSnapshot(onProgress: (Long, Long) -> Unit): Boolean {
    val stageRoot = File(context.filesDir, ".runtime-stage-" + System.nanoTime())
    val stageUsr = File(stageRoot, "usr")
    val stageHome = File(stageRoot, "home")
    val backupUsr = File(context.filesDir, ".usr-backup-" + System.nanoTime())
    var oldUsrBackedUp = false
    var newUsrCommitted = false

    return try {
      // Never extract directly over the live runtime. A malformed archive,
      // unsupported symlink or interrupted copy must leave both user data and
      // the previous /usr untouched.
      if (!stageRoot.mkdirs()) throw java.io.IOException("无法创建运行时暂存目录")

      val snapshotLength = context.assets.openFd("snapshot.tar.xz").use { it.length }
      SnapshotExtractor.extract(
        context.assets.open("snapshot.tar.xz"),
        snapshotLength,
        stageRoot,
        preservedRoots = emptySet(),
        onProgress = onProgress,
      )

      val stagedHealth = runtimeHealthFilesAt(stageUsr)
      if (!stagedHealth.ok) {
        throw java.io.IOException("暂存运行时不完整：" + stagedHealth.describe())
      }

      // Seed HOME independently. Existing user HOME is authoritative and is
      // never renamed/deleted as part of a runtime repair.
      seedHomeFromStage(stageHome)

      if (usrDir.exists()) {
        if (backupUsr.exists()) backupUsr.deleteRecursively()
        if (!usrDir.renameTo(backupUsr)) {
          throw java.io.IOException("无法备份现有运行时；已取消修复以保护数据")
        }
        oldUsrBackedUp = true
      }

      if (!stageUsr.renameTo(usrDir)) {
        throw java.io.IOException("无法提交新运行时")
      }
      newUsrCommitted = true

      val health = runtimeHealthFilesOnly()
      if (!health.ok) {
        throw java.io.IOException("新运行时提交后校验失败：" + health.describe())
      }

      runtimeIdMarker.writeText(bundledRuntimeId())
      userHomeInitializedMarker.writeText("1\n")
      if (oldUsrBackedUp) backupUsr.deleteRecursively()
      stageRoot.deleteRecursively()
      LAST_START_ERROR = ""
      true
    } catch (t: Throwable) {
      // Roll back /usr if commit had started. HOME and public DSH data are never
      // part of this transaction and therefore cannot be lost here.
      try {
        if (newUsrCommitted && usrDir.exists()) usrDir.deleteRecursively()
        if (oldUsrBackedUp && backupUsr.exists() && !usrDir.exists()) {
          if (!backupUsr.renameTo(usrDir)) {
            Log.e(TAG, "runtime rollback rename failed; backup retained at ${backupUsr.absolutePath}")
          }
        }
      } catch (rollback: Throwable) {
        Log.e(TAG, "runtime rollback failed", rollback)
      }
      try { stageRoot.deleteRecursively() } catch (_: Throwable) {}
      try { runtimeIdMarker.delete() } catch (_: Throwable) {}
      LAST_START_ERROR = "运行时解压异常：" + (t.message ?: t.javaClass.simpleName)
      Log.e(TAG, "transactional snapshot extract failed", t)
      false
    }
  }

  /**
   * 确保公共持久化目录就绪（幂等，后台线程调用）。
   *
   * 方案（issue apk#8）：DSH_HOME 本身**必须留在私有域**——dsh 每次启动会在
   * `$DSH_HOME/profiles/node_modules` 维护 flat-module 回退（每个依赖包一个
   * symlink 指向引擎安装位置），而公共目录（/storage/emulated/0）FUSE 禁止
   * 创建 symlink（实测 Permission denied），整体迁移会使引擎必然崩溃。
   *
   * 因此采用**数据项级迁移**：把用户数据搬到 Documents/dshdata，并在私有
   * 原位建立 symlink（app 私有域允许 symlink，实测 OK），dsh 读写跟随
   * symlink 落到公共目录：
   *  - settings.yaml：拷贝到公共（settings-file 经 cordis.patch.yml 的
   *    config.path 直接指向公共文件，规避原子写替换 symlink 的问题）
   *  - sessions/、storages/、attachments/：整体搬移 + 私有 symlink
   *    （目录内写文件不会替换目录 symlink）
   *  - profiles/{web,headless}/cordis.yml + cordis.patch.yml：拷贝到公共
   *    + 私有替换为 symlink（dsh 启动只读这两个文件）
   *  - .credentials.yaml（API key）：**不迁移**——公共目录 FUSE 强制 660，
   *    credentials-local 权限校验会拒绝加载，且 key 暴露给其他应用；
   *    key 留在私有实体，由 cordis.patch.yml 的 credentials path 指向。
   * 迁移源在搬移后仅剩 symlink/保留实体，不删除公共副本。
   */
  @Synchronized
  fun ensureDshDataHome(): File {
    val dshData = dshDataDir
    val privateDsh = File(homeDir, ".dsh")
    val marker = File(dshData, ".migrated-from")
    if (privateDsh.isDirectory && !marker.exists()) {
      try {
        dshData.mkdirs()
        // settings.yaml is copied, never moved: settings-file is configured to
        // point at the public copy, while rollback must keep the private source.
        val privateSettings = File(privateDsh, "settings.yaml")
        val publicSettings = File(dshData, "settings.yaml")
        if (privateSettings.isFile && !publicSettings.exists()) copyFileIfExists(privateSettings, publicSettings)

        var complete = true
        complete = relocateDirTransactional(File(privateDsh, "sessions"), File(dshData, "sessions")) && complete
        complete = relocateDirTransactional(File(privateDsh, "storages"), File(dshData, "storages")) && complete
        complete = relocateDirTransactional(File(privateDsh, "attachments"), File(dshData, "attachments")) && complete

        for (profile in listOf("web", "headless")) {
          for (name in listOf("cordis.yml", "cordis.patch.yml")) {
            complete = relocateReadOnlyFileTransactional(
              File(privateDsh, "profiles/$profile/$name"),
              File(dshData, "profiles/$profile/$name"),
            ) && complete
          }
        }

        if (complete) {
          val tmp = File(dshData, ".migrated-from.tmp-${System.nanoTime()}")
          tmp.writeText(privateDsh.absolutePath + "\n")
          if (!tmp.renameTo(marker)) {
            tmp.copyTo(marker, overwrite = true)
            tmp.delete()
          }
          Log.i(TAG, "dshdata migration committed -> " + dshData.absolutePath)
        } else {
          Log.w(TAG, "dshdata migration left uncommitted; private data remains authoritative")
        }
      } catch (t: Throwable) {
        // Migration failure must never make the private DSH tree disappear.
        // Each destructive step rolls itself back; without the marker the next
        // launch retries only the still-uncommitted items.
        Log.e(TAG, "dshdata migration failed", t)
      }
    }
    // Existing public session data is authoritative even when the migration
    // marker survived but its private link did not (APK data repair/reinstall).
    // This is strictly additive: never overwrite a real private directory,
    // replace an existing symlink, or move/delete the public data.
    repairMissingDataLinks(privateDsh, dshData)
    return privateDsh
  }

  /**
   * Recover visibility of already-migrated user files after a missing private
   * symlink, including the case where .migrated-from survived reinstall.
   * Unlike migration, this operation never copies, renames or deletes files.
   */
  private fun repairMissingDataLinks(privateDsh: File, publicDsh: File) {
    if (!publicDsh.isDirectory) return
    fun linkMissing(relativePath: String, directory: Boolean) {
      val dst = File(publicDsh, relativePath)
      if (if (directory) !dst.isDirectory else !dst.isFile) return
      val src = File(privateDsh, relativePath)
      if (symlinkPointsTo(src, dst)) return
      // NOFOLLOW_LINKS differentiates a genuinely absent link from a dangling
      // or conflicting link. Both conflicts must be preserved for inspection.
      if (java.nio.file.Files.exists(src.toPath(), java.nio.file.LinkOption.NOFOLLOW_LINKS)) {
        Log.w(TAG, "data recovery preserved conflicting private entry: " + src.absolutePath)
        return
      }
      try {
        if (src.parentFile?.isDirectory != true && src.parentFile?.mkdirs() != true) {
          throw java.io.IOException("cannot create private parent for " + relativePath)
        }
        java.nio.file.Files.createSymbolicLink(src.toPath(), dst.toPath())
        Log.i(TAG, "reconnected existing DSH data: " + relativePath)
      } catch (t: Throwable) {
        Log.w(TAG, "cannot reconnect DSH data " + relativePath + "; original is untouched", t)
      }
    }
    linkMissing("sessions", true)
    linkMissing("storages", true)
    linkMissing("attachments", true)
    for (profile in listOf("web", "headless")) {
      linkMissing("profiles/$profile/cordis.yml", false)
      linkMissing("profiles/$profile/cordis.patch.yml", false)
    }
  }

  /** Read-only user-data inventory to distinguish invisible archives from
   * genuinely absent files. No message contents, tokens or paths are exported. */
  fun sessionDataDiagnostics(): String {
    val privateDsh = File(homeDir, ".dsh")
    val publicDsh = dshDataDir
    fun describe(root: File, label: String): String = buildString {
      append(label).append(": ")
      append(if (root.isDirectory) "目录存在" else "目录不可用")
      for (name in listOf("sessions", "storages", "attachments")) {
        val entry = File(root, name)
        val symlink = runCatching { java.nio.file.Files.isSymbolicLink(entry.toPath()) }.getOrDefault(false)
        val accessible = entry.isDirectory
        val count = if (accessible) runCatching { entry.list()?.size ?: -1 }.getOrDefault(-1) else -1
        append("\n  ").append(name).append(": ")
        append(when {
          symlink && !accessible -> "链接已损坏或目标不可访问"
          symlink -> "链接可访问"
          accessible -> "实体目录存在"
          else -> "未找到"
        })
        if (count >= 0) append("，直接子项 ").append(count)
      }
    }
    val backups = privateDsh.listFiles()?.filter {
      it.name.startsWith(".sessions.migration-backup-") && it.isDirectory
    }?.size ?: 0
    return buildString {
      append("公共迁移标记：").append(File(publicDsh, ".migrated-from").isFile)
      append("\n").append(describe(publicDsh, "Documents/dshdata"))
      append("\n").append(describe(privateDsh, "应用私有 DSH_HOME"))
      append("\n私有会话迁移备份目录数量：").append(backups)
      append("\n此检查只读取目录状态，不修改、删除或重建会话。")
    }
  }

  /** Copy one file only when present. Source remains untouched. */
  private fun copyFileIfExists(src: File, dst: File) {
    if (!src.isFile) return
    dst.parentFile?.mkdirs()
    src.copyTo(dst, overwrite = true)
  }

  private fun symlinkPointsTo(src: File, dst: File): Boolean = try {
    val p = src.toPath()
    java.nio.file.Files.isSymbolicLink(p) &&
      p.parent.resolve(java.nio.file.Files.readSymbolicLink(p)).normalize().toFile().canonicalFile == dst.canonicalFile
  } catch (_: Throwable) { false }

  /**
   * Transactional directory migration. The private source is first copied to a
   * public staging directory. Only after the public copy is complete is the
   * private directory renamed to a same-filesystem backup and replaced by a
   * symlink. If symlink creation fails, the private backup is restored before
   * the public copy is removed.
   */
  private fun relocateDirTransactional(src: File, dst: File): Boolean {
    if (symlinkPointsTo(src, dst)) return true

    // Repair a v0.13.1-style interrupted migration: public data exists while
    // the private source was deleted before symlink creation succeeded.
    if (!src.exists() && dst.isDirectory) {
      src.parentFile?.mkdirs()
      return try {
        java.nio.file.Files.createSymbolicLink(src.toPath(), dst.toPath())
        true
      } catch (t: Throwable) {
        Log.w(TAG, "repair symlink failed; restoring private directory ${src.absolutePath}", t)
        try {
          src.mkdirs()
          copyTree(dst, src, emptySet(), overwrite = false)
        } catch (restore: Throwable) {
          Log.e(TAG, "failed to restore private directory ${src.absolutePath}", restore)
        }
        false
      }
    }
    if (!src.exists()) return true
    if (!src.isDirectory) return false
    if (dst.exists()) {
      // Both trees contain data and there is no reliable ordering signal. Do
      // not overwrite either side automatically; keep the private tree live.
      Log.w(TAG, "migration conflict; both source and destination exist: ${src.absolutePath} / ${dst.absolutePath}")
      return false
    }

    dst.parentFile?.mkdirs()
    val stage = File(dst.parentFile, ".${dst.name}.migrate-${System.nanoTime()}")
    val backup = File(src.parentFile, ".${src.name}.migration-backup-${System.nanoTime()}")
    return try {
      stage.mkdirs()
      copyTree(src, stage, emptySet(), overwrite = true)
      if (!stage.renameTo(dst)) throw java.io.IOException("无法提交公共迁移目录 ${dst.absolutePath}")
      if (!src.renameTo(backup)) throw java.io.IOException("无法创建私有迁移备份 ${src.absolutePath}")
      try {
        java.nio.file.Files.createSymbolicLink(src.toPath(), dst.toPath())
      } catch (linkError: Throwable) {
        try { java.nio.file.Files.deleteIfExists(src.toPath()) } catch (_: Throwable) {}
        if (!backup.renameTo(src)) {
          src.mkdirs()
          copyTree(backup, src, emptySet(), overwrite = true)
          backup.deleteRecursively()
        }
        dst.deleteRecursively()
        throw linkError
      }
      // Preserve the previous physical generation until a separately verified
      // user-initiated cleanup. It is the only fallback if shared storage goes
      // missing after the link has been published.
      Log.i(TAG, "Preserved migration rollback generation: " + backup.absolutePath)
      true
    } catch (t: Throwable) {
      stage.deleteRecursively()
      if (!src.exists() && backup.exists()) {
        if (!backup.renameTo(src)) {
          src.mkdirs()
          try { copyTree(backup, src, emptySet(), overwrite = true) } catch (_: Throwable) {}
        }
      }
      Log.w(TAG, "transactional directory migration failed: ${src.absolutePath}", t)
      false
    }
  }

  /** Transactional migration for the read-only profile patch/config files. */
  private fun relocateReadOnlyFileTransactional(src: File, dst: File): Boolean {
    if (symlinkPointsTo(src, dst)) return true
    if (!src.exists() && dst.isFile) {
      src.parentFile?.mkdirs()
      return try {
        java.nio.file.Files.createSymbolicLink(src.toPath(), dst.toPath())
        true
      } catch (t: Throwable) {
        try { dst.copyTo(src, overwrite = false) } catch (_: Throwable) {}
        Log.w(TAG, "repair config symlink failed: ${src.absolutePath}", t)
        false
      }
    }
    if (!src.exists()) return true
    if (!src.isFile) return false
    if (dst.exists()) {
      Log.w(TAG, "config migration conflict; keeping private file: ${src.absolutePath}")
      return false
    }

    dst.parentFile?.mkdirs()
    val stage = File(dst.parentFile, ".${dst.name}.migrate-${System.nanoTime()}")
    val backup = File(src.parentFile, ".${src.name}.migration-backup-${System.nanoTime()}")
    return try {
      src.copyTo(stage, overwrite = false)
      if (!stage.renameTo(dst)) throw java.io.IOException("无法提交公共配置 ${dst.absolutePath}")
      if (!src.renameTo(backup)) throw java.io.IOException("无法备份私有配置 ${src.absolutePath}")
      try {
        java.nio.file.Files.createSymbolicLink(src.toPath(), dst.toPath())
      } catch (linkError: Throwable) {
        try { java.nio.file.Files.deleteIfExists(src.toPath()) } catch (_: Throwable) {}
        if (!backup.renameTo(src)) backup.copyTo(src, overwrite = true)
        dst.delete()
        throw linkError
      }
      backup.delete()
      true
    } catch (t: Throwable) {
      stage.delete()
      if (!src.exists() && backup.exists()) {
        if (!backup.renameTo(src)) try { backup.copyTo(src, overwrite = true) } catch (_: Throwable) {}
      }
      Log.w(TAG, "transactional config migration failed: ${src.absolutePath}", t)
      false
    }
  }

  /** Recursively copy physical directory content without following symlinks. */
  private fun copyTree(src: File, dst: File, skip: Set<String>, overwrite: Boolean) {
    val children = src.listFiles()
      ?: throw java.io.IOException("无法完整读取源目录，禁止继续迁移：" + src.absolutePath)
    children.forEach { f ->
      if (f.name in skip) return@forEach
      val target = File(dst, f.name)
      if (java.nio.file.Files.isSymbolicLink(f.toPath())) {
        throw java.io.IOException("迁移目录包含 symlink，拒绝自动搬移：${f.absolutePath}")
      }
      if (f.isDirectory) {
        if (!target.exists()) target.mkdirs()
        copyTree(f, target, skip, overwrite)
      } else if (!target.exists() || overwrite) {
        f.copyTo(target, overwrite = overwrite)
      }
    }
  }

  /**
   * The DSH launcher unconditionally loads `$DSH_HOME/cordis.patch.yml` for
   * every profile, even for a named safe profile. A profile override alone
   * cannot isolate faulty installed user plugins. Use an Android-owned DSH_HOME
   * with no links to the user's .dsh, profiles, credentials, or global patch.
   * The user's actual data remains in the original home and is never moved.
   */
  private fun ensureSafeDshHome(): File {
    if (java.nio.file.Files.isSymbolicLink(safeDshHomeDir.toPath()))
      throw java.io.IOException("安全模式专用目录意外是符号链接，拒绝进入")
    if (!safeDshHomeDir.isDirectory && !safeDshHomeDir.mkdirs())
      throw java.io.IOException("无法创建独立安全模式数据目录")
    return safeDshHomeDir
  }

  private fun prepareSafeModeProfile(): Pair<String, File> {
    val name = "android-safe-web"
    val dir = File(ensureSafeDshHome(), "profiles/$name")
    if (!dir.isDirectory && !dir.mkdirs()) throw java.io.IOException("无法创建安全模式 profile")
    val bundles = JSONArray().put("@deepseek-ai/dsh-base").put("@deepseek-ai/dsh-web-app")
    val manifest = JSONObject()
      .put("name", "dsh-profile-android-safe-web")
      .put("private", true)
      .put("dependencies", JSONObject())
      .put("dsh", JSONObject().put("profile", JSONObject().put("bundles", bundles)))
    val manifestFile = File(dir, "package.json")
    val contents = manifest.toString(2) + "\n"
    if (!manifestFile.isFile || manifestFile.readText() != contents)
      writeTextAtomic(manifestFile, contents)
    val profilePatch = File(dir, "cordis.patch.yml")
    if (!profilePatch.isFile || profilePatch.readText() != "[]\n")
      writeTextAtomic(profilePatch, "[]\n")

    // Safe DSH_HOME has no global user patch. Do not inspect or rewrite
    // the normal DSH_HOME/cordis.patch.yml; a plugin may have inserted any
    // valid YAML entry there, including rows without a simple "id".
    val overlay = File(context.filesDir, "mcp/android-safe-mode.patch.yml")
    overlay.parentFile?.mkdirs()
    val text = "- id: skill-filesystem\n  disabled: true\n- id: tool-skill\n  disabled: true\n"
    writeTextAtomic(overlay, text)
    return name to overlay
  }

  /** Diagnostic clone in the REAL data home. It composes only the two
   * official bundles; existing web package.json, patches and modules are NEVER
   * edited. A marker prevents overwriting a user's pre-existing profile. */
  private fun prepareOfficialOnlyDiagnosticProfile(): Pair<String, File> {
    val name = "android-official-probe-web-20261113"
    val dir = File(ensureDshDataHome(), "profiles/$name")
    val marker = File(dir, ".android-dsh-official-probe")
    if (java.nio.file.Files.isSymbolicLink(dir.toPath()))
      throw java.io.IOException("官方组件诊断目录是符号链接，拒绝修改")
    if (java.nio.file.Files.isSymbolicLink(marker.toPath()))
      throw java.io.IOException("诊断 Profile 所有权标记异常，拒绝修改")
    if (dir.exists() && (!marker.isFile || marker.readText() != "android-owned-official-probe-v1\n"))
      throw java.io.IOException("诊断 profile 名称已被占用，拒绝覆盖用户现有数据")
    if (!dir.isDirectory && !dir.mkdirs())
      throw java.io.IOException("无法创建官方组件诊断 profile")
    if (!marker.exists()) marker.writeText("android-owned-official-probe-v1\n")
    for (filename in listOf("package.json", "cordis.patch.yml"))
      if (java.nio.file.Files.isSymbolicLink(File(dir, filename).toPath()))
        throw java.io.IOException("诊断 Profile 中存在符号链接，拒绝修改")
    val bundles = JSONArray().put("@deepseek-ai/dsh-base").put("@deepseek-ai/dsh-web-app")
    val manifest = JSONObject()
      .put("name", "dsh-profile-android-official-probe-web")
      .put("private", true)
      .put("dependencies", JSONObject())
      .put("dsh", JSONObject().put("profile", JSONObject().put("bundles", bundles)))
    val manifestFile = File(dir, "package.json")
    val desired = manifest.toString(2) + "\n"
    if (!manifestFile.isFile || manifestFile.readText() != desired)
      writeTextAtomic(manifestFile, desired)
    val profilePatch = File(dir, "cordis.patch.yml")
    if (!profilePatch.isFile || profilePatch.readText() != "[]\n")
      writeTextAtomic(profilePatch, "[]\n")
    // CLI requires a named profile and a separate overlay path, exactly as
    // safe-mode boot does. Do not inherit the normal Web profile's user patch.
    val overlay = File(context.filesDir, "mcp/android-official-probe.patch.yml")
    writeTextAtomic(overlay, "[]\n")
    return name to overlay
  }

  /** Start the dsh web engine from the embedded snapshot. */
  fun startEngine(port: Int = 3080, runtimeAlreadyChecked: Boolean = false): Boolean {
    // A stop from another EngineManager instance must not race with launch.
    val stopGeneration = STOP_GENERATION.get()
    if (!runtimeAlreadyChecked) {
      val health = runtimeHealth()
      if (!health.ok) {
        LAST_START_ERROR = health.describe()
        Log.e(TAG, "engine start failed: " + health.describe())
        return false
      }
    }
    recordBootStage("preflight-ok")
    val preload = preloadBin
    // If a child is genuinely alive, both Activity and Service should reuse it
    // while its HTTP listener is still booting. If the old child already died,
    // clear the stale Process reference and allow an immediate restart. The old
    // 90-second timestamp-only cooldown could otherwise strand a relaunch on
    // the startup screen after a crash/OS reclaim: startEngine() returned true
    // without actually creating a new process.
    val active = ACTIVE_PROCESS.get()
    if (active != null) {
      val alive = try { active.isAlive } catch (_: Throwable) { false }
      if (alive) {
        if (isManagedHostModeMismatched()) {
          LAST_START_ERROR = "仍有旧启动模式的 Host 正在运行（" +
            (ACTIVE_PROCESS_MODE.get() ?: "unknown") + "），当前请求：" + selectedHostMode() +
            "。拒绝复用旧 Host；请停止旧进程后再启动。"
          return false
        }
        return true
      }
      synchronized(PROCESS_LIFECYCLE_LOCK) {
        if (ACTIVE_PROCESS.compareAndSet(active, null)) { ACTIVE_PROCESS_MODE.set(null); ACTIVE_HOST_NETWORK_ROUTE.set(null) }
      }
    }

    // 进程级 CAS：并发调用只有一个能真正启动（设备实证 EADDRINUSE 双启动）。
    synchronized(RUNTIME_INSTALL_LOCK) {
      if (stopGeneration != STOP_GENERATION.get()) return false
      if (!STARTING.compareAndSet(false, true)) return true
    }
    return try {
      // This must run before the Host starts, not only before Android-native
      // plugin operations: Web marketplace plugins invoke DSH's plugin manager
      // inside the already-running Host and therefore share this profile file.
      // Persist a one-shot trial marker BEFORE loading the full Web profile.
      // If the process dies here, the next Activity or sticky Service start
      // switches back to the proven official-only profile, preserving data.
      if (!ShellState.safeModeEnabled(context) &&
          !ShellState.officialOnlyDiagnosticEnabled(context) &&
          !ShellState.normalMcpDiagnosticEnabled(context) &&
          ShellState.normalPrebootCompatDiagnosticEnabled(context)) {
        ShellState.beginPrebootTrial(context)
      }
      val safeMode = ShellState.safeModeEnabled(context)
      val officialProbe = !safeMode && ShellState.officialOnlyDiagnosticEnabled(context)
      val noMcpDiagnostic = !safeMode && ShellState.normalMcpDiagnosticEnabled(context)
      val skipPrebootCompat = !safeMode && !officialProbe && !noMcpDiagnostic &&
        ShellState.normalPrebootCompatDiagnosticEnabled(context)
      recordBootStage(if (safeMode) "safe-profile" else if (officialProbe) "real-home-official-only-profile" else if (noMcpDiagnostic) "normal-profile-without-android-mcp" else if (skipPrebootCompat) "normal-profile-no-preboot-compat" else "normal-profile")
      // Recovery uses an isolated profile. Never run the normal web profile
      // repair helpers during a safe-mode boot: they can touch the user's
      // plugin tree and delay startup even though those plugins are disabled.
      if (!safeMode && !officialProbe && !skipPrebootCompat) {
        ensurePluginWorkspaceCompat("web")
        communityPluginClientWarnings("web").forEach { Log.w(TAG, "[plugin client compat] $it") }
        applyAndroidCodexModelPickerCompat("web").forEach { Log.i(TAG, "[plugin compat] $it") }
        applyAndroidCodexRelayTdzCompat().forEach { Log.i(TAG, "[codex relay compat] $it") }
        applyAndroidCodexSubagentCompat().forEach { Log.i(TAG, "[codex subagent compat] $it") }
        applyAndroidWebFetchCompat().forEach { Log.i(TAG, "[web_fetch compat] $it") }
        applyAndroidModsearchCompat().forEach { Log.i(TAG, "[modsearch compat] $it") }
      }
      val safeProfile = if (safeMode) prepareSafeModeProfile()
        else if (officialProbe) prepareOfficialOnlyDiagnosticProfile() else null
      recordBootStage("profile-prepared")
      val mcpPatch = mcpConfigManager.ensureRuntimePatch(safeMode || officialProbe || noMcpDiagnostic)
      recordBootStage("mcp-overlay-ready")
      val args = if (safeProfile != null) arrayOf(
        nodeBin.absolutePath, "--expose-internals", dshBin.absolutePath,
        // DSH's launcher stops parsing its own options at the first app
        // argument. 'web --profile ...' forwards --profile to the Web
        // commander and fails with "unknown option --profile". The named
        // safe profile must be selected before app arguments like --port.
        "--profile", safeProfile.first,
        "--patch", mcpPatch.absolutePath,
        "--patch", safeProfile.second.absolutePath,
        "--port", port.toString(), "--no-open",
      ) else arrayOf(
        nodeBin.absolutePath, "--expose-internals", dshBin.absolutePath,
        "web", "--patch", mcpPatch.absolutePath, "--port", port.toString(), "--no-open",
      )
      engineLogFile.parentFile?.mkdirs()
      val networkRoute = androidNetworkRoute()
      val env = engineEnv(preload, isolatedSafeHome = safeMode, networkRoute = networkRoute).toMutableMap()
      if (safeMode) env["DSH_ANDROID_SAFE_MODE"] = "1"
      // Serialize process launch with stop and reject any boot attempt that
      // was already in preflight when a stop was requested.
      val launched = synchronized(PROCESS_LIFECYCLE_LOCK) {
        if (stopGeneration != STOP_GENERATION.get()) {
          LAST_START_ERROR = "引擎启动期间收到停止请求；已取消过期的启动尝试"
          return false
        }
        val previous = ACTIVE_PROCESS.get()
        if (previous?.isAlive == true) {
          LAST_START_ERROR = "旧 DSH 进程尚未退出；拒绝启动第二个 Host"
          return false
        }
        // Only clear the log when a new process is actually being launched.
        engineLogFile.writeText("")
        recordBootStage("node-spawn-requested")
        val child = startWithArgs(args, env)
        // This records what actually spawned, not just the selected preference.
        val startedMode = selectedHostMode()
        ACTIVE_PROCESS_MODE.set(startedMode)
        ACTIVE_HOST_NETWORK_ROUTE.set(networkRoute.fingerprint)
        try {
          lastLaunchedModeFile.writeText("mode=$startedMode epochMs=" + System.currentTimeMillis() + "\n")
        } catch (t: Throwable) {
          Log.w(TAG, "could not record launched Host mode", t)
        }
        recordBootStage("node-spawned")
        engineProcess = child
        ACTIVE_PROCESS.set(child)
        child
      }

      // Catch only truly immediate linker/loader failures here. The Activity
      // polls both the HTTP endpoint and child liveness at high frequency, so
      // a long fixed wait just adds cold-start latency.
      val early = launched.waitFor(80, TimeUnit.MILLISECONDS)
      synchronized(PROCESS_LIFECYCLE_LOCK) {
        // A stop may run during the short wait. Never clear another launch's
        // handle or overwrite its diagnostics from this old startup attempt.
        if (stopGeneration != STOP_GENERATION.get() || ACTIVE_PROCESS.get() !== launched) {
          return false
        }
        if (early) {
          val code = try { launched.exitValue() } catch (_: Throwable) { -1 }
          if (ACTIVE_PROCESS.compareAndSet(launched, null)) { ACTIVE_PROCESS_MODE.set(null); ACTIVE_HOST_NETWORK_ROUTE.set(null) }
          if (engineProcess === launched) engineProcess = null
          LAST_START_ERROR = "DSH 引擎启动后立即退出（exit=$code）"
          val diag = engineDiagnostics(3500)
          Log.e(TAG, "engine exited during boot: $diag")
          return false
        }

        recordBootStage("node-live-awaiting-http-gateway")
        LAST_START_ERROR = ""
      }
      true
    } catch (t: Throwable) {
      recordBootStage("android-start-exception")
      LAST_START_ERROR = "启动异常：" + (t.message ?: t.javaClass.simpleName)
      Log.e(TAG, "engine start failed", t)
      false
    } finally {
      STARTING.set(false)
    }
  }

  /** Preserve an actionable reason when Node survives but the Web listener
   * never becomes ready. A plugin warning alone is not proof of the cause. */
  fun recordGatewayStartupTimeout() {
    if (!isEngineProcessAlive()) return
    recordBootStage("node-live-http-timeout")
    val probe = EngineProbe.check(1000)
    LAST_START_ERROR = buildString {
      append("DSH Host 进程仍在运行，但 Web Gateway 在启动期限内未就绪。")
      append(" HTTP 状态：").append(probe.optInt("httpCode", -1))
      append("；探测耗时：").append(probe.optLong("latencyMs", -1)).append(" ms")
      val reason = probe.optString("error", "").take(350)
      if (reason.isNotBlank()) append("；连接结果：").append(reason)
      append("。可先进入安全模式隔离插件；或点击重试，仅重启无响应进程。")
    }
  }

  /** True while the engine child started in this app process is still alive. */
  fun isEngineProcessAlive(): Boolean {
    val process = ACTIVE_PROCESS.get() ?: engineProcess ?: return false
    return try { process.isAlive } catch (_: Throwable) { false }
  }

  private fun preferredSshKeyFile(): File? = listOf("id_dsh", "id_ed25519", "id_rsa", "id_ecdsa")
    .map { File(homeDir, ".ssh/$it") }
    .firstOrNull { it.isFile }

  /** Create a secret-free helper script. Secrets are supplied only in child env. */
  private fun ensureHelperScript(name: String, body: String): File {
    val dir = File(homeDir, ".dsh-helpers").apply { mkdirs() }
    val file = File(dir, name)
    val text = "#!/system/bin/sh\n" + body.trimIndent().trim() + "\n"
    if (!file.isFile || file.readText() != text) file.writeText(text)
    try { android.system.Os.chmod(dir.absolutePath, 448) } catch (_: Throwable) {} // 0700
    try { android.system.Os.chmod(file.absolutePath, 448) } catch (_: Throwable) {} // 0700
    return file
  }

  private fun sshCommand(batchMode: Boolean): String = buildString {
    // Git invokes SSH as a separate process. Android app-private executables
    // must go through the system-shell / linker bridge even from Git itself.
    append("/system/bin/sh ")
    append(File(usrDir, "libexec/dsh-mobile/android-exec.sh").absolutePath)
    append(" ")
    append(sshBin.absolutePath)
    if (sshConfigFile.isFile) append(" -F ").append(sshConfigFile.absolutePath)
    preferredSshKeyFile()?.let { append(" -i ").append(it.absolutePath) }
    append(" -o IdentitiesOnly=yes")
    append(" -o BatchMode=").append(if (batchMode) "yes" else "no")
    append(" -o PasswordAuthentication=no -o KbdInteractiveAuthentication=no")
    append(" -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=")
    append(File(homeDir, ".ssh/known_hosts").absolutePath)
  }

  /** Environment used by the DSH web engine and bundled command-line tools. */
  private fun engineEnv(preload: File = preloadBin, isolatedSafeHome: Boolean = false,
    networkRoute: AndroidNetworkRoute = androidNetworkRoute()): Map<String, String> {
    File(homeDir, ".ssh").mkdirs()
    val xdgConfig = File(homeDir, ".config").apply { mkdirs() }
    val xdgData = File(homeDir, ".local/share").apply { mkdirs() }
    val xdgState = File(homeDir, ".local/state").apply { mkdirs() }
    val runtimeDir = File(homeDir, ".run").apply {
      mkdirs()
      try { android.system.Os.chmod(absolutePath, 448) } catch (_: Throwable) {}
    }
    val editor = sequenceOf("nvim", "micro", "vi")
      .map { File(usrDir, "bin/$it") }
      .firstOrNull { it.isFile }
      ?.absolutePath
      ?: File(usrDir, "bin/bash").absolutePath
    val env = mutableMapOf(
      // System tools must precede noexec private script wrappers.
      // Model Bash further isolates its child PATH using BASH_ENV.
      "PATH" to ("/system/bin:" + usrDir.absolutePath + "/libexec/dsh/wrappers:" + usrDir.absolutePath + "/bin"),
      "LD_LIBRARY_PATH" to (usrDir.absolutePath + "/lib"),
      "HOME" to homeDir.absolutePath,
      "XDG_CONFIG_HOME" to xdgConfig.absolutePath,
      "XDG_DATA_HOME" to xdgData.absolutePath,
      "XDG_STATE_HOME" to xdgState.absolutePath,
      "XDG_RUNTIME_DIR" to runtimeDir.absolutePath,
      "TERM" to "xterm-256color",
      "COLORTERM" to "truecolor",
      "TERM_PROGRAM" to "DSH-Mobile",
      "TERM_PROGRAM_VERSION" to "0.1.1",
      // Gh stores OAuth tokens under user-owned XDG config, never inside
      // immutable APK assets or global logs. Do not inject GH_TOKEN.
      "GH_CONFIG_DIR" to File(xdgConfig, "gh").apply {
        mkdirs()
        try { android.system.Os.chmod(absolutePath, 448) } catch (_: Throwable) {} // 0700
      }.absolutePath,
      "GH_PAGER" to "cat",
      "GH_NO_UPDATE_NOTIFIER" to "1",
      "EDITOR" to editor,
      "VISUAL" to editor,
      "GIT_EDITOR" to editor,
      "TMP" to File(homeDir, "tmp").apply { mkdirs() }.absolutePath,
      "TEMP" to File(homeDir, "tmp").absolutePath,
      "PYTHONUTF8" to "1",
      "PYTHONIOENCODING" to "utf-8",
      // Sidebar terminal + model terminal tools must resolve the embedded
      // Android-compatible Bash rather than the app process' empty/default
      // shell. The plugin checks DSH_SIDEBAR_SHELL before $SHELL.
      "DSH_SIDEBAR_SHELL" to File(usrDir, "libexec/dsh/wrappers/bash").absolutePath,
      "SHELL" to File(usrDir, "libexec/dsh/wrappers/bash").absolutePath,
      "DSH_HOME" to (if (isolatedSafeHome) ensureSafeDshHome() else ensureDshDataHome()).absolutePath,
      "TMPDIR" to File(homeDir, "tmp").apply { mkdirs() }.absolutePath,
      "XDG_CACHE_HOME" to nodeCacheDir.absolutePath,
      // Node 22+ persists V8 module compile artifacts here. Older Node
      // versions ignore this variable, so the optimization is backwards-safe.
      "NODE_COMPILE_CACHE" to nodeCompileCacheDir.absolutePath,
      "LD_PRELOAD" to preload.absolutePath,
      "TERMUX_EXEC__SYSTEM_LINKER_EXEC__MODE" to "force",
      "TERMUX_EXEC__EXECVE_CALL__INTERCEPT" to "1",
      "TERMUX__ROOTFS" to (usrDir.parentFile?.absolutePath ?: context.filesDir.absolutePath),
      "TERMUX__PREFIX" to usrDir.absolutePath,
      "TERMUX_PREFIX" to usrDir.absolutePath,
      "PREFIX" to usrDir.absolutePath,
      "TERMUX_HOME" to homeDir.absolutePath,
      "TERMUX_APP__DATA_DIR" to (context.filesDir.parentFile?.absolutePath ?: context.applicationInfo.dataDir),
      "TERMUX_APP__LEGACY_DATA_DIR" to "/data/data/com.dshmobile.shell",
      "TERMUX_VERSION" to "0.118.3",
      // @vscode/ripgrep does not publish Android binaries; the build script
      // copies Termux rg into the embedded prefix when available.
      "DSH_RG_PATH" to File(usrDir, "bin/rg").takeIf { it.isFile }?.absolutePath.orEmpty(),
      "DSH_ANDROID_STANDALONE" to "1",
      "DSH_ANDROID_MODSEARCH_CWD" to homeDir.absolutePath,
      // Android cannot rely on desktop Linux bwrap/Landlock from an ordinary
      // app UID. sandbox-local is patched to use this explicit partial runner
      // while fs-sandbox remains the workspace write-containment authority.
      "DSH_ANDROID_SANDBOX_RUNNER" to File(usrDir, "libexec/dsh-mobile/android-sandbox-runner.sh").absolutePath,
      "DSH_ANDROID_EXEC_BRIDGE" to File(usrDir, "libexec/dsh-mobile/android-exec.sh").absolutePath,
      // Non-interactive Bash invocations must load the W^X-safe shell command
      // dispatcher. PATH itself cannot make app-data ELF executable.
      "BASH_ENV" to File(usrDir, "libexec/dsh-mobile/android-bash-env.sh").absolutePath,
      "DSH_ANDROID_TERMUX_RUN" to File(usrDir, "libexec/dsh/termux-run").absolutePath,
      "DSH_PICK_TOKEN" to (pickToken ?: ""),
      // DSH's in-Web plugin manager launches pnpm as a child of this Host.
      // Keep peer dependency resolution aligned with the shipped profile:
      // DSH peers come from the runtime fallback rather than npm prereleases.
      "npm_config_auto_install_peers" to "false",
      "npm_config_node_linker" to "hoisted",
      // Model Bash invokes npm/pnpm as ordinary Node processes, not via
      // pluginEnv. Lifecycle prepare/install scripts must still use a shell
      // on Android's executable system partition, never /bin/sh or a
      // noexec app-private Termux executable.
      "npm_config_script_shell" to "/system/bin/sh",
      "npm_config_cache" to File(nodeCacheDir, "npm").apply { mkdirs() }.absolutePath,
      "PNPM_HOME" to File(homeDir, ".local/share/pnpm").apply { mkdirs() }.absolutePath,
    )

    // The Termux Git/OpenSSH binaries are relocatable only when their prefix-
    // relative resources are supplied explicitly. This also prevents git/pnpm
    // from hanging on an invisible credential or host-key prompt in WebView.
    val gitHelperDir = listOf(gitExecDir, File(usrDir, "lib/git-core"))
      .firstOrNull { File(it, "git-remote-https").isFile }
    if (gitBin.isFile && gitHelperDir != null) {
      env["GIT_EXEC_PATH"] = gitHelperDir.absolutePath
      env["GIT_TEMPLATE_DIR"] = File(usrDir, "share/git-core/templates").absolutePath
      env["GIT_CONFIG_SYSTEM"] = gitConfigFile.absolutePath
      env["GIT_TERMINAL_PROMPT"] = "0"
      env["GIT_PAGER"] = "cat"
      env["PAGER"] = "cat"
      env["npm_config_git"] = gitBin.absolutePath
    }
    // The Android Termux curl ELF provides an independent, verified-TLS
    // transport when embedded Node's two HTTP stacks cannot reach SenseNova.
    // The Host adapter invokes it through the existing noexec linker bridge.
    // Never add secrets or model request bodies to argv/environment here.
    val modelCurl = File(usrDir, "bin/curl")
    if (modelCurl.isFile) env["DSH_ANDROID_CURL_BINARY"] = modelCurl.absolutePath
    if (caBundleFile.isFile) {
      env["GIT_SSL_CAINFO"] = caBundleFile.absolutePath
      env["SSL_CERT_FILE"] = caBundleFile.absolutePath
      env["CURL_CA_BUNDLE"] = caBundleFile.absolutePath
      env["NODE_EXTRA_CA_CERTS"] = caBundleFile.absolutePath
      env["REQUESTS_CA_BUNDLE"] = caBundleFile.absolutePath
    }
    if (sshBin.isFile) {
      env["GIT_SSH_VARIANT"] = "ssh"
      env["GIT_SSH_COMMAND"] = sshCommand(batchMode = true)
    }
    // Respect the Android-configured proxy for Node's built-in fetch/http
    // and third-party libraries which consume the standard proxy variables.
    // Native VPN routing remains OS-owned, and loopback remains local.
    env.putAll(networkRoute.environment)
    // Host, model tools and plugin manager all launch Node subprocesses.
    // Install the noexec adapter in the shared Node environment, not just
    // the plugin installer. Never mutate process-global Android settings.
    if (pluginGitPreload.isFile) {
      env["NODE_OPTIONS"] = "--require=" + pluginGitPreload.absolutePath
    }
    // An installed source-form ModSearch plugin can register read_page/x_search
    // while ../dist/main.js is absent. Its upstream cliPath() supports this
    // override. Use the APK's exact published CLI only for matching versions;
    // do not change existing plugin versions or credentials.
    val modsearchManifest = installedPackageManifest("@liustack/modsearch", "web")
    val modsearchOriginal = File(profileDir("web"), "node_modules/@liustack/modsearch/dist/main.js")
    val modsearchBundled = File(usrDir, "share/dsh-modsearch-recovery/node_modules/@liustack/modsearch/dist/main.js")
    if (modsearchManifest.isFile && !modsearchOriginal.isFile && modsearchBundled.isFile &&
      installedPackageVersion("@liustack/modsearch", "", "web") == "5.10.11") {
      env["MODSEARCH_DSH_CLI"] = modsearchBundled.absolutePath
    }
    if (!ShellState.safeModeEnabled(context) && !ShellState.normalMcpDiagnosticEnabled(context))
      env.putAll(mcpConfigManager.secretEnvironment())
    return env
  }

  /** Package-manager env extends the proven engine env with deterministic non-interactive state. */
  private fun pluginEnv(preload: File = preloadBin): Map<String, String> {
    val cache = File(homeDir, ".cache").apply { mkdirs() }
    val pnpmHome = File(homeDir, ".local/share/pnpm").apply { mkdirs() }
    // npm/pnpm execs the configured script shell directly. The bundled
    // Bash ELF is under Android app-private noexec storage, whereas the
    // platform shell is executable and supports standard npm lifecycle syntax.
    val shell = "/system/bin/sh"
    val env = (engineEnv(preload) + mapOf(
      "PNPM_HOME" to pnpmHome.absolutePath,
      "XDG_CACHE_HOME" to cache.absolutePath,
      "npm_config_cache" to File(cache, "npm").apply { mkdirs() }.absolutePath,
      "npm_config_update_notifier" to "false",
      "npm_config_fund" to "false",
      "npm_config_audit" to "false",
      // Many community plugins run prepare/install scripts through npm/pnpm.
      // Pin the script shell to the embedded runtime rather than Android's
      // caller environment so Bash-based package scripts are relocatable.
      "SHELL" to shell,
      "npm_config_script_shell" to shell,
      "CI" to "true",
      "NO_COLOR" to "1",
    )).toMutableMap()

    // Shared engineEnv already preloads the child-process adapter.
    // Avoid duplicate --require registration for plugin installations.
    if (gitBin.isFile) {
      env["npm_config_git"] = gitBin.absolutePath
    }

    // Private HTTPS Git credentials are exposed only to plugin-manager child
    // processes. The helper rejects prompts for any host other than the one
    // explicitly configured by the user, preventing credential forwarding.
    SecureCredentialStore.gitCredential(context)?.let { credential ->
      val helper = ensureHelperScript("git-askpass.sh", """
        prompt="${'$'}1"
        # Git formats HTTPS prompts as e.g.
        #   Username for 'https://github.com':
        #   Password for 'https://user@github.com':
        # Extract the quoted URL and compare its parsed host exactly. A plain
        # substring match would incorrectly forward github.com credentials to
        # a host such as github.com.evil.example.
        case "${'$'}prompt" in
          *"'https://"*"'"*) ;;
          *) exit 1 ;;
        esac
        url="${'$'}{prompt#*\'}"
        url="${'$'}{url%%\'*}"
        authority="${'$'}{url#https://}"
        authority="${'$'}{authority%%/*}"
        authority="${'$'}{authority##*@}"
        case "${'$'}authority" in
          \[*\]*) host="${'$'}{authority#\[}"; host="${'$'}{host%%\]*}" ;;
          *:*) host="${'$'}{authority%%:*}" ;;
          *) host="${'$'}authority" ;;
        esac
        [ "${'$'}host" = "${'$'}DSH_GIT_AUTH_HOST" ] || exit 1
        case "${'$'}prompt" in
          *Username*|*username*) printf '%s\n' "${'$'}DSH_GIT_AUTH_USERNAME" ;;
          *Password*|*password*) printf '%s\n' "${'$'}DSH_GIT_AUTH_TOKEN" ;;
          *) exit 1 ;;
        esac
      """)
      env["GIT_ASKPASS"] = helper.absolutePath
      env["DSH_GIT_AUTH_HOST"] = credential.host
      env["DSH_GIT_AUTH_USERNAME"] = credential.username
      env["DSH_GIT_AUTH_TOKEN"] = credential.token
    }

    SecureCredentialStore.sshPassphrase(context)?.takeIf { it.isNotEmpty() }?.let { passphrase ->
      val helper = ensureHelperScript("ssh-askpass.sh", """
        printf '%s\n' "${'$'}DSH_SSH_PASSPHRASE"
      """)
      env["SSH_ASKPASS"] = helper.absolutePath
      env["SSH_ASKPASS_REQUIRE"] = "force"
      env["DISPLAY"] = "dsh-mobile:0"
      env["DSH_SSH_PASSPHRASE"] = passphrase
      if (sshBin.isFile) env["GIT_SSH_COMMAND"] = sshCommand(batchMode = false)
    }
    return env
  }

  /** Classify pnpm failures using the same stable diagnostics as newer DSH plugin-manager builds. */
  private fun classifyPluginFailure(text: String, timedOut: Boolean = false): String? {
    if (timedOut) return "timeout"
    val rules = listOf(
      "git-runtime" to Regex("""spawn git ENOENT|git ls-remote.*ENOENT|DSH_ANDROID_EXEC_NOT_FOUND.*git|Git 子进程执行失败""", RegexOption.IGNORE_CASE),
      "build-blocked" to Regex("""ERR_PNPM_IGNORED_BUILDS|Ignored build scripts|ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED|not in the ["']allowBuilds["'] allowlist""", RegexOption.IGNORE_CASE),
      "not-found" to Regex("""ERR_PNPM_FETCH_404|\bE404\b|404 Not Found|Not Found - GET""", RegexOption.IGNORE_CASE),
      "no-matching-version" to Regex("""ERR_PNPM_NO_MATCHING_VERSION|\bETARGET\b|No matching version""", RegexOption.IGNORE_CASE),
      "disk-full" to Regex("""\bENOSPC\b|no space left on device""", RegexOption.IGNORE_CASE),
      "permission" to Regex("""\bEACCES\b|\bEPERM\b|permission denied""", RegexOption.IGNORE_CASE),
      "integrity" to Regex("""ERR_PNPM_TARBALL_INTEGRITY|ERR_PNPM_BAD_TARBALL_SIZE|\bEINTEGRITY\b""", RegexOption.IGNORE_CASE),
      "network" to Regex("""\bENOTFOUND\b|\bECONNRESET\b|\bETIMEDOUT\b|\bECONNREFUSED\b|\bEAI_AGAIN\b|ERR_PNPM_META_FETCH_FAIL|ERR_PNPM_FETCH_5\d\d|ERR_PNPM_FETCH_TIMEOUT|socket hang up|Could not resolve host|unable to access""", RegexOption.IGNORE_CASE),
      "workspace-protocol" to Regex("""ERR_PNPM_WORKSPACE_PKG_NOT_FOUND|workspace:|No matching version found in workspace""", RegexOption.IGNORE_CASE),
      "unsupported-platform" to Regex("""ERR_PNPM_UNSUPPORTED_PLATFORM|Unsupported platform|notsup""", RegexOption.IGNORE_CASE),
      "engine" to Regex("""Unsupported engine|ERR_PNPM_BAD_ENGINE|EBADENGINE""", RegexOption.IGNORE_CASE),
      "native-build" to Regex("""node-gyp|gyp ERR|prebuild-install|node-pre-gyp|\.node(?:'|"|\s)|CMake Error""", RegexOption.IGNORE_CASE),
    )
    return rules.firstOrNull { it.second.containsMatchIn(text) }?.first
  }

  private fun buildApprovalKeysFromOutput(output: String): List<String> {
    val lines = output.lines()
    val found = mutableListOf<String>()
    for (i in lines.indices) {
      if (lines[i].trim() != "allowBuilds:") continue
      for (j in (i + 1) until minOf(lines.size, i + 8)) {
        val line = lines[j]
        if (line.isBlank()) continue
        if (!line.first().isWhitespace()) break
        val trimmed = line.trim()
        val separator = trimmed.lastIndexOf(": ")
        if (separator <= 0) continue
        val key = trimmed.substring(0, separator).trim().trim('"', '\'')
        val value = trimmed.substring(separator + 2).trim().substringBefore(" #").trim()
        if ((value == "true" || value == "set this to true or false") && safeBuildApprovalKey(key)) {
          found += key
        }
      }
    }
    return found.distinct()
  }

  private fun pluginWorkspaceFile(profile: String = "web"): File = File(profileDir(profile), "pnpm-workspace.yaml")

  /**
   * Older preserved profiles may predate the current pnpm workspace policy.
   * Without autoInstallPeers=false, pnpm tries to download DSH prerelease peers
   * declared by community plugins and can fail with NO_MATCHING_VERSION even
   * though the plugin should consume the runtime's shared DSH modules.
   */
  private fun findRuntimePackageDir(packageName: String): File? {
    // The 0.2.2 release family is hoisted; client injection packages have
    // deterministic direct paths. Avoid recursively reading every package
    // manifest for each community plugin on every Web Host boot.
    if (!Regex("""^(?:@deepseek-ai/[A-Za-z0-9][A-Za-z0-9._-]*|node-pty)$""").matches(packageName))
      return null
    val root = File(usrDir, "lib/node_modules")
    if (!root.isDirectory) return null
    val direct = File(root, "$packageName/package.json")
    if (direct.isFile) {
      try {
        if (JSONObject(direct.readText()).optString("name") == packageName)
          return direct.parentFile?.canonicalFile
      } catch (_: Throwable) { /* A corrupt manifest must not be reported as installed. */ }
    }
    // Only the embedded native PTY can require a nested dependency path in
    // older signed runtime seeds. Do not walk the graph for client packages:
    // missing hoisted Web clients need an actionable release-family error.
    if (packageName != "node-pty") return null
    return root.walkTopDown()
      .maxDepth(8)
      .filter { it.isFile && it.name == "package.json" }
      .mapNotNull { manifest ->
        try {
          if (JSONObject(manifest.readText()).optString("name") == packageName)
            manifest.parentFile?.canonicalFile else null
        } catch (_: Throwable) { null }
      }.firstOrNull()
  }

  private fun setWorkspaceMappingValue(
    text: String,
    section: String,
    key: String,
    value: String,
    quoteValue: Boolean = true,
  ): String {
    val lines = text.replace("\r\n", "\n").split("\n").toMutableList()
    // Do not use a dynamically-built regex for the "{}" YAML form here.
    // This runs during engine startup; one malformed regex would prevent DSH
    // from booting at all. Section names are internal constants, so a simple
    // comment-stripped scalar comparison is both safer and clearer.
    val emptyMapIndex = lines.indexOfFirst { line ->
      line.substringBefore('#').trim() == "$section: {}"
    }
    if (emptyMapIndex >= 0) {
      val indent = lines[emptyMapIndex].takeWhile { it.isWhitespace() }
      lines[emptyMapIndex] = indent + section + ":"
    }
    var sectionIndex = lines.indexOfFirst { Regex("""^\s*${Regex.escape(section)}\s*:\s*(?:#.*)?$""").matches(it) }
    if (sectionIndex < 0) {
      if (lines.isNotEmpty() && lines.last().isNotBlank()) lines.add("")
      sectionIndex = lines.size
      lines.add("$section:")
    }
    val baseIndent = lines[sectionIndex].takeWhile { it.isWhitespace() }.length
    var end = sectionIndex + 1
    while (end < lines.size) {
      val line = lines[end]
      if (line.isBlank() || line.trimStart().startsWith("#")) { end++; continue }
      val indent = line.takeWhile { it.isWhitespace() }.length
      if (indent <= baseIndent) break
      end++
    }

    val encodedKey = JSONObject.quote(key)
    val encodedValue = if (quoteValue) JSONObject.quote(value) else value
    for (i in sectionIndex + 1 until end) {
      val parsed = parseAllowBuildLine(lines[i]) ?: continue
      if (parsed.first == key) {
        val prefix = lines[i].takeWhile { it.isWhitespace() }
        lines[i] = prefix + encodedKey + ": " + encodedValue
        return lines.joinToString("\n").trimEnd() + "\n"
      }
    }
    lines.add(end, " ".repeat(baseIndent + 2) + encodedKey + ": " + encodedValue)
    return lines.joinToString("\n").trimEnd() + "\n"
  }

  private fun ensurePluginWorkspaceCompat(profile: String = "web") {
    val file = pluginWorkspaceFile(profile)
    file.parentFile?.mkdirs()
    var workspace = if (file.isFile) file.readText() else "packages:\n  - .\n"

    fun setScalar(key: String, value: String) {
      val regex = Regex("""(?m)^\s*${Regex.escape(key)}\s*:\s*.*$""")
      workspace = if (regex.containsMatchIn(workspace)) {
        regex.replace(workspace, "$key: $value")
      } else {
        buildString {
          append(workspace)
          if (workspace.isNotEmpty() && !workspace.endsWith("\n")) append('\n')
          append(key).append(": ").append(value).append('\n')
        }
      }
    }

    setScalar("nodeLinker", "hoisted")
    setScalar("autoInstallPeers", "false")

    // Android cannot compile arbitrary native addons during plugin install.
    // Reuse native packages that were already built and smoke-tested together
    // with the embedded Node runtime. This avoids node-gyp on-device while
    // keeping the plugin's normal JS package resolution intact.
    findRuntimePackageDir("node-pty")?.let { runtimeNodePty ->
      workspace = setWorkspaceMappingValue(
        workspace,
        "overrides",
        "node-pty",
        "link:" + runtimeNodePty.absolutePath,
      )
      workspace = setWorkspaceMappingValue(
        workspace,
        "allowBuilds",
        "node-pty",
        "false",
        quoteValue = false,
      )
    }

    writeTextAtomic(file, workspace)
  }

  /**
   * Parse one scalar allowBuilds mapping line. Git-hosted pnpm keys contain
   * https://, so splitting at the first ':' truncates the identity and makes
   * the approval UI disappear. The mapping delimiter is the final ': '.
   */
  private fun parseAllowBuildLine(line: String): Pair<String, String>? {
    val trimmed = line.trim()
    val separator = trimmed.lastIndexOf(": ")
    if (separator <= 0) return null
    val key = trimmed.substring(0, separator).trim().trim('\"', '\'')
    val value = trimmed.substring(separator + 2)
      .trim()
      .substringBefore(" #")
      .trim()
      .trim('\"', '\'')
    if (!safeBuildApprovalKey(key)) return null
    return key to value
  }

  private fun safeBuildApprovalKey(value: String): Boolean {
    if (value.isBlank() || value.length > 4096) return false
    return value.none { ch -> ch == '\n' || ch == '\r' || ch == '\u0000' || (ch.code < 0x20 && ch != '\t') }
  }

  /** Read exact pnpm allowBuilds keys, including git-hosted URL identities. */
  fun pendingPluginBuilds(profile: String = "web"): List<String> {
    val file = pluginWorkspaceFile(profile)
    if (!file.isFile) return emptyList()
    return try {
      val lines = file.readLines()
      val result = mutableListOf<String>()
      var inAllow = false
      var baseIndent = -1
      val pendingValue = "set this to true or false"
      for (line in lines) {
        if (!inAllow) {
          val m = Regex("""^(\s*)allowBuilds\s*:\s*(?:#.*)?$""").find(line) ?: continue
          inAllow = true
          baseIndent = m.groupValues[1].length
          continue
        }
        if (line.isBlank() || line.trimStart().startsWith("#")) continue
        val indent = line.indexOfFirst { !it.isWhitespace() }.let { if (it < 0) line.length else it }
        if (indent <= baseIndent) break
        val parsed = parseAllowBuildLine(line) ?: continue
        if (parsed.second == pendingValue) result.add(parsed.first)
      }
      result.distinct()
    } catch (t: Throwable) {
      Log.w(TAG, "read pnpm allowBuilds failed", t)
      emptyList()
    }
  }

  /** Persist explicit build-script approvals without running any script yet. */
  fun approvePluginBuilds(names: List<String>, profile: String = "web"): PluginCommandResult {
    // names originate from pnpm's exact allowBuilds diagnostic and are shown
    // to the user before this explicit approval action. Git keys may not have
    // been persisted to pnpm-workspace.yaml at all, so requiring a preexisting
    // placeholder would make the approval button a no-op.
    val wanted = names.map { it.trim() }
      .filter { safeBuildApprovalKey(it) }
      .distinct()
    if (wanted.isEmpty()) return PluginCommandResult(false, -1, "没有可授权的构建脚本")
    val file = pluginWorkspaceFile(profile)
    return try {
      file.parentFile?.mkdirs()
      var text = if (file.isFile) file.readText() else "{}\n"
      if (Regex("""(?m)^\s*allowBuilds\s*:\s*\{\s*}\s*$""").containsMatchIn(text)) {
        text = text.replace(Regex("""(?m)^\s*allowBuilds\s*:\s*\{\s*}\s*$"""), "allowBuilds:")
      }
      val lines = text.lines().toMutableList()
      var allowIndex = lines.indexOfFirst { Regex("""^\s*allowBuilds\s*:\s*(?:#.*)?$""").matches(it) }
      val anyAllow = lines.indexOfFirst { Regex("""^\s*allowBuilds\s*:.*$""").matches(it) }
      if (allowIndex < 0 && anyAllow >= 0) {
        return PluginCommandResult(false, -1, "pnpm-workspace.yaml 的 allowBuilds 不是普通映射；为避免破坏用户配置，未自动改写")
      }
      if (allowIndex < 0) {
        if (lines.size == 1 && lines[0].trim() == "{}") lines.clear()
        if (lines.isNotEmpty() && lines.last().isNotBlank()) lines.add("")
        allowIndex = lines.size
        lines.add("allowBuilds:")
      }
      val baseIndent = lines[allowIndex].takeWhile { it.isWhitespace() }.length
      var end = allowIndex + 1
      while (end < lines.size) {
        val line = lines[end]
        if (line.isBlank() || line.trimStart().startsWith("#")) { end++; continue }
        val indent = line.takeWhile { it.isWhitespace() }.length
        if (indent <= baseIndent) break
        end++
      }
      val approved = mutableListOf<String>()
      for (name in wanted) {
        var found = false
        for (i in allowIndex + 1 until end) {
          val parsed = parseAllowBuildLine(lines[i]) ?: continue
          if (parsed.first == name) {
            val prefix = lines[i].takeWhile { it.isWhitespace() }
            lines[i] = prefix + JSONObject.quote(name) + ": true"
            found = true
            approved.add(name)
            break
          }
        }
        if (!found) {
          lines.add(end, " ".repeat(baseIndent + 2) + JSONObject.quote(name) + ": true")
          end++
          approved.add(name)
        }
      }
      writeTextAtomic(file, lines.joinToString("\n").trimEnd() + "\n")
      PluginCommandResult(true, 0, "已授权安装时构建：" + approved.joinToString(", "))
    } catch (t: Throwable) {
      PluginCommandResult(false, -3, "无法写入 pnpm 构建授权：" + (t.message ?: t.javaClass.simpleName))
    }
  }

  /** Run one `dsh plugin --profile <name> ...` operation inside the embedded runtime. */
  private fun runPluginCommand(
    profile: String,
    tail: List<String>,
    timeoutMinutes: Long = 15,
  ): PluginCommandResult {
    if (!nodeBin.isFile || !dshBin.isFile) {
      return PluginCommandResult(false, -1, "DSH 运行时尚未安装")
    }
    if (!preloadBin.isFile) {
      return PluginCommandResult(false, -1, "缺少 termux-exec 运行库")
    }
    return try {
      ensurePluginWorkspaceCompat(profile)
      // Git URLs fail later in pnpm as a misleading package-resolution error
      // if the embedded Git cannot actually be spawned by Node. Fail here with
      // a focused, real process execution check rather than checking isFile.
      if (tail.any { it.startsWith("git+") || it.startsWith("github:") }) {
        val smoke = pluginGitSpawnProbe()
        if (!smoke.ok) return smoke
      }
      pluginLogFile.parentFile?.mkdirs()
      pluginLogFile.writeText("")
      val args = mutableListOf(
        nodeBin.absolutePath, "--expose-internals", dshBin.absolutePath,
        "plugin", "--profile", profile,
      ).apply { addAll(tail) }.toTypedArray()
      val process = startWithArgsToFile(args, pluginEnv(preloadBin), pluginLogFile)
      val finished = process.waitFor(timeoutMinutes, TimeUnit.MINUTES)
      if (!finished) {
        process.destroyForcibly()
        val output = readPluginLog() + "\n操作超时（${timeoutMinutes} 分钟）"
        PluginCommandResult(false, -2, output, failureKind = "timeout")
      } else {
        val code = process.exitValue()
        val output = readPluginLog()
        val kind = if (code == 0) null else classifyPluginFailure(output)
        val pending = if (kind == "build-blocked") {
          (pendingPluginBuilds(profile) + buildApprovalKeysFromOutput(output)).distinct()
        } else emptyList()
        PluginCommandResult(code == 0, code, output, failureKind = kind, pendingBuilds = pending)
      }
    } catch (t: Throwable) {
      Log.e(TAG, "plugin command failed", t)
      val output = (readPluginLog() + "\n" + (t.message ?: t.javaClass.simpleName)).trim()
      PluginCommandResult(false, -3, output, failureKind = classifyPluginFailure(output))
    }
  }

  /** Run the actual Git spawn path that pnpm uses; never access the network. */
  private fun pluginGitSpawnProbe(): PluginCommandResult {
    if (!gitBin.isFile || !pluginGitPreload.isFile) {
      return PluginCommandResult(false, -1,
        "Android 插件安装缺少内置 Git 或 Git 子进程兼容层；请安装包含修复的 APK。",
        failureKind = "git-runtime")
    }
    val diagnostic = File(context.filesDir, "plugin-git-probe.log")
    return try {
      diagnostic.writeText("")
      val code = "const c=require('node:child_process');" +
        "const r=c.spawnSync('git',['--version'],{encoding:'utf8',timeout:15000});" +
        "if(r.error){console.error(r.error.message);process.exit(8)};" +
        "if(r.status!==0){console.error(r.stderr||'git exited '+r.status);process.exit(9)};" +
        "console.log(String(r.stdout).trim())"
      val proc = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, "-e", code), pluginEnv(preloadBin), diagnostic)
      val finished = proc.waitFor(20, TimeUnit.SECONDS)
      if (!finished) proc.destroyForcibly()
      val output = runCatching { diagnostic.readText().takeLast(2000) }.getOrDefault("")
      if (!finished || (finished && proc.exitValue() != 0)) PluginCommandResult(false, -1,
        "Git 子进程执行失败（Android noexec/Node spawn）：$output",
        failureKind = "git-runtime")
      else PluginCommandResult(true, 0, output)
    } catch (t: Throwable) {
      PluginCommandResult(false, -1,
        "Git 运行时探测失败：" + (t.message ?: t.javaClass.simpleName),
        failureKind = "git-runtime")
    }
  }

  /** Retry only transient network failures; package/build/config failures are never hidden. */
  private fun runPluginCommandWithRetry(
    profile: String,
    tail: List<String>,
    timeoutMinutes: Long = 15,
  ): PluginCommandResult {
    var result = runPluginCommand(profile, tail, timeoutMinutes)
    if (result.ok || result.failureKind != "network") return result
    val history = StringBuilder(result.output.trim())
    for ((attempt, delayMs) in listOf(2000L, 5000L).withIndex()) {
      try { Thread.sleep(delayMs) } catch (_: InterruptedException) { break }
      val retry = runPluginCommand(profile, tail, timeoutMinutes)
      history.append("\n\n[Android compatibility] 网络失败，自动重试 ${attempt + 1}/2。\n")
      history.append(retry.output.trim())
      result = retry.copy(output = history.toString())
      if (result.ok || result.failureKind != "network") break
    }
    return result
  }

  private data class ProfilePackageSnapshot(val files: Map<String, String?>)

  /**
   * Snapshot only the pnpm-owned profile manifests. pnpm-workspace.yaml is
   * intentionally excluded because pnpm 11 writes pending allowBuilds there;
   * keeping that file is what lets the UI offer an explicit trust decision.
   */
  private fun snapshotProfilePackageFiles(profile: String): ProfilePackageSnapshot {
    val dir = profileDir(profile)
    val names = listOf("package.json", "pnpm-lock.yaml")
    return ProfilePackageSnapshot(names.associateWith { name ->
      val file = File(dir, name)
      if (file.isFile) file.readText() else null
    })
  }

  /** Restore the package/lock manifests after a failed or build-blocked add. */
  private fun restoreProfilePackageFiles(profile: String, snapshot: ProfilePackageSnapshot) {
    val dir = profileDir(profile)
    for ((name, previous) in snapshot.files) {
      val file = File(dir, name)
      try {
        if (previous == null) file.delete() else writeTextAtomic(file, previous)
      } catch (t: Throwable) {
        Log.w(TAG, "restore profile package file failed: ${file.absolutePath}", t)
      }
    }
  }

  /**
   * Install a DSH bundle into the embedded `web` profile. Compatibility extras:
   * transient-network retries, GitHub URL normalization, pnpm-11 build approval
   * discovery, and a post-install DSH config validation that disables only the
   * newly-added incompatible bundle instead of leaving the Host unbootable.
   */
  fun installPlugin(spec: String, profile: String = "web"): PluginCommandResult {
    val rawSpec = spec.trim()
    if (!safePluginToken(rawSpec)) return PluginCommandResult(false, -1, "插件地址无效")
    if (Regex("""^\.{1,2}(?:[/\\]|$)""").containsMatchIn(rawSpec)) {
      return PluginCommandResult(false, -1, "本地插件请使用绝对路径；相对路径会错误解析到 profile 目录")
    }
    val cleanSpec = normalizePluginSpec(rawSpec)
    val packageSnapshot = snapshotProfilePackageFiles(profile)
    val before = listPluginBundles(profile).associateBy { it.name }
    val first = runPluginCommandWithRetry(profile, listOf("add", cleanSpec))
    // Older pnpm versions reject adds at a workspace root; retry only for
    // that exact diagnostic so all other failures stay visible.
    var result = if (!first.ok && first.output.contains("ERR_PNPM_ADDING_TO_ROOT")) {
      val second = runPluginCommandWithRetry(profile, listOf("add", "-w", cleanSpec))
      if (second.output.isBlank()) second else second.copy(
        output = "首次安装触发 pnpm workspace-root 保护，已自动使用 -w 重试。\n\n" + second.output,
      )
    } else first
    if (!result.ok) {
      if (result.failureKind == "build-blocked" && result.pendingBuilds.isEmpty()) {
        result = result.copy(pendingBuilds = pendingPluginBuilds(profile))
      }
      restoreProfilePackageFiles(profile, packageSnapshot)
      val rollbackNote = "[Android compatibility] 安装未完成，已回滚 profile 的 package.json / pnpm-lock.yaml；下载缓存可保留供重试复用。"
      result = result.copy(output = listOf(result.output.trim(), rollbackNote).filter { it.isNotBlank() }.joinToString("\n\n"))
      return appendSpecNormalization(rawSpec, cleanSpec, result)
    }
    // pnpm 11 can materialize a dependency and still leave lifecycle scripts
    // undecided in allowBuilds. Treat that state as an explicit approval step
    // before DSH tries to load a half-built TypeScript/git plugin.
    val pendingAfterAdd = pendingPluginBuilds(profile)
    if (pendingAfterAdd.isNotEmpty()) {
      restoreProfilePackageFiles(profile, packageSnapshot)
      return appendSpecNormalization(rawSpec, cleanSpec, result.copy(
        ok = false,
        exitCode = 1,
        failureKind = "build-blocked",
        pendingBuilds = pendingAfterAdd,
        output = result.output.trim() + "\n\npnpm 已下载依赖，但仍有安装期脚本等待显式授权；profile manifest 已回滚，授权后会从干净状态重试。",
      ))
    }

    val after = listPluginBundles(profile)
    val added = after.filter { !before.containsKey(it.name) }
    // Apply third-party CLI compatibility immediately after a successful
    // install, not just on the next DSH Host restart.
    val compatNotes = applyAndroidCodexModelPickerCompat(profile) +
      applyAndroidModsearchCompatIfPresent(profile)
    val validation = validateProfileConfig(profile)
    if (!validation.ok) {
      val disabled = mutableListOf<String>()
      for (info in added) {
        if (info.enabled) {
          val off = setBundleEnabledRaw(info.name, false, profile)
          if (off.ok) disabled.add(info.name)
        }
      }
      val body = buildString {
        append(result.output.trim())
        if (isNotEmpty()) append("\n\n")
        append("插件安装完成，但 DSH 配置校验失败。")
        if (disabled.isNotEmpty()) append(" 为保证应用可再次启动，已自动停用：").append(disabled.joinToString(", "))
        append("\n\n--- DSH config validation ---\n").append(validation.output.trim())
      }
      return appendSpecNormalization(rawSpec, cleanSpec, PluginCommandResult(
        false, validation.exitCode, body, failureKind = "profile-invalid",
      ))
    }

    if (compatNotes.isNotEmpty()) {
      result = result.copy(output = buildString {
        append(result.output.trim())
        append("\n\n[Android compatibility]\n")
        compatNotes.forEach { append("• ").append(it).append('\n') }
      }.trim())
    }
    val warnings = added.flatMap { pluginMetadataWarnings(it.name, profile) }
    if (warnings.isNotEmpty()) {
      result = result.copy(output = buildString {
        append(result.output.trim())
        append("\n\n[兼容性检查]\n")
        warnings.forEach { append("• ").append(it).append('\n') }
      }.trim())
    }
    return appendSpecNormalization(rawSpec, cleanSpec, result)
  }

  private fun appendSpecNormalization(raw: String, clean: String, result: PluginCommandResult): PluginCommandResult {
    return if (clean != raw && result.output.isNotBlank()) result.copy(
      output = "已将输入转换为 pnpm/DSH 可安装格式：$clean\n\n" + result.output,
    ) else result
  }

  /** Convert common browser/share URLs into pnpm specs without changing npm package specs. */
  private fun normalizePluginSpec(value: String): String {
    val shorthand = Regex("""^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:#[^\s]+)?$""")
    if (!value.startsWith("@") && shorthand.matches(value)) return "github:$value"
    return try {
      val uri = java.net.URI(value)
      if (!uri.scheme.equals("https", ignoreCase = true) || !uri.host.equals("github.com", ignoreCase = true)) return value
      val parts = uri.path.orEmpty().trim('/').split('/').filter { it.isNotBlank() }
      // GitHub archive ZIP URLs are not npm tarballs. GitHub exposes the same
      // ref as tar.gz, which pnpm can install directly without a second parser.
      if (parts.size >= 5 && parts[2] == "archive" && value.substringBefore('?').endsWith(".zip", ignoreCase = true)) {
        return value.substringBefore('?').removeSuffix(".zip") + ".tar.gz" +
          (uri.rawQuery?.let { "?$it" } ?: "")
      }
      if (parts.size == 2) {
        val repo = parts[1].removeSuffix(".git")
        val ref = uri.rawFragment?.takeIf { it.isNotBlank() }?.let { "#$it" }.orEmpty()
        "git+https://github.com/${parts[0]}/$repo.git$ref"
      } else if (parts.size >= 4 && parts[2] == "tree") {
        val repo = parts[1].removeSuffix(".git")
        val ref = parts.drop(3).joinToString("/")
        "git+https://github.com/${parts[0]}/$repo.git#$ref"
      } else value
    } catch (_: Throwable) {
      value
    }
  }

  /**
   * DSH's plugin configuration comes from each bundle's Web client half.
   * Inspect installed files without running community code. Preserve all
   * user data and upstream engine/version constraints.
   */
  private fun communityPluginClientWarnings(profile: String = "web"): List<String> {
    val warnings = mutableListOf<String>()
    // Resolve the release-family tree once for all plugin dependencies.
    // Repeated walkTopDown() scans would delay Android Web Host startup.
    val runtimeClientPresence = mutableMapOf<String, Boolean>()
    // Inspect every installed Web-profile dependency generically. A headless
    // dependency is valid; it must not be judged against a named UI plugin.
    // Bound the metadata scan so an oversized manifest cannot stall boot.
    val declaredPlugins = try {
      val manifest = profileManifest(profile)
      val dependencies = JSONObject(manifest.readText()).optJSONObject("dependencies")
      val npmPackageName = Regex("""^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*$""")
      dependencies?.keys()?.asSequence()
        ?.filter { !it.startsWith("@deepseek-ai/") && npmPackageName.matches(it) }
        ?.take(96)?.toList().orEmpty()
    } catch (_: Throwable) { emptyList() }
    for (name in declaredPlugins) {
      val packageFile = installedPackageManifest(name, profile)
      if (!packageFile.isFile) continue
      try {
        val root = JSONObject(packageFile.readText())
        val parent = packageFile.parentFile ?: continue
        val client = root.optJSONObject("dsh")?.optJSONObject("client")
        if (client == null) {
          // A server-only bundle or library has no UI by design. The Host
          // plugin manager, not this metadata observer, owns activation.
          continue
        }
        if (client.optString("platform") != "web") {
          warnings += "$name: DSH client 不是 Web 平台，Android Plugins 页面无法加载"
          continue
        }
        val exports = root.optJSONObject("exports")
        val clientExport = exports?.opt("./client")
        val rootPath = parent.canonicalPath + File.separator
        fun packagedFile(path: String): File? {
          // Package exports and entry points must remain inside the package.
          if (path.isBlank() || path.startsWith("/") || path.contains('\\')) return null
          val file = File(parent, path).canonicalFile
          return file.takeIf { it.path.startsWith(rootPath) && it.isFile }
        }
        // Nested Node conditional exports may use browser/import/default.
        // Exclude declaration-only "types" and never execute plugin scripts.
        fun clientExportPaths(value: Any?, depth: Int = 0): List<String> {
          if (depth > 4) return emptyList()
          return when (value) {
            is String -> listOf(value)
            is JSONObject -> value.keys().asSequence()
              .filter { it != "types" }.take(24)
              .flatMap { clientExportPaths(value.opt(it), depth + 1).asSequence() }
              .toList()
            else -> emptyList()
          }
        }
        val clientPaths = clientExportPaths(clientExport).distinct()
        if (clientPaths.isEmpty()) {
          warnings += "$name: 缺少可执行的 ./client 导出，DSH 官方插件页面无法加载配置"
          continue
        }
        if (clientPaths.none { packagedFile(it) != null }) {
          warnings += "$name: Web 客户端导出目标均不存在 (${clientPaths.take(4).joinToString(", ")})；请安装完整发布包" +
            "；若由源码安装，请检查 prepare/build 是否生成此产物"
        }
        val bundlePatch = root.optJSONObject("dsh")?.optJSONObject("bundle")
          ?.optString("patch", "").orEmpty()
        if (bundlePatch.isBlank() || packagedFile(bundlePatch) == null) {
          warnings += "$name: Cordis bundle 补丁缺失 ($bundlePatch)，Host 无法注册插件"
        }
        val main = root.optString("main", "").trim()
        if (main.isNotBlank() && packagedFile(main) == null) {
          warnings += "$name: Host 入口缺失 ($main)，请安装完整发布包"
        }
        val requiredClients = client.optJSONArray("inject")
        if (requiredClients != null) {
          for (index in 0 until requiredClients.length()) {
            val dependency = requiredClients.optString(index)
            if (!dependency.startsWith("@deepseek-ai/")) continue
            val available = runtimeClientPresence.getOrPut(dependency) {
              findRuntimePackageDir(dependency) != null
            }
            if (!available) {
              warnings += "$name: 运行时缺少客户端依赖 $dependency；请检查 DSH release-family 完整性"
            }
          }
        }
      } catch (t: Throwable) {
        warnings += "$name: 无法读取已安装插件清单 (" + t.javaClass.simpleName + ")"
      }
    }
    return warnings
  }

  /** Installed package metadata is inspected without loading third-party JavaScript. */
  private fun pluginMetadataWarnings(name: String, profile: String = "web"): List<String> {
    val manifest = File(profileDir(profile), "node_modules/$name/package.json")
    if (!manifest.isFile) return emptyList()
    return try {
      val root = JSONObject(manifest.readText())
      val warnings = mutableListOf<String>()
      val target = root.optString("dshTarget", "").trim()
      if (target.isNotBlank()) warnings += "$name 声明 dshTarget=$target；当前 DSH=${dshVersion()}"
      val dsh = root.optJSONObject("dsh")
      if (dsh?.optJSONObject("bundle")?.optString("patch", "").isNullOrBlank()) {
        warnings += "$name 没有声明 dsh.bundle.patch，将作为普通依赖安装而不会自动成为 profile 层"
      }
      val platform = dsh?.optJSONObject("client")?.optString("platform", "")?.trim().orEmpty()
      if (platform.isNotBlank() && platform != "web") warnings += "$name 的 client platform=$platform；Android 版使用 web profile"
      val scripts = root.optJSONObject("scripts")
      val lifecycle = listOf("preinstall", "install", "postinstall", "prepare")
        .filter { scripts?.optString(it, "")?.isNotBlank() == true }
      if (lifecycle.isNotEmpty()) warnings += "$name 包含安装期脚本：${lifecycle.joinToString(", ")}；pnpm 11 可能要求显式构建授权"
      warnings
    } catch (_: Throwable) { emptyList() }
  }

  fun updatePlugin(name: String, profile: String = "web"): PluginCommandResult {
    val clean = name.trim()
    if (!safePluginToken(clean)) return PluginCommandResult(false, -1, "插件名称无效")
    val wasEnabled = listPluginBundles(profile).firstOrNull { it.name == clean }?.enabled == true
    var result = runPluginCommandWithRetry(profile, listOf("update", clean), timeoutMinutes = 20)
    if (!result.ok) return result
    val compatNotes = applyAndroidCodexModelPickerCompat(profile) +
      applyAndroidModsearchCompatIfPresent(profile)
    if (compatNotes.isNotEmpty()) {
      result = result.copy(output = buildString {
        append(result.output.trim())
        append("\n\n[Android compatibility]\n")
        compatNotes.forEach { append("• ").append(it).append('\n') }
      }.trim())
    }
    val validation = validateProfileConfig(profile)
    if (validation.ok) return result
    if (wasEnabled) setBundleEnabledRaw(clean, false, profile)
    return PluginCommandResult(false, validation.exitCode, buildString {
      append(result.output.trim())
      append("\n\n更新后的插件未通过 DSH 配置校验")
      if (wasEnabled) append("，已自动停用该 bundle 以保持 Host 可启动")
      append("。\n\n").append(validation.output.trim())
    }, failureKind = "profile-invalid")
  }

  /** Update every mutable dependency in the selected profile. */
  fun updateAllPlugins(profile: String = "web"): PluginCommandResult {
    var result = runPluginCommandWithRetry(profile, listOf("update"), timeoutMinutes = 25)
    if (!result.ok) return result
    val compatNotes = applyAndroidCodexModelPickerCompat(profile) +
      applyAndroidModsearchCompatIfPresent(profile)
    if (compatNotes.isNotEmpty()) {
      result = result.copy(output = buildString {
        append(result.output.trim())
        append("\n\n[Android compatibility]\n")
        compatNotes.forEach { append("• ").append(it).append('\n') }
      }.trim())
    }
    val validation = validateProfileConfig(profile)
    if (validation.ok) return result
    val recovery = disableThirdPartyBundles(profile)
    return PluginCommandResult(false, validation.exitCode, buildString {
      append(result.output.trim())
      append("\n\n全部更新后 DSH 配置校验失败。为保证 Host 能重新启动，已进入第三方 bundle 安全模式。\n")
      append(recovery.output).append("\n\n").append(validation.output.trim())
    }, failureKind = "profile-invalid")
  }

  fun removePlugin(name: String, profile: String = "web"): PluginCommandResult {
    val clean = name.trim()
    if (!safePluginToken(clean)) return PluginCommandResult(false, -1, "插件名称无效")
    return runPluginCommand(profile, listOf("remove", clean))
  }

  private fun safePluginToken(value: String): Boolean {
    return value.isNotEmpty() && value.length <= 2048 && !value.contains('\n') && !value.contains('\r') && !value.contains('\u0000')
  }

  private fun safePackageName(value: String): Boolean {
    if (value.isEmpty() || value.length > 214) return false
    return Regex("""^(?:@[a-z0-9][a-z0-9._~-]*/)?[a-z0-9][a-z0-9._~-]*$""").matches(value)
  }

  /**
   * Android keeps DSH's native conversation.input.model slot authoritative.
   *
   * dsh-codex-subscription registers its own CodexModelSelect on the same slot
   * with priority -10. That client-only override is useful on desktop, but on
   * Android WebView it can make the composer model control non-interactive.
   * Keep the plugin backend/provider/model directory/quota/search/image features
   * intact and remove only that one client slot registration from the installed
   * profile copy before the Host boots.
   *
   * This is intentionally package-specific and idempotent. Unknown plugins are
   * never rewritten. If a future plugin release changes its bundle shape, we
   * log and leave the file untouched rather than guessing.
   */
  private fun applyAndroidCodexModelPickerCompat(profile: String = "web"): List<String> {
    val packageNames = listOf(
      "dsh-codex-subscription-en",
      "dsh-codex-subscription",
      "@mamdouh-aboammar/dsh-codex-subscription",
    )
    val marker = "DSH Android compat: native model picker owns conversation.input.model"
    val notes = mutableListOf<String>()

    for (packageName in packageNames) {
      val root = File(profileDir(profile), "node_modules/$packageName")
      val manifest = File(root, "package.json")
      val client = File(root, "lib/client.js")
      if (!manifest.isFile || !client.isFile) continue

      val text = try { client.readText() } catch (t: Throwable) {
        Log.w(TAG, "read Codex client bundle failed: ${client.absolutePath}", t)
        notes += "$packageName: client bundle unreadable"
        continue
      }
      if (text.contains(marker)) {
        notes += "$packageName: Android native model picker compat already applied"
        continue
      }

      val doubleAnchor = "scope.slots.inject(\"conversation.input.model\""
      val singleAnchor = "scope.slots.inject('conversation.input.model'"
      val starts = buildList {
        var from = 0
        while (true) {
          val a = text.indexOf(doubleAnchor, from)
          val b = text.indexOf(singleAnchor, from)
          val next = listOf(a, b).filter { it >= 0 }.minOrNull() ?: break
          add(next)
          from = next + 1
        }
      }
      if (starts.isEmpty()) {
        // Newer releases may already have removed the override themselves.
        notes += "$packageName: no conversation.input.model override found"
        continue
      }
      if (starts.size != 1) {
        Log.w(TAG, "Codex model slot anchor count changed for $packageName: ${starts.size}")
        notes += "$packageName: ambiguous model-slot override (${starts.size})"
        continue
      }

      val start = starts.single()
      val tailRegex = Regex("""\}\s*,\s*CodexModelSelect\s*\)\s*\)\s*;?""")
      val tail = tailRegex.find(text, start)
      if (tail == null) {
        Log.w(TAG, "Codex model slot tail changed for $packageName")
        notes += "$packageName: model-slot tail changed"
        continue
      }

      val replacement = "/* $marker */"
      val patched = text.substring(0, start) + replacement + text.substring(tail.range.last + 1)
      if (patched.contains("scope.slots.inject(\"conversation.input.model\"") ||
          patched.contains("scope.slots.inject('conversation.input.model'")) {
        Log.w(TAG, "Codex model slot override survived compat patch for $packageName")
        notes += "$packageName: model-slot override survived patch"
        continue
      }

      try {
        writeTextAtomic(client, patched)
        notes += "$packageName: kept Provider/model directory; restored native DSH model picker"
        Log.i(TAG, "Applied Android Codex model-picker compatibility: $packageName")
      } catch (t: Throwable) {
        Log.w(TAG, "write Codex client compat failed: ${client.absolutePath}", t)
        notes += "$packageName: client compat write failed"
      }
    }
    return notes
  }

  /**
   * Recover a narrowly defined third-party ESM temporal-dead-zone error:
   * "Cannot access RELAY_DEFAULT_URL before initialization".
   * The embedded Node helper checks that the declaration is a plain literal,
   * syntax-checks the replacement and makes a verifiable immutable backup.
   * Never modify DSH profiles, model selection, credentials or OAuth state.
   */
  private fun applyAndroidCodexRelayTdzCompat(): List<String> {
    val asset = "codex-relay-tdz-compat.mjs"
    val directory = File(context.filesDir, "codex-compat").apply { mkdirs() }
    val helper = File(directory, asset)
    try {
      val embedded = context.assets.open(asset).bufferedReader(Charsets.UTF_8).use { it.readText() }
      if (!helper.isFile || helper.readText() != embedded) {
        val temp = File(directory, "$asset.tmp")
        temp.writeText(embedded)
        if (!temp.renameTo(helper)) {
          helper.writeText(embedded)
          temp.delete()
        }
      }
      val log = File(context.filesDir, "codex-relay-repair.log")
      log.writeText("")
      val process = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, helper.absolutePath, "--repair-home", homeDir.absolutePath),
        engineEnv(preloadBin),
        log,
      )
      val finished = process.waitFor(12, TimeUnit.SECONDS)
      if (!finished) process.destroyForcibly()
      val output = try { log.readText().takeLast(4096) } catch (_: Throwable) { "" }
      if (!finished || process.exitValue() != 0) {
        Log.w(TAG, "Codex relay compatibility check failed: $output")
        return listOf("relay compatibility check unavailable")
      }
      return output.lineSequence().filter { it.isNotBlank() }.take(6).toList()
    } catch (t: Throwable) {
      Log.w(TAG, "Codex relay compatibility deferred", t)
      return listOf("relay compatibility check deferred")
    }
  }

  /** A no-op for other plugins, including installs in empty profiles. */
  private fun applyAndroidModsearchCompatIfPresent(profile: String): List<String> {
    if (profile !in listOf("web", "headless")) return emptyList()
    if (!installedPackageManifest("@liustack/modsearch", profile).isFile) return emptyList()
    return applyAndroidModsearchCompat()
  }

  /**
   * Preserve original ModSearch read_page/x_search/web_search tools, but launch
   * its original bundled CLI from the Android app-private HOME. An inherited
   * profile/workspace cwd can point modsearch's file-consuming engines at
   * relative ".dsh/profiles/..." paths and fail both tools together.
   *
   * Applies only to a recognized, installed @liustack/modsearch package and
   * creates a one-time backup. No credentials or provider settings are changed.
   */
  private fun applyAndroidModsearchCompat(): List<String> {
    val assetName = "modsearch-android-compat.mjs"
    return try {
      val directory = File(context.filesDir, "plugin-compat").apply { mkdirs() }
      val helper = File(directory, assetName)
      val embedded = context.assets.open(assetName).bufferedReader(Charsets.UTF_8).use { it.readText() }
      if (!helper.isFile || helper.readText() != embedded) writeTextAtomic(helper, embedded)
      val log = File(context.filesDir, "modsearch-compat.log")
      log.writeText("")
      val env = engineEnv(preloadBin).toMutableMap()
      env["DSH_ANDROID_MODSEARCH_CWD"] = homeDir.absolutePath
      env["DSH_ANDROID_MODSEARCH_RECOVERY"] = File(usrDir, "share/dsh-modsearch-recovery/node_modules").absolutePath
      val proc = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, helper.absolutePath, "--repair-home", homeDir.absolutePath),
        env, log,
      )
      val finished = proc.waitFor(12, TimeUnit.SECONDS)
      if (!finished) proc.destroyForcibly()
      val output = runCatching { log.readText().takeLast(4096) }.getOrDefault("")
      if (!finished || proc.exitValue() != 0) {
        Log.w(TAG, "ModSearch CLI compatibility failed: $output")
        listOf("ModSearch: compatibility helper could not finish (see modsearch-compat.log)")
      } else {
        // The helper may complete successfully but report an unavailable CLI,
        // unknown package layout, or missing transitive dependencies. Report
        // those as failures, not as "compatibility checked / OK".
        val reports = JSONObject(output.trim()).optJSONArray("results")
        buildList {
          for (index in 0 until (reports?.length() ?: 0)) {
            val item = reports?.optJSONObject(index) ?: continue
            val status = item.optString("status", "unknown")
            if (status == "absent") continue
            val selectedProfile = item.optString("profile", "web")
            val detail = when (status) {
              "patched" -> "CLI compatibility applied"
              "already-patched" -> "CLI compatibility is already applied"
              "missing-npm-dependencies" -> "missing npm packages: " +
                (item.optJSONArray("packages")?.let { arr ->
                  (0 until arr.length()).map { arr.optString(it) }.joinToString(", ")
                } ?: "unknown")
              "cli-build-missing" -> "CLI build absent; reinstall the published npm package"
              "plugin-entry-missing" -> "DSH plugin entry absent; reinstall the published npm package"
              else -> status
            }
            val files = item.optJSONArray("restored")
            val recovered = if (files != null && files.length() > 0)
              "；恢复缺失文件：" + (0 until files.length()).map { files.optString(it) }.joinToString(", ")
            else ""
            add("ModSearch ($selectedProfile): $detail$recovered")
          }
        }
      }
    } catch (t: Throwable) {
      Log.w(TAG, "ModSearch compatibility deferred", t)
      listOf("original ModSearch compatibility deferred")
    }
  }

  /**
   * Repair the Web profile's real npm modules rather than the Termux-only seed.
   * Only exact published provider defaults are changed. Failure is diagnosed,
   * never treated as a reason to delete user settings or sessions.
   */
  private fun applyAndroidWebFetchCompat(): List<String> {
    return try {
      val assetName = "web-fetch-android-compat.mjs"
      val directory = File(context.filesDir, "plugin-compat").apply { mkdirs() }
      val helper = File(directory, assetName)
      val embedded = context.assets.open(assetName).bufferedReader(Charsets.UTF_8).use { it.readText() }
      if (!helper.isFile || helper.readText() != embedded) writeTextAtomic(helper, embedded)
      val log = File(context.filesDir, "web-fetch-compat.log")
      log.writeText("")
      val env = engineEnv(preloadBin).toMutableMap()
      val proc = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, helper.absolutePath, "--apply", homeDir.absolutePath, usrDir.absolutePath),
        env, log,
      )
      val finished = proc.waitFor(15, TimeUnit.SECONDS)
      if (!finished) proc.destroyForcibly()
      val output = runCatching { log.readText().takeLast(3072) }.getOrDefault("")
      if (!finished || proc.exitValue() != 0) {
        Log.w(TAG, "web_fetch compatibility incomplete: $output")
        listOf("web_fetch profile default patch failed (web-fetch-compat.log)")
      } else {
        val data = JSONObject(output.trim())
        val changed = data.optJSONArray("packages")
        val success = (0 until (changed?.length() ?: 0))
          .mapNotNull { i -> changed?.optJSONObject(i) }
          .count { it.optString("status") in listOf("patched", "already") }
        listOf("web_fetch module defaults verified: $success")
      }
    } catch (t: Throwable) {
      Log.w(TAG, "web_fetch profile patch deferred", t)
      listOf("web_fetch profile default patch deferred")
    }
  }

  /** Apply a narrowly scoped and reversible Codex subagent default-model fix. */
  private fun applyAndroidCodexSubagentCompat(): List<String> {
    val assetName = "codex-subagent-compat.mjs"
    return try {
      val directory = File(context.filesDir, "codex-compat").apply { mkdirs() }
      val helper = File(directory, assetName)
      val embedded = context.assets.open(assetName).bufferedReader(Charsets.UTF_8).use { it.readText() }
      if (!helper.isFile || helper.readText() != embedded) writeTextAtomic(helper, embedded)
      val log = File(context.filesDir, "codex-subagent-repair.log")
      log.writeText("")
      val process = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, helper.absolutePath, "--repair-home", homeDir.absolutePath),
        engineEnv(preloadBin),
        log,
      )
      val finished = process.waitFor(12, TimeUnit.SECONDS)
      if (!finished) process.destroyForcibly()
      val output = try { log.readText().takeLast(4096) } catch (_: Throwable) { "" }
      if (!finished || process.exitValue() != 0) {
        Log.w(TAG, "Codex subagent compatibility failed: $output")
        listOf("subagent compat unavailable")
      } else output.lineSequence().filter { it.isNotBlank() }.take(6).toList()
    } catch (t: Throwable) {
      Log.w(TAG, "Codex subagent compatibility deferred", t)
      listOf("subagent compat deferred")
    }
  }

  private fun profileDir(profile: String = "web"): File = File(homeDir, ".dsh/profiles/$profile")

  private fun profileManifest(profile: String = "web"): File = File(profileDir(profile), "package.json")

  private fun installedPackageManifest(name: String, profile: String = "web"): File =
    File(profileDir(profile), "node_modules/$name/package.json")

  private fun packageDeclaresBundle(name: String, profile: String = "web"): Boolean {
    val file = installedPackageManifest(name, profile)
    if (!file.isFile) return false
    return try {
      val root = JSONObject(file.readText())
      root.optJSONObject("dsh")?.optJSONObject("bundle")?.optString("patch", "")?.isNotBlank() == true
    } catch (_: Throwable) { false }
  }

  private fun installedPackageVersion(name: String, fallback: String, profile: String = "web"): String {
    val file = installedPackageManifest(name, profile)
    if (!file.isFile) return fallback
    return try { JSONObject(file.readText()).optString("version", fallback) } catch (_: Throwable) { fallback }
  }

  /** Read profile dependencies and distinguish real DSH bundles from plain libraries. */
  fun listPluginBundles(profile: String = "web"): List<PluginBundleInfo> {
    val manifest = profileManifest(profile)
    if (!manifest.isFile) return emptyList()
    return try {
      val root = JSONObject(manifest.readText())
      val deps = root.optJSONObject("dependencies") ?: JSONObject()
      val profileObject = root.optJSONObject("dsh")?.optJSONObject("profile")
      val activeArray = profileObject?.optJSONArray("bundles") ?: JSONArray()
      val active = buildSet {
        for (i in 0 until activeArray.length()) add(activeArray.optString(i))
      }
      deps.keys().asSequence().map { name ->
        val isBundle = packageDeclaresBundle(name, profile)
        val declared = deps.optString(name, "")
        PluginBundleInfo(
          name = name,
          version = installedPackageVersion(name, declared, profile),
          enabled = isBundle && active.contains(name),
          firstParty = name.startsWith("@deepseek-ai/"),
          bundle = isBundle,
        )
      }.sortedBy { it.name.lowercase() }.toList()
    } catch (t: Throwable) {
      Log.e(TAG, "read plugin profile failed", t)
      emptyList()
    }
  }

  /** Toggle one installed bundle layer without removing its dependency. */
  fun setBundleEnabled(name: String, enabled: Boolean, profile: String = "web"): PluginCommandResult {
    val clean = name.trim()
    if (!safePluginToken(clean)) return PluginCommandResult(false, -1, "插件名称无效")
    val manifest = profileManifest(profile)
    if (!manifest.isFile) return PluginCommandResult(false, -1, "web profile 尚未初始化")
    val before = try { manifest.readText() } catch (t: Throwable) {
      return PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
    val changed = setBundleEnabledRaw(clean, enabled, profile)
    if (!changed.ok || !enabled) return changed
    val validation = validateProfileConfig(profile)
    if (validation.ok) return changed
    try { writeTextAtomic(manifest, before) } catch (_: Throwable) {}
    return PluginCommandResult(false, validation.exitCode,
      "该插件启用后未通过 DSH 配置校验，已自动恢复为停用状态。\n\n" + validation.output,
      failureKind = "profile-invalid")
  }

  /** Internal bundle toggle used by compatibility recovery paths; does not recurse into validation. */
  private fun setBundleEnabledRaw(name: String, enabled: Boolean, profile: String = "web"): PluginCommandResult {
    val clean = name.trim()
    if (!safePluginToken(clean)) return PluginCommandResult(false, -1, "插件名称无效")
    val manifest = profileManifest(profile)
    if (!manifest.isFile) return PluginCommandResult(false, -1, "web profile 尚未初始化")
    return try {
      val root = JSONObject(manifest.readText())
      val deps = root.optJSONObject("dependencies") ?: JSONObject()
      if (!deps.has(clean)) return PluginCommandResult(false, -1, "插件未安装：$clean")
      if (enabled && !packageDeclaresBundle(clean, profile)) {
        return PluginCommandResult(false, -1, "$clean 是普通依赖，没有声明 dsh.bundle.patch，不能作为 profile 层启用")
      }
      val dsh = root.optJSONObject("dsh") ?: JSONObject().also { root.put("dsh", it) }
      val profileObject = dsh.optJSONObject("profile") ?: JSONObject().also { dsh.put("profile", it) }
      val old = profileObject.optJSONArray("bundles") ?: JSONArray()
      val values = mutableListOf<String>()
      for (i in 0 until old.length()) {
        val v = old.optString(i)
        if (v.isNotBlank() && v != clean && !values.contains(v)) values.add(v)
      }
      if (enabled) values.add(clean)
      val next = JSONArray()
      values.forEach { next.put(it) }
      profileObject.put("bundles", next)
      writeTextAtomic(manifest, root.toString(2) + "\n")
      PluginCommandResult(true, 0, if (enabled) "已启用 $clean" else "已停用 $clean")
    } catch (t: Throwable) {
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  /** Desktop-style recovery: keep first-party layers, disable every third-party bundle. */
  fun disableThirdPartyBundles(profile: String = "web"): PluginCommandResult {
    val manifest = profileManifest(profile)
    if (!manifest.isFile) return PluginCommandResult(true, 0, "profile 尚未初始化，无需恢复")
    return try {
      val root = JSONObject(manifest.readText())
      val dsh = root.optJSONObject("dsh") ?: return PluginCommandResult(true, 0, "没有 bundle 配置")
      val profileObject = dsh.optJSONObject("profile") ?: return PluginCommandResult(true, 0, "没有 bundle 配置")
      val old = profileObject.optJSONArray("bundles") ?: JSONArray()
      val next = JSONArray()
      val disabled = mutableListOf<String>()
      for (i in 0 until old.length()) {
        val name = old.optString(i)
        if (name.startsWith("@deepseek-ai/")) next.put(name) else if (name.isNotBlank()) disabled.add(name)
      }
      profileObject.put("bundles", next)
      writeTextAtomic(manifest, root.toString(2) + "\n")
      PluginCommandResult(true, 0, if (disabled.isEmpty()) "没有启用的第三方 bundle" else "已停用：" + disabled.joinToString(", "))
    } catch (t: Throwable) {
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  /**
   * Diagnose a Host boot failure without mutating the user's plugin stack.
   *
   * Android runtime compatibility now preserves valid custom sandbox/approval
   * compositions inside dsh-permission-presets itself, so recovery must never
   * disable, remove, or rewrite a plugin merely to make the Host boot.
   */
  /**
   * Multiple first-party plugin resolution failures mean the embedded /usr
   * graph is damaged/incomplete rather than a normal single-plugin error.
   */
  fun bootFailureNeedsRuntimeRepair(): Boolean {
    val diag = engineDiagnostics(24_000)
    val pluginTreeFailure =
      diag.contains("plugin tree failed to load", ignoreCase = true) ||
      diag.contains("plugin(s) failed to load", ignoreCase = true) ||
      diag.contains("Cordis startup failed because these plugin(s) could not be resolved", ignoreCase = true)
    if (!pluginTreeFailure) return false

    val firstPartyFailures = Regex("""@deepseek-ai/dsh-[a-z0-9-]+""", RegexOption.IGNORE_CASE)
      .findAll(diag)
      .map { it.value.lowercase() }
      .distinct()
      .take(3)
      .count()
    return firstPartyFailures >= 2
  }

  fun recoverFromBootFailure(profile: String = "web"): PluginCommandResult {
    val diag = engineDiagnostics(20_000)
    val permissionMismatch =
      diag.contains("composed sandbox and approval defaults match no preset", ignoreCase = true) ||
      diag.contains("configure defaultPreset explicitly", ignoreCase = true)

    return if (permissionMismatch) {
      PluginCommandResult(
        false, -1,
        "检测到旧运行时的 permission preset 兼容故障。当前版本不会停用任何插件；" +
          "请重新构建/覆盖安装以使用保留插件组合默认值的运行时兼容层。profile=$profile",
        failureKind = "profile-invalid",
      )
    } else {
      PluginCommandResult(
        false, -1,
        "DSH 插件树未能启动。为保留插件全部功能，Android 不会自动停用、删除或改写任何 bundle。\n\n" +
          diag.takeLast(16 * 1024),
        failureKind = "profile-invalid",
      )
    }
  }

  /**
   * Select the patch that the DSH launcher ACTUALLY reads:
   * $DSH_HOME/profiles/<profile>/cordis.patch.yml.  The public copy is only
   * authoritative when the private path is absent or links to that copy.
   *
   * A partial migration may leave TWO regular files here. The old code
   * always returned the public file for settings edits even when the active
   * private file was different, silently making "save" ineffective.
   * Never discard or auto-merge either side of a conflict.
   */
  fun profilePatchFile(profile: String = "web"): File {
    val privateFile = File(profileDir(profile), "cordis.patch.yml")
    val publicFile = File(dshDataDir, "profiles/$profile/cordis.patch.yml")
    val isLink = java.nio.file.Files.isSymbolicLink(privateFile.toPath())
    if (isLink) {
      if (!symlinkPointsTo(privateFile, publicFile) || !publicFile.isFile)
        throw java.io.IOException("Profile 补丁的私有符号链接不指向有效公共副本；已拒绝修改，请先检查迁移冲突")
      // Never atomically replace a symbolic link. Write the link's target.
      return publicFile
    }
    if (privateFile.isFile) {
      if (publicFile.isFile && privateFile.length() != publicFile.length())
        Log.w(TAG, "Profile patch private/public migration conflict (profile=$profile); using active private patch; both copies preserved")
      return privateFile
    }
    // If a migration left only the public file, editing it before a link is
    // repaired would not affect the file actually loaded by the DSH Host.
    // Do not overwrite the orphaned public copy; create the active private
    // entry instead, preserving both versions for explicit reconciliation.
    if (publicFile.isFile)
      Log.w(TAG, "Public profile patch has no active private link; saving to engine-active private path and preserving public copy")
    return privateFile
  }

  /** Read-only triage: explains why Web settings and boot may diverge,
   * without exposing user settings, API tokens or patch contents. */
  fun profilePatchPathDiagnostics(profile: String = "web"): String {
    val privateFile = File(profileDir(profile), "cordis.patch.yml")
    val publicFile = File(dshDataDir, "profiles/$profile/cordis.patch.yml")
    val linked = java.nio.file.Files.isSymbolicLink(privateFile.toPath())
    val sameTarget = linked && symlinkPointsTo(privateFile, publicFile)
    val privateSize = if (privateFile.isFile) privateFile.length() else -1L
    val publicSize = if (publicFile.isFile) publicFile.length() else -1L
    return "profile patch routing: private=" + privateSize + "B, public=" +
      publicSize + "B; privateIsSymlink=" + linked +
      "; linksToPublic=" + sameTarget +
      "; selected=" + when {
        sameTarget -> "public-linked"
        privateFile.isFile -> "private-active"
        publicFile.isFile -> "private-missing-public-orphan"
        else -> "new-private"
      } +
      "; sizeDivergence=" + (privateSize >= 0 && publicSize >= 0 && privateSize != publicSize)
  }

  fun readProfilePatch(profile: String = "web"): String {
    val file = profilePatchFile(profile)
    return if (file.isFile) file.readText() else "# DSH web profile overrides\n"
  }

  /** Save a config edit, validate it through DSH itself, and roll back on failure. */
  fun saveProfilePatch(text: String, profile: String = "web"): PluginCommandResult {
    if (text.length > 2 * 1024 * 1024) return PluginCommandResult(false, -1, "配置文件超过 2 MB")
    val file = profilePatchFile(profile)
    val existed = file.isFile
    val previous = try { if (existed) file.readText() else null } catch (t: Throwable) {
      return PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
    return try {
      file.parentFile?.mkdirs()
      if (previous != null) File(file.parentFile, file.name + ".bak-last").writeText(previous)
      writeTextAtomic(file, text)
      val validation = validateProfileConfig(profile)
      if (!validation.ok) {
        if (previous == null) file.delete() else writeTextAtomic(file, previous)
        return PluginCommandResult(false, validation.exitCode,
          "配置未通过 DSH 校验，已自动恢复上一版本。\n\n" + validation.output)
      }
      PluginCommandResult(true, 0, "配置已保存并通过 DSH 校验：${file.absolutePath}")
    } catch (t: Throwable) {
      try { if (previous == null) file.delete() else writeTextAtomic(file, previous) } catch (_: Throwable) {}
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  /** Parse the composed profile without starting the web server. */
  private fun validateProfileConfig(profile: String): PluginCommandResult {
    if (!nodeBin.isFile || !dshBin.isFile || !preloadBin.isFile) {
      return PluginCommandResult(false, -1, "DSH 运行时不完整，无法校验配置")
    }
    return try {
      profileCheckLogFile.writeText("")
      val mcpPatch = mcpConfigManager.ensureRuntimePatch(ShellState.safeModeEnabled(context))
      val args = arrayOf(
        nodeBin.absolutePath, "--expose-internals", dshBin.absolutePath,
        "--profile", profile, "--patch", mcpPatch.absolutePath, "--dump-config",
      )
      val process = startWithArgsToFile(args, engineEnv(preloadBin), profileCheckLogFile)
      val finished = process.waitFor(45, TimeUnit.SECONDS)
      if (!finished) {
        process.destroyForcibly()
        PluginCommandResult(false, -2, "配置校验超时")
      } else {
        val code = process.exitValue()
        val output = try { profileCheckLogFile.readText().takeLast(64 * 1024) } catch (_: Throwable) { "" }
        PluginCommandResult(code == 0, code, output)
      }
    } catch (t: Throwable) {
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  /** Backup the current profile patch and replace it with an empty override. */
  fun backupAndResetProfilePatch(profile: String = "web"): PluginCommandResult {
    return try {
      val file = profilePatchFile(profile)
      file.parentFile?.mkdirs()
      if (!file.exists()) {
        writeTextAtomic(file, "# DSH web profile overrides\n")
        return PluginCommandResult(true, 0, "配置原本不存在，已创建空配置")
      }
      val backup = File(file.parentFile, file.name + ".bak-" + System.currentTimeMillis())
      file.copyTo(backup, overwrite = false)
      writeTextAtomic(file, "# DSH web profile overrides\n")
      PluginCommandResult(true, 0, "已备份到 ${backup.absolutePath}")
    } catch (t: Throwable) {
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  private fun writeTextAtomic(file: File, text: String) {
    file.parentFile?.mkdirs()
    val temp = File(file.parentFile, file.name + ".tmp-" + System.nanoTime())
    temp.writeText(text)
    if (file.exists() && !file.delete()) {
      temp.delete()
      throw java.io.IOException("无法替换 ${file.absolutePath}")
    }
    if (!temp.renameTo(file)) {
      temp.copyTo(file, overwrite = true)
      temp.delete()
    }
  }

  private fun readPluginLog(): String {
    return try {
      val text = pluginLogFile.readText()
      if (text.length <= 96 * 1024) text else text.takeLast(96 * 1024)
    } catch (_: Throwable) {
      ""
    }
  }

  /**
   * Spawn the engine, falling back to the system linker when the direct exec
   * is denied: Android 15+ apps targeting SDK 35+ may not exec app-data ELF
   * binaries, but loading them through /system/bin/linker64 is the same
   * mechanism as native libraries (always permitted for app data).
   */
  private fun startWithArgs(args: Array<String>, env: Map<String, String>): Process {
    val identityDir = File(context.filesDir, "engine-process")
    if (!identityDir.isDirectory && !identityDir.mkdirs()) {
      throw java.io.IOException("无法创建 Host 进程身份目录")
    }
    val preload = File(identityDir, "host-identity.cjs")
    val preloadSource = context.assets.open("dsh-host-identity.cjs").bufferedReader().use { it.readText() }
    if (!preload.isFile || preload.readText() != preloadSource) writeTextAtomic(preload, preloadSource)
    val identity = File(identityDir, "host-${java.util.UUID.randomUUID()}.stat")
    val parentPid = android.os.Process.myPid()
    val ownerUid = android.os.Process.myUid()
    val hostEnv = env.toMutableMap()
    hostEnv["DSH_ANDROID_HOST_IDENTITY_FILE"] = identity.absolutePath
    hostEnv["DSH_ANDROID_HOST_PARENT_PID"] = parentPid.toString()
    // Capture identity before any other preload/plugin can block startup.
    // NODE_OPTIONS supports quoted paths; keep the existing compatibility hook.
    hostEnv["NODE_OPTIONS"] = ("--require=" + JSONObject.quote(preload.absolutePath) +
      " " + env["NODE_OPTIONS"].orEmpty()).trimEnd()
    fun build(argv: List<String>): ProcessBuilder =
      ProcessBuilder(argv).also { b ->
        b.environment().putAll(hostEnv)
        b.directory(homeDir)
        b.redirectErrorStream(true)
        b.redirectOutput(engineLogFile)
      }
    return try {
      val child = try {
        build(args.toList()).start()
      } catch (e: java.io.IOException) {
        if (e.message?.contains("Permission denied") != true) throw e
        Log.w(TAG, "direct exec denied, falling back to linker64: " + e.message)
        build(listOf("/system/bin/linker64") + args.toList()).start()
      }
      ManagedHostProcess(child, identity, parentPid, ownerUid, object : ManagedHostProcess.NativeSignals {
        override fun uidOf(pid: Int): Int = android.system.Os.stat("/proc/$pid").st_uid
        override fun kill(pid: Int) = android.system.Os.kill(pid, android.system.OsConstants.SIGKILL)
      })
    } catch (t: Throwable) {
      identity.delete()
      throw t
    }
  }

  /**
   * Execute a minimal in-place runtime smoke test. This is intentionally
   * side-effect free: Node must launch, and the selected DSH CLI must parse its
   * own package graph and answer --version. Used before an OTA runtime commit.
   */
  fun smokeTestRuntime(timeoutSeconds: Long = 20): PluginCommandResult {
    val required = runtimeHealthFilesOnly()
    if (!required.ok) return PluginCommandResult(false, -1, required.describe())
    val log = File(context.filesDir, "runtime-smoke.log")
    return try {
      log.writeText("")
      val node = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, "--version"),
        engineEnv(preloadBin),
        log,
      )
      if (!node.waitFor(timeoutSeconds, TimeUnit.SECONDS)) {
        node.destroyForcibly()
        return PluginCommandResult(false, -2, "Node runtime smoke test timeout")
      }
      if (node.exitValue() != 0) {
        return PluginCommandResult(false, node.exitValue(), log.readText().takeLast(16 * 1024))
      }

      log.writeText("")
      val dsh = startWithArgsToFile(
        arrayOf(nodeBin.absolutePath, "--expose-internals", dshBin.absolutePath, "--version"),
        engineEnv(preloadBin),
        log,
      )
      if (!dsh.waitFor(timeoutSeconds, TimeUnit.SECONDS)) {
        dsh.destroyForcibly()
        return PluginCommandResult(false, -2, "DSH runtime smoke test timeout")
      }
      val output = try { log.readText().takeLast(16 * 1024) } catch (_: Throwable) { "" }
      PluginCommandResult(dsh.exitValue() == 0, dsh.exitValue(), output)
    } catch (t: Throwable) {
      PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
    }
  }

  /** Runtime-file check that deliberately ignores the installed runtime marker. */
  private fun runtimeHealthFilesOnly(): RuntimeHealth {
    val required = listOf(
      nodeBin to "usr/bin/node",
      File(usrDir, "bin/npm") to "usr/bin/npm",
      File(usrDir, "bin/npx") to "usr/bin/npx",
      File(usrDir, "bin/pnpm") to "usr/bin/pnpm",
      File(usrDir, "lib/node_modules/npm/bin/npm-cli.js") to "usr/lib/node_modules/npm/bin/npm-cli.js",
      File(usrDir, "lib/node_modules/npm/bin/npx-cli.js") to "usr/lib/node_modules/npm/bin/npx-cli.js",
      File(usrDir, "lib/node_modules/pnpm/package.json") to "usr/lib/node_modules/pnpm/package.json",
      dshBin to "@deepseek-ai/dsh/lib/bin.js",
      preloadBin to "usr/lib/libtermux-exec-ld-preload.so",
      File(usrDir, "bin/bash") to "usr/bin/bash",
      File(usrDir, "libexec/dsh-mobile/android-sandbox-runner.sh") to "usr/libexec/dsh-mobile/android-sandbox-runner.sh",
      File(usrDir, "libexec/dsh-mobile/android-exec.sh") to "usr/libexec/dsh-mobile/android-exec.sh",
      File(usrDir, "libexec/dsh-mobile/dsh-android-python-subprocess.py") to "usr/libexec/dsh-mobile/dsh-android-python-subprocess.py",
      File(usrDir, "libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs") to "usr/libexec/dsh-mobile/dsh-android-plugin-git-spawn.cjs",
      File(usrDir, "libexec/dsh-mobile/toolbox-mcp.mjs") to "usr/libexec/dsh-mobile/toolbox-mcp.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-inspector-tools.mjs") to "usr/libexec/dsh-mobile/dsh-inspector-tools.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-project-language.mjs") to "usr/libexec/dsh-mobile/dsh-project-language.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-project-index.mjs") to "usr/libexec/dsh-mobile/dsh-project-index.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-workspace-lsp.mjs") to "usr/libexec/dsh-mobile/dsh-workspace-lsp.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lsp-session.mjs") to "usr/libexec/dsh-mobile/dsh-lsp-session.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-workspace-files.mjs") to "usr/libexec/dsh-mobile/dsh-workspace-files.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-project-build.mjs") to "usr/libexec/dsh-mobile/dsh-project-build.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-dev-plan.mjs") to "usr/libexec/dsh-mobile/dsh-dev-plan.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-dev-process.mjs") to "usr/libexec/dsh-mobile/dsh-dev-process.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-dev-tasks.mjs") to "usr/libexec/dsh-mobile/dsh-dev-tasks.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-android-tool-spawn.mjs") to "usr/libexec/dsh-mobile/dsh-android-tool-spawn.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-toolchain-probe.mjs") to "usr/libexec/dsh-mobile/dsh-toolchain-probe.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-apk-lab.mjs") to "usr/libexec/dsh-mobile/dsh-apk-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-device-lab.mjs") to "usr/libexec/dsh-mobile/dsh-device-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-evidence-lab.mjs") to "usr/libexec/dsh-mobile/dsh-evidence-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-review-lab.mjs") to "usr/libexec/dsh-mobile/dsh-review-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-maintenance-lab.mjs") to "usr/libexec/dsh-mobile/dsh-maintenance-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-remote-lab.mjs") to "usr/libexec/dsh-mobile/dsh-remote-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-trace-lab.mjs") to "usr/libexec/dsh-mobile/dsh-trace-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-mcp-lab.mjs") to "usr/libexec/dsh-mobile/dsh-mcp-lab.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lab-browser.mjs") to "usr/libexec/dsh-mobile/dsh-lab-browser.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lab-project.mjs") to "usr/libexec/dsh-mobile/dsh-lab-project.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lab-core.mjs") to "usr/libexec/dsh-mobile/dsh-lab-core.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-web-page-reader.mjs") to "usr/libexec/dsh-mobile/dsh-web-page-reader.mjs",
      File(usrDir, "share/dsh-modsearch-recovery/node_modules/@liustack/modsearch/dist/main.js") to "usr/share/dsh-modsearch-recovery/node_modules/@liustack/modsearch/dist/main.js",
      File(usrDir, "libexec/dsh-mobile/dsh-code-engine.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-code-engine-v3.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-v3.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-code-engine-v4.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-v4.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-code-engine-ast.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-ast.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-code-engine-workflow.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-workflow.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-code-engine-journal.mjs") to "usr/libexec/dsh-mobile/dsh-code-engine-journal.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lua-tools.mjs") to "usr/libexec/dsh-mobile/dsh-lua-tools.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lua-case.mjs") to "usr/libexec/dsh-mobile/dsh-lua-case.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-lua-analysis-core.mjs") to "usr/libexec/dsh-mobile/dsh-lua-analysis-core.mjs",
      File(usrDir, "libexec/dsh-mobile/dsh-luau-runner.mjs") to "usr/libexec/dsh-mobile/dsh-luau-runner.mjs",
      File(usrDir, "libexec/dsh-mobile/basic-toolbox-mcp.mjs") to "usr/libexec/dsh-mobile/basic-toolbox-mcp.mjs",
      File(usrDir, "libexec/dsh/wrappers/python3") to "usr/libexec/dsh/wrappers/python3",
      File(usrDir, "libexec/dsh/wrappers/pip3") to "usr/libexec/dsh/wrappers/pip3",
      File(usrDir, "libexec/dsh/wrappers/pkg") to "usr/libexec/dsh/wrappers/pkg",
      File(usrDir, "libexec/dsh/wrappers/apt") to "usr/libexec/dsh/wrappers/apt",
      File(usrDir, "libexec/dsh/wrappers/dpkg") to "usr/libexec/dsh/wrappers/dpkg",
      File(usrDir, "bin/proot") to "usr/bin/proot",
    )
    val missing = required.filterNot { it.first.isFile }.map { it.second }.toMutableList()
    if (listOf("pnpm.cjs", "pnpm.mjs", "pnpm.js").none { entry ->
        File(usrDir, "lib/node_modules/pnpm/bin/$entry").isFile
      }) {
      missing.add("usr/lib/node_modules/pnpm/bin/<pnpm entrypoint>")
    }
    return RuntimeHealth(missing.isEmpty(), missing)
  }

  /** Start an embedded command and redirect its merged output to a file. */
  private fun startWithArgsToFile(args: Array<String>, env: Map<String, String>, log: File): Process {
    fun build(argv: List<String>): ProcessBuilder =
      ProcessBuilder(argv).also { b ->
        b.environment().putAll(env)
        b.directory(homeDir)
        b.redirectErrorStream(true)
        b.redirectOutput(log)
      }
    return try {
      build(args.toList()).start()
    } catch (e: java.io.IOException) {
      if (e.message?.contains("Permission denied") != true) throw e
      build(listOf("/system/bin/linker64") + args.toList()).start()
    }
  }

  /**
   * Stop the engine process (best-effort), including one started by another
   * EngineManager instance in this Android app process. MainActivity and
   * EngineService run in the same process. ManagedHostProcess binds the child
   * to a private startup record and sends native SIGKILL after identity checks;
   * Android's default destroyForcibly() may merely send SIGTERM again.
   */
  fun stopEngine(graceMillis: Long = 3_000, forceMillis: Long = 2_000): Boolean =
    synchronized(PROCESS_LIFECYCLE_LOCK) {
      // Bump the generation even if there is no process: a slow concurrent
      // startup may still be preparing plugins and must not launch afterwards.
      STOP_GENERATION.incrementAndGet()
      val local = engineProcess
      val shared = ACTIVE_PROCESS.get()
      val processes = linkedSetOf<Process>()
      if (local != null) processes += local
      if (shared != null) processes += shared
      var stopped = true
      val failures = mutableListOf<String>()
      for (process in processes) {
        try {
          if (process.isAlive) {
            process.destroy()
            if (!process.waitFor(graceMillis, TimeUnit.MILLISECONDS) && process.isAlive) {
              process.destroyForcibly()
              process.waitFor(forceMillis, TimeUnit.MILLISECONDS)
            }
          }
          if (process.isAlive) {
            // Critical: retain handles on failure so a later retry or the
            // watchdog still knows the old Host is present. Never start two.
            stopped = false
            val forceStatus = (process as? ManagedHostProcess)?.forceStopStatus ?: "无受管 Host 强制终止记录"
            failures += forceStatus
            Log.e(TAG, "DSH process exit not confirmed: $forceStatus")
          } else {
            if (ACTIVE_PROCESS.compareAndSet(process, null)) { ACTIVE_PROCESS_MODE.set(null); ACTIVE_HOST_NETWORK_ROUTE.set(null) }
            if (engineProcess === process) engineProcess = null
          }
        } catch (t: Throwable) {
          stopped = false
          failures += (process as? ManagedHostProcess)?.forceStopStatus ?: t.javaClass.simpleName
          if (t is InterruptedException) Thread.currentThread().interrupt()
          Log.w(TAG, "failed to stop embedded DSH process; retaining handle", t)
        }
      }
      if (!stopped) {
        LAST_START_ERROR = "尚未确认旧 DSH 进程退出，已保留进程引用并阻止重启。终止详情：" +
          failures.distinct().joinToString("；") +
          "。可再次重试；若仍失败，请在 Android 设置 → 应用 → DSH 中执行‘强行停止’，不要清除数据。"
      }
      stopped
    }

  companion object {
    private const val TAG = "dsh-engine"

    /** 进程级启动 CAS：跨 EngineManager 实例可见（双启动竞态防护）。 */
    val STARTING = java.util.concurrent.atomic.AtomicBoolean(false)

    /**
     * The embedded dsh child shared by every EngineManager in this app
     * process. EngineService and MainActivity do not need an Android-visible
     * PID to coordinate lifecycle operations.
     */
    private val ACTIVE_PROCESS = java.util.concurrent.atomic.AtomicReference<Process?>(null)
    private val ACTIVE_PROCESS_MODE = java.util.concurrent.atomic.AtomicReference<String?>(null)
    private val ACTIVE_HOST_NETWORK_ROUTE = java.util.concurrent.atomic.AtomicReference<String?>(null)
    private val NETWORK_PROBE_RUNNING = java.util.concurrent.atomic.AtomicBoolean(false)
    private val PROCESS_LIFECYCLE_LOCK = Any()
    private val RUNTIME_INSTALL_LOCK = Any()
    private val STOP_GENERATION = java.util.concurrent.atomic.AtomicLong(0)

    /** One managed localhost dev server for browser-preview workflows. */
    private val DEV_SERVER_PROCESS = java.util.concurrent.atomic.AtomicReference<Process?>(null)
    private val DEV_SERVER_PORT = java.util.concurrent.atomic.AtomicInteger(0)
    private val DEV_SERVER_ROOT = java.util.concurrent.atomic.AtomicReference("")

    /** Last preflight/launch error surfaced on the standalone recovery screen. */
    @Volatile
    private var LAST_START_ERROR: String = ""

    /**
     * Cross-instance maintenance guard. Plugin/profile mutation, runtime repair
     * and OTA replacement increment this counter before stopping the Host. The
     * EngineService watchdog must not race those transactions by relaunching it.
     */
    private val MAINTENANCE_DEPTH = java.util.concurrent.atomic.AtomicInteger(0)

    fun beginMaintenance() { MAINTENANCE_DEPTH.incrementAndGet() }

    fun endMaintenance() {
      while (true) {
        val current = MAINTENANCE_DEPTH.get()
        if (current <= 0) return
        if (MAINTENANCE_DEPTH.compareAndSet(current, current - 1)) return
      }
    }

    fun isMaintenanceMode(): Boolean = MAINTENANCE_DEPTH.get() > 0

  }
}
