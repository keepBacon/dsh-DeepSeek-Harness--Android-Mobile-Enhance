package com.dshmobile.shell

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.OpenableColumns
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.JsResult
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceError
import android.webkit.WebResourceResponse
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.NotificationCompat
import androidx.core.content.FileProvider
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import android.util.Base64

/** Shell activity: WebView over the local dsh engine + engine guide fallback. */
class MainActivity : ComponentActivity() {

  private var webView: WebView? = null
  private var webViewInspector: WebViewInspector? = null
  private lateinit var root: FrameLayout
  private lateinit var retryPage: Button
  private val pageRecovery = WebRecoveryPolicy()
  private var foreground = false
  private var pendingPage = false
  @Volatile private var serviceStartDeferred = false
  private lateinit var guideView: android.widget.ScrollView
  /** 目录选择桥鉴权 token（每次进程启动随机；引擎 env + JS 桥同源持有）。 */
  private val pickToken: String by lazy { ShellState.pickToken(this) }
  /** Per-Activity capability required by every privileged JavascriptInterface call. */
  private val bridgeCapability: String by lazy {
    val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
    Base64.encodeToString(bytes, Base64.NO_WRAP or Base64.URL_SAFE or Base64.NO_PADDING)
  }
  private lateinit var engineStatus: TextView
  private lateinit var progressText: TextView
  private val engineManager by lazy { EngineManager(this, pickToken) }
  private val skillManager by lazy { SkillManager(this, engineManager) }
  private val engineFlowRunning = java.util.concurrent.atomic.AtomicBoolean(false)
  // A recovery belongs to one main-frame navigation, not to the Activity forever.
  private val mainFrameNavigationGeneration = java.util.concurrent.atomic.AtomicLong(0L)
  private val pageLoadRecoveryGeneration = java.util.concurrent.atomic.AtomicLong(-1L)
  private val profileMutationRunning = java.util.concurrent.atomic.AtomicBoolean(false)
  private val recoveryControls = mutableListOf<View>()
  private var pendingPickCallback: String? = null
  private var workspaceChoicePending = false
  private var filePathCallback: ValueCallback<Array<Uri>>? = null
  private var pendingWorkspaceImportPath: String? = null
  private var legacyDirectoryPermissionPending = false
  private val legacyPermissionRequestRunning = java.util.concurrent.atomic.AtomicBoolean(false)

  private data class PendingNotification(val title: String, val text: String)
  private val pendingNotifications = java.util.concurrent.ConcurrentLinkedQueue<PendingNotification>()
  private val notificationPermissionRunning = java.util.concurrent.atomic.AtomicBoolean(false)

  private data class DownloadRequest(
    val url: String,
    val contentDisposition: String?,
    val hintedMime: String?,
    val workspaceRoot: String,
    val destinationDir: String,
    val dedupeKey: String,
  )
  private val downloadQueue = java.util.concurrent.ConcurrentLinkedQueue<DownloadRequest>()
  private val queuedDownloads = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
  private val downloadWorkerRunning = java.util.concurrent.atomic.AtomicBoolean(false)

  private val directoryPicker = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
    val callback = pendingPickCallback
    pendingPickCallback = null
    if (callback != null) {
      if (uri != null) {
        val path = resolveWritableWorkspacePath(uri)
        if (path != null) ShellState.rememberWorkspacePath(this, path)
        webView?.evaluateJavascript(
          "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callback) + ", " +
            (path?.let(::jsString) ?: "null") + ")", null,
        )
        if (path == null) showSimpleMessage(
          "无法使用该目录",
          "所选目录不能作为嵌入式 DSH 的真实文件系统工作区。请选择内部存储目录，或使用应用兼容工作区。",
        )
      } else {
        // 用户取消：回传 null，让引擎侧 pick() 以取消结算（否则页面轮询
        // 会继续拿到同一请求反复唤起选择器——设备实证的 picker 堆叠）。
        webView?.evaluateJavascript(
          "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callback) + ", null)", null,
        )
      }
    }
  }

  companion object {
    const val ACTION_UPDATE = "com.dshmobile.shell.action.UPDATE"
    const val GITHUB_REPOSITORY_URL = "https://github.com/keepBacon/dsh-DeepSeek-Harness--Android-Mobile-Enhance"

    /** 导出文件大小上限（防恶意/异常大文件 OOM）。 */
    const val MAX_DOWNLOAD_BYTES = 2L * 1024 * 1024 * 1024

    /** 会话日志导出端点路径（WebView 内双拦截识别用）。 */
    const val SESSION_EXPORT_PATH = "/api/session.export"

    /** 单个导入工作区文件的安全上限。 */
    const val MAX_WORKSPACE_IMPORT_BYTES = 2L * 1024 * 1024 * 1024
    const val MAX_WORKSPACE_IMPORT_ENTRIES = 100_000
    const val MAX_WORKSPACE_IMPORT_DEPTH = 64

  }

  // WebView file input is intentionally NOT backed by Android OpenDocument.
  // The active DSH Workspace is the sole browse root exposed to the Web UI.

  /**
   * Phone files -> files inside the current DSH working directory.
   *
   * The target is snapshotted before Android's picker opens. Selecting a phone
   * file never creates, replaces, or switches the workspace itself.
   */
  /**
   * Dedicated SAF picker for external attachment workspaces, independent of
   * the DSH Host session cwd and the Host's own directory picker callback.
   */
  private var pendingExternalChooserAccepts: Array<String>? = null
  private var pendingExternalChooserMultiple = false
  private val externalFileWorkspacePicker =
    registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
      val accepts = pendingExternalChooserAccepts
      val multiple = pendingExternalChooserMultiple
      pendingExternalChooserAccepts = null
      pendingExternalChooserMultiple = false
      if (filePathCallback == null || accepts == null) return@registerForActivityResult
      if (uri == null) {
        // The system picker was dismissed: settle the browser's upload request.
        finishWorkspaceFileChooser(null)
        return@registerForActivityResult
      }
      val selected = AndroidBridge.resolvePickedPath(uri)
      val root = try {
        java.io.File(selected).canonicalFile.takeIf { selected.startsWith("/") &&
          it.isDirectory && it.canRead() && it.canWrite() &&
          !java.nio.file.Files.isSymbolicLink(java.io.File(selected).toPath()) }
      } catch (_: Throwable) { null }
      if (root == null || !isExternalFileWorkspace(root)) {
        finishWorkspaceFileChooser(null)
        showSimpleMessage("外部工作区不可访问",
          "所选目录必须是应用可直接读写的外部存储目录。请授予文件访问权限后重试；不会自动改用私有 HOME。")
        return@registerForActivityResult
      }
      try {
        contentResolver.takePersistableUriPermission(uri,
          Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
      } catch (_: Throwable) {
        // Raw filesystem access was independently verified above.
      }
      ShellState.rememberExternalFileChooserDirectory(this, root.absolutePath)
      openWorkspaceFileSelection(root, accepts, multiple)
    }

  private val workspaceFilePicker =
    registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
      val workspace = pendingWorkspaceImportPath
      pendingWorkspaceImportPath = null
      if (uris.isEmpty()) return@registerForActivityResult
      if (workspace.isNullOrBlank()) {
        showSimpleMessage("导入已取消", "打开手机文件选择器前没有有效的当前 DSH 工作目录。请先打开工作区后重试。")
        return@registerForActivityResult
      }

      // ACTION_OPEN_DOCUMENT returns content:// handles. Persist read authority
      // before the copy thread starts so large/multi-file imports are not tied
      // to the Activity result callback lifetime.
      val readable = uris.distinctBy { it.toString() }.filter { uri ->
        persistImportReadPermission(uri)
      }
      if (readable.isEmpty()) {
        showSimpleMessage("无法读取所选文件", "系统没有授予可用的文件读取权限，请重新选择文件。")
        return@registerForActivityResult
      }
      importFilesIntoWorkspace(workspace, readable)
    }

  /** Import a local DSH Skill bundle (.zip) or flat Skill Markdown file. */
  private val skillPackagePicker =
    registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      if (uri == null) return@registerForActivityResult
      Thread {
        val result = skillManager.importUri(uri)
        runOnUiThread {
          notifySkillsChanged(result)
          val parsed = try { org.json.JSONObject(result) } catch (_: Throwable) { null }
          if (parsed?.optBoolean("ok", false) != true) {
            showSimpleMessage("Skill 导入失败", parsed?.optString("error") ?: "未知错误")
          }
        }
      }.start()
    }

  /** Import any OpenSSH private-key type into the app-private HOME used by embedded Git. */
  private val sshKeyPicker =
    registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      if (uri == null) return@registerForActivityResult
      Thread {
        try {
          val sshDir = java.io.File(filesDir, "home/.ssh")
          if (java.nio.file.Files.isSymbolicLink(sshDir.toPath())) {
            throw java.io.IOException("HOME/.ssh 不能是符号链接")
          }
          if (!sshDir.exists() && !sshDir.mkdirs()) throw java.io.IOException("无法创建 HOME/.ssh")
          val homeCanonical = java.io.File(filesDir, "home").canonicalFile
          val sshCanonical = sshDir.canonicalFile
          if (!sshCanonical.path.startsWith(homeCanonical.path + java.io.File.separator)) {
            throw java.io.IOException("SSH 目录越界")
          }
          val target = java.io.File(sshDir, "id_dsh")
          val temp = java.io.File(sshDir, ".id_dsh-import-${java.util.UUID.randomUUID()}.tmp")
          try {
            contentResolver.openInputStream(uri)?.use { input ->
              temp.outputStream().use { output -> copyWithLimit(input, output, 8L * 1024 * 1024, "SSH 私钥文件异常过大") }
            } ?: throw java.io.IOException("无法读取 SSH 私钥")
            try { android.system.Os.chmod(sshDir.absolutePath, 448) } catch (_: Throwable) {} // 0700
            try { android.system.Os.chmod(temp.absolutePath, 384) } catch (_: Throwable) {} // 0600
            try {
              java.nio.file.Files.move(
                temp.toPath(), target.toPath(),
                java.nio.file.StandardCopyOption.ATOMIC_MOVE,
                java.nio.file.StandardCopyOption.REPLACE_EXISTING,
              )
            } catch (_: java.nio.file.AtomicMoveNotSupportedException) {
              java.nio.file.Files.move(temp.toPath(), target.toPath(), java.nio.file.StandardCopyOption.REPLACE_EXISTING)
            }
            try { android.system.Os.chmod(target.absolutePath, 384) } catch (_: Throwable) {} // 0600
          } finally {
            temp.delete()
          }
          runOnUiThread { showSshPassphraseDialog(afterImport = true) }
        } catch (t: Throwable) {
          runOnUiThread { showSimpleMessage("SSH 密钥导入失败", t.message ?: t.javaClass.simpleName) }
        }
      }.start()
    }

  /** SAF destination chosen by the user; no in-app ZIP copy is created. */
  private val rescueExportPicker =
    registerForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
      if (uri == null) return@registerForActivityResult
      Thread {
        val result = runCatching { SessionDataRescue.export(applicationContext, uri).describe() }
          .getOrElse { "导出未成功：${it.message ?: it.javaClass.simpleName}。目标文件可能不完整，请保留原始应用数据。" }
        runOnUiThread {
          if (!isFinishing && !isDestroyed) showSimpleMessage("DSH 离线备份", result)
        }
      }.start()
    }

  private val notificationPermission =
    registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
      notificationPermissionRunning.set(false)
      if (granted) {
        while (true) {
          val pending = pendingNotifications.poll() ?: break
          postNotification(pending.title, pending.text)
        }
      } else {
        pendingNotifications.clear()
      }
    }

  /** Android 8–10 legacy permission support for external workspaces. */
  private val legacyStoragePermission =
    registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
      legacyPermissionRequestRunning.set(false)
      val writeGranted = grants[Manifest.permission.WRITE_EXTERNAL_STORAGE] == true ||
        checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
      if (legacyDirectoryPermissionPending) {
        legacyDirectoryPermissionPending = false
        if (writeGranted && pendingPickCallback != null) {
          directoryPicker.launch(null)
        } else if (pendingPickCallback != null) {
          val callback = pendingPickCallback
          pendingPickCallback = null
          webView?.evaluateJavascript(
            "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callback!!) + ", null)", null,
          )
          showSimpleMessage("存储权限未授权", "Android 8–10 需要存储权限或兼容工作区才能使用外部目录。")
        }
      }
    }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // Recover a persisted crash-loop flag before starting the Host. The
    // Activity might be recreated while the same process is running; ShellState
    // distinguishes that from a process death.
    ShellState.recoverInterruptedPrebootTrial(this)
    // Keep a native recovery screen available even if the WebView provider fails.
    root = FrameLayout(this)
    guideView = buildGuideView()
    root.addView(guideView, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    setContentView(root)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        handleBackPressed()
      }
    })
    showStartingState("正在连接 DeepSeek Harness…")
    // Testable update trigger: adb am start -n .../.MainActivity -a com.dshmobile.shell.action.UPDATE
    if (intent?.action == ACTION_UPDATE) {
      runUpdate()
    } else {
      startEngineFlow()
      handleIncomingShare(intent)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (intent.action == ACTION_UPDATE) runUpdate() else handleIncomingShare(intent)
  }

  override fun onResume() {
    super.onResume()
    AndroidLab.refresh(this, engineManager.homeDir)
    foreground = true
    if (serviceStartDeferred && !EngineService.userStopped) startEngineService()
    // Do not treat an error screen or maintenance operation as a new Start.
    if (pendingPage) showWeb()
  }

  override fun onPause() {
    foreground = false
    super.onPause()
  }

  override fun onDestroy() {
    mainFrameNavigationGeneration.incrementAndGet()
    pendingPage = false
    webView?.let { releaseMainWebView(it) }
    super.onDestroy()
  }

  private fun releaseMainWebView(webView: WebView) {
    this.webView = null
    webViewInspector?.stop()
    webViewInspector = null
    // A renderer can disappear while the system file chooser is open.
    runCatching { finishWorkspaceFileChooser(null) }
    pendingExternalChooserAccepts = null
    pendingExternalChooserMultiple = false
    pendingPickCallback = null
    workspaceChoicePending = false
    legacyDirectoryPermissionPending = false
    // Android forbids using a dead WebView. Remove it before destroy().
    (webView.parent as? ViewGroup)?.removeView(webView)
    runCatching { webView.destroy() }
  }

  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    webView?.let { pushSystemDark(it) }
  }

  private fun handleBackPressed() {
    val webView = webView
    if (webView == null || webView.visibility != View.VISIBLE) {
      fallbackBackNavigation()
      return
    }
    // Desktop DSH closes dialogs/drawers with Escape. Android Back should do
    // the same before navigating away from the single-page application.
    val script = """
      (() => {
        if (document.documentElement.hasAttribute('data-dsh-mobile-sidebar-open')) {
          document.documentElement.removeAttribute('data-dsh-mobile-sidebar-open');
          return true;
        }
        const visible = (el) => {
          if (!el) return false;
          const style = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && r.width > 0 && r.height > 0;
        };
        const overlays = Array.from(document.querySelectorAll(
          '[role="dialog"], [aria-modal="true"], [data-radix-popper-content-wrapper]'
        )).filter(visible);
        if (!overlays.length) return false;
        const init = { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true };
        document.dispatchEvent(new KeyboardEvent('keydown', init));
        window.dispatchEvent(new KeyboardEvent('keydown', init));
        document.dispatchEvent(new KeyboardEvent('keyup', init));
        return true;
      })();
    """.trimIndent()
    try {
      webView.evaluateJavascript(script) { value ->
        if (this.webView === webView && value != "true") fallbackBackNavigation()
      }
    } catch (_: Throwable) {
      fallbackBackNavigation()
    }
  }

  private fun fallbackBackNavigation() {
    val webView = webView
    if (webView != null && webView.canGoBack()) webView.goBack() else finishAfterTransition()
  }

  private fun configureWebView(webView: WebView, webViewInspector: WebViewInspector) {
    // WebView 远程调试（debug 构建）：真机/模拟器 CDP 自动化验证 UI 行为。
    // AGP 8 默认不生成 BuildConfig，用 debuggable 标志判断。
    val debuggable = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
    if (debuggable) android.webkit.WebView.setWebContentsDebuggingEnabled(true)
    webView.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      javaScriptCanOpenWindowsAutomatically = true
      setSupportMultipleWindows(true)
      allowFileAccess = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      // Mode-specific viewport settings are applied below. Mobile mode uses
      // the real device viewport; Native mode keeps upstream DSH desktop layout.
      useWideViewPort = false
      loadWithOverviewMode = false
      setSupportZoom(true)
      builtInZoomControls = true
      displayZoomControls = false
      textZoom = 100
      // Keep Chromium/WebView identity aligned with the provider actually
      // installed on this device. Hard-coding a future Chrome version makes
      // feature detection and server-side compatibility less realistic.
      userAgentString = browserUserAgent(native = false)
      if (Build.VERSION.SDK_INT >= 26) {
        safeBrowsingEnabled = true
      }
      // prefers-color-scheme 跟随系统深色（某些厂商 WebView 默认不跟随；
      // FORCE_DARK_AUTO 让 media query 反映系统深浅，dsh 的"跟随系统"主题依赖它）。
      if (Build.VERSION.SDK_INT >= 29) {
        @Suppress("DEPRECATION")
        forceDark = WebSettings.FORCE_DARK_AUTO
      }
    }
    applyInterfaceModeSettings()
    CookieManager.getInstance().apply {
      setAcceptCookie(true)
      if (Build.VERSION.SDK_INT >= 21) setAcceptThirdPartyCookies(webView, true)
    }
    webView.webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
        super.onPageStarted(view, url, favicon)
        if (view !== this@MainActivity.webView) return
        // Invalidate outstanding probes and login URL lookups for the old page.
        mainFrameNavigationGeneration.incrementAndGet()
        pageRecovery.navigationStarted()
      }

      override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
        if (view !== this@MainActivity.webView) return true
        val wasShowing = guideView.visibility != View.VISIBLE
        mainFrameNavigationGeneration.incrementAndGet()
        releaseMainWebView(view)
        if (!wasShowing || isFinishing || isDestroyed) return true
        if (EngineService.userStopped) {
          showPageFailure("已按要求停止引擎。需要继续使用时，请手动重新连接。")
          return true
        }
        if (!pageRecovery.allowRendererRetry(android.os.SystemClock.elapsedRealtime())) {
          showPageFailure("页面进程反复退出。请检查系统 WebView 版本和可用内存，再手动重试。")
          return true
        }
        // Rebuild only the lost page. The foreground service still owns Node.
        showStartingState("正在恢复 DSH 页面…")
        pendingPage = true
        val generation = mainFrameNavigationGeneration.get()
        guideView.post {
          if (pendingPage && foreground && mainFrameNavigationGeneration.get() == generation) showWeb()
        }
        return true
      }

      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val url = request.url.toString()
        // 会话日志导出（issue apk#6 + 403 修复）：浏览器导航带 Origin:null /
        // sec-fetch-site 标记，会被 dsh 的 /api browser-trust fence 拒绝
        // （403 forbidden，防 DNS rebinding/跨站）。改为 app 内下载：
        // HttpURLConnection 无浏览器标记 → fence 放行（MuMu 实测验证）。
        if (isSessionExport(url, request.method)) {
          downloadToWorkspace(url, null, "application/zip")
          return true
        }
        // 只允许引擎同源页面留在 WebView（特权桥 + 下载能力仅对引擎可信）；
        // 外部链接交给系统浏览器，防止不可信页面获得桥能力（社工/通知轰炸/任意下载）。
        if (isEngineSource(url)) {
          // Let WebView follow DSH's 303 token->cookie redirect itself. Calling
          // loadUrl() from this callback can interrupt Set-Cookie processing.
          return false
        }
        openInExternalBrowser(request.url)
        return true
      }

      // API 26+ reports errors for subresources too. A failed avatar, tool
      // image or chunk must not restart the Host or discard the current session.
      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (view !== this@MainActivity.webView || guideView.visibility == View.VISIBLE) return
        if (!request.isForMainFrame || !isEngineSource(request.url.toString())) return
        pageRecovery.navigationFailed()
        val generation = mainFrameNavigationGeneration.get()
        // Distinct navigations may fail while an earlier Host probe is pending.
        // Only deduplicate errors from the SAME navigation.
        if (pageLoadRecoveryGeneration.getAndSet(generation) == generation) return
        // A transient network failure is not proof that the Host needs restarting.
        // Never reload a live Host and discard pending React form/composer state.
        Thread({
          try {
            val alive = EngineProbe.check(700).optBoolean("running", false) ||
              engineManager.isEngineProcessAlive()
            runOnUiThread {
              try {
                // A later navigation supersedes this error. In particular, an
                // old failed load must not replace a newly loaded DSH page.
                if (isFinishing || isDestroyed || view !== this@MainActivity.webView ||
                    mainFrameNavigationGeneration.get() != generation) return@runOnUiThread
                if (alive) {
                  showSimpleMessage("DSH 页面加载失败",
                    "本机 Host 仍在运行。重新连接页面可能丢失未保存的输入。", retryGeneration = generation)
                } else if (EngineService.userStopped) {
                  showPageFailure("已按要求停止引擎。需要继续使用时，请手动重新连接。")
                } else if (EngineManager.isMaintenanceMode() ||
                    !pageRecovery.allowHostReconnect(android.os.SystemClock.elapsedRealtime())) {
                  showPageFailure("引擎正在维护或多次断开，请稍后重新连接。")
                } else {
                  showStartingState("正在重新连接 DSH…", "检测到 Host 已退出，正在恢复。")
                  startEngineFlow()
                }
              } finally {
                // An older probe must never clear a newer navigation's guard.
                pageLoadRecoveryGeneration.compareAndSet(generation, -1L)
              }
            }
          } catch (t: Throwable) {
            Log.w("DSH-WebView", "Main-frame Host recovery probe failed", t)
            pageLoadRecoveryGeneration.compareAndSet(generation, -1L)
          }
        }, "dsh-mainframe-error-check").start()
      }

      override fun onReceivedHttpError(
        view: WebView, request: WebResourceRequest, errorResponse: WebResourceResponse,
      ) {
        super.onReceivedHttpError(view, request, errorResponse)
        if (view !== this@MainActivity.webView || guideView.visibility == View.VISIBLE) return
        if (!request.isForMainFrame || !isEngineSource(request.url.toString())) return
        pageRecovery.navigationFailed()
        when (errorResponse.statusCode) {
          401, 403 -> recoverWebAuthentication(view)
          in 500..599 -> {
            // HTTP 5xx is a live server response, not an exited engine.
            // Do not unconditionally reload the WebView and lose drafts.
            val generation = mainFrameNavigationGeneration.get()
            showSimpleMessage("DSH 页面暂时不可用",
              "Host 返回 HTTP ${errorResponse.statusCode}。重新连接页面可能丢失未保存的输入。", retryGeneration = generation)
          }
        }
      }

      override fun onPageFinished(view: WebView, url: String) {
        super.onPageFinished(view, url)
        // Never inject the privileged shell shim/capability into a non-DSH
        // document, even if a future WebView redirect bypasses URL routing.
        if (view !== this@MainActivity.webView || guideView.visibility == View.VISIBLE ||
            !isEngineSource(url) || !pageRecovery.finishNavigation()) return
        CookieManager.getInstance().flush()
        pushSystemDark(view)
        installMobileUiBridge(view)
        installSessionUiRecoveryWatch(view)
      }
    }
    // WebView 下载：会话日志导出（/api/session.export）与其余引擎源下载
    // 统一保存到当前 DSH 工作目录——浏览器导航带 Origin:null 会被 dsh
    // 的 /api browser-trust fence 拒绝（403），app 内 HttpURLConnection
    // 无浏览器标记 → fence 放行（403 修复路径，见 downloadToWorkspace）。
    webView.setDownloadListener { url, _userAgent, contentDisposition, mimeType, _contentLength ->
      downloadToWorkspace(url, contentDisposition, mimeType)
    }
    webView.webChromeClient = object : WebChromeClient() {
      override fun onShowFileChooser(
        webView: WebView, filePathCallback: ValueCallback<Array<Uri>>, fileChooserParams: FileChooserParams,
      ): Boolean {
        // The upload chooser offers separately persisted external and private
        // file workspaces; the Host session cwd must not be silently substituted.
        // The Android picker only has one pending ActivityResult slot.
        // Do not cancel and replace its callback: a result from the first
        // chooser could otherwise be delivered to the second request.
        if (this@MainActivity.filePathCallback != null) {
          filePathCallback.onReceiveValue(null)
          return true
        }
        this@MainActivity.filePathCallback = filePathCallback
        val accepts = fileChooserParams.acceptTypes.filter { it.isNotBlank() }.toTypedArray()
        showWorkspaceFileChooser(
          if (accepts.isEmpty()) arrayOf("*/*") else accepts,
          fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE,
        )
        return true
      }

      override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean {
        android.app.AlertDialog.Builder(this@MainActivity)
          .setMessage(message)
          .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm() }
          .setOnCancelListener { result.cancel() }
          .show()
        return true
      }

      override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
        android.app.AlertDialog.Builder(this@MainActivity)
          .setMessage(message)
          .setNegativeButton(android.R.string.cancel) { _, _ -> result.cancel() }
          .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm() }
          .setOnCancelListener { result.cancel() }
          .show()
        return true
      }

      override fun onJsPrompt(
        view: WebView, url: String, message: String, defaultValue: String?, result: android.webkit.JsPromptResult,
      ): Boolean {
        val input = android.widget.EditText(this@MainActivity).apply {
          setText(defaultValue.orEmpty())
          setSelection(text.length)
          setSingleLine(true)
        }
        android.app.AlertDialog.Builder(this@MainActivity)
          .setMessage(message)
          .setView(input)
          .setNegativeButton(android.R.string.cancel) { _, _ -> result.cancel() }
          .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm(input.text?.toString().orEmpty()) }
          .setOnCancelListener { result.cancel() }
          .show()
        return true
      }

      override fun onCreateWindow(
        view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: android.os.Message,
      ): Boolean {
        // target=_blank must be a separate browsing context. Never navigate
        // the main WebView, which may hold unsaved models, plugin edits or
        // composer text. A same-origin popup retains the shared WebView cookie
        // store; a system browser would not have the DSH login cookie.
        val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
        val popup = WebView(this@MainActivity)
        popup.settings.apply {
          javaScriptEnabled = true
          domStorageEnabled = true
          allowFileAccess = false
          mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        // Deliberately no addJavascriptInterface: popup windows never receive
        // privileged Android bridge methods or its capability token.
        val dialog = android.app.AlertDialog.Builder(this@MainActivity)
          .setTitle("DSH")
          .setView(popup)
          .setNegativeButton("关闭", null)
          .create()
        var externalRouted = false
        popup.webViewClient = object : WebViewClient() {
          override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
            if (view === popup) dialog.dismiss()
            return true
          }
          private fun rejectOrOpenExternal(url: String): Boolean {
            if (url == "about:blank" || isEngineSource(url)) return false
            if (externalRouted) return true
            externalRouted = true
            val target = Uri.parse(url)
            if (target.scheme.equals("http", true) || target.scheme.equals("https", true)) {
              openInExternalBrowser(target)
            } else {
              Log.w("dsh-web", "Blocked popup navigation with non-HTTP(S) scheme")
            }
            dialog.dismiss()
            return true
          }
          override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest): Boolean =
            rejectOrOpenExternal(request.url.toString())
          override fun onPageStarted(v: WebView, url: String, favicon: android.graphics.Bitmap?) {
            super.onPageStarted(v, url, favicon)
            rejectOrOpenExternal(url)
          }
        }
        dialog.setOnDismissListener {
          (popup.parent as? ViewGroup)?.removeView(popup)
          runCatching { popup.destroy() }
        }
        transport.webView = popup
        resultMsg.sendToTarget()
        dialog.show()
        dialog.window?.setLayout(
          android.view.ViewGroup.LayoutParams.MATCH_PARENT,
          (resources.displayMetrics.heightPixels * 0.85f).toInt(),
        )
        return true
      }

      override fun onConsoleMessage(consoleMessage: android.webkit.ConsoleMessage): Boolean {
        // The upstream Web console and third-party plugins can print API
        // credentials, signed URLs and authorization headers. Count severity
        // only; never copy raw messages or source URLs into Android Logcat.
        webViewInspector.recordConsole(consoleMessage)
        if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
          Log.d("dsh-web", "Console level=${consoleMessage.messageLevel()} (content redacted)")
        }
        return true
      }
    }
    webView.addJavascriptInterface(
      AndroidBridge(
        expectedCapability = bridgeCapability,
        onPickRequest = { callbackId -> runOnUiThread { pickDirectoryWithPermissionCheck(callbackId) } },
        onKeepScreen = { enable -> runOnUiThread { keepScreenOn(enable) } },
        onNotify = { title, text -> runOnUiThread { showTestNotification(title, text) } },
        onHasAllFilesAccess = {
          if (Build.VERSION.SDK_INT >= 30) Environment.isExternalStorageManager() else hasLegacyStoragePermission()
        },
        onAllFilesAccessRequest = { runOnUiThread { requestWorkspaceStorageAccess() } },
        onOpenConfigEditor = { runOnUiThread { showConfigEditor() } },
        onOpenAppSettings = { runOnUiThread { showAppSettings() } },
        onImportWorkspaceFiles = { runOnUiThread { showWorkspaceImportDialog() } },
        onOpenSkillImporter = { runOnUiThread { skillPackagePicker.launch(arrayOf("application/zip", "text/markdown", "text/plain", "application/octet-stream")) } },
        onListSkills = { skillManager.listJson() },
        onDeleteSkill = { name ->
          val result = skillManager.deleteJson(name)
          runOnUiThread { notifySkillsChanged(result) }
          result
        },
        onDeleteSkillCollection = { collectionId ->
          val result = skillManager.deleteCollectionJson(collectionId)
          runOnUiThread { notifySkillsChanged(result) }
          result
        },
        onWorkspacePath = { ShellState.lastWorkspacePath(this) },
        onRememberWorkspacePath = { path -> rememberActiveWorkspacePath(path) },
        onRunMobileTool = { category, command ->
          engineManager.runMobileToolRequest(category, command, currentWritableWorkspacePath())
        },
        onOpenLocalUrl = { url -> openLocalPreviewUrl(url) },
        onHostSessionDiagnostic = { summary ->
          runOnUiThread { if (!isFinishing && !isDestroyed) showSimpleMessage("Host 会话读取诊断", summary) }
        },
        onSessionUiMismatch = { count ->
          runOnUiThread { handleSessionUiMismatch(count) }
        },
        onWorkspaceStreamDiagnostic = { report ->
          runOnUiThread {
            if (!isFinishing && !isDestroyed) showSimpleMessage("工作区数据流诊断", report)
          }
        },
        pickToken = pickToken,
      ),
      "androidBridge",
    )
  }

  /**
   * Chromium identity policy.
   *
   * Mobile mode uses the provider's real UA unchanged apart from the DSH
   * product token. Native mode keeps the real Chromium major/full version but
   * requests desktop-class responsive behavior. This is a compatibility UA,
   * not an attempt to fake unavailable browser APIs or CPU features.
   */
  private fun browserUserAgent(native: Boolean): String {
    val real = try { WebSettings.getDefaultUserAgent(this) } catch (_: Throwable) { "" }
    val providerVersion = try { WebView.getCurrentWebViewPackage()?.versionName.orEmpty() } catch (_: Throwable) { "" }
    val chromeVersion = Regex("""Chrome/([0-9.]+)""").find(real)?.groupValues?.getOrNull(1)
      ?: providerVersion.substringBefore('-').takeIf { it.matches(Regex("""[0-9]+(?:\.[0-9]+){1,3}""")) }
      ?: "0.0.0.0"

    val base = if (native) {
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/$chromeVersion Safari/537.36"
    } else if (real.isNotBlank()) {
      real
    } else {
      "Mozilla/5.0 (Linux; Android ${Build.VERSION.RELEASE}; Mobile) AppleWebKit/537.36 " +
        "(KHTML, like Gecko) Chrome/$chromeVersion Mobile Safari/537.36"
    }
    return "$base DSH-Android/0.1.2"
  }

  /** Apply persisted WebView viewport/UA policy before the next navigation. */
  private fun applyInterfaceModeSettings() {
    val webView = webView ?: return
    val native = ShellState.interfaceMode(this) == ShellState.UI_MODE_NATIVE
    webView.settings.apply {
      useWideViewPort = native
      loadWithOverviewMode = native
      userAgentString = browserUserAgent(native)
    }
  }

  /**
   * Run offline assets in an isolated WebView with no Android JavascriptInterface.
   * The main DSH WebView keeps its strict no-file-access policy unchanged.
   */
  private fun showSpatialTestLab() {
    lateinit var dialog: android.app.AlertDialog
    val lab = WebView(this).apply {
      settings.javaScriptEnabled = true
      // Local assets only. Do not allow this sandbox-less WebView to load
      // network resources, content-provider URIs or other file origins.
      settings.allowFileAccess = true
      settings.allowContentAccess = false
      settings.allowFileAccessFromFileURLs = false
      settings.allowUniversalAccessFromFileURLs = false
      settings.blockNetworkLoads = true
      settings.javaScriptCanOpenWindowsAutomatically = false
      settings.setSupportMultipleWindows(false)
      settings.domStorageEnabled = false
      settings.setSupportZoom(true)
      webViewClient = object : WebViewClient() {
        override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
          dialog.dismiss()
          return true
        }
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
          request.url.toString() != "file:///android_asset/labs/spatial-lab-v4.html"
      }
    }
    dialog = android.app.AlertDialog.Builder(this)
      .setTitle("DSH 3D 测试")
      .setView(lab)
      .setPositiveButton("关闭", null)
      .create()
    dialog.setOnDismissListener {
      (lab.parent as? ViewGroup)?.removeView(lab)
      runCatching { lab.destroy() }
    }
    dialog.show()
    lab.loadUrl("file:///android_asset/labs/spatial-lab-v4.html")
    dialog.window?.setLayout(
      ViewGroup.LayoutParams.MATCH_PARENT,
      (resources.displayMetrics.heightPixels * 0.85f).toInt(),
    )
  }

  private fun showLuauTestLab() {
    val input = android.widget.EditText(this).apply {
      setText("""
        local value = 1
        print("Luau test ready:", value)
      """.trimIndent())
      minLines = 8
      setHorizontallyScrolling(false)
      inputType = android.text.InputType.TYPE_CLASS_TEXT or
        android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE
    }
    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle("Luau 实际解释器测试")
      .setMessage("在独立的 Luau CLI 中执行；不存在解释器时明确报错。非 Roblox Studio，不能调用游戏服务。")
      .setView(input)
      .setNegativeButton("取消", null)
      .setPositiveButton("执行") { _, _ ->
        val source = input.text.toString()
        Thread {
          val result = LuauTestRunner.run(applicationContext, source)
          runOnUiThread { if (!isFinishing) showSimpleMessage("Luau 测试结果", result) }
        }.start()
      }.create()
    dialog.show()
  }

  /** App-only settings opened from the gear icon in the top navigation bar. */
  private fun showAppSettings() {
    val density = resources.displayMetrics.density
    var settingsDialog: android.app.AlertDialog? = null
    val wrap = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding((20 * density).toInt(), (8 * density).toInt(), (20 * density).toInt(), 0)
    }
    wrap.addView(TextView(this).apply {
      text = "安全模式"
      textSize = 16f
      setPadding(0, (16 * density).toInt(), 0, (6 * density).toInt())
    })
    val safeModeInitially = ShellState.safeModeEnabled(this)
    val safeModeSwitch = android.widget.Switch(this).apply {
      text = "启用安全模式"
      isChecked = safeModeInitially
      textSize = 15f
      contentDescription = "安全模式：暂停插件、Skills 和 MCP，保留安装和卸载功能"
    }
    wrap.addView(safeModeSwitch)
    wrap.addView(Button(this).apply {
      text = if (ShellState.officialOnlyDiagnosticEnabled(this@MainActivity))
        "退出官方组件对照模式" else "原数据目录：仅启动官方组件"
      setOnClickListener {
        switchOfficialOnlyDiagnostic(!ShellState.officialOnlyDiagnosticEnabled(this@MainActivity))
      }
    })
    wrap.addView(Button(this).apply {
      text = if (ShellState.normalMcpDiagnosticEnabled(this@MainActivity))
        "正常模式：恢复 Android MCP（下次启动）"
      else "正常模式：跳过 Android MCP 进行诊断"
      setOnClickListener {
        switchNormalMcpDiagnostic(!ShellState.normalMcpDiagnosticEnabled(this@MainActivity))
      }
    })
    wrap.addView(TextView(this).apply {
      text = "仅在下次正常模式启动时跳过 Android 管理的 MCP 配置；不修改任何 MCP 服务定义、插件或聊天记录。"
      textSize = 12f
    })
    wrap.addView(Button(this).apply {
      text = if (ShellState.normalPrebootCompatDiagnosticEnabled(this@MainActivity))
        "正常 Web：恢复启动前兼容处理（并重启）"
      else "正常 Web：跳过启动前兼容处理（诊断）"
      setOnClickListener {
        switchNormalPrebootCompatDiagnostic(!ShellState.normalPrebootCompatDiagnosticEnabled(this@MainActivity))
      }
    })
    wrap.addView(TextView(this).apply {
      text = "保留原 Web 的全部 Bundle、有效补丁和 MCP；只跳过 Android 的插件兼容性预处理。不会卸载插件或清空配置。"
      textSize = 12f
    })
    wrap.addView(TextView(this).apply {
      text = "启用后重启 DSH，仅启动内置基础功能，暂时不加载额外插件、Skills 或 MCP。仍可管理插件和 Skill 安装包；安装状态和原始启用配置不会被修改。关闭后重启 DSH 恢复。"
      textSize = 12f
      setPadding(0, (4 * density).toInt(), 0, (8 * density).toInt())
    })
    wrap.addView(Button(this).apply {
      text = "插件（DSH 官方页面）"
      setOnClickListener {
        // An Android AlertDialog otherwise covers the WebView after the
        // React Plugins panel has opened. Leave Settings before navigating.
        settingsDialog?.dismiss()
        openOfficialPluginsPage()
      }
    })
    wrap.addView(Button(this).apply {
      text = "导入 Skill（ZIP / SKILL.md）"
      setOnClickListener {
        skillPackagePicker.launch(arrayOf("application/zip", "text/markdown", "text/plain", "application/octet-stream"))
      }
    })
    wrap.addView(Button(this).apply {
      text = "查看与卸载已安装 Skill"
      setOnClickListener { showNativeSkillManager() }
    })

    wrap.addView(TextView(this).apply {
      text = "界面设置"
      textSize = 16f
      setPadding(0, 0, 0, (8 * density).toInt())
    })
    val group = android.widget.RadioGroup(this).apply {
      orientation = android.widget.RadioGroup.VERTICAL
    }
    val mobileId = View.generateViewId()
    val nativeId = View.generateViewId()
    group.addView(android.widget.RadioButton(this).apply {
      id = mobileId
      text = "移动端"
      textSize = 15f
      setPadding(0, (4 * density).toInt(), 0, (4 * density).toInt())
    })
    group.addView(android.widget.RadioButton(this).apply {
      id = nativeId
      text = "原生（DSH 原布局）"
      textSize = 15f
      setPadding(0, (4 * density).toInt(), 0, (4 * density).toInt())
    })
    val current = ShellState.interfaceMode(this)
    group.check(if (current == ShellState.UI_MODE_NATIVE) nativeId else mobileId)
    wrap.addView(group)

    wrap.addView(TextView(this).apply {
      text = "从手机导入到当前工作区"
      textSize = 16f
      setPadding(0, (16 * density).toInt(), 0, (6 * density).toInt())
    })
    val workspacePathLabel = TextView(this).apply {
      text = currentWritableWorkspacePath()?.let { "当前工作区\n$it" } ?: "当前没有可写工作区"
      textSize = 13f
      setTextIsSelectable(true)
      setPadding(0, 0, 0, (8 * density).toInt())
    }
    wrap.addView(workspacePathLabel)
    wrap.addView(Button(this).apply {
      text = "从手机导入文件（可多选）"
      contentDescription = "从手机选择多个文件并复制到当前 DSH 工作目录"
      setOnClickListener { showWorkspaceImportDialog() }
    })
    wrap.addView(Button(this).apply {
      text = "复制手机文件 / 文件夹"
      contentDescription = "从手机共享存储多选文件和文件夹并递归复制到当前 DSH 工作区"
      setOnClickListener { showWorkspaceBulkImportPicker() }
    })
    wrap.addView(TextView(this).apply {
      text = "手机文件只作为来源；目标始终是当前 DSH 工作目录。没有当前工作区时不会允许导入，也不会让导入流程另选目标目录。"
      textSize = 12f
      setPadding(0, (6 * density).toInt(), 0, 0)
    })

    wrap.addView(TextView(this).apply {
      text = "工具与 MCP"
      textSize = 16f
      setPadding(0, (16 * density).toInt(), 0, (6 * density).toInt())
    })
    wrap.addView(Button(this).apply {
      text = "Shell 启动链路自检（只读，不依赖模型）"
      setOnClickListener {
        val button = this
        button.isEnabled = false
        button.text = "正在检查 Android Shell 启动链路…"
        Thread {
          val report = runCatching { engineManager.nativeShellDiagnostics() }
            .getOrElse { "Shell 自检失败：" + it.javaClass.simpleName + " " + (it.message ?: "") }
          runOnUiThread {
            button.isEnabled = true
            button.text = "Shell 启动链路自检（只读，不依赖模型）"
            if (!isFinishing && !isDestroyed) {
              android.app.AlertDialog.Builder(this@MainActivity)
                .setTitle("Shell 启动链路自检")
                .setMessage(report)
                .setPositiveButton("复制结果") { _, _ ->
                  val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                  clipboard.setPrimaryClip(ClipData.newPlainText("DSH shell diagnostic", report))
                }
                .setNegativeButton("关闭", null)
                .show()
            }
          }
        }.start()
      }
    })
    wrap.addView(Button(this).apply {
      text = "采集 DSH 前台性能"
      setOnClickListener {
        val workspace = currentWorkspaceRoot()
        if (workspace == null) {
          showSimpleMessage("前台采样", "请先打开可写工作区。")
        } else {
          settingsDialog?.dismiss()
          SelfProfile.showForeground(this@MainActivity, workspace)
        }
      }
    })
    AndroidLab.controls(this, engineManager.homeDir, wrap) {
      val workspace = currentWorkspaceRoot()
      if (workspace == null) {
        showSimpleMessage("APK 分析工作台", "请先在 DSH 中打开一个工作区，将安装包、测量文件或日志放入该工作区。")
      } else {
        settingsDialog?.dismiss()
        ApkWorkbench.show(this, workspace, { name, arguments ->
          AndroidLab.run(this, engineManager, workspace, name, arguments)
        }, ::draftAnalysis)
      }
    }
    wrap.addView(TextView(this).apply {
      text = engineManager.mcpRuntimeSummary()
      textSize = 12f
      setPadding(0, 0, 0, (8 * density).toInt())
    })
    wrap.addView(Button(this).apply {
      text = "管理 MCP / 协议 / 逆向工具"
      setOnClickListener { showMcpManager() }
    })
    wrap.addView(TextView(this).apply {
      text = "内置 mobile_tools 现在采用无 Root / 无 Shizuku 优先路径：可直接分析自身/同 UID 进程、FD/socket、运行时快照与子进程 strace；用户开启 Android 无线调试并主动配对后，可通过内置 ADB client 获取 package/process/logcat/JDWP/APK 信息。Frida/GDB/其它进程内存接口作为权限允许时的增强能力，不再作为默认路径。IDA / Ghidra / Binary Ninja 继续通过远程 MCP 连接。"
      textSize = 12f
      setPadding(0, (6 * density).toInt(), 0, 0)
    })

    wrap.addView(Button(this).apply {
      text = "救援导出会话 / 附件 ZIP（不修改源数据）"
      setOnClickListener { showSessionRescueDialog() }
    })
    wrap.addView(Button(this).apply {
      text = "检查会话与归档数据（只读）"
      setOnClickListener {
        Thread {
          val report = runCatching { engineManager.sessionDataDiagnostics() }
            .getOrElse { "数据检查失败：" + (it.message ?: it.javaClass.simpleName) }
          runOnUiThread {
            if (!isFinishing && !isDestroyed) showSimpleMessage("会话数据检查", report)
          }
        }.start()
      }
    })

    wrap.addView(Button(this).apply {
      text = "重新同步会话侧边栏（不重启引擎）"
      setOnClickListener {
        val webView = webView
        if (webView == null || !isEngineSource(webView.url ?: "")) {
          showSimpleMessage("会话侧边栏", "DSH 页面尚未打开，无法同步。")
        } else {
          android.app.AlertDialog.Builder(this@MainActivity)
            .setTitle("重新同步会话侧边栏")
            .setMessage("这会重新加载 WebView，可能中断当前正在运行的模型请求、工具流或 subagent 输出。请先等待任务结束。不会删除会话或工作区数据。")
            .setNegativeButton("取消", null)
            .setPositiveButton("重新加载") { _, _ ->
              if (this@MainActivity.webView === webView) webView.reload()
            }
            .show()
        }
      }
    })
    wrap.addView(Button(this).apply {
      text = "检查 DSH Host / Gateway 连接（只读）"
      setOnClickListener {
        Thread {
          val processAlive = engineManager.isEngineProcessAlive()
          val probe = EngineProbe.check(1200)
          val diagnosis = buildString {
            append("DSH 本地进程：").append(if (processAlive) "运行中" else "未运行或无法确认")
            append("\nHTTP 身份探测：").append(if (probe.optBoolean("running")) "正常" else "失败")
            append("\nHTTP 状态码：").append(probe.optInt("httpCode", -1))
            append("\n耗时：").append(probe.optLong("latencyMs", -1)).append(" ms")
            append("\n错误：").append(probe.optString("error", "无"))
            append("\n\n如果进程仍在、HTTP 失败，可能是 Gateway 无响应，切勿在生成中强制重启。")
            append("\n此检查不会清理会话、重启服务或更改认证。")
          }
          runOnUiThread { if (!isFinishing && !isDestroyed) showSimpleMessage("Host / Gateway 诊断", diagnosis) }
        }.start()
      }
    })
    wrap.addView(Button(this).apply {
      text = "检查工作区数据流 / baseline（只读）"
      setOnClickListener { probeWorkspaceStreamReadOnly() }
    })
    wrap.addView(Button(this).apply {
      text = "检查 DSH Host 实际识别的会话（只读）"
      setOnClickListener { probeHostSessionsReadOnly() }
    })
    wrap.addView(TextView(this).apply {
      text = "数据库与诊断"
      textSize = 16f
      setPadding(0, (16 * density).toInt(), 0, (8 * density).toInt())
    })
    wrap.addView(Button(this).apply {
      text = "数据库检查 / 更新元数据索引"
      setOnClickListener {
        Thread {
          val report = runCatching {
            val db = com.dshmobile.shell.database.MobileDatabase.get(applicationContext)
            val integrity = db.quickCheck()
            val result = com.dshmobile.shell.database.MobileIndexService(engineManager, db).refresh()
            val counts = db.counts()
            "完整性：$integrity\n会话索引：${result.indexedSessions}\n扩展索引：${result.indexedExtensions}\n内置工具声明：${result.bundledTools}\n会话扫描完整：${result.sessionScanComplete}\n工具调用记录：${counts["observations"] ?: 0}"
          }.getOrElse { "数据库检查失败：${it.message ?: it.javaClass.simpleName}" }
          runOnUiThread { if (!isFinishing && !isDestroyed) showSimpleMessage("数据库检查", report) }
        }.start()
      }
    })
    wrap.addView(Button(this).apply {
      text = "创建一致性数据库备份"
      setOnClickListener {
        Thread {
          val report = runCatching {
            val db = com.dshmobile.shell.database.MobileDatabase.get(applicationContext)
            val saved = com.dshmobile.shell.database.DatabaseBackup.create(applicationContext, db)
            "元数据备份已创建：${saved.absolutePath}"
          }.getOrElse { "数据库备份失败：${it.message ?: it.javaClass.simpleName}" }
          runOnUiThread { if (!isFinishing && !isDestroyed) showSimpleMessage("数据库备份", report) }
        }.start()
      }
    })
    wrap.addView(TextView(this).apply {
      text = "只保存工具状态和可重建索引元数据；不接管或修改 DSH 的会话、插件及 Skill 文件。备份仅包含应用私有元数据。"
      textSize = 12f
      setPadding(0, (6 * density).toInt(), 0, 0)
    })

    wrap.addView(TextView(this).apply {
      text = "模型测试实验室"
      textSize = 16f
      setPadding(0, (16 * density).toInt(), 0, (8 * density).toInt())
    })
    wrap.addView(Button(this).apply {
      text = "3D 空间模拟实验室（离线）"
      setOnClickListener { showSpatialTestLab() }
    })
    wrap.addView(Button(this).apply {
      text = "Luau 代码测试（真实 CLI）"
      setOnClickListener { showLuauTestLab() }
    })

    wrap.addView(TextView(this).apply {
      text = "关于"
      textSize = 16f
      setPadding(0, (16 * density).toInt(), 0, (8 * density).toInt())
    })
    wrap.addView(TextView(this).apply {
      text = "版本  V0.1.2 · 安全模式 / 3D 修复版"
      textSize = 14f
      setPadding(0, (4 * density).toInt(), 0, (8 * density).toInt())
    })
    wrap.addView(TextView(this).apply {
      text = "GitHub 仓库\n$GITHUB_REPOSITORY_URL"
      textSize = 15f
      isClickable = true
      isFocusable = true
      contentDescription = "打开 GitHub 仓库"
      setPadding((12 * density).toInt(), (12 * density).toInt(), (12 * density).toInt(), (12 * density).toInt())
      android.util.TypedValue().also { value ->
        if (theme.resolveAttribute(android.R.attr.selectableItemBackground, value, true) && value.resourceId != 0) {
          setBackgroundResource(value.resourceId)
        }
      }
      setOnClickListener { openExternalUrl(GITHUB_REPOSITORY_URL) }
    })

    val scroll = android.widget.ScrollView(this).apply {
      isFillViewport = true
      addView(wrap)
    }

    settingsDialog = android.app.AlertDialog.Builder(this)
      .setTitle("应用设置")
      .setIcon(android.R.drawable.ic_menu_preferences)
      .setView(scroll)
      .setNegativeButton("取消", null)
      .setPositiveButton("应用") { _, _ ->
        val selected = if (group.checkedRadioButtonId == nativeId) ShellState.UI_MODE_NATIVE else ShellState.UI_MODE_MOBILE
        if (selected != current) {
          ShellState.setInterfaceMode(this, selected)
          applyInterfaceModeSettings()
        }
        if (safeModeSwitch.isChecked != safeModeInitially) {
          val enabled = safeModeSwitch.isChecked
          runProfileMutation(
            if (enabled) "正在进入安全模式…" else "正在关闭安全模式并重启 DSH…",
            rollbackOnBootFailure = { ShellState.setSafeModeEnabled(this@MainActivity, safeModeInitially) },
          ) {
            if (!ShellState.setSafeModeEnabled(this@MainActivity, enabled)) {
              PluginCommandResult(false, -3, "无法保存安全模式设置")
            } else {
              PluginCommandResult(true, 0, if (enabled)
                "安全模式已启用。用户安装的插件、Skills 和 MCP 配置均已保留。"
                else "安全模式已关闭，DSH 已恢复正常配置。")
            }
          }
        } else if (selected != current) {
          // A new navigation clears the old injected mobile/native layout.
          showStartingState("正在应用界面设置…")
          startEngineFlow()
        }
      }
      .show()
  }

  /**
   * Open only loopback HTTP preview URLs in the user's real browser.
   *
   * The privileged WebView bridge must never become a generic URL launcher.
   * Local preview is intentionally limited to ports usable by the managed
   * developer server and common workspace dev servers.
   */
  private fun openLocalPreviewUrl(url: String): Boolean {
    val uri = try { Uri.parse(url) } catch (_: Throwable) { return false }
    if (!uri.scheme.equals("http", ignoreCase = true)) return false
    val host = uri.host?.lowercase() ?: return false
    if (host != "127.0.0.1" && host != "localhost" && host != "::1") return false
    val port = uri.port
    if (port !in 1024..65535) return false
    runOnUiThread { openExternalUrl(uri.toString()) }
    return true
  }

  /** Open a trusted external URL outside the privileged DSH WebView. */
  private fun openExternalUrl(url: String) {
    try {
      startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
    } catch (t: Throwable) {
      showSimpleMessage("无法打开链接", url)
    }
  }

  /** Retry a rejected document once. A 401 error page can also fire onPageFinished. */
  private fun recoverWebAuthentication(view: WebView) {
    if (!pageRecovery.allowAuthRetry()) {
      showPageFailure("本机 Host 未接受页面登录。已暂停自动登录，请手动重试。")
      return
    }
    loadHostPage(view, renewing = true)
  }

  private fun loadHostPage(view: WebView, renewing: Boolean) {
    val generation = mainFrameNavigationGeneration.incrementAndGet()
    Thread(lookup@{
      // A busy session may have a large engine.log. Never scan it on the UI thread.
      val startup = runCatching {
        val first = engineManager.webStartupUrl()
        if (renewing && first == EngineProbe.ENGINE_URL) {
          // The HTTP socket can become available just before Node prints its URL.
          Thread.sleep(250)
          if (generation != mainFrameNavigationGeneration.get()) return@lookup
          engineManager.webStartupUrl()
        } else first
      }.getOrDefault(EngineProbe.ENGINE_URL)
      runOnUiThread {
        if (isFinishing || isDestroyed || view !== webView ||
            generation != mainFrameNavigationGeneration.get()) return@runOnUiThread
        val hasToken = startup.contains("?token=") && isEngineSource(startup)
        if (renewing && !hasToken) {
          showPageFailure("暂时无法取得本机 Host 的登录地址，请稍后重试。")
          return@runOnUiThread
        }
        try {
          view.stopLoading()
          view.loadUrl(if (hasToken) startup else EngineProbe.ENGINE_URL)
        } catch (e: RuntimeException) {
          showPageFailure("无法加载本机页面，请重试。" + e.javaClass.simpleName)
        }
      }
    }, "dsh-web-startup-url").start()
  }

  /**
   * Desktop-parity DOM shim. The product UI is still entirely upstream DSH;
   * this only replaces shell actions that Electron normally owns and forces a
   * desktop-class viewport so layout/interaction match the PC Web app.
   */
  private fun installMobileUiBridge(view: WebView) {
    val uiMode = ShellState.interfaceMode(this)
    val capability = bridgeCapability
    val script = """
      (() => {
        if (window.__dshAndroidMobileMounted) return;
        window.__dshAndroidMobileMounted = true;

        const ROOT = document.documentElement;
        const UI_MODE = ${jsString(uiMode)};
        const BRIDGE_CAP = ${jsString(capability)};
        const COMPOSER_IMPORT_CLASS = 'dsh-android-composer-import';
        const STYLE_ID = 'dsh-android-mobile-style';
        const BAR_ID = 'dsh-android-mobile-bar';
        const SCRIM_ID = 'dsh-android-mobile-scrim';
        const TOOLS_PANEL_ID = 'dsh-android-tools-panel';
        const TOOLS_SCRIM_ID = 'dsh-android-tools-scrim';
        const SKILL_NAV_ID = 'dsh-android-skill-settings-nav';
        const SKILL_PANEL_ID = 'dsh-android-skill-settings-panel';

        ROOT.setAttribute('data-dsh-android', UI_MODE);

        const ensureViewport = () => {
          let meta = document.querySelector('meta[name="viewport"]');
          if (!meta) {
            meta = document.createElement('meta');
            meta.name = 'viewport';
            if (document.head) document.head.appendChild(meta);
          }
          if (meta) {
            meta.content = UI_MODE === 'mobile'
              ? 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover'
              : 'width=1280, initial-scale=0.32, minimum-scale=0.2, maximum-scale=3, user-scalable=yes, viewport-fit=cover';
          }
        };

        const installStyles = () => {
          if (document.getElementById(STYLE_ID)) return;
          const style = document.createElement('style');
          style.id = STYLE_ID;
          style.textContent = `
            :root[data-dsh-android] {
              --dsh-mobile-bar: 52px;
            }

            :root[data-dsh-android="native"] body {
              margin: 0 !important;
              padding-top: var(--dsh-mobile-bar) !important;
              box-sizing: border-box !important;
              min-height: 100dvh !important;
            }

            :root[data-dsh-android="native"] body > #root,
            :root[data-dsh-android="native"] body > [id="root"] {
              min-height: calc(100dvh - var(--dsh-mobile-bar)) !important;
              height: calc(100dvh - var(--dsh-mobile-bar)) !important;
            }

            :root[data-dsh-android="native"] #dsh-android-mobile-scrim {
              display: none !important;
            }

            :root[data-dsh-android="mobile"] {
              --dsh-mobile-bar: 52px;
              --dsh-mobile-gutter: 12px;
              --dsh-mobile-sheet-radius: 18px;
              --dsh-mobile-ease: cubic-bezier(0.32, 0.72, 0, 1);
            }

            :root[data-dsh-android="mobile"],
            :root[data-dsh-android="mobile"] body {
              width: 100%;
              min-width: 0 !important;
              max-width: 100%;
              min-height: 100%;
              overflow: hidden;
              overscroll-behavior: none;
              -webkit-text-size-adjust: 100%;
            }

            :root[data-dsh-android="mobile"] body {
              margin: 0;
              touch-action: manipulation;
            }

            :root[data-dsh-android="mobile"] * {
              box-sizing: border-box;
              scrollbar-width: thin;
            }

            :root[data-dsh-android="mobile"] input,
            :root[data-dsh-android="mobile"] textarea,
            :root[data-dsh-android="mobile"] select {
              font-size: 16px !important;
            }

            #dsh-android-mobile-bar {
              position: fixed;
              inset: 0 0 auto 0;
              z-index: 980;
              height: var(--dsh-mobile-bar);
              padding: 6px max(8px, env(safe-area-inset-right)) 6px max(8px, env(safe-area-inset-left));
              display: grid;
              grid-template-columns: 44px minmax(0, 1fr) auto;
              align-items: center;
              gap: 4px;
              background: var(--dsw-alias-bg-base, #fff);
              border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08));
              color: var(--dsw-alias-text-primary, currentColor);
            }

            #dsh-android-mobile-bar .dsh-mobile-title {
              min-width: 0;
              padding-left: 4px;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              font-size: 15px;
              font-weight: 600;
              letter-spacing: -.01em;
            }

            #dsh-android-mobile-bar .dsh-mobile-actions {
              display: flex;
              align-items: center;
              gap: 2px;
            }

            #dsh-android-mobile-bar button {
              width: 40px;
              height: 40px;
              min-width: 40px;
              min-height: 40px;
              padding: 0;
              display: grid;
              place-items: center;
              border: 0;
              border-radius: 10px;
              background: transparent;
              color: inherit;
              -webkit-tap-highlight-color: transparent;
            }

            #dsh-android-mobile-bar button:active {
              transform: scale(.97);
              background: color-mix(in srgb, currentColor 8%, transparent);
            }

            #dsh-android-mobile-bar button:focus-visible {
              outline: 2px solid var(--dsw-alias-brand-primary, #4f7cff);
              outline-offset: -2px;
            }

            #dsh-android-mobile-bar svg {
              width: 20px;
              height: 20px;
              fill: none;
              stroke: currentColor;
              stroke-width: 1.8;
              stroke-linecap: round;
              stroke-linejoin: round;
            }

            #dsh-android-mobile-scrim {
              position: fixed;
              inset: var(--dsh-mobile-bar) 0 0 0;
              z-index: 880;
              background: rgba(0, 0, 0, .28);
              opacity: 0;
              pointer-events: none;
              transition: opacity 160ms ease-out;
            }

            :root[data-dsh-mobile-sidebar-open] #dsh-android-mobile-scrim {
              opacity: 1;
              pointer-events: auto;
            }

            #dsh-android-tools-scrim {
              position: fixed;
              inset: var(--dsh-mobile-bar) 0 0 0;
              z-index: 960;
              background: rgba(0, 0, 0, .24);
              opacity: 0;
              pointer-events: none;
              transition: opacity 160ms ease-out;
            }

            #dsh-android-tools-panel {
              position: fixed;
              z-index: 970;
              top: var(--dsh-mobile-bar);
              right: 0;
              bottom: 0;
              width: min(92vw, 420px);
              max-width: 420px;
              display: flex;
              flex-direction: column;
              background: var(--dsw-alias-bg-base, #fff);
              color: var(--dsw-alias-text-primary, currentColor);
              border-left: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08));
              box-shadow: -12px 0 32px rgba(0,0,0,.10);
              transform: translate3d(102%, 0, 0);
              transition: transform 220ms cubic-bezier(0.32, 0.72, 0, 1);
              overflow: hidden;
            }

            :root[data-dsh-tools-open] #dsh-android-tools-scrim {
              opacity: 1;
              pointer-events: auto;
            }

            :root[data-dsh-tools-open] #dsh-android-tools-panel {
              transform: translate3d(0, 0, 0);
            }

            .dsh-tools-header {
              min-height: 60px;
              padding: 12px 12px 10px 16px;
              display: flex;
              align-items: center;
              justify-content: space-between;
              gap: 12px;
              border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08));
            }

            .dsh-tools-title {
              min-width: 0;
            }

            .dsh-tools-title strong {
              display: block;
              font-size: 16px;
              line-height: 1.3;
              font-weight: 650;
              letter-spacing: -.01em;
            }

            .dsh-tools-title span {
              display: block;
              margin-top: 2px;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font-size: 12px;
              line-height: 1.35;
            }

            #dsh-android-tools-panel .dsh-tools-close {
              flex: none;
              width: 36px;
              height: 36px;
              min-width: 36px;
              min-height: 36px;
              padding: 0;
              display: grid;
              place-items: center;
              border: 0;
              border-radius: 9px;
              background: transparent;
              color: inherit;
            }

            #dsh-android-tools-panel .dsh-tools-close:active {
              transform: scale(.97);
              background: color-mix(in srgb, currentColor 8%, transparent);
            }

            .dsh-tools-list {
              min-height: 0;
              flex: 1 1 auto;
              overflow: auto;
              padding: 8px;
              display: flex;
              flex-direction: column;
              gap: 2px;
              overscroll-behavior: contain;
            }

            .dsh-tools-section-label {
              padding: 10px 10px 5px;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font-size: 11px;
              line-height: 1.3;
              font-weight: 650;
              letter-spacing: .04em;
              text-transform: uppercase;
            }

            .dsh-tools-section-label:not(:first-child) {
              margin-top: 6px;
              border-top: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.07));
              padding-top: 12px;
            }

            .dsh-tool-detail {
              min-height: 0;
              flex: 1 1 auto;
              display: none;
              flex-direction: column;
              overflow: hidden;
            }

            #dsh-android-tools-panel[data-detail-open="true"] .dsh-tools-list {
              display: none;
            }

            #dsh-android-tools-panel[data-detail-open="true"] .dsh-tool-detail {
              display: flex;
            }

            .dsh-tool-detail-head {
              flex: none;
              padding: 10px 12px;
              display: flex;
              align-items: center;
              gap: 8px;
              border-bottom: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08));
            }

            #dsh-android-tools-panel .dsh-tool-back,
            #dsh-android-tools-panel .dsh-tool-refresh,
            #dsh-android-tools-panel .dsh-tool-run {
              min-height: 34px;
              padding: 0 10px;
              border: 0;
              border-radius: 8px;
              background: color-mix(in srgb, currentColor 6%, transparent);
              color: inherit;
              font: inherit;
            }

            #dsh-android-tools-panel .dsh-tool-back:active,
            #dsh-android-tools-panel .dsh-tool-refresh:active,
            #dsh-android-tools-panel .dsh-tool-run:active {
              transform: scale(.98);
            }

            .dsh-tool-detail-title {
              min-width: 0;
              flex: 1 1 auto;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              font-size: 14px;
              font-weight: 650;
            }

            .dsh-tool-terminal-row {
              flex: none;
              padding: 10px 12px 0;
              display: none;
              gap: 8px;
            }

            #dsh-android-tools-panel[data-tool="terminal"] .dsh-tool-terminal-row {
              display: flex;
            }

            .dsh-tool-command {
              min-width: 0;
              flex: 1 1 auto;
              height: 36px;
              padding: 0 10px;
              border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.10));
              border-radius: 8px;
              background: color-mix(in srgb, currentColor 2%, transparent);
              color: inherit;
              font: 13px/1.3 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              outline: none;
            }

            .dsh-tool-command:focus {
              border-color: var(--dsw-alias-brand-primary, #4f7cff);
            }

            .dsh-tool-output {
              min-height: 0;
              flex: 1 1 auto;
              margin: 10px 12px 12px;
              padding: 12px;
              overflow: auto;
              border-radius: 10px;
              background: color-mix(in srgb, currentColor 5%, transparent);
              white-space: pre-wrap;
              word-break: break-word;
              font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
              user-select: text;
              -webkit-user-select: text;
              overscroll-behavior: contain;
            }

            .dsh-tool-structured {
              min-height: 0;
              flex: 1 1 auto;
              margin: 10px 12px 12px;
              overflow: auto;
              display: none;
              flex-direction: column;
              gap: 6px;
              overscroll-behavior: contain;
            }

            .dsh-tool-structured[data-active="true"] {
              display: flex;
            }

            .dsh-structured-card {
              padding: 9px 10px;
              border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08));
              border-radius: 9px;
              background: color-mix(in srgb, currentColor 2%, transparent);
              display: grid;
              gap: 3px;
            }

            .dsh-structured-row {
              display: flex;
              align-items: baseline;
              justify-content: space-between;
              gap: 10px;
            }

            .dsh-structured-primary {
              min-width: 0;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              font-size: 13px;
              line-height: 1.35;
              font-weight: 600;
            }

            .dsh-structured-secondary {
              min-width: 0;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font: 11px/1.35 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            }

            .dsh-structured-meta {
              flex: none;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font-size: 11px;
              line-height: 1.3;
            }

            .dsh-tool-status {
              flex: none;
              padding: 0 12px 10px;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font-size: 11px;
              line-height: 1.35;
            }

            .dsh-tool-catalog {
              flex: none;
              max-height: 168px;
              padding: 0 12px 10px;
              overflow: auto;
              display: flex;
              flex-wrap: wrap;
              align-content: flex-start;
              gap: 6px;
              overscroll-behavior: contain;
            }

            .dsh-tool-catalog:empty {
              display: none;
            }

            #dsh-android-tools-panel .dsh-tool-chip {
              max-width: 100%;
              min-height: 28px;
              padding: 4px 8px;
              border: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08));
              border-radius: 7px;
              background: transparent;
              color: inherit;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              font: 11px/1.2 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            }

            #dsh-android-tools-panel .dsh-tool-chip:active {
              transform: scale(.98);
              background: color-mix(in srgb, currentColor 8%, transparent);
            }

            .dsh-tools-summary {
              flex: none;
              padding: 0 12px 8px;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font-size: 11px;
              line-height: 1.35;
            }

            #dsh-android-tools-panel .dsh-tool-item {
              width: 100%;
              min-height: 52px;
              padding: 8px 10px;
              display: grid;
              grid-template-columns: 32px minmax(0, 1fr) 18px;
              align-items: center;
              gap: 10px;
              border: 0;
              border-radius: 10px;
              background: transparent;
              color: inherit;
              text-align: left;
              -webkit-tap-highlight-color: transparent;
            }

            #dsh-android-tools-panel .dsh-tool-item:hover {
              background: color-mix(in srgb, currentColor 5%, transparent);
            }

            #dsh-android-tools-panel .dsh-tool-item:active {
              transform: scale(.99);
              background: color-mix(in srgb, currentColor 8%, transparent);
            }

            #dsh-android-tools-panel .dsh-tool-item:focus-visible,
            #dsh-android-tools-panel .dsh-tools-close:focus-visible {
              outline: 2px solid var(--dsw-alias-brand-primary, #4f7cff);
              outline-offset: -2px;
            }

            #dsh-android-tools-panel .dsh-tool-item[data-active="true"] {
              background: color-mix(in srgb, currentColor 8%, transparent);
            }

            .dsh-tool-icon {
              width: 32px;
              height: 32px;
              display: grid;
              place-items: center;
              border-radius: 8px;
              background: color-mix(in srgb, currentColor 6%, transparent);
            }

            .dsh-tool-icon svg {
              width: 17px;
              height: 17px;
              fill: none;
              stroke: currentColor;
              stroke-width: 1.7;
              stroke-linecap: round;
              stroke-linejoin: round;
            }

            .dsh-tool-copy {
              min-width: 0;
            }

            .dsh-tool-label {
              display: block;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              font-size: 14px;
              line-height: 1.3;
              font-weight: 560;
            }

            .dsh-tool-hint {
              display: block;
              margin-top: 2px;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
              color: var(--dsw-alias-text-secondary, rgba(0,0,0,.58));
              font-size: 11px;
              line-height: 1.35;
            }

            .dsh-tool-chevron {
              font-size: 18px;
              line-height: 1;
              opacity: .42;
            }

            @media (max-width: 420px) {
              #dsh-android-tools-panel {
                width: 100vw;
                max-width: 100vw;
              }
            }

            [data-dsh-mobile-frame] {
              width: 100vw !important;
              max-width: 100vw !important;
              grid-template-columns: 0 minmax(0, 1fr) 0 !important;
              transition: none !important;
            }

            [data-dsh-mobile-center] {
              width: 100vw !important;
              min-width: 0 !important;
              max-width: 100vw !important;
              padding-top: var(--dsh-mobile-bar);
              overflow: hidden !important;
            }

            [data-dsh-mobile-sidebar] {
              position: fixed !important;
              z-index: 900 !important;
              top: var(--dsh-mobile-bar) !important;
              bottom: 0 !important;
              left: 0 !important;
              width: min(86vw, 344px) !important;
              min-width: 0 !important;
              max-width: 344px !important;
              overflow: hidden !important;
              transform: translate3d(-102%, 0, 0);
              transition: transform 220ms var(--dsh-mobile-ease) !important;
              background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base, #fff));
              border-right: 1px solid var(--dsw-alias-border-l3, rgba(0,0,0,.08)) !important;
              box-shadow: 12px 0 36px rgba(0,0,0,.12);
            }

            :root[data-dsh-mobile-sidebar-open] [data-dsh-mobile-sidebar] {
              transform: translate3d(0, 0, 0);
            }

            [data-dsh-mobile-sidebar] > * {
              width: 100% !important;
              min-width: 0 !important;
              max-width: 100% !important;
              height: 100% !important;
            }

            [data-dsh-mobile-frame] > [data-side] {
              display: none !important;
            }

            [data-rightbar-col] {
              position: fixed !important;
              z-index: 820 !important;
              left: 0 !important;
              right: 0 !important;
              bottom: 0 !important;
              top: auto !important;
              width: 100vw !important;
              max-width: 100vw !important;
              min-width: 0 !important;
              max-height: 72svh !important;
            }

            [data-rightbar-col] > * {
              width: 100vw !important;
              max-width: 100vw !important;
              max-height: 72svh !important;
              border-radius: var(--dsh-mobile-sheet-radius) var(--dsh-mobile-sheet-radius) 0 0 !important;
              overflow: auto !important;
            }

            [data-conversation-content] {
              width: 100% !important;
              min-width: 0 !important;
              max-width: 100% !important;
            }

            [data-conversation-scroll] {
              width: 100% !important;
              min-width: 0 !important;
              padding-left: var(--dsh-mobile-gutter) !important;
              padding-right: var(--dsh-mobile-gutter) !important;
              scroll-padding-bottom: calc(96px + env(safe-area-inset-bottom));
              overscroll-behavior-y: contain;
            }

            [data-composer-seat] {
              width: 100% !important;
              min-width: 0 !important;
              padding: 8px 4px max(8px, env(safe-area-inset-bottom)) !important;
            }

            [data-composer-seat] > * {
              width: 100% !important;
              max-width: 760px !important;
              margin-inline: auto !important;
            }

            [data-composer-card] .dsh-android-composer-import {
              flex: none !important;
              width: 32px !important;
              height: 32px !important;
              min-width: 32px !important;
              min-height: 32px !important;
              padding: 0 !important;
              display: inline-grid !important;
              place-items: center !important;
              border-radius: 9px !important;
              -webkit-tap-highlight-color: transparent;
            }

            [data-composer-card] .dsh-android-composer-import:active {
              transform: scale(.97);
            }

            [data-composer-card] .dsh-android-composer-import svg {
              width: 16px;
              height: 16px;
              fill: none;
              stroke: currentColor;
              stroke-width: 1.7;
              stroke-linecap: round;
              stroke-linejoin: round;
            }

            [role="menu"],
            [role="listbox"] {
              max-width: calc(100vw - 16px) !important;
              max-height: min(68svh, 560px) !important;
              overflow: auto !important;
            }

            [role="dialog"][aria-modal="true"],
            [aria-modal="true"][role="dialog"] {
              width: calc(100vw - 16px) !important;
              max-width: calc(100vw - 16px) !important;
              max-height: calc(100svh - 24px) !important;
              margin: 0 !important;
              border-radius: 16px !important;
              overflow: auto !important;
            }

            [data-dsh-mobile-settings-host-ancestor] {
              transform: none !important;
              translate: none !important;
              scale: none !important;
              rotate: none !important;
              filter: none !important;
              backdrop-filter: none !important;
              perspective: none !important;
              contain: none !important;
              container-type: normal !important;
              content-visibility: visible !important;
              will-change: auto !important;
              overflow: visible !important;
              overflow-x: visible !important;
              overflow-y: visible !important;
              clip: auto !important;
              clip-path: none !important;
              mask: none !important;
            }

            [data-dsh-mobile-settings-overlay] {
              position: fixed !important;
              inset: 0 !important;
              /* Keep Settings below the DSH body-portaled Modal primitive
                 (z-index: 1000). Its model-discovery picker, credential and
                 delete-confirmation dialogs must be able to appear above it.
                 Android chrome itself is deliberately below this layer. */
              z-index: 990 !important;
              width: 100vw !important;
              height: 100dvh !important;
              max-width: none !important;
              max-height: none !important;
              display: flex !important;
              align-items: center !important;
              justify-content: center !important;
              box-sizing: border-box !important;
              padding:
                max(8px, env(safe-area-inset-top))
                max(8px, env(safe-area-inset-right))
                max(8px, env(safe-area-inset-bottom))
                max(8px, env(safe-area-inset-left)) !important;
              overflow: visible !important;
              transform: none !important;
              contain: none !important;
            }

            [data-dsh-mobile-settings-dialog] {
              position: relative !important;
              inset: auto !important;
              transform: none !important;
              display: grid !important;
              grid-template-columns: minmax(0, 1fr) !important;
              grid-template-rows: auto auto auto minmax(0, 1fr) !important;
              grid-template-areas: "title" "nav" "header" "options" !important;
              align-content: stretch !important;
              width: min(980px, calc(100dvw - 20px)) !important;
              height: min(920px, calc(100dvh - 20px)) !important;
              max-width: calc(100dvw - 20px) !important;
              max-height: calc(100dvh - 20px) !important;
              margin: 0 auto !important;
              border-radius: 18px !important;
              overflow: hidden !important;
              min-width: 0 !important;
              min-height: 0 !important;
              box-sizing: border-box !important;
              box-shadow: 0 18px 64px rgba(0, 0, 0, .28) !important;
            }

            [data-dsh-mobile-settings-nav] {
              grid-area: nav !important;
              flex: 0 0 auto !important;
              display: block !important;
              width: 100% !important;
              min-width: 0 !important;
              max-width: 100% !important;
              padding: 12px 12px 8px !important;
              box-sizing: border-box !important;
              overflow: hidden !important;
            }

            [data-dsh-mobile-settings-nav-title] {
              grid-area: title !important;
              display: block !important;
              min-height: 0 !important;
              margin: 0 !important;
              padding: 0 4px 8px !important;
              font-size: 16px !important;
              line-height: 24px !important;
              font-weight: 600 !important;
            }

            [data-dsh-mobile-settings-nav-list] {
              display: flex !important;
              flex-direction: row !important;
              align-items: center !important;
              gap: 4px !important;
              width: 100% !important;
              min-width: 0 !important;
              max-width: 100% !important;
              overflow-x: auto !important;
              overflow-y: hidden !important;
              padding: 0 0 2px !important;
              scroll-snap-type: x proximity;
              scrollbar-width: none;
              -webkit-overflow-scrolling: touch;
            }

            [data-dsh-mobile-settings-nav-list]::-webkit-scrollbar {
              display: none;
            }

            [data-dsh-mobile-settings-nav-list] button {
              flex: 0 0 auto !important;
              width: auto !important;
              min-width: max-content !important;
              height: 40px !important;
              min-height: 40px !important;
              padding-inline: 12px !important;
              scroll-snap-align: start;
            }

            [data-dsh-mobile-settings-content] {
              grid-area: options !important;
              width: 100% !important;
              min-width: 0 !important;
              min-height: 0 !important;
              max-width: 100% !important;
              display: block !important;
              overflow-y: auto !important;
              overflow-x: hidden !important;
              overscroll-behavior-y: contain;
              -webkit-overflow-scrolling: touch;
            }

            [data-dsh-mobile-settings-header] {
              grid-area: header !important;
              flex: 0 0 auto !important;
              width: 100% !important;
              min-width: 0 !important;
              min-height: 44px !important;
              height: auto !important;
              padding: 6px 10px 6px 12px !important;
              box-sizing: border-box !important;
              align-items: center !important;
              gap: 6px !important;
            }

            [data-dsh-mobile-settings-header] > * {
              min-width: 0 !important;
            }

            [data-dsh-mobile-plugin-config-link] {
              border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.20)) !important;
              border-radius: 9px !important;
              color: var(--dsw-alias-label-primary, currentColor) !important;
              background: var(--dsw-alias-bg-layer-1, transparent) !important;
              padding: 7px 10px !important;
              min-height: 34px !important;
              font-size: 13px !important;
              white-space: nowrap !important;
              cursor: pointer !important;
            }

            [data-dsh-mobile-settings-options] {
              grid-area: options !important;
              flex: 1 1 auto !important;
              width: 100% !important;
              min-width: 0 !important;
              min-height: 0 !important;
              max-width: 100% !important;
              padding: 8px 14px calc(22px + env(safe-area-inset-bottom)) !important;
              overflow: auto !important;
              overscroll-behavior: contain;
              -webkit-overflow-scrolling: touch;
            }

            [data-dsh-mobile-settings-options] > * {
              min-width: 0 !important;
              max-width: 100% !important;
            }

            [data-dsh-mobile-settings-options] img,
            [data-dsh-mobile-settings-options] video,
            [data-dsh-mobile-settings-options] canvas,
            [data-dsh-mobile-settings-options] input,
            [data-dsh-mobile-settings-options] textarea,
            [data-dsh-mobile-settings-options] select {
              max-width: 100% !important;
            }

            [data-dsh-mobile-settings-options] pre,
            [data-dsh-mobile-settings-options] table {
              max-width: 100% !important;
              overflow-x: auto !important;
            }

            #dsh-android-skill-settings-panel {
              flex: 1 1 auto;
              min-width: 0;
              min-height: 0;
              overflow: auto;
              padding: 18px 20px 28px;
              color: var(--dsw-alias-text-primary, currentColor);
              background: var(--dsw-alias-bg-base, transparent);
            }

            #dsh-android-skill-settings-panel .dsh-skill-head {
              display: flex;
              align-items: flex-start;
              justify-content: space-between;
              gap: 16px;
              margin-bottom: 18px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-title {
              margin: 0 0 5px;
              font-size: 20px;
              line-height: 1.25;
              font-weight: 650;
            }

            #dsh-android-skill-settings-panel .dsh-skill-subtitle,
            #dsh-android-skill-settings-panel .dsh-skill-empty,
            #dsh-android-skill-settings-panel .dsh-skill-error {
              margin: 0;
              color: var(--dsw-alias-text-secondary, #737373);
              font-size: 13px;
              line-height: 1.55;
            }

            #dsh-android-skill-settings-panel .dsh-skill-actions {
              display: flex;
              gap: 8px;
              flex: 0 0 auto;
            }

            #dsh-android-skill-settings-panel button {
              min-height: 36px;
              padding: 0 13px;
              border-radius: 9px;
              border: 1px solid var(--dsw-alias-border-l2, rgba(127,127,127,.25));
              background: var(--dsw-alias-bg-elevated, transparent);
              color: inherit;
              font: inherit;
              cursor: pointer;
            }

            #dsh-android-skill-settings-panel button[data-primary="1"] {
              border-color: transparent;
              background: var(--dsw-alias-brand-primary, #4f7cff);
              color: #fff;
            }

            #dsh-android-skill-settings-panel button[data-danger="1"] {
              color: var(--dsw-alias-danger-primary, #d14343);
            }

            #dsh-android-skill-settings-panel .dsh-skill-list {
              display: grid;
              gap: 10px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-card {
              display: grid;
              grid-template-columns: minmax(0, 1fr) auto;
              gap: 10px 14px;
              padding: 14px;
              border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.18));
              border-radius: 12px;
              background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.035));
            }

            #dsh-android-skill-settings-panel .dsh-skill-name {
              font-size: 14px;
              font-weight: 650;
              overflow-wrap: anywhere;
            }

            #dsh-android-skill-settings-panel .dsh-skill-description {
              margin-top: 4px;
              color: var(--dsw-alias-text-secondary, #737373);
              font-size: 13px;
              line-height: 1.45;
              overflow-wrap: anywhere;
            }

            #dsh-android-skill-settings-panel .dsh-skill-badges {
              display: flex;
              flex-wrap: wrap;
              gap: 6px;
              margin-top: 9px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-badge {
              display: inline-flex;
              align-items: center;
              min-height: 22px;
              padding: 0 8px;
              border-radius: 999px;
              background: color-mix(in srgb, currentColor 7%, transparent);
              font-size: 11px;
              color: var(--dsw-alias-text-secondary, #737373);
            }

            #dsh-android-skill-settings-panel .dsh-skill-card[data-invalid="1"] {
              border-color: var(--dsw-alias-danger-primary, #d14343);
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection {
              border: 1px solid var(--dsw-alias-border-l3, rgba(127,127,127,.18));
              border-radius: 12px;
              overflow: hidden;
              background: var(--dsw-alias-bg-elevated, rgba(127,127,127,.035));
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection-head {
              display: grid;
              grid-template-columns: auto minmax(0, 1fr) auto;
              align-items: center;
              gap: 10px;
              padding: 12px 14px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection-toggle {
              width: 36px;
              padding: 0;
              font-size: 18px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection-title {
              font-size: 14px;
              font-weight: 650;
              overflow-wrap: anywhere;
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection-meta {
              margin-top: 2px;
              color: var(--dsw-alias-text-secondary, #737373);
              font-size: 12px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection-body {
              display: grid;
              gap: 8px;
              padding: 0 10px 10px;
            }

            #dsh-android-skill-settings-panel .dsh-skill-collection-body[hidden] {
              display: none !important;
            }

            @media (max-width: 560px) {
              :root[data-dsh-android="mobile"] {
                --dsh-mobile-gutter: 10px;
              }

              [data-conversation-scroll] {
                padding-left: 10px !important;
                padding-right: 10px !important;
              }

              [role="dialog"][aria-modal="true"],
              [aria-modal="true"][role="dialog"] {
                width: calc(100vw - 12px) !important;
                max-width: calc(100vw - 12px) !important;
                max-height: calc(100svh - 12px) !important;
              }

              [data-dsh-mobile-settings-overlay] {
                padding:
                  max(4px, env(safe-area-inset-top))
                  max(4px, env(safe-area-inset-right))
                  max(4px, env(safe-area-inset-bottom))
                  max(4px, env(safe-area-inset-left)) !important;
              }

              /*
               * The upstream browse Workspace picker is a desktop Miller view:
               * each pane has a 256px floor and the row scrolls horizontally.
               * On a phone that leaves a clipped "previous" pane at the left
               * and a visible horizontal scrollbar (the broken layout shown
               * on Android). Keep upstream navigation/state intact, but render
               * only the active/rightmost pane at phone widths. Breadcrumbs
               * remain the back-navigation surface, so no workspace semantics
               * or filesystem state are changed by this presentation patch.
               */
              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) {
                overflow: hidden !important;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> [role="list"]) {
                width: 100% !important;
                min-width: 0 !important;
                max-width: 100% !important;
                gap: 0 !important;
                overflow-x: hidden !important;
                overscroll-behavior-x: none !important;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> [role="list"]) > [role="list"] {
                flex: 1 1 100% !important;
                width: 100% !important;
                min-width: 0 !important;
                max-width: 100% !important;
                padding-right: 4px !important;
              }

              /* One pane => show it. Two panes => hide the previous/left pane. */
              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> [role="list"]) > [role="list"]:not(:last-child) {
                display: none !important;
              }

              /* Hide the Miller divider after collapsing to a single pane. */
              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> [role="list"]) > span:not([role]) {
                display: none !important;
              }

              /*
               * Upstream's five-item flex footer wraps "打开" onto a lone
               * second line at phone width. Reflow utilities on row one and
               * keep Cancel/Open as equal, stable actions on row two.
               */
              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) {
                display: grid !important;
                grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) !important;
                align-items: center !important;
                gap: 8px !important;
                padding: 12px 16px max(16px, env(safe-area-inset-bottom)) !important;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) > span {
                display: none !important;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) > button {
                min-width: 0 !important;
                max-width: 100% !important;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) > button:nth-of-type(1) {
                grid-column: 1;
                justify-self: start;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) > button:nth-of-type(2) {
                grid-column: 2;
                justify-self: end;
              }

              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) > button:nth-of-type(3),
              :root[data-dsh-android="mobile"] :is(
                [role="dialog"][aria-modal="true"][aria-label="选择工作区目录"],
                [role="dialog"][aria-modal="true"][aria-label="Select Workspace Directory"]
              ) div:has(> button[aria-pressed]) > button:nth-of-type(4) {
                width: 100% !important;
              }

              [data-dsh-mobile-settings-dialog] {
                width: calc(100vw - 8px) !important;
                height: calc(100dvh - 8px) !important;
                max-width: calc(100vw - 8px) !important;
                max-height: calc(100dvh - 8px) !important;
                border-radius: 12px !important;
              }

              [data-dsh-mobile-settings-nav] {
                padding: 10px 10px 6px !important;
              }

              [data-dsh-mobile-settings-options] {
                padding: 6px 12px calc(20px + env(safe-area-inset-bottom)) !important;
              }
            }

            @media (orientation: landscape) and (max-height: 560px) {
              :root[data-dsh-android="mobile"] { --dsh-mobile-bar: 46px; }
              [data-dsh-mobile-settings-dialog] {
                width: calc(100vw - 12px) !important;
                height: calc(100dvh - 12px) !important;
                max-width: calc(100vw - 12px) !important;
                max-height: calc(100dvh - 12px) !important;
              }
              #dsh-android-mobile-bar { height: 46px; padding-block: 3px; }
              #dsh-android-mobile-bar button { width: 38px; height: 38px; min-width: 38px; min-height: 38px; }
              [data-rightbar-col], [data-rightbar-col] > * { max-height: 82svh !important; }
            }

            @media (min-width: 900px) {
              :root[data-dsh-android="mobile"] { --dsh-mobile-bar: 48px; }
              [data-dsh-mobile-sidebar] { width: min(42vw, 360px) !important; }
              [data-conversation-scroll] { padding-inline: 20px !important; }
            }

            @media (prefers-reduced-motion: reduce) {
              [data-dsh-mobile-sidebar], #dsh-android-mobile-scrim { transition: none !important; }
            }
          `;
          if (document.head) document.head.appendChild(style);
        };

        const icon = (name) => {
          if (name === 'menu') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>';
          if (name === 'new') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
          if (name === 'tools') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6h14M5 12h14M5 18h14"/><circle cx="9" cy="6" r="1.5"/><circle cx="15" cy="12" r="1.5"/><circle cx="11" cy="18" r="1.5"/></svg>';
          return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 18h14"/></svg>';
        };

        const toolIcon = (name) => {
          if (name === 'terminal') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7l4 4-4 4M11 16h7"/></svg>';
          if (name === 'files') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.5h6l2 2h9v8.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M3.5 9.5v-3a2 2 0 0 1 2-2h4l2 2h4"/></svg>';
          if (name === 'processes') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h10M4 12h16M4 17h12"/><circle cx="17" cy="7" r="2"/><circle cx="7" cy="17" r="2"/></svg>';
          if (name === 'packages') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7l8-4 8 4-8 4z"/><path d="M4 7v10l8 4 8-4V7M12 11v10"/></svg>';
          if (name === 'git') return '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5v8a4 4 0 0 0 4 4h6"/><circle cx="7" cy="4" r="2"/><circle cx="17" cy="17" r="2"/><circle cx="7" cy="13" r="2"/></svg>';
          if (name === 'network') return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>';
          return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 9h8M8 13h5"/></svg>';
        };

        // Reuse the settings icon rendered by DSH's own UI component library.
        // This keeps the Android chrome visually aligned with whichever icon
        // package/version upstream DSH ships instead of embedding a copied path.
        const upstreamSettingsIcon = () => {
          const node = document.querySelector(
            'button:not(#dsh-mobile-app-settings)[aria-label*="设置"] svg,' +
            'button:not(#dsh-mobile-app-settings)[aria-label*="setting" i] svg,' +
            '[data-settings-trigger] svg'
          );
          return node ? node.outerHTML : '<span aria-hidden="true" style="font-size:20px;line-height:1">⚙</span>';
        };

        const makeButton = (id, label, iconName) => {
          const button = document.createElement('button');
          button.id = id;
          button.type = 'button';
          button.setAttribute('aria-label', label);
          if (iconName) button.innerHTML = icon(iconName);
          return button;
        };

        const findButton = (tests) => Array.from(document.querySelectorAll('button')).find((el) => {
          const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.textContent || '')).trim().toLowerCase();
          return tests.some((value) => label.includes(value));
        });

        const findSidebarToggle = () => findButton(['打开侧边栏', '收起侧边栏', 'open sidebar', 'collapse sidebar']);
        const findNewSession = () => findButton(['新建会话', 'new session']);

        const findDshSurfaceControl = (tests) => {
          const candidates = Array.from(document.querySelectorAll(
            'button, [role="tab"], [role="treeitem"], a[href]'
          )).filter((el) =>
            !el.closest('#' + TOOLS_PANEL_ID)
            && el.id !== 'dsh-mobile-app-settings'
            && el.id !== 'dsh-mobile-tools'
          );
          const normalized = tests.map((value) => value.toLowerCase());
          const exact = candidates.find((el) => {
            const value = (
              (el.getAttribute('aria-label') || '') + ' ' +
              (el.getAttribute('title') || '') + ' ' +
              (el.textContent || '')
            ).trim().replace(/\s+/g, ' ').toLowerCase();
            return normalized.some((test) => value === test);
          });
          if (exact) return exact;
          return candidates.find((el) => {
            const value = (
              (el.getAttribute('aria-label') || '') + ' ' +
              (el.getAttribute('title') || '') + ' ' +
              (el.textContent || '')
            ).trim().replace(/\s+/g, ' ').toLowerCase();
            return normalized.some((test) => value.includes(test));
          }) || null;
        };

        let lastWorkspaceSyncKey = '';
        let workspaceSyncRunning = false;
        let lastWorkspaceAttemptSession = '';
        let lastWorkspaceAttemptAt = 0;
        const WORKSPACE_SYNC_INTERVAL_MS = 5000;
        const WORKSPACE_RPC_TIMEOUT_MS = 6000;
        const activeSessionId = () => {
          try {
            // The Workspace browser owns session selection; route fallback
            // only applies to builds that publish the active session in URL.
            const selected = document.querySelector(
              '[data-row-key^="session:"][aria-selected="true"]'
            );
            const rowKey = selected && selected.getAttribute('data-row-key');
            if (rowKey && rowKey.startsWith('session:')) return rowKey.slice('session:'.length);
            const parts = location.pathname.split('/').filter(Boolean);
            const at = parts.lastIndexOf('session');
            return at >= 0 && at + 1 < parts.length ? decodeURIComponent(parts[at + 1]) : null;
          } catch (_) { return null; }
        };
        const syncActiveWorkspace = async () => {
          const sessionId = activeSessionId();
          if (!sessionId || workspaceSyncRunning) return;
          const now = Date.now();
          // The UI sync() handler runs after many unrelated button clicks and
          // mutations. Avoid re-listing every Host session on each click.
          if (lastWorkspaceAttemptSession === sessionId &&
              now - lastWorkspaceAttemptAt < WORKSPACE_SYNC_INTERVAL_MS) return;
          lastWorkspaceAttemptSession = sessionId;
          lastWorkspaceAttemptAt = now;
          workspaceSyncRunning = true;
          const controller = new AbortController();
          const timeout = setTimeout(() => controller.abort(), WORKSPACE_RPC_TIMEOUT_MS);
          try {
            const rpcId = 'android-workspace-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
            const apiUrl = new URL('api/session/list', document.baseURI).href;
            const response = await fetch(apiUrl, {
              method: 'POST',
              credentials: 'include',
              signal: controller.signal,
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                type: 'client-request',
                rpcId,
                method: 'session/list',
                payload: { args: { _request: {} } }
              })
            });
            if (!response.ok) return;
            const envelope = await response.json();
            const items = envelope && envelope.result && envelope.result.ok
              && envelope.result.value && Array.isArray(envelope.result.value.items)
              ? envelope.result.value.items : [];
            const session = items.find((item) => item && item.sessionId === sessionId);
            const cwd = session && typeof session.cwd === 'string' ? session.cwd : '';
            if (!cwd || cwd.charAt(0) !== '/') return;
            // A user may switch sessions while the network request is pending.
            // Never change the bridge workspace using that stale response.
            if (activeSessionId() !== sessionId) return;
            const key = sessionId + '\n' + cwd;
            if (key === lastWorkspaceSyncKey) return;
            let accepted = false;
            try {
              accepted = !!(window.androidBridge &&
                window.androidBridge.setCurrentWorkspacePath(BRIDGE_CAP, cwd));
            } catch (_) {}
            if (accepted) lastWorkspaceSyncKey = key;
          } catch (_) {
            // Abort/network/Host errors are not a reason to clear the active
            // workspace. A later click or session switch retries safely.
          } finally {
            clearTimeout(timeout);
            workspaceSyncRunning = false;
            // Process a session switch that happened while this request ran.
            // Never queue a retry for the same session on failure.
            const currentSession = activeSessionId();
            if (currentSession && currentSession !== sessionId) {
              queueMicrotask(() => { void syncActiveWorkspace(); });
            }
          }
        };

        const directChildUnder = (node, ancestor) => {
          let current = node;
          while (current && current.parentElement && current.parentElement !== ancestor) current = current.parentElement;
          return current && current.parentElement === ancestor ? current : null;
        };

        const resolveFrame = () => {
          const right = document.querySelector('[data-rightbar-col]');
          const frame = right && right.parentElement;
          if (!frame) return null;
          frame.setAttribute('data-dsh-mobile-frame', '');
          const toggle = findSidebarToggle();
          const sidebar = toggle ? directChildUnder(toggle, frame) : null;
          if (sidebar) sidebar.setAttribute('data-dsh-mobile-sidebar', '');
          const candidates = Array.from(frame.children).filter((el) =>
            el !== sidebar && el !== right && !el.hasAttribute('data-shell-overlay') && !el.hasAttribute('data-side'));
          const center = candidates.find((el) => el.querySelector('[data-conversation-content]')) || candidates[0];
          if (center) center.setAttribute('data-dsh-mobile-center', '');
          return { frame, sidebar, center, right };
        };

        const closeSidebar = () => ROOT.removeAttribute('data-dsh-mobile-sidebar-open');
        const openSidebar = () => {
          const parts = resolveFrame();
          if (!parts || !parts.sidebar) return;
          if (parts.frame.hasAttribute('data-sidebar-collapsed')) {
            try { findSidebarToggle()?.click(); } catch (_) {}
          }
          ROOT.setAttribute('data-dsh-mobile-sidebar-open', '');
        };
        const toggleMobileSidebar = () => {
          if (ROOT.hasAttribute('data-dsh-mobile-sidebar-open')) closeSidebar();
          else openSidebar();
        };

        const TOOL_DEFS = [
          { id: 'terminal', label: '终端', hint: 'Shell 与持久终端会话' },
          { id: 'files', label: '文件', hint: '工作区文件与文件操作' },
          { id: 'processes', label: '进程', hint: '进程与运行时检查' },
          { id: 'packages', label: '软件包', hint: 'pkg、apt、dpkg 与已安装工具' },
          { id: 'git', label: 'Git', hint: '仓库状态与源码管理' },
          { id: 'network', label: '网络', hint: '网络接口、套接字、DNS 与 HTTP' },
          { id: 'system', label: '系统', hint: 'Android 与运行时环境' }
        ];

        const DSH_SURFACE_DEFS = [
          { id: 'workspace', label: '工作区', hint: 'DSH 官方工作区与文件', tests: ['workspace', '工作区'] },
          { id: 'jobs', label: '作业', hint: 'DSH 官方后台作业', tests: ['jobs', '作业', '任务'] },
          { id: 'skills', label: '技能', hint: 'DSH 官方 Skills 页面', tests: ['skills', '技能'] },
          { id: 'subagents', label: '子代理', hint: 'DSH 官方子代理控制', tests: ['subagents', 'sub-agents', 'subagent', '子代理', '子智能体'] },
          { id: 'workflow', label: '工作流', hint: 'DSH 官方工作流运行记录', tests: ['workflows', 'workflow', '工作流'] },
          { id: 'plugins', label: '插件', hint: 'DSH 官方插件管理', tests: ['plugins', 'plugin', '插件'] },
          { id: 'models', label: '模型', hint: 'DSH 官方模型设置', tests: ['models', 'model', '模型'] },
          { id: 'agent-presets', label: 'Agent 预设', hint: 'DSH 官方 Agent 预设设置', tests: ['agent presets', 'agent preset', 'agent 预设'] },
          { id: 'settings', label: '设置', hint: 'DSH 官方设置', tests: ['settings', 'general', '设置', '通用设置'] }
        ];

        const closeToolsPanel = () => {
          ROOT.removeAttribute('data-dsh-tools-open');
          const trigger = document.getElementById('dsh-mobile-tools');
          if (trigger) trigger.setAttribute('aria-expanded', 'false');
        };

        const openToolsPanel = () => {
          closeSidebar();
          ROOT.setAttribute('data-dsh-tools-open', '');
          const trigger = document.getElementById('dsh-mobile-tools');
          if (trigger) trigger.setAttribute('aria-expanded', 'true');
        };

        const toggleToolsPanel = () => {
          if (ROOT.hasAttribute('data-dsh-tools-open')) closeToolsPanel();
          else openToolsPanel();
        };

        const openDshSurface = (surface, onFailure) => {
          if (!surface) return;
          const tryOpen = () => {
            let target = null;
            if (surface.id === 'plugins') {
              // "Built-in plugins" in Settings is only an inventory. Never
              // select it, or a Tools-panel shortcut, as the Plugins page.
              const globalNav = Array.from(document.querySelectorAll('nav, [role="navigation"]'))
                .find(nav => ['global panels', 'global panel', '全局面板']
                  .includes((nav.getAttribute('aria-label') || '').trim().toLowerCase()));
              if (globalNav) {
                target = Array.from(globalNav.querySelectorAll(
                  'button, [role="tab"], [role="treeitem"], a[href]'
                )).find(item => [item.getAttribute('aria-label'), item.getAttribute('title'), item.textContent]
                  .some(label => ['plugins', '插件'].includes((label || '').trim().toLowerCase()))) || null;
              }
            } else {
              target = findDshSurfaceControl(surface.tests || []);
            }
            if (!target) return false;
            closeToolsPanel();
            try {
              target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
              target.click();
              closeSidebar();
              return true;
            } catch (_) {
              return false;
            }
          };

          if (tryOpen()) return true;
          openSidebar();
          // React may mount the Global panels nav after the sidebar opens.
          // Retry for at most 600 ms, never poll continuously or alter the
          // upstream page. Failure is surfaced after the bounded attempts.
          let retryCount = 0;
          const retry = () => {
            if (tryOpen()) return;
            retryCount += 1;
            if (retryCount < 4) setTimeout(retry, retryCount * 100);
            else if (typeof onFailure === 'function') onFailure();
          };
          requestAnimationFrame(retry);
          return true;
        };

        const installToolsPanel = () => {
          if (!document.body) return;
          if (!document.getElementById(TOOLS_PANEL_ID)) {
            const panel = document.createElement('aside');
            panel.id = TOOLS_PANEL_ID;
            panel.setAttribute('aria-label', '工具');

            const header = document.createElement('div');
            header.className = 'dsh-tools-header';

            const heading = document.createElement('div');
            heading.className = 'dsh-tools-title';
            const title = document.createElement('strong');
            title.textContent = '工具';
            const subtitle = document.createElement('span');
            subtitle.textContent = 'Android 运行时工具';
            heading.append(title, subtitle);

            const close = document.createElement('button');
            close.type = 'button';
            close.className = 'dsh-tools-close';
            close.setAttribute('aria-label', '关闭工具');
            close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
            close.addEventListener('click', closeToolsPanel);
            header.append(heading, close);

            const list = document.createElement('nav');
            list.className = 'dsh-tools-list';
            list.setAttribute('aria-label', '工具分类');

            const detail = document.createElement('section');
            detail.className = 'dsh-tool-detail';

            const detailHead = document.createElement('div');
            detailHead.className = 'dsh-tool-detail-head';
            const back = document.createElement('button');
            back.type = 'button';
            back.className = 'dsh-tool-back';
            back.textContent = '返回';
            const detailTitle = document.createElement('div');
            detailTitle.className = 'dsh-tool-detail-title';
            const refresh = document.createElement('button');
            refresh.type = 'button';
            refresh.className = 'dsh-tool-refresh';
            refresh.textContent = '刷新';
            detailHead.append(back, detailTitle, refresh);

            const terminalRow = document.createElement('div');
            terminalRow.className = 'dsh-tool-terminal-row';
            const command = document.createElement('input');
            command.className = 'dsh-tool-command';
            command.type = 'text';
            command.autocomplete = 'off';
            command.spellcheck = false;
            command.placeholder = '输入命令';
            const run = document.createElement('button');
            run.type = 'button';
            run.className = 'dsh-tool-run';
            run.textContent = '运行';
            terminalRow.append(command, run);

            const catalogSummary = document.createElement('div');
            catalogSummary.className = 'dsh-tools-summary';
            const catalog = document.createElement('div');
            catalog.className = 'dsh-tool-catalog';

            const structured = document.createElement('div');
            structured.className = 'dsh-tool-structured';

            const output = document.createElement('pre');
            output.className = 'dsh-tool-output';
            output.textContent = '请选择一个工具。';
            const status = document.createElement('div');
            status.className = 'dsh-tool-status';
            detail.append(detailHead, terminalRow, catalogSummary, catalog, structured, output, status);

            let runtimeCatalog = null;
            try {
              const rawCatalog = window.androidBridge
                ? window.androidBridge.runMobileTool(BRIDGE_CAP, 'catalog', '')
                : '{"ok":false}';
              runtimeCatalog = JSON.parse(rawCatalog || '{}');
            } catch (_) {
              runtimeCatalog = null;
            }

            if (runtimeCatalog && runtimeCatalog.ok) {
              const caps = Array.isArray(runtimeCatalog.desktopCapabilities)
                ? runtimeCatalog.desktopCapabilities.join(' · ')
                : '';
              catalogSummary.textContent =
                String(runtimeCatalog.total || 0) + ' 个运行时命令'
                + (runtimeCatalog.dshVersion ? ' · DSH ' + runtimeCatalog.dshVersion : '')
                + (caps ? '\n桌面能力：' + caps : '');
            }

            let activeTool = null;

            const clearStructured = () => {
              structured.removeAttribute('data-active');
              structured.replaceChildren();
              output.style.display = '';
            };

            const addStructuredCard = (primary, secondary, meta) => {
              const card = document.createElement('div');
              card.className = 'dsh-structured-card';

              const row = document.createElement('div');
              row.className = 'dsh-structured-row';
              const title = document.createElement('div');
              title.className = 'dsh-structured-primary';
              title.textContent = String(primary || '');
              row.appendChild(title);

              if (meta) {
                const metaNode = document.createElement('div');
                metaNode.className = 'dsh-structured-meta';
                metaNode.textContent = String(meta);
                row.appendChild(metaNode);
              }
              card.appendChild(row);

              if (secondary) {
                const sub = document.createElement('div');
                sub.className = 'dsh-structured-secondary';
                sub.textContent = String(secondary);
                card.appendChild(sub);
              }
              structured.appendChild(card);
            };

            const renderStructured = (result) => {
              if (!result || !result.view) return false;
              const items = Array.isArray(result.items) ? result.items : [];
              structured.replaceChildren();

              if (result.view === 'files') {
                for (const item of items) {
                  const size = item.kind === 'file' ? String(item.size || 0) + ' B' : item.kind;
                  addStructuredCard(item.name, item.kind, size);
                }
              } else if (result.view === 'processes') {
                for (const item of items) {
                  const secondary = [item.user, item.state, item.elapsed, item.args].filter(Boolean).join(' · ');
                  addStructuredCard(item.name || ('PID ' + item.pid), secondary, 'PID ' + item.pid);
                }
              } else if (result.view === 'packages') {
                for (const item of items) {
                  addStructuredCard(item.name, item.version, '');
                }
              } else if (result.view === 'git') {
                if (result.root || result.branch) {
                  addStructuredCard(result.branch || 'detached HEAD', result.root || '', '仓库');
                }
                if (Array.isArray(result.changes)) {
                  for (const item of result.changes) {
                    addStructuredCard(item.path, item.code, '变更');
                  }
                }
                if (Array.isArray(result.commits)) {
                  for (const item of result.commits) {
                    addStructuredCard(item.subject, item.hash + ' · ' + item.date, '提交');
                  }
                }
              } else if (result.view === 'network') {
                const route = result.route || {};
                const routeLabels = {
                  'android-static': '继承 Android 系统 HTTP 代理',
                  'inherited': '保留已有代理环境',
                  'pac': '系统 PAC 代理（Node 无法直接解析）',
                  'system-route': '使用 Android 默认网络路由'
                };
                addStructuredCard('引擎网络', (route.vpn ? '检测到本应用默认 VPN 路由 · ' : '未检测到本应用默认 VPN 路由 · ')
                  + (routeLabels[route.proxyMode] || '未知路由'), route.connected ? (route.validated ? '已验证联网' : '网络未验证') : '未连接');
                if (route.changedSinceLaunch) {
                  addStructuredCard('网络已变化', '保存当前任务后重启引擎，应用当前代理设置；不会自动中断会话。', '建议重启');
                }
                const probeLabels = {
                  'openai-api': 'OpenAI 公共 API',
                  'chatgpt-web': 'ChatGPT 公开网页',
                  'npm-registry': 'npm 安装源',
                  'network': '连接自检'
                };
                for (const probe of result.publicConnectivity || []) {
                  const state = probe.reachable
                    ? 'HTTP ' + String(probe.httpStatus) + ' · ' + String(probe.elapsedMs || 0) + 'ms；仅表示网络可达，非登录或额度验证'
                    : (probe.error || '连接失败');
                  addStructuredCard(probeLabels[probe.id] || '连接自检', state, probe.reachable ? 'HTTPS 可达' : '连接异常');
                }
                const dev = result.devServer || {};
                if (dev.running) {
                  addStructuredCard('本地开发服务器', dev.url || '', '运行中');
                  if (dev.root) addStructuredCard('服务工作区', dev.root, '根目录');
                } else {
                  addStructuredCard('本地开发服务器', '在 127.0.0.1 上提供当前工作区预览', '已停止');
                }

                if (Array.isArray(result.interfaces)) {
                  for (const item of result.interfaces) {
                    addStructuredCard(item.name, item.addresses || '', item.state || '接口');
                  }
                }
                if (Array.isArray(result.listeners)) {
                  for (const item of result.listeners) {
                    const label = (item.host || '') + ':' + String(item.port || '');
                    addStructuredCard(label, item.process || item.state || '', item.loopback ? '本机' : '监听');
                  }
                }

                const addNetworkAction = (label, handler) => {
                  const button = document.createElement('button');
                  button.type = 'button';
                  button.className = 'dsh-tool-chip';
                  button.textContent = label;
                  button.addEventListener('click', handler);
                  catalog.insertBefore(button, catalog.firstChild);
                };

                addNetworkAction('连接自检', () => runTool(activeTool, 'diagnose'));
                if (dev.running && dev.url) {
                  addNetworkAction('在浏览器打开', () => {
                    try {
                      const opened = window.androidBridge
                        && window.androidBridge.openLocalUrl(BRIDGE_CAP, String(dev.url));
                      status.textContent = opened ? '已在外部浏览器打开' : '本地地址被拒绝';
                    } catch (error) {
                      status.textContent = String(error);
                    }
                  });
                  addNetworkAction('停止服务器', () => {
                    try {
                      window.androidBridge
                        && window.androidBridge.runMobileTool(BRIDGE_CAP, 'network-service-stop', '');
                    } catch (_) {}
                    runTool(activeTool);
                  });
                } else {
                  addNetworkAction('启动服务器', () => {
                    const input = window.prompt('本地预览端口（1024–65535）', '8000');
                    if (input === null) return;
                    let raw = '';
                    try {
                      raw = window.androidBridge
                        ? window.androidBridge.runMobileTool(BRIDGE_CAP, 'network-service-start', String(input).trim())
                        : '{"ok":false,"error":"Android bridge unavailable"}';
                    } catch (error) {
                      raw = JSON.stringify({ ok: false, error: String(error) });
                    }
                    let started;
                    try { started = JSON.parse(raw || '{}'); } catch (_) { started = { ok: false, error: raw }; }
                    if (!started.ok) {
                      status.textContent = started.error || '本地服务器启动失败';
                      return;
                    }
                    runTool(activeTool);
                  });
                }
              } else if (result.view === 'system') {
                const browser = result.browser || {};
                const runtime = result.runtimeEnvironment || {};
                addStructuredCard(
                  browser.engine || 'Chromium WebView',
                  (browser.provider || '未知') + (browser.version ? ' · ' + browser.version : ''),
                  '浏览器'
                );
                if (browser.userAgent) {
                  addStructuredCard('User-Agent', browser.userAgent, '浏览器');
                }
                addStructuredCard(
                  '浏览器策略',
                  [
                    browser.safeBrowsing ? '安全浏览' : '安全浏览关闭',
                    browser.cookies ? 'Cookie' : 'Cookie 关闭',
                    browser.thirdPartyCookies ? '第三方 Cookie' : '第三方 Cookie 关闭',
                    'mixed=' + (browser.mixedContent || 'unknown'),
                    browser.fileAccess ? '文件访问' : '文件访问已阻止'
                  ].join(' · '),
                  '策略'
                );
                addStructuredCard(
                  'Shell / 终端',
                  (runtime.shell || '') + ' · TERM=' + (runtime.term || '') + ' · ' + (runtime.colorTerm || ''),
                  '运行时'
                );
                addStructuredCard(
                  'HOME / PREFIX',
                  (runtime.home || '') + ' · ' + (runtime.prefix || ''),
                  '运行时'
                );
                addStructuredCard(
                  'XDG',
                  [
                    runtime.xdgConfig,
                    runtime.xdgData,
                    runtime.xdgState,
                    runtime.xdgCache
                  ].filter(Boolean).join(' · '),
                  '运行时'
                );
              } else {
                return false;
              }

              if (!structured.children.length) {
                addStructuredCard('没有项目', '没有可显示的内容。', '');
              }
              structured.setAttribute('data-active', 'true');
              output.style.display = 'none';
              return true;
            };

            const renderResult = (raw) => {
              let result;
              try { result = JSON.parse(raw || '{}'); }
              catch (_) { result = { ok: false, error: '工具响应无效', output: String(raw || '') }; }
              const lines = [];
              if (result.cwd) lines.push('工作目录：' + result.cwd);
              if (Number.isInteger(result.exitCode)) lines.push('退出码：' + result.exitCode);
              if (result.timedOut) lines.push('执行超时');
              if (Number.isInteger(result.count)) lines.push('项目数：' + result.count);
              status.textContent = lines.join(' · ');

              clearStructured();
              if (!renderStructured(result)) {
                output.textContent = result.output || result.error || (result.ok ? '完成。' : '没有输出。');
              }
            };

            const renderCatalog = (tool) => {
              catalog.replaceChildren();
              if (!runtimeCatalog || !runtimeCatalog.ok || !runtimeCatalog.categories || !tool) return;
              const names = Array.isArray(runtimeCatalog.categories[tool.id])
                ? runtimeCatalog.categories[tool.id]
                : [];
              for (const name of names) {
                const chip = document.createElement('button');
                chip.type = 'button';
                chip.className = 'dsh-tool-chip';
                chip.textContent = name;
                chip.setAttribute('aria-label', '在终端中打开 ' + name);
                chip.addEventListener('click', () => {
                  const terminal = TOOL_DEFS.find((item) => item.id === 'terminal');
                  if (!terminal) return;
                  activeTool = terminal;
                  panel.dataset.tool = 'terminal';
                  panel.dataset.detailOpen = 'true';
                  detailTitle.textContent = '终端';
                  command.value = name + ' ';
                  renderCatalog(terminal);
                  output.textContent = '已准备运行 ' + name + '，可继续添加参数。';
                  status.textContent = '运行时工具：' + name;
                  requestAnimationFrame(() => {
                    command.focus();
                    command.setSelectionRange(command.value.length, command.value.length);
                  });
                });
                catalog.appendChild(chip);
              }
            };

            const runTool = (tool, terminalCommand = '') => {
              if (!tool) return;
              activeTool = tool;
              panel.dataset.tool = tool.id;
              panel.dataset.detailOpen = 'true';
              detailTitle.textContent = tool.label;
              renderCatalog(tool);
              output.textContent = '正在加载…';
              status.textContent = '';
              let raw = '';
              try {
                raw = window.androidBridge
                  ? window.androidBridge.runMobileTool(BRIDGE_CAP, tool.id, terminalCommand || '')
                  : '{"ok":false,"error":"Android bridge unavailable"}';
              } catch (error) {
                raw = JSON.stringify({ ok: false, error: String(error) });
              }
              renderResult(raw);
              if (tool.id === 'terminal') {
                requestAnimationFrame(() => command.focus());
              }
            };

            back.addEventListener('click', () => {
              panel.removeAttribute('data-detail-open');
              panel.removeAttribute('data-tool');
              activeTool = null;
              catalog.replaceChildren();
              clearStructured();
              output.textContent = '';
              status.textContent = '';
            });
            refresh.addEventListener('click', () => {
              if (!activeTool) return;
              if (activeTool.id === 'terminal') {
                status.textContent = '运行一条命令以刷新终端输出。';
                return;
              }
              runTool(activeTool);
            });
            const submitTerminal = () => {
              if (!activeTool || activeTool.id !== 'terminal') return;
              const value = command.value.trim();
              if (!value) return;
              runTool(activeTool, value);
            };
            run.addEventListener('click', submitTerminal);
            command.addEventListener('keydown', (event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                submitTerminal();
              }
            });

            const appendSectionLabel = (text) => {
              const label = document.createElement('div');
              label.className = 'dsh-tools-section-label';
              label.textContent = text;
              list.appendChild(label);
            };

            const appendToolButton = (tool, onClick) => {
              const button = document.createElement('button');
              button.type = 'button';
              button.className = 'dsh-tool-item';
              button.dataset.tool = tool.id;
              button.setAttribute('aria-label', tool.label);
              button.innerHTML =
                '<span class="dsh-tool-icon">' + toolIcon(tool.id) + '</span>' +
                '<span class="dsh-tool-copy"><span class="dsh-tool-label">' + tool.label + '</span>' +
                '<span class="dsh-tool-hint">' + tool.hint + '</span></span>' +
                '<span class="dsh-tool-chevron" aria-hidden="true">›</span>';
              button.addEventListener('click', () => {
                list.querySelectorAll('.dsh-tool-item[data-active="true"]').forEach((node) => {
                  node.removeAttribute('data-active');
                });
                button.setAttribute('data-active', 'true');
                onClick(button);
              });
              list.appendChild(button);
            };

            appendSectionLabel('运行时');
            TOOL_DEFS.forEach((tool) => {
              appendToolButton(tool, () => runTool(tool));
            });

            appendSectionLabel('DSH 桌面功能');
            DSH_SURFACE_DEFS.forEach((surface) => {
              appendToolButton(surface, (button) => {
                openDshSurface(surface, () => {
                  button.removeAttribute('data-active');
                  panel.dataset.tool = surface.id;
                  panel.dataset.detailOpen = 'true';
                  detailTitle.textContent = surface.label;
                  catalog.replaceChildren();
                  output.textContent =
                    surface.label + ' 属于已保留的 DSH 桌面能力，但当前 DSH 页面没有提供可匹配的导航入口。';
                  status.textContent = '当前页面无法打开对应的 DSH 官方功能';
                });
              });
            });

            panel.append(header, list, detail);
            document.body.appendChild(panel);
          }

          if (!document.getElementById(TOOLS_SCRIM_ID)) {
            const scrim = document.createElement('div');
            scrim.id = TOOLS_SCRIM_ID;
            scrim.addEventListener('click', closeToolsPanel);
            document.body.appendChild(scrim);
          }
        };

        const installMobileChrome = () => {
          if (!document.body) return;
          let bar = document.getElementById(BAR_ID);
          if (!bar) {
            bar = document.createElement('div');
            bar.id = BAR_ID;
            const menu = makeButton('dsh-mobile-menu', '菜单', 'menu');
            const title = document.createElement('div');
            title.className = 'dsh-mobile-title';
            title.textContent = 'DeepSeek Harness';
            const actions = document.createElement('div');
            actions.className = 'dsh-mobile-actions';
            const tools = makeButton('dsh-mobile-tools', 'Tools', 'tools');
            tools.setAttribute('aria-haspopup', 'true');
            tools.setAttribute('aria-expanded', 'false');
            const add = makeButton('dsh-mobile-new', '新建会话', 'new');
            const appSettings = makeButton('dsh-mobile-app-settings', '应用设置', null);
            appSettings.innerHTML = upstreamSettingsIcon();
            menu.addEventListener('click', () => {
              if (UI_MODE === 'mobile') toggleMobileSidebar();
              else { try { findSidebarToggle()?.click(); } catch (_) {} }
            });
            tools.addEventListener('click', toggleToolsPanel);
            add.addEventListener('click', () => {
              const target = findNewSession();
              if (target) target.click();
            });
            appSettings.addEventListener('click', () => {
              try { window.androidBridge && window.androidBridge.openAppSettings(BRIDGE_CAP); } catch (_) {}
            });
            actions.append(tools, add, appSettings);
            bar.append(menu, title, actions);
            document.body.appendChild(bar);
          }
          installToolsPanel();
          let scrim = document.getElementById(SCRIM_ID);
          if (!scrim) {
            scrim = document.createElement('div');
            scrim.id = SCRIM_ID;
            scrim.addEventListener('click', closeSidebar);
            document.body.appendChild(scrim);
          }
        };

        const findConfigButton = () => {
          for (const dialog of document.querySelectorAll('[role="dialog"], [aria-modal="true"]')) {
            const match = Array.from(dialog.querySelectorAll('button')).find((el) => {
              const text = (el.textContent || '').trim();
              return text === '打开配置文件' || /open config/i.test(text);
            });
            if (match) return match;
          }
          return null;
        };

        const wireConfig = () => {
          const original = findConfigButton();
          if (!original || original.dataset.dshAndroidNative === '1') return original;
          const replacement = original.cloneNode(true);
          replacement.dataset.dshAndroidNative = '1';
          replacement.addEventListener('click', (event) => {
            event.preventDefault();
            event.stopPropagation();
            try { window.androidBridge && window.androidBridge.openConfigEditor(BRIDGE_CAP); } catch (_) {}
          }, true);
          original.replaceWith(replacement);
          return replacement;
        };

        const wireComposerImport = () => {
          const cards = Array.from(document.querySelectorAll('[data-composer-card]'));
          for (const card of cards) {
            const fileInput = card.querySelector('input[type="file"][multiple]');
            const tools = fileInput && fileInput.parentElement;
            if (!tools) continue;
            if (tools.querySelector('.' + COMPOSER_IMPORT_CLASS)) continue;

            const command = Array.from(tools.children).find((el) =>
              el instanceof HTMLButtonElement && el.getAttribute('aria-haspopup') === 'listbox');
            const button = command
              ? command.cloneNode(false)
              : document.createElement('button');
            button.type = 'button';
            button.classList.add(COMPOSER_IMPORT_CLASS);
            button.removeAttribute('aria-haspopup');
            button.removeAttribute('aria-expanded');
            button.removeAttribute('disabled');
            button.setAttribute('aria-label', '选择文件（外部或私有工作区）');
            button.setAttribute('title', '选择文件（外部或私有工作区）');
            button.innerHTML = icon('import');
            button.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              try { fileInput.click(); } catch (_) {}
            }, true);

            if (fileInput.nextSibling) tools.insertBefore(button, fileInput.nextSibling);
            else tools.appendChild(button);
          }
        };

        const commonAncestor = (nodes, stop) => {
          if (!nodes.length) return null;
          let current = nodes[0].parentElement;
          while (current && current !== stop) {
            if (nodes.every((node) => current.contains(node))) return current;
            current = current.parentElement;
          }
          return null;
        };

        const findSettingsParts = () => {
          // DSH 0.2.2 SettingsRoot owns only this modal. A third-party plugin
          // may legitimately render its own dialog with "Models"/"Plugins"
          // tabs; never tag, restyle or insert a native Skills row into it.
          // This is an upstream structural marker, not a locale-dependent
          // guess based on the plugin's labels.
          for (const modal of document.querySelectorAll('[data-shortcut-modal="settings"][role="dialog"][aria-modal="true"]')) {
            const nav = modal.querySelector('nav');
            if (!nav) continue;
            const navButtons = Array.from(nav.querySelectorAll('button')).filter((button) => {
              if (button.id === SKILL_NAV_ID) return false;
              const value = ((button.textContent || '') + ' ' + (button.getAttribute('aria-label') || '')).trim();
              return ['通用设置', '模型', '内置插件', '插件', 'Agent 预设', '规则设定', '规则设置', '已归档会话',
                'General', 'Models', 'Built-in plugins', 'Plugins', 'Agent presets', 'Rules', 'Rule settings', 'Archived sessions'].some((name) =>
                  value === name || value.startsWith(name + ' '));
            });
            if (navButtons.length < 2) continue;
            const navList = commonAncestor(navButtons, nav);
            // DSH 0.2.2 SettingsRoot has exactly FOUR sibling grid seats:
            // navTitle, nav, header, options. The old adapter selected the
            // first non-nav child (navTitle) as "content", stretching the title
            // into the entire viewport and losing the actual plugin options.
            const children = Array.from(modal.children);
            const navIndex = children.indexOf(nav);
            if (navIndex < 1 || !navList) continue;
            const navTitle = children[navIndex - 1];
            const header = children[navIndex + 1];
            const content = children[navIndex + 2];
            if (!navTitle || !header || !content) continue;
            if (content.id === SKILL_PANEL_ID || header === content) continue;
            return { modal, nav, navTitle, navButtons, navList, header, content };
          }
          return null;
        };

        const tagSettings = () => {
          document.querySelectorAll('[data-dsh-mobile-settings-host-ancestor]').forEach((node) => {
            node.removeAttribute('data-dsh-mobile-settings-host-ancestor');
          });
          const parts = findSettingsParts();
          if (!parts) return null;
          const { modal, nav, navTitle, navList, header, content } = parts;
          modal.setAttribute('data-dsh-mobile-settings-dialog', '');
          const overlay = modal.parentElement;
          if (overlay) {
            overlay.setAttribute('data-dsh-mobile-settings-overlay', '');
            let ancestor = overlay.parentElement;
            while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
              ancestor.setAttribute('data-dsh-mobile-settings-host-ancestor', '');
              ancestor = ancestor.parentElement;
            }
          }
          nav.setAttribute('data-dsh-mobile-settings-nav', '');

          navTitle.setAttribute('data-dsh-mobile-settings-nav-title', '');
          navList.setAttribute('data-dsh-mobile-settings-nav-list', '');
          header.setAttribute('data-dsh-mobile-settings-header', '');
          content.setAttribute('data-dsh-mobile-settings-content', '');
          content.setAttribute('data-dsh-mobile-settings-options', '');

          // Upstream leaves the settings options scroller mounted when a
          // section changes. A long inventory can otherwise open the next
          // section halfway down, looking like another giant blank area.
          // Reset only on real section switches, never on every DOM mutation.
          const selected = parts.navButtons.find(button =>
            button.hasAttribute('aria-current') ||
            button.getAttribute('aria-selected') === 'true' ||
            button.getAttribute('data-state') === 'active');
          const section = selected && selected.textContent.trim();
          if (section && modal.dataset.dshMobileSection !== section) {
            modal.dataset.dshMobileSection = section;
            content.scrollTop = 0;
          }
          return parts;
        };

        // DSH >=0.2.2 moved configurable plugin forms to the standalone
        // Plugins page. "Settings > Built-in plugins" is inventory-only.
        // Offer a real navigation to the upstream page, NOT a fake form or
        // the Android package installer, and preserve upstream save actions.
        const openOfficialPluginConfig = (parts) => {
          // The Android app gear and Settings > Built-in plugins both use
          // the same DSH Global panels navigation. Never duplicate a plugin
          // installer or special-case the settings inventory as a manager.
          const close = parts && parts.header.querySelector(':scope > button:last-of-type');
          if (close) close.click();
          queueMicrotask(() => openDshSurface(
            DSH_SURFACE_DEFS.find((surface) => surface.id === 'plugins'),
            () => window.alert('DSH 插件页面尚未就绪，请确认运行时已升级且插件管理组件已加载。')
          ));
          return true;
        };

        window.__dshOpenOfficialPlugins = () => openOfficialPluginConfig(findSettingsParts());

        const syncOfficialPluginConfigLink = (parts) => {
          if (!parts) return;
          const selected = parts.navButtons.some((button) => {
            const label = ((button.textContent || '') + ' ' +
              (button.getAttribute('aria-label') || '')).toLowerCase();
            return (label.includes('插件') || label.includes('plugins')) &&
              (button.hasAttribute('aria-current') ||
                button.getAttribute('aria-selected') === 'true' ||
                button.getAttribute('data-state') === 'active');
          });
          let button = parts.header.querySelector('[data-dsh-mobile-plugin-config-link]');
          if (!selected) { if (button) button.remove(); return; }
          if (!button) {
            button = document.createElement('button');
            button.type = 'button';
            button.setAttribute('data-dsh-mobile-plugin-config-link', '');
            button.addEventListener('click', () => {
              const current = findSettingsParts();
              if (current) openOfficialPluginConfig(current);
            });
            // Before the upstream close button, after its action controls.
            const close = parts && parts.header.querySelector(':scope > button:last-of-type');
            if (close) close.before(button);
            else parts.header.appendChild(button);
          }
          const zh = (document.documentElement.lang || navigator.language || '')
            .toLowerCase().startsWith('zh');
          button.textContent = zh ? '插件配置' : 'Configure plugins';
          button.setAttribute('aria-label', button.textContent);
        };

        let skillSettingsActive = false;

        const readSkills = () => {
          try {
            const raw = window.androidBridge && window.androidBridge.listSkills(BRIDGE_CAP);
            return JSON.parse(raw || '{"ok":false,"error":"Android bridge unavailable"}');
          } catch (error) {
            return { ok: false, error: String(error) };
          }
        };

        const renderSkillSettings = (panel) => {
          if (!panel) return;
          const zh = (document.documentElement.lang || navigator.language || '').toLowerCase().startsWith('zh');
          const result = readSkills();
          panel.replaceChildren();

          const head = document.createElement('div');
          head.className = 'dsh-skill-head';
          const copy = document.createElement('div');
          const title = document.createElement('h2');
          title.className = 'dsh-skill-title';
          title.textContent = zh ? 'Skill 管理' : 'Skills';
          const subtitle = document.createElement('p');
          subtitle.className = 'dsh-skill-subtitle';
          subtitle.textContent = zh
            ? '管理 DSH_HOME/skills。导入不会修改插件、聊天记录、模型 Key 或其他设置。'
            : 'Manage DSH_HOME/skills without changing plugins, conversations, credentials, or other settings.';
          copy.append(title, subtitle);

          const actions = document.createElement('div');
          actions.className = 'dsh-skill-actions';
          const refresh = document.createElement('button');
          refresh.type = 'button';
          refresh.textContent = zh ? '刷新' : 'Refresh';
          refresh.addEventListener('click', () => renderSkillSettings(panel));
          const install = document.createElement('button');
          install.type = 'button';
          install.dataset.primary = '1';
          install.textContent = zh ? '导入 Skill' : 'Import Skill';
          install.addEventListener('click', () => {
            try { window.androidBridge && window.androidBridge.openSkillImporter(BRIDGE_CAP); } catch (_) {}
          });
          actions.append(refresh, install);
          head.append(copy, actions);
          panel.appendChild(head);

          if (!result || !result.ok) {
            const error = document.createElement('p');
            error.className = 'dsh-skill-error';
            error.textContent = (zh ? '读取 Skill 失败：' : 'Failed to read Skills: ') + ((result && result.error) || 'unknown error');
            panel.appendChild(error);
            return;
          }

          const rows = Array.isArray(result.skills) ? result.skills : [];
          const collections = Array.isArray(result.collections) ? result.collections : [];
          if (!rows.length && !collections.length) {
            const empty = document.createElement('p');
            empty.className = 'dsh-skill-empty';
            empty.textContent = zh ? '尚未安装用户 Skill。' : 'No user Skills installed.';
            panel.appendChild(empty);
            return;
          }

          const byStorageKey = new Map(rows.map((skill) => [String(skill.storageKey || ''), skill]));
          const groupedKeys = new Set();
          const list = document.createElement('div');
          list.className = 'dsh-skill-list';

          const createSkillCard = (skill) => {
            const card = document.createElement('div');
            card.className = 'dsh-skill-card';
            if (skill.invalid) card.dataset.invalid = '1';

            const body = document.createElement('div');
            const name = document.createElement('div');
            name.className = 'dsh-skill-name';
            name.textContent = skill.name || '(unnamed)';
            const description = document.createElement('div');
            description.className = 'dsh-skill-description';
            description.textContent = skill.invalid
              ? ((zh ? '无效 Skill：' : 'Invalid Skill: ') + (skill.error || 'unknown error'))
              : (skill.description || '');
            body.append(name, description);

            if (!skill.invalid) {
              const badges = document.createElement('div');
              badges.className = 'dsh-skill-badges';
              const labels = [
                skill.format === 'bundle' ? (zh ? '目录包' : 'Bundle') : (zh ? '单文件' : 'Flat file'),
                skill.userInvocable === false ? (zh ? '用户不可调用' : 'No user invocation') : (zh ? '用户可调用' : 'User invocable'),
                skill.modelInvocable === false ? (zh ? '模型不可调用' : 'No model invocation') : (zh ? '模型可调用' : 'Model invocable')
              ];
              labels.forEach((label) => {
                const badge = document.createElement('span');
                badge.className = 'dsh-skill-badge';
                badge.textContent = label;
                badges.appendChild(badge);
              });
              body.appendChild(badges);
            }

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.dataset.danger = '1';
            remove.textContent = zh ? '删除' : 'Delete';
            remove.addEventListener('click', () => {
              const skillName = String(skill.name || '');
              const storageKey = String(skill.storageKey || skillName);
              if (!storageKey) return;
              const ok = window.confirm(zh ? ('确定删除 Skill “' + skillName + '”？') : ('Delete Skill "' + skillName + '"?'));
              if (!ok) return;
              try {
                const raw = window.androidBridge && window.androidBridge.deleteSkill(BRIDGE_CAP, storageKey);
                const deleted = JSON.parse(raw || '{"ok":false}');
                if (!deleted.ok) window.alert((zh ? '删除失败：' : 'Delete failed: ') + (deleted.error || 'unknown error'));
              } catch (error) {
                window.alert((zh ? '删除失败：' : 'Delete failed: ') + String(error));
              }
              renderSkillSettings(panel);
            });
            card.append(body, remove);
            return card;
          };

          collections.forEach((collection) => {
            const memberKeys = Array.isArray(collection.members) ? collection.members.map(String) : [];
            memberKeys.forEach((key) => groupedKeys.add(key));

            const folder = document.createElement('section');
            folder.className = 'dsh-skill-collection';

            const folderHead = document.createElement('div');
            folderHead.className = 'dsh-skill-collection-head';

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = 'dsh-skill-collection-toggle';
            toggle.textContent = '›';
            toggle.setAttribute('aria-expanded', 'false');

            const info = document.createElement('div');
            const folderTitle = document.createElement('div');
            folderTitle.className = 'dsh-skill-collection-title';
            folderTitle.textContent = '📁 ' + String(collection.displayName || collection.id || 'Skill Pack');
            const folderMeta = document.createElement('div');
            folderMeta.className = 'dsh-skill-collection-meta';
            folderMeta.textContent = (zh ? '压缩包集合 · ' : 'ZIP collection · ') + memberKeys.length + (zh ? ' 个 Skill' : ' Skills');
            info.append(folderTitle, folderMeta);

            const removeFolder = document.createElement('button');
            removeFolder.type = 'button';
            removeFolder.dataset.danger = '1';
            removeFolder.textContent = zh ? '删除文件夹' : 'Delete folder';
            removeFolder.addEventListener('click', () => {
              const id = String(collection.id || '');
              if (!id) return;
              const ok = window.confirm(
                zh
                  ? ('确定删除 Skill 文件夹“' + String(collection.displayName || id) + '”及其中的 Skill？')
                  : ('Delete Skill folder "' + String(collection.displayName || id) + '" and its Skills?')
              );
              if (!ok) return;
              try {
                const raw = window.androidBridge && window.androidBridge.deleteSkillCollection(BRIDGE_CAP, id);
                const deleted = JSON.parse(raw || '{"ok":false}');
                if (!deleted.ok) window.alert((zh ? '删除失败：' : 'Delete failed: ') + (deleted.error || 'unknown error'));
              } catch (error) {
                window.alert((zh ? '删除失败：' : 'Delete failed: ') + String(error));
              }
              renderSkillSettings(panel);
            });

            const folderBody = document.createElement('div');
            folderBody.className = 'dsh-skill-collection-body';
            folderBody.hidden = true;
            memberKeys.forEach((key) => {
              const skill = byStorageKey.get(key);
              if (skill) folderBody.appendChild(createSkillCard(skill));
            });

            toggle.addEventListener('click', () => {
              const open = folderBody.hidden;
              folderBody.hidden = !open;
              toggle.textContent = open ? '⌄' : '›';
              toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            });

            folderHead.append(toggle, info, removeFolder);
            folder.append(folderHead, folderBody);
            list.appendChild(folder);
          });

          rows.forEach((skill) => {
            const key = String(skill.storageKey || '');
            if (!groupedKeys.has(key)) list.appendChild(createSkillCard(skill));
          });

          panel.appendChild(list);
        };

        const hideNativeSettingsContent = (content) => {
          Array.from(content.children).forEach((child) => {
            if (child.id === SKILL_PANEL_ID) return;
            if (child.dataset.dshSkillDisplaySaved !== '1') {
              child.dataset.dshSkillDisplaySaved = '1';
              child.dataset.dshSkillPrevDisplay = child.style.display || '';
            }
            child.style.display = 'none';
          });
        };

        const restoreNativeSettingsContent = (content) => {
          Array.from(content.children).forEach((child) => {
            if (child.dataset.dshSkillDisplaySaved !== '1') return;
            child.style.display = child.dataset.dshSkillPrevDisplay || '';
            delete child.dataset.dshSkillPrevDisplay;
            delete child.dataset.dshSkillDisplaySaved;
          });
        };

        const deactivateSkillSettings = (parts) => {
          if (!skillSettingsActive && !document.getElementById(SKILL_PANEL_ID)) return;
          skillSettingsActive = false;
          const panel = document.getElementById(SKILL_PANEL_ID);
          if (panel) panel.remove();
          if (parts && parts.content) restoreNativeSettingsContent(parts.content);
          const skillButton = document.getElementById(SKILL_NAV_ID);
          if (skillButton) {
            skillButton.setAttribute('aria-selected', 'false');
            skillButton.removeAttribute('aria-current');
            if (skillButton.getAttribute('data-state') === 'active') skillButton.setAttribute('data-state', 'inactive');
          }
        };

        const activateSkillSettings = (parts) => {
          if (!parts) return;
          skillSettingsActive = true;

          let panel = document.getElementById(SKILL_PANEL_ID);
          if (!panel || panel.parentElement !== parts.content) {
            if (panel) panel.remove();
            panel = document.createElement('section');
            panel.id = SKILL_PANEL_ID;
            panel.setAttribute('aria-label', 'Skill management');
            parts.content.appendChild(panel);
          }
          hideNativeSettingsContent(parts.content);
          panel.style.display = 'block';

          parts.navButtons.forEach((button) => {
            button.removeAttribute('aria-current');
            if (button.hasAttribute('aria-selected')) button.setAttribute('aria-selected', 'false');
            if (button.hasAttribute('data-state')) button.setAttribute('data-state', 'inactive');
          });
          const skillButton = document.getElementById(SKILL_NAV_ID);
          if (skillButton) {
            skillButton.setAttribute('aria-selected', 'true');
            skillButton.setAttribute('aria-current', 'page');
            if (skillButton.hasAttribute('data-state')) skillButton.setAttribute('data-state', 'active');
          }
          renderSkillSettings(panel);
        };

        const installSkillSettings = () => {
          const parts = findSettingsParts();
          if (!parts) {
            skillSettingsActive = false;
            return;
          }

          let button = document.getElementById(SKILL_NAV_ID);
          if (!button) {
            const template = parts.navButtons.find((item) =>
              item.getAttribute('aria-selected') !== 'true' && !item.hasAttribute('aria-current')) || parts.navButtons[0];
            button = template.cloneNode(false);
            button.id = SKILL_NAV_ID;
            button.type = 'button';
            button.removeAttribute('aria-current');
            button.setAttribute('aria-selected', 'false');
            if (button.hasAttribute('data-state')) button.setAttribute('data-state', 'inactive');
            const zh = (document.documentElement.lang || navigator.language || '').toLowerCase().startsWith('zh');
            button.textContent = 'Skills';
            button.setAttribute('aria-label', zh ? 'Skill 管理' : 'Skills');
            button.addEventListener('click', (event) => {
              event.preventDefault();
              event.stopPropagation();
              const current = findSettingsParts();
              if (current) activateSkillSettings(current);
            }, true);
            parts.navList.appendChild(button);
          }

          parts.navButtons.forEach((nativeButton) => {
            if (nativeButton.dataset.dshSkillExitWired === '1') return;
            nativeButton.dataset.dshSkillExitWired = '1';
            nativeButton.addEventListener('click', () => {
              const current = findSettingsParts();
              deactivateSkillSettings(current || parts);
            }, true);
          });

          if (skillSettingsActive) {
            let panel = document.getElementById(SKILL_PANEL_ID);
            if (!panel || panel.parentElement !== parts.content) {
              if (panel) panel.remove();
              panel = document.createElement('section');
              panel.id = SKILL_PANEL_ID;
              panel.setAttribute('aria-label', 'Skill management');
              parts.content.appendChild(panel);
              renderSkillSettings(panel);
            }
            hideNativeSettingsContent(parts.content);
            panel.style.display = 'block';
          }
        };

        const sync = () => {
          ensureViewport();
          installStyles();
          installMobileChrome();
          if (UI_MODE === 'mobile') {
            resolveFrame();
            const parts = tagSettings();
            syncOfficialPluginConfigLink(parts);
          } else {
            ROOT.removeAttribute('data-dsh-mobile-sidebar-open');
          }
          installSkillSettings();
          wireComposerImport();
          void syncActiveWorkspace();
          // Do not duplicate upstream plugin management with Android UI.
          wireConfig();
        };

        let pending = false;
        const schedule = () => {
          if (pending) return;
          pending = true;
          requestAnimationFrame(() => { pending = false; sync(); });
        };
        const relevantSelector = [
          '[role="dialog"]', '[aria-modal="true"]', '[data-composer-card]',
          'nav', 'button[aria-current]', 'button[aria-selected]',
          '[data-sidebar-collapsed]', '[data-state="active"]'
        ].join(',');
        const mutationRelevant = (mutation) => {
          const target = mutation.target instanceof Element ? mutation.target : null;
          if (mutation.type === 'attributes') {
            return !!target && (target.matches(relevantSelector) || !!target.closest('[role="dialog"], nav, [data-composer-card]'));
          }
          const nodes = [...mutation.addedNodes, ...mutation.removedNodes];
          return nodes.some((node) => {
            if (!(node instanceof Element)) return false;
            return node.matches(relevantSelector) || !!node.querySelector(relevantSelector);
          });
        };
        window.addEventListener('dsh-android-skills-changed', () => {
          const panel = document.getElementById(SKILL_PANEL_ID);
          if (panel && skillSettingsActive) renderSkillSettings(panel);
        });

        const observer = new MutationObserver((mutations) => {
          if (mutations.some(mutationRelevant)) schedule();
        });
        observer.observe(document.body || document.documentElement, {
          childList: true, subtree: true, attributes: true,
          attributeFilter: ['aria-current', 'aria-selected', 'data-sidebar-collapsed', 'data-state']
        });
        // No polling and no message-body text scans. Streaming conversation DOM
        // changes that do not touch app-shell/settings/composer structures are
        // ignored, avoiding a sync/layout pass on every generated token.
        document.addEventListener('click', schedule, true);
        window.addEventListener('resize', schedule, { passive: true });
        window.addEventListener('popstate', () => { schedule(); void syncActiveWorkspace(); }, { passive: true });
        window.addEventListener('hashchange', () => { schedule(); void syncActiveWorkspace(); }, { passive: true });
        sync();
      })();
    """.trimIndent()
    try { view.evaluateJavascript(script, null) } catch (_: Throwable) {}
  }

  private var sessionUiRecoveryAttempts = 0
  private var lastSessionUiRecoveryAt = 0L
  private var lastSessionUiRecoveryHostCount = 0

  private fun handleSessionUiMismatch(hostCount: Int) {
    if (isFinishing || isDestroyed || hostCount <= 0) return
    if (!isEngineSource(webView?.url ?: "") || profileMutationRunning.get()) return
    val now = android.os.SystemClock.elapsedRealtime()
    // Bounded across a single Activity, including repeated WebView reloads.
    // Preserve user edits: no recovery when the composer holds a draft.
    if (sessionUiRecoveryAttempts >= 2 || now - lastSessionUiRecoveryAt < 120_000L) return
    sessionUiRecoveryAttempts++
    lastSessionUiRecoveryAt = now
    lastSessionUiRecoveryHostCount = hostCount
    Log.w("DSH-Workspace", "Host reports $hostCount sessions but Workspace sidebar remains empty; mismatch $sessionUiRecoveryAttempts/2")
    // Never reload while the browser may own an active prompt or subagent.
    // A blank sidebar can occur concurrently with a running conversation.
    // Browser reload cancels in-flight fetch/stream requests, producing the
    // session/prompt gateway/internal failure seen during live tool execution.
    // Keep the page and draft intact; offer explicit user-directed resync.
    android.widget.Toast.makeText(
      this,
      "会话列表同步异常（Host 有 $hostCount 条记录）。可在应用设置中手动同步。",
      android.widget.Toast.LENGTH_LONG,
    ).show()
  }

  private fun installSessionUiRecoveryWatch(view: WebView) {
    if (!isEngineSource(view.url ?: "")) return
    val code = try {
      assets.open("dsh-session-ui-recovery.js").bufferedReader(Charsets.UTF_8).use { it.readText() }
    } catch (t: Throwable) {
      Log.w("DSH-Workspace", "Session UI watchdog unavailable", t)
      return
    }
    val marker = "/*__DSH_SESSION_UI_CAP__*/"
    if (!code.contains(marker)) return
    val script = code.replace(marker, jsString(bridgeCapability))
    view.evaluateJavascript(script, null)
  }

  /**
   * Native multi-select browser for files and directories.
   *
   * Android SAF supports multi-select files but OpenDocumentTree is single-tree
   * only. For true multi-folder selection we use direct shared-storage access
   * and keep selections across directory navigation. Symlinks are excluded.
   */
  private fun showWorkspaceBulkImportPicker() {
    val workspace = currentWritableWorkspacePath()
    if (workspace == null) {
      showSimpleMessage(
        "没有当前工作目录",
        "请先在 DSH 中打开一个工作区。手机文件和文件夹只会复制到当前工作目录，不会创建、替换或切换工作区。",
      )
      return
    }
    showWorkspaceBulkImportPicker(workspace)
  }

  private fun showWorkspaceBulkImportPicker(workspace: String) {
    if (Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
      android.app.AlertDialog.Builder(this)
        .setTitle("需要文件访问权限")
        .setMessage("多选文件夹需要直接读取共享存储。请先授予“所有文件访问权限”，再重新打开批量导入。")
        .setNegativeButton("取消", null)
        .setPositiveButton("前往授权") { _, _ -> requestWorkspaceStorageAccess() }
        .show()
      return
    }
    if (Build.VERSION.SDK_INT < 30 && !hasLegacyStoragePermission()) {
      requestLegacyStoragePermission()
      showSimpleMessage("需要存储权限", "授权后请重新打开“复制手机文件 / 文件夹”。")
      return
    }

    @Suppress("DEPRECATION")
    val storageRoot = try {
      Environment.getExternalStorageDirectory().canonicalFile
    } catch (_: Throwable) {
      java.io.File("/storage/emulated/0")
    }
    if (!storageRoot.isDirectory || !storageRoot.canRead()) {
      showSimpleMessage("共享存储不可访问", storageRoot.absolutePath)
      return
    }

    val density = resources.displayMetrics.density
    val selected = LinkedHashMap<String, java.io.File>()
    var current = storageRoot

    val outer = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding((12 * density).toInt(), (4 * density).toInt(), (12 * density).toInt(), 0)
    }
    val pathLabel = TextView(this).apply {
      textSize = 12f
      setTextIsSelectable(true)
      setPadding(0, (4 * density).toInt(), 0, (6 * density).toInt())
    }
    val selectedLabel = TextView(this).apply {
      textSize = 12f
      setPadding(0, 0, 0, (6 * density).toInt())
    }
    val up = Button(this).apply { text = "上一级" }
    val list = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    val scroller = android.widget.ScrollView(this).apply {
      isFillViewport = true
      addView(list)
      layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, (420 * density).toInt())
    }
    outer.addView(pathLabel)
    outer.addView(selectedLabel)
    outer.addView(up)
    outer.addView(scroller)

    lateinit var renderDirectory: () -> Unit
    renderDirectory = {
      val canonicalCurrent = try { current.canonicalFile } catch (_: Throwable) { storageRoot }
      current = if (canonicalCurrent.path == storageRoot.path ||
        canonicalCurrent.path.startsWith(storageRoot.path + java.io.File.separator)) canonicalCurrent else storageRoot

      pathLabel.text = current.absolutePath
      selectedLabel.text = "已选择 ${selected.size} 项"
      up.isEnabled = current != storageRoot
      list.removeAllViews()

      val children = try {
        current.listFiles()?.asSequence()
          ?.filter { it.exists() && !java.nio.file.Files.isSymbolicLink(it.toPath()) }
          ?.sortedWith(compareBy<java.io.File>({ !it.isDirectory }, { it.name.lowercase() }))
          ?.toList().orEmpty()
      } catch (_: Throwable) { emptyList() }

      if (children.isEmpty()) {
        list.addView(TextView(this).apply {
          text = "此目录为空或不可读取"
          textSize = 13f
          setPadding(8, 16, 8, 16)
        })
      } else {
        children.take(1200).forEach { child ->
          val canonical = try { child.canonicalFile } catch (_: Throwable) { child.absoluteFile }
          val key = canonical.absolutePath
          val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = android.view.Gravity.CENTER_VERTICAL
            setPadding(0, (2 * density).toInt(), 0, (2 * density).toInt())
          }
          val check = android.widget.CheckBox(this).apply {
            isChecked = selected.containsKey(key)
            contentDescription = "选择 ${child.name}"
            setOnCheckedChangeListener { _, checked ->
              if (checked) selected[key] = canonical else selected.remove(key)
              selectedLabel.text = "已选择 ${selected.size} 项"
            }
          }
          val name = TextView(this).apply {
            text = (if (child.isDirectory) "📁 " else "📄 ") + child.name
            textSize = 14f
            isClickable = true
            isFocusable = true
            setPadding((6 * density).toInt(), (10 * density).toInt(), (4 * density).toInt(), (10 * density).toInt())
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            setOnClickListener {
              if (child.isDirectory) {
                current = canonical
                renderDirectory()
              } else {
                check.isChecked = !check.isChecked
              }
            }
          }
          row.addView(check)
          row.addView(name)
          list.addView(row)
        }
        if (children.size > 1200) {
          list.addView(TextView(this).apply {
            text = "当前目录项目过多，仅显示前 1200 项。可进入更具体的子目录后继续选择。"
            textSize = 12f
            setPadding(8, 12, 8, 12)
          })
        }
      }
    }

    up.setOnClickListener {
      val parent = current.parentFile ?: storageRoot
      current = if (parent.path == storageRoot.path ||
        parent.path.startsWith(storageRoot.path + java.io.File.separator)) parent else storageRoot
      renderDirectory()
    }

    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle("批量导入到工作区")
      .setMessage("勾选任意文件或文件夹；点击文件夹名称可进入目录。选择会跨目录保留。")
      .setView(outer)
      .setNegativeButton("取消", null)
      .setPositiveButton("导入", null)
      .create()

    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        if (selected.isEmpty()) {
          showSimpleMessage("尚未选择内容", "请至少勾选一个文件或文件夹。")
          return@setOnClickListener
        }
        val sources = selected.values.toList()
        dialog.dismiss()
        importFilesystemItemsIntoWorkspace(workspace, sources)
      }
    }
    renderDirectory()
    dialog.show()
  }

  /**
   * Phone file import is a copy into the already-selected DSH working
   * directory. It is deliberately not a workspace picker: choosing a phone file
   * must never replace or create a workspace.
   */
  private fun showWorkspaceImportDialog() {
    val workspace = currentWritableWorkspacePath()
    if (workspace == null) {
      pendingWorkspaceImportPath = null
      showSimpleMessage(
        "没有当前工作目录",
        "请先在 DSH 中打开一个工作区。手机文件只会复制到当前工作目录，不会创建、替换或切换工作区。",
      )
      return
    }
    pendingWorkspaceImportPath = workspace
    workspaceFilePicker.launch(arrayOf("*/*"))
  }

  /** Resolve the remembered DSH workspace without mutating workspace state. */
  private fun currentWritableWorkspacePath(): String? {
    val remembered = ShellState.lastWorkspacePath(this) ?: return null
    return try {
      val root = java.io.File(remembered).canonicalFile
      if (root.isDirectory && root.canWrite()) root.absolutePath else null
    } catch (_: Throwable) {
      null
    }
  }

  /** Handle Android share-sheet SEND/SEND_MULTIPLE as workspace imports. */
  private fun handleIncomingShare(source: Intent?) {
    val action = source?.action ?: return
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
    @Suppress("DEPRECATION")
    val extraUris: List<Uri> = when (action) {
      Intent.ACTION_SEND -> listOfNotNull(source.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
      Intent.ACTION_SEND_MULTIPLE -> source.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)?.toList().orEmpty()
      else -> emptyList()
    }
    val clipUris = buildList {
      val clip = source.clipData
      if (clip != null) for (i in 0 until clip.itemCount) clip.getItemAt(i).uri?.let(::add)
    }
    val uris = (extraUris + clipUris).distinctBy { it.toString() }
    // Prevent recreation from replaying the same external share.
    source.action = null
    if (uris.isEmpty()) return
    val workspace = currentWritableWorkspacePath()
    if (workspace.isNullOrBlank()) {
      showSimpleMessage(
        "无法导入到 DSH",
        "当前没有可写工作目录。请先打开 DSH 工作区，再从系统分享文件到 DSH。",
      )
      return
    }
    val readable = uris.filter { persistImportReadPermission(it) }
    if (readable.isEmpty()) {
      showSimpleMessage("无法读取共享文件", "系统没有授予可用的文件读取权限。")
      return
    }
    android.app.AlertDialog.Builder(this)
      .setTitle("复制到当前 DSH 工作区")
      .setMessage("将 ${readable.size} 个文件复制到：\n$workspace")
      .setNegativeButton("取消", null)
      .setPositiveButton("复制") { _, _ -> importFilesIntoWorkspace(workspace, readable) }
      .show()
  }

  private data class WorkspaceFolderCopyState(
    var entries: Int = 0,
  )

  /** Copy selected physical files/directories into the current workspace. */
  private fun importFilesystemItemsIntoWorkspace(workspacePath: String, sources: List<java.io.File>) {
    Thread {
      val imported = mutableListOf<String>()
      val failures = mutableListOf<String>()
      var canonicalRoot: java.io.File? = null
      try {
        val root = java.io.File(workspacePath).canonicalFile
        canonicalRoot = root
        if (!root.isDirectory) throw java.io.IOException("工作目录不存在：${root.absolutePath}")
        if (!root.canWrite()) throw java.io.IOException("工作目录不可写：${root.absolutePath}")

        val uniqueSources = sources
          .mapNotNull { try { it.canonicalFile } catch (_: Throwable) { null } }
          .distinctBy { it.absolutePath }
          .sortedBy { it.absolutePath.length }
        val normalized = uniqueSources.filter { candidate ->
          uniqueSources.none { ancestor ->
            ancestor != candidate && ancestor.isDirectory &&
              candidate.absolutePath.startsWith(ancestor.absolutePath + java.io.File.separator)
          }
        }

        for (source in normalized) {
          try {
            if (!source.exists()) throw java.io.IOException("来源不存在")
            if (java.nio.file.Files.isSymbolicLink(source.toPath())) throw java.io.IOException("拒绝导入符号链接")
            val srcPath = source.absolutePath
            val rootPath = root.absolutePath
            if (srcPath == rootPath || srcPath.startsWith(rootPath + java.io.File.separator)) {
              throw java.io.IOException("来源已经位于当前工作区")
            }
            if (source.isDirectory && rootPath.startsWith(srcPath + java.io.File.separator)) {
              throw java.io.IOException("不能导入包含当前工作区的上级目录")
            }

            if (source.isFile) {
              val temp = java.io.File(root, ".dsh-import-${java.util.UUID.randomUUID()}.tmp")
              try {
                source.inputStream().buffered(128 * 1024).use { input ->
                  temp.outputStream().buffered(128 * 1024).use { output ->
                    copyWithLimit(input, output, MAX_WORKSPACE_IMPORT_BYTES, "单个文件超过 2 GB 上限")
                  }
                }
                imported += publishWorkspaceImport(temp, root, sanitizeFilename(source.name)).name
              } catch (t: Throwable) {
                temp.delete()
                throw t
              }
            } else if (source.isDirectory) {
              val target = reserveUniqueDirectory(root, sanitizeFilename(source.name))
              try {
                val state = WorkspaceFolderCopyState()
                copyWorkspaceDirectoryTree(source, target, state, 0)
                imported += target.name + "/"
              } catch (t: Throwable) {
                target.deleteRecursively()
                throw t
              }
            } else {
              throw java.io.IOException("不支持的文件类型")
            }
          } catch (t: Throwable) {
            failures += "${source.name}：${t.message ?: t.javaClass.simpleName}"
          }
        }
      } catch (t: Throwable) {
        failures += (t.message ?: t.javaClass.simpleName)
      }

      runOnUiThread {
        if (imported.isNotEmpty()) notifyWorkspaceFilesImported(canonicalRoot?.absolutePath ?: workspacePath, imported)
        val summary = buildString {
          if (imported.isNotEmpty()) {
            append("已导入 ${imported.size} 项到：\n")
            append(canonicalRoot?.absolutePath ?: workspacePath)
            append("\n\n")
            append(imported.take(16).joinToString("\n"))
            if (imported.size > 16) append("\n…以及另外 ${imported.size - 16} 项")
          }
          if (failures.isNotEmpty()) {
            if (isNotEmpty()) append("\n\n")
            append("失败 ${failures.size} 项：\n")
            append(failures.take(10).joinToString("\n"))
            if (failures.size > 10) append("\n…")
          }
        }.ifBlank { "没有导入任何内容。" }
        showSimpleMessage(if (failures.isEmpty()) "工作区导入完成" else "工作区导入完成（部分失败）", summary)
      }
    }.start()
  }

  private fun copyWorkspaceDirectoryTree(
    source: java.io.File,
    target: java.io.File,
    state: WorkspaceFolderCopyState,
    depth: Int,
  ) {
    if (depth > MAX_WORKSPACE_IMPORT_DEPTH) throw java.io.IOException("文件夹层级超过 $MAX_WORKSPACE_IMPORT_DEPTH")
    val children = source.listFiles() ?: throw java.io.IOException("无法读取文件夹：${source.absolutePath}")
    for (child in children) {
      state.entries += 1
      if (state.entries > MAX_WORKSPACE_IMPORT_ENTRIES) throw java.io.IOException("文件夹项目超过 $MAX_WORKSPACE_IMPORT_ENTRIES 个")
      if (java.nio.file.Files.isSymbolicLink(child.toPath())) throw java.io.IOException("文件夹包含符号链接：${child.name}")
      val cleanName = sanitizeFilename(child.name)
      if (child.isDirectory) {
        val dir = reserveUniqueDirectory(target, cleanName)
        copyWorkspaceDirectoryTree(child, dir, state, depth + 1)
      } else if (child.isFile) {
        val temp = java.io.File(target, ".dsh-import-${java.util.UUID.randomUUID()}.tmp")
        try {
          child.inputStream().buffered(128 * 1024).use { input ->
            temp.outputStream().buffered(128 * 1024).use { output ->
              copyWithLimit(input, output, MAX_WORKSPACE_IMPORT_BYTES, "单个文件超过 2 GB 上限")
            }
          }
          publishWorkspaceImport(temp, target, cleanName)
        } catch (t: Throwable) {
          temp.delete()
          throw t
        }
      }
    }
  }

  private fun reserveUniqueDirectory(root: java.io.File, requestedName: String): java.io.File {
    val clean = sanitizeFilename(requestedName).ifBlank { "import-folder" }
    for (index in 0..9999) {
      val candidate = java.io.File(root, if (index == 0) clean else "$clean ($index)")
      if (candidate.mkdir()) return candidate
      if (!candidate.exists()) throw java.io.IOException("无法创建目录：${candidate.absolutePath}")
    }
    throw java.io.IOException("同名文件夹过多：$clean")
  }

  /**
   * Keep ACTION_OPEN_DOCUMENT / share-sheet content readable for the duration
   * of a background copy. Some providers do not offer persistable grants; in
   * that case probe the current transient grant and continue only if readable.
   */
  private fun persistImportReadPermission(uri: Uri): Boolean {
    if (uri.scheme != "content") return uri.scheme == "file"
    try {
      contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
    } catch (_: SecurityException) {
      // Provider may expose only a transient read grant; verify it below.
    } catch (_: UnsupportedOperationException) {
      // Non-DocumentsProvider content URI: transient grant may still be valid.
    } catch (_: Throwable) {
      // Fall through to a real read probe.
    }
    return try {
      contentResolver.openAssetFileDescriptor(uri, "r")?.use { true } ?: false
    } catch (_: Throwable) {
      false
    }
  }

  private fun releaseImportReadPermission(uri: Uri) {
    if (uri.scheme != "content") return
    try {
      contentResolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
    } catch (_: Throwable) {
      // The provider may have supplied only a transient grant.
    }
  }

  private fun importFilesIntoWorkspace(workspacePath: String, uris: List<Uri>) {
    Thread {
      val imported = mutableListOf<String>()
      val failures = mutableListOf<String>()
      var canonicalRoot: java.io.File? = null
      try {
        val root = java.io.File(workspacePath).canonicalFile
        canonicalRoot = root
        if (!root.exists() || !root.isDirectory) throw java.io.IOException("工作目录不存在：${root.absolutePath}")
        if (!root.canRead() || !root.canWrite()) throw java.io.IOException("工作目录不可读写：${root.absolutePath}")
        if (java.nio.file.Files.isSymbolicLink(java.io.File(workspacePath).toPath())) {
          throw java.io.IOException("拒绝通过符号链接作为工作目录导入")
        }

        for (uri in uris.distinctBy { it.toString() }) {
          try {
            val rawName = queryDisplayName(uri) ?: "import-${System.currentTimeMillis()}"
            val cleanName = sanitizeFilename(rawName)
            val temp = java.io.File(root, ".dsh-import-${java.util.UUID.randomUUID()}.tmp")
            try {
              contentResolver.openInputStream(uri)?.use { input ->
                temp.outputStream().buffered(128 * 1024).use { output ->
                  copyWithLimit(input, output, MAX_WORKSPACE_IMPORT_BYTES, "单个文件超过 2 GB 上限")
                }
              } ?: throw java.io.IOException("无法读取文件")
              val target = publishWorkspaceImport(temp, root, cleanName)
              imported += target.name
            } catch (t: Throwable) {
              temp.delete()
              throw t
            }
          } catch (t: Throwable) {
            val label = queryDisplayName(uri) ?: uri.lastPathSegment ?: "未知文件"
            failures += "$label：${t.message ?: t.javaClass.simpleName}"
          } finally {
            releaseImportReadPermission(uri)
          }
        }
      } catch (t: Throwable) {
        failures += (t.message ?: t.javaClass.simpleName)
      }

      runOnUiThread {
        if (imported.isNotEmpty()) {
          notifyWorkspaceFilesImported(canonicalRoot?.absolutePath ?: workspacePath, imported)
        }
        val summary = buildString {
          if (imported.isNotEmpty()) {
            append("已上传 ${imported.size} 个文件到当前工作目录：\n")
            append(canonicalRoot?.absolutePath ?: workspacePath)
            append("\n\n")
            append(imported.take(12).joinToString("\n"))
            if (imported.size > 12) append("\n…以及另外 ${imported.size - 12} 个文件")
          }
          if (failures.isNotEmpty()) {
            if (isNotEmpty()) append("\n\n")
            append("失败 ${failures.size} 个：\n")
            append(failures.take(8).joinToString("\n"))
            if (failures.size > 8) append("\n…")
          }
        }.ifBlank { "没有导入任何文件。" }
        showSimpleMessage(if (failures.isEmpty()) "导入完成" else "导入完成（部分失败）", summary)
      }
    }.start()
  }

  /**
   * Publish an imported temp file with no-overwrite semantics. A hard-link is
   * the ideal same-filesystem atomic publish. Android shared-storage FUSE may
   * reject hard links, so the fallback first reserves the final name with
   * createNewFile() before copying; an existing/concurrent file is never
   * replaced implicitly.
   */
  private fun publishWorkspaceImport(temp: java.io.File, root: java.io.File, requestedName: String): java.io.File {
    val clean = sanitizeFilename(requestedName)
    val dot = clean.lastIndexOf('.')
    val hasExt = dot > 0 && dot < clean.length - 1
    val stem = if (hasExt) clean.substring(0, dot) else clean
    val ext = if (hasExt) clean.substring(dot) else ""
    for (index in 0..9999) {
      val name = if (index == 0) clean else "$stem ($index)$ext"
      val candidate = java.io.File(root, name)
      try {
        java.nio.file.Files.createLink(candidate.toPath(), temp.toPath())
        if (!temp.delete()) {
          try { java.nio.file.Files.deleteIfExists(temp.toPath()) } catch (_: Throwable) {}
        }
        return candidate
      } catch (_: java.nio.file.FileAlreadyExistsException) {
        continue
      } catch (linkError: Throwable) {
        // Do not interpret an arbitrary I/O error as unsupported hard links.
        // Android emulated-storage FUSE commonly reports EACCES/EPERM/ENOTSUP,
        // but real disk failures must remain visible to the user.
        val reason = (linkError as? java.nio.file.FileSystemException)?.reason?.lowercase().orEmpty()
        val unsupportedLink = linkError is java.nio.file.AccessDeniedException ||
          listOf("operation not permitted", "permission denied", "not supported",
            "function not implemented", "cross-device link").any { reason.contains(it) }
        if (!unsupportedLink) throw linkError

        var created = false
        try {
          // CREATE_NEW is the exclusive reserve-and-open operation. The old
          // createNewFile() + outputStream() sequence reopened a pathname that
          // could be replaced between those calls.
          java.nio.channels.FileChannel.open(candidate.toPath(),
            java.nio.file.StandardOpenOption.CREATE_NEW,
            java.nio.file.StandardOpenOption.WRITE).use { channel ->
            created = true
            temp.inputStream().buffered(128 * 1024).use { input ->
              val output = java.nio.channels.Channels.newOutputStream(channel).buffered(128 * 1024)
              input.copyTo(output, 128 * 1024)
              output.flush()
            }
            channel.force(true)
          }
          if (!temp.delete()) {
            try { java.nio.file.Files.deleteIfExists(temp.toPath()) } catch (_: Throwable) {}
          }
          return candidate
        } catch (_: java.nio.file.FileAlreadyExistsException) {
          // A competing writer won this filename. Try the next unique name.
          continue
        } catch (copyError: Throwable) {
          if (created) candidate.delete()
          throw copyError
        }
      }
    }
    throw java.io.IOException("同名文件过多：$clean")
  }

  private fun notifyWorkspaceFilesImported(workspace: String, files: List<String>) {
    showTestNotification("文件已上传到工作目录", "${files.size} 个文件 · ${java.io.File(workspace).name}")
    val detail = org.json.JSONObject().apply {
      put("workspace", workspace)
      put("files", org.json.JSONArray(files))
    }.toString()
    try {
      webView?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('dsh-android-files-imported',{detail:$detail}));" +
          "window.dispatchEvent(new Event('focus'));",
        null,
      )
    } catch (_: Throwable) {}
  }

  /** Notify the injected Web settings page after a Skill mutation/import. */
  private fun notifySkillsChanged(resultJson: String) {
    val detail = try { org.json.JSONObject(resultJson).toString() } catch (_: Throwable) {
      org.json.JSONObject().put("ok", false).put("error", resultJson).toString()
    }
    try {
      webView?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('dsh-android-skills-changed',{detail:$detail}));",
        null,
      )
    } catch (_: Throwable) {}
  }

  /** Unified Android tool inventory: MCP declarations plus installed CLI tools. */
  private fun showExtendedToolManager() {
    Thread {
      val catalog = runCatching { org.json.JSONObject(engineManager.toolManagementCatalogJson()) }
        .getOrElse { org.json.JSONObject().put("ok", false).put("error", it.message ?: "无法读取工具目录") }
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        if (!catalog.optBoolean("ok")) {
          showSimpleMessage("工具目录", catalog.optString("error", "工具目录不可用"))
          return@runOnUiThread
        }
        val density = resources.displayMetrics.density
        val root = LinearLayout(this).apply {
          orientation = LinearLayout.VERTICAL
          setPadding((18*density).toInt(), (8*density).toInt(), (18*density).toInt(), (8*density).toInt())
        }
        root.addView(TextView(this).apply {
          text = "按已安装运行时扫描：MCP 显示脚本声明，并不代表已与运行中 Host 建立连接；命令行工具按实际安装的可执行文件显示。"
          textSize = 12f
        })
        val sections = listOf(
          Triple("协议工具 · MCP", "protocolTools", "mcp"),
          Triple("逆向工具 · MCP", "reverseTools", "mcp"),
          Triple("其他 mobile_tools · MCP", "otherMobileTools", "mcp"),
          Triple("基础工具 · basic_tools", "basicTools", "mcp"),
          Triple("协议与网络 · Termux", "cliProtocol", "cli"),
          Triple("逆向与调试 · Termux", "cliReverse", "cli"),
        )
        for ((label, key, kind) in sections) {
          val array = catalog.optJSONArray(key) ?: org.json.JSONArray()
          root.addView(Button(this).apply {
            text = "$label（${array.length()}）"
            setOnClickListener { showToolCatalogSection(label, array, kind) }
          })
        }
        val cliOther = catalog.optJSONObject("cliOther") ?: org.json.JSONObject()
        val categories = listOf("terminal", "files", "processes", "packages", "git", "network", "system")
        for (category in categories) {
          val array = cliOther.optJSONArray(category) ?: continue
          root.addView(Button(this).apply {
            text = "其他命令 · $category（${array.length()}）"
            setOnClickListener { showToolCatalogSection("其他命令 · $category", array, "cli") }
          })
        }
        root.addView(TextView(this).apply {
          text = "已发现 ${catalog.optInt("declaredTotal")} 条 MCP 工具声明和 ${catalog.optInt("cliTotal")} 个命令行工具；MCP 开关在上一级管理。"
          textSize = 12f
        })
        android.app.AlertDialog.Builder(this)
          .setTitle("协议 / 逆向 / 系统工具")
          .setView(android.widget.ScrollView(this).apply { addView(root) })
          .setNegativeButton("关闭", null)
          .show()
      }
    }.start()
  }

  private fun showToolCatalogSection(title: String, entries: org.json.JSONArray, kind: String) {
    val labels = ArrayList<String>(entries.length())
    val items = ArrayList<org.json.JSONObject>(entries.length())
    for (i in 0 until entries.length()) {
      val item = entries.optJSONObject(i) ?: continue
      val name = item.optString("name")
      if (name.isEmpty()) continue
      val desc = item.optString("description")
      labels += if (desc.isEmpty()) name else "$name · ${desc.take(70)}"
      items += item
    }
    if (items.isEmpty()) { showSimpleMessage(title, "当前运行时未发现此类工具。"); return }
    android.app.AlertDialog.Builder(this)
      .setTitle(title)
      .setItems(labels.toTypedArray()) { _, position ->
        val item = items[position]
        val name = item.optString("name")
        val description = item.optString("description", "命令行工具")
        val installed = kind == "cli"
        val message = if (installed)
          "已安装命令：$name\n\n可在 DSH 终端直接执行，或查看帮助与版本信息。"
        else
          "MCP 工具声明：$name\n来源：${item.optString("provider")}\n\n$description\n\n此处展示脚本声明；实际可用性取决于当前 DSH Host 的 MCP 连接状态。"
        val dialog = android.app.AlertDialog.Builder(this)
          .setTitle(name)
          .setMessage(message)
          .setNegativeButton("返回", null)
        if (installed) {
          dialog.setPositiveButton("查看命令帮助") { _, _ ->
            Thread {
              val result = engineManager.runMobileToolRequest("terminal", "$name --help", currentWritableWorkspacePath())
              runOnUiThread {
                if (!isFinishing && !isDestroyed) {
                  val obj = runCatching { org.json.JSONObject(result) }.getOrNull()
                  showSimpleMessage(name, obj?.optString("output")?.take(12000)
                    ?.takeIf { it.isNotBlank() } ?: obj?.optString("error", result)?.take(12000) ?: result.take(12000))
                }
              }
            }.start()
          }
        }
        dialog.show()
      }
      .setNegativeButton("关闭", null)
      .show()
  }

  /** Hand off only the reviewed draft to the trusted, empty DSH composer. Never submit. */
  private fun draftAnalysis(text: String) {
    val current = webView ?: error("会话页面未打开")
    check(isEngineSource(current.url ?: "") && text.length <= 16000)
    val draft = org.json.JSONObject.quote(text)
    val origin = org.json.JSONObject.quote(EngineProbe.ENGINE_URL)
    current.evaluateJavascript("""
      (() => {
        if (location.origin !== $origin) return false;
        const box = Array.from(document.querySelectorAll('[data-composer-card] textarea, [data-composer-card] [contenteditable="true"]'))
          .find(el => el.getClientRects().length && !el.disabled && !el.readOnly);
        if (!box || (box.value || box.textContent || '').trim()) return false;
        box.focus();
        if (box instanceof HTMLTextAreaElement) {
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(box,$draft);
          box.dispatchEvent(new Event('input',{bubbles:true}));
          return box.value.length > 0;
        }
        return document.execCommand('insertText',false,$draft);
      })()
    """.trimIndent()) { result ->
      if (!isFinishing && !isDestroyed && result != "true") {
        val preview = TextView(this).apply {
          this.text = text
          setTextIsSelectable(true)
          setPadding(36, 16, 36, 16)
        }
        android.app.AlertDialog.Builder(this).setTitle("未覆盖现有草稿，请复制到对话")
          .setView(android.widget.ScrollView(this).apply { addView(preview) })
          .setNegativeButton("关闭", null)
          .setPositiveButton("复制") { _, _ ->
            val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData.newPlainText("DSH 分析摘要", text))
          }.show()
      }
    }
  }

  private fun showMcpManager() {
    val density = resources.displayMetrics.density
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding((16 * density).toInt(), (8 * density).toInt(), (16 * density).toInt(), 0)
    }
    root.addView(TextView(this).apply {
      text = engineManager.mcpRuntimeSummary()
      textSize = 13f
      setPadding(0, 0, 0, (10 * density).toInt())
    })
    engineManager.mcpConfigurationIssue()?.let { issue ->
      root.addView(TextView(this).apply { text = issue; textSize = 12f })
    }
    root.addView(Button(this).apply {
      text = "查看协议 / 逆向 / 系统工具目录"
      setOnClickListener { showExtendedToolManager() }
    })

    lateinit var dialog: android.app.AlertDialog
    root.addView(Button(this).apply {
      text = if (engineManager.mcpToolboxEnabled()) "关闭内置 mobile_tools" else "启用内置 mobile_tools"
      setOnClickListener {
        val target = !engineManager.mcpToolboxEnabled()
        dialog.dismiss()
        runProfileMutation("正在应用 MCP 工具箱配置…") { engineManager.setMcpToolboxEnabled(target) }
      }
    })

    engineManager.listMcpServers().forEach { server ->
      // Endpoint queries and launch arguments can contain account-specific data.
      val target = if (server.transport == McpConfigManager.HTTP) {
        runCatching { Uri.parse(server.url).host }.getOrNull() ?: "HTTP"
      } else java.io.File(server.command).name
      root.addView(TextView(this).apply {
        text = (if (server.enabled) "● " else "○ ") + server.serverName + "\n" + server.transport + " · " + target
        textSize = 13f
        setTextIsSelectable(true)
        setPadding(0, (12 * density).toInt(), 0, (4 * density).toInt())
      })
      val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
      row.addView(Button(this).apply {
        text = if (server.enabled) "停用" else "启用"
        setOnClickListener {
          dialog.dismiss()
          runProfileMutation("正在更新 MCP…") { engineManager.setMcpServerEnabled(server.id, !server.enabled) }
        }
      }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
      if (server.enabled) row.addView(Button(this).apply {
        text = "检测目录"
        setOnClickListener {
          isEnabled = false
          text = "检测中…"
          Thread {
            val message = runCatching { engineManager.probeMcpServer(server) }
              .getOrDefault("检测失败，请检查组件与配置")
            runOnUiThread {
              isEnabled = true
              text = "检测目录"
              if (!isFinishing && !isDestroyed && dialog.isShowing) {
                showSimpleMessage(server.serverName + " · 目录检测", message)
              }
            }
          }.start()
        }
      }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
      row.addView(Button(this).apply {
        text = "删除"
        setOnClickListener {
          dialog.dismiss()
          runProfileMutation("正在删除 MCP…") { engineManager.removeMcpServer(server.id) }
        }
      }, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
      root.addView(row)
      root.addView(Button(this).apply {
        text = "超时设置 · 启动 " + formatSeconds(server.startupTimeoutMs) +
          " 秒 · 调用 " + formatSeconds(server.toolCallTimeoutMs) + " 秒"
        setOnClickListener { showMcpTimeouts(server, dialog) }
      })
    }

    root.addView(Button(this).apply {
      text = "添加 Streamable HTTP MCP"
      setOnClickListener { dialog.dismiss(); showMcpEditor(McpConfigManager.HTTP, "generic") }
    })
    root.addView(Button(this).apply {
      text = "添加本地 stdio MCP"
      setOnClickListener { dialog.dismiss(); showMcpEditor(McpConfigManager.STDIO, "generic") }
    })
    root.addView(Button(this).apply {
      text = "GitHub Actions 云端工具（官方远程 MCP）"
      setOnClickListener { dialog.dismiss(); showMcpEditor(McpConfigManager.HTTP, "github_actions") }
    })
    root.addView(Button(this).apply {
      text = "IDA MCP（远程）"
      setOnClickListener { dialog.dismiss(); showMcpEditor(McpConfigManager.HTTP, "ida") }
    })
    root.addView(TextView(this).apply {
      text = "IDA 本体运行在电脑端；填写电脑局域网 IP 或可达的 HTTPS MCP 地址。手机上的 127.0.0.1 只指向手机本身。"
      textSize = 12f
      setPadding(0, (6 * density).toInt(), 0, 0)
    })

    dialog = android.app.AlertDialog.Builder(this)
      .setTitle("MCP 工具")
      .setView(android.widget.ScrollView(this).apply { addView(root) })
      .setPositiveButton("完成", null)
      .create()
    dialog.show()
  }

  private fun formatSeconds(ms: Int) =
    java.math.BigDecimal.valueOf(ms.toLong(), 3).stripTrailingZeros().toPlainString()

  private fun showMcpTimeouts(server: McpServerConfig, owner: android.app.AlertDialog) {
    val pad = (20 * resources.displayMetrics.density).toInt()
    val form = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(pad, pad / 2, pad, 0)
    }
    fun field(label: String, ms: Int): android.widget.EditText {
      form.addView(TextView(this).apply { text = label })
      val input = android.widget.EditText(this).apply {
        inputType = android.text.InputType.TYPE_CLASS_NUMBER or android.text.InputType.TYPE_NUMBER_FLAG_DECIMAL
        filters = arrayOf(android.text.InputFilter.LengthFilter(7))
        setText(formatSeconds(ms))
        setSingleLine(true)
      }
      form.addView(input)
      return input
    }
    val start = field("启动和目录同步（1 至 12 秒）", server.startupTimeoutMs)
    val call = field("单次工具调用（1 至 300 秒）", server.toolCallTimeoutMs)
    form.addView(TextView(this).apply {
      text = "仅更改这项服务。独立目录检测最多等待 9 秒。应用更改会重启 DSH，请先完成进行中的任务。"
    })
    val editor = android.app.AlertDialog.Builder(this)
      .setTitle(server.serverName + " · 超时设置")
      .setView(android.widget.ScrollView(this).apply { addView(form) })
      .setNegativeButton("取消", null)
      .setNeutralButton("恢复默认值", null)
      .setPositiveButton("应用并重启", null).show()
    editor.getButton(android.content.DialogInterface.BUTTON_NEUTRAL).setOnClickListener {
      start.setText("12")
      call.setText("60")
    }
    fun read(input: android.widget.EditText, max: Int): Int? {
      val value = input.text.toString().trim().replace(',', '.')
      val result = if (Regex("""[0-9]{1,3}([.][0-9]{1,3})?""").matches(value)) {
        value.toBigDecimal().movePointRight(3).intValueExact()
      } else null
      if (result == null || result !in 1000..max) {
        input.error = "请填写 1 至 " + formatSeconds(max) + " 秒，最多三位小数"
        input.requestFocus()
        return null
      }
      return result
    }
    editor.getButton(android.content.DialogInterface.BUTTON_POSITIVE).setOnClickListener {
      val startMs = read(start, 12000) ?: return@setOnClickListener
      val callMs = read(call, 300000) ?: return@setOnClickListener
      editor.dismiss()
      if (startMs == server.startupTimeoutMs && callMs == server.toolCallTimeoutMs) return@setOnClickListener
      owner.dismiss()
      runProfileMutation("正在应用 MCP 超时设置…") {
        engineManager.setMcpServerTimeouts(server.id, startMs, callMs)
      }
    }
  }

  private fun showMcpEditor(transport: String, preset: String) {
    val isHttp = transport == McpConfigManager.HTTP
    val density = resources.displayMetrics.density
    val root = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding((16 * density).toInt(), (8 * density).toInt(), (16 * density).toInt(), 0)
    }
    if (preset == "ida") root.addView(TextView(this).apply {
      text = "连接电脑端 IDA MCP 服务。相同方式也可连接 Ghidra / Binary Ninja MCP bridge。"
      textSize = 12f
    })
    if (preset == "github_actions") root.addView(TextView(this).apply {
      text = "连接 GitHub 官方 Actions MCP：仅将 Actions 工具和日志放到云端。需拥有 Actions 权限的 GitHub Token；令牌加密保存在 Android Keystore。JADX、Ghidra、x86 和 Windows 分析由对应 Actions 工作流执行，不能在插件安装框填显示名称。"
      textSize = 12f
    })
    val name = android.widget.EditText(this).apply {
      hint = "工具命名空间"
      setSingleLine(true)
      setText(if (preset == "ida") "mobile_ida" else if (preset == "github_actions") "cloud_actions" else if (isHttp) "mobile_http" else "mobile_local")
    }
    root.addView(name)
    val primary = android.widget.EditText(this).apply {
      hint = if (isHttp) "http://192.168.1.100:端口/mcp" else "命令，例如 npx"
      setSingleLine(true)
      if (preset == "github_actions") setText("https://api.githubcopilot.com/mcp/x/actions")
    }
    root.addView(primary)
    val args = android.widget.EditText(this).apply {
      hint = "stdio 参数，每行一个"
      minLines = 3
      visibility = if (isHttp) View.GONE else View.VISIBLE
    }
    root.addView(args)
    val cwd = android.widget.EditText(this).apply {
      hint = "stdio 工作目录（可选）"
      setSingleLine(true)
      visibility = if (isHttp) View.GONE else View.VISIBLE
    }
    root.addView(cwd)
    val env = android.widget.EditText(this).apply {
      hint = "stdio 环境变量，每行 KEY=value（加密保存）"
      minLines = 2
      visibility = if (isHttp) View.GONE else View.VISIBLE
    }
    root.addView(env)
    val headers = android.widget.EditText(this).apply {
      hint = "HTTP Headers，每行 Header: value（加密保存）"
      minLines = 2
      visibility = if (isHttp) View.VISIBLE else View.GONE
    }
    root.addView(headers)
    val bearer = android.widget.CheckBox(this).apply {
      text = if (preset == "github_actions") "使用 GitHub Token（Actions:write）" else "使用 Bearer Token"
      isChecked = preset == "github_actions"
      visibility = if (isHttp) View.VISIBLE else View.GONE
    }
    root.addView(bearer)
    val token = android.widget.EditText(this).apply {
      hint = "Bearer Token"
      inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
      visibility = if (isHttp) View.VISIBLE else View.GONE
    }
    root.addView(token)

    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle(if (preset == "ida") "添加 IDA MCP" else "添加 MCP")
      .setView(android.widget.ScrollView(this).apply { addView(root) })
      .setNegativeButton("取消", null)
      .setPositiveButton("保存", null)
      .create()
    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        val serverName = name.text?.toString()?.trim().orEmpty()
        if (!Regex("""^[A-Za-z0-9_-]{1,32}$""").matches(serverName) || serverName in McpConfigManager.BUILTIN_NAMES) {
          name.error = "命名空间无效"; return@setOnClickListener
        }
        val value = primary.text?.toString()?.trim().orEmpty()
        if (value.isBlank()) { primary.error = "不能为空"; return@setOnClickListener }
        fun parseExtras(field: android.widget.EditText, delimiter: Char): Map<String, String>? {
          val out = linkedMapOf<String, String>()
          for (line in field.text?.toString().orEmpty().lineSequence()) {
            if (line.isBlank()) continue
            val at = line.indexOf(delimiter)
            if (at <= 0) { field.error = "每行必须包含名称与分隔符"; return null }
            val key = line.substring(0, at).trim()
            val secret = line.substring(at + 1).trim()
            if (key.isBlank() || secret.isEmpty() || key in out) {
              field.error = "名称重复或值为空"; return null
            }
            out[key] = secret
          }
          return out
        }
        val envValues = if (isHttp) emptyMap() else parseExtras(env, '=') ?: return@setOnClickListener
        val headerValues = if (isHttp) parseExtras(headers, ':') ?: return@setOnClickListener else emptyMap()
        if (isHttp && bearer.isChecked && headerValues.keys.any { it.equals("Authorization", ignoreCase = true) }) {
          headers.error = "Bearer 与 Authorization Header 不能同时设置"
          return@setOnClickListener
        }
        val server = McpServerConfig(
          id = java.util.UUID.randomUUID().toString(),
          serverName = serverName,
          transport = transport,
          command = if (isHttp) "" else value,
          args = if (isHttp) emptyList() else args.text?.toString()?.lines()?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty(),
          cwd = if (isHttp) "" else cwd.text?.toString()?.trim().orEmpty(),
          url = if (isHttp) value else "",
          bearerAuth = isHttp && bearer.isChecked,
          envKeys = envValues.keys.toList(),
          headerKeys = headerValues.keys.toList(),
          enabled = true,
          preset = preset,
        )
        val bearerToken = token.text?.toString()?.trim().orEmpty().takeIf { it.isNotBlank() }
        if (preset == "github_actions" && bearerToken.isNullOrBlank()) {
          token.error = "GitHub Actions MCP 需要授权令牌"; return@setOnClickListener
        }
        dialog.dismiss()
        runProfileMutation("正在应用 MCP 配置…") {
          engineManager.saveMcpServer(server, bearerToken, envValues, headerValues)
        }
      }
    }
    dialog.show()
  }

  /** Native Skills remain manageable while the isolated DSH profile is active. */
  private fun showNativeSkillManager() {
    Thread {
      val read = runCatching { org.json.JSONObject(skillManager.listJson()) }
        .getOrElse { org.json.JSONObject().put("ok", false).put("error", it.javaClass.simpleName) }
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        if (!read.optBoolean("ok")) {
          showSimpleMessage("Skill 列表读取失败", read.optString("error", "未知错误"))
          return@runOnUiThread
        }
        val array = read.optJSONArray("skills") ?: org.json.JSONArray()
        val keys = mutableListOf<String>()
        val titles = mutableListOf<String>()
        for (i in 0 until array.length()) {
          val row = array.optJSONObject(i) ?: continue
          val key = row.optString("storageKey")
          if (key.isBlank()) continue
          keys += key
          titles += row.optString("name", key) + if (row.optBoolean("invalid")) "（无效）" else ""
        }
        if (keys.isEmpty()) {
          showSimpleMessage("Skill 管理", "没有已安装的 Skill；可以通过上方的导入按钮添加。")
          return@runOnUiThread
        }
        android.app.AlertDialog.Builder(this@MainActivity)
          .setTitle("已安装 Skills · 选择要卸载的项目")
          .setItems(titles.toTypedArray()) { _, index ->
            val key = keys[index]
            android.app.AlertDialog.Builder(this@MainActivity)
              .setTitle("确认卸载 Skill")
              .setMessage("卸载 $key？仅删除选择的 Skill，其他安装包及设置不变。")
              .setNegativeButton("取消", null)
              .setPositiveButton("卸载") { _, _ ->
                runProfileMutation("正在卸载 Skill…") {
                  val result = org.json.JSONObject(skillManager.deleteJson(key))
                  PluginCommandResult(result.optBoolean("ok"), if (result.optBoolean("ok")) 0 else -1,
                    if (result.optBoolean("ok")) "已卸载 Skill：$key" else result.optString("error"))
                }
              }
              .show()
          }
          .setNegativeButton("取消", null)
          .show()
      }
    }.start()
  }

  /** Opens upstream DSH 0.2.2 plugin management and configuration. */
  private fun openOfficialPluginsPage() {
    webView?.evaluateJavascript(
      "(function(){return typeof window.__dshOpenOfficialPlugins==='function' && window.__dshOpenOfficialPlugins();})()",
    ) { result ->
      if (result != "true") {
        Log.w("dsh-plugin", "Official DSH Plugins navigation is not ready")
        if (!isFinishing && !isDestroyed) {
          showSimpleMessage("DSH 插件页面暂不可用",
            "官方 Plugins 导航尚未加载。请确认 DSH Web 运行时启动完成，并检查 Host 的插件客户端日志。")
        }
      }
    }
  }

  /** Configure an optional passphrase for the imported SSH private key. */
  private fun showSshPassphraseDialog(afterImport: Boolean) {
    val input = android.widget.EditText(this).apply {
      hint = "无口令请留空"
      setSingleLine(true)
      inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
    }
    val builder = android.app.AlertDialog.Builder(this)
      .setTitle(if (afterImport) "SSH 私钥已导入" else "SSH 私钥口令")
      .setMessage(
        if (afterImport) "私钥已保存为应用私有 HOME/.ssh/id_dsh。若密钥有口令，请在下方输入；口令会使用 Android Keystore 加密保存，仅在插件 Git/SSH 操作期间注入。"
        else "输入私钥口令。留空并保存会清除已保存口令；私钥文件本身不会删除。",
      )
      .setView(input)
      .setNegativeButton("取消", null)
      .setPositiveButton("保存", null)
    if (!afterImport) {
      builder.setNeutralButton("清除口令") { _, _ ->
        SecureCredentialStore.clearSshPassphrase(this)
        showSimpleMessage("已清除", "SSH 私钥口令已从 Android Keystore 凭据存储中清除。")
      }
    }
    val dialog = builder.create()
    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        try {
          SecureCredentialStore.saveSshPassphrase(this, input.text?.toString())
          dialog.dismiss()
          showSimpleMessage(
            "SSH 配置已保存",
            if (input.text.isNullOrEmpty()) "将按无口令私钥使用 HOME/.ssh/id_dsh。" else "私钥口令已加密保存，可用于 Git SSH 插件安装。",
          )
        } catch (t: Throwable) {
          input.error = t.message ?: "无法保存口令"
        }
      }
    }
    dialog.show()
  }

  /** Configure host-scoped HTTPS Git credentials for private plugin repositories. */
  private fun showGitHttpsCredentialDialog() {
    val density = resources.displayMetrics.density
    val current = SecureCredentialStore.gitCredential(this)
    val box = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding((20 * density).toInt(), (6 * density).toInt(), (20 * density).toInt(), 0)
    }
    val host = android.widget.EditText(this).apply {
      hint = "Git 主机，例如 github.com"
      setSingleLine(true)
      setText(current?.host ?: "github.com")
    }
    val username = android.widget.EditText(this).apply {
      hint = "用户名"
      setSingleLine(true)
      setText(current?.username ?: "x-access-token")
    }
    val token = android.widget.EditText(this).apply {
      hint = if (current == null) "Personal access token" else "重新输入 token 以保存/更新"
      setSingleLine(true)
      inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
    }
    box.addView(host)
    box.addView(username)
    box.addView(token)
    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle("私有 Git HTTPS 凭据")
      .setMessage("凭据只会响应所填主机的 Git HTTPS 认证提示，不写入 DSH profile、URL 或日志，并使用 Android Keystore 加密保存。")
      .setView(box)
      .setNegativeButton("取消", null)
      .setNeutralButton("清除凭据") { _, _ ->
        SecureCredentialStore.clearGitCredential(this)
        showSimpleMessage("已清除", "私有 Git HTTPS 凭据已删除。")
      }
      .setPositiveButton("保存", null)
      .create()
    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        try {
          SecureCredentialStore.saveGitCredential(
            this,
            host.text?.toString().orEmpty(),
            username.text?.toString().orEmpty(),
            token.text?.toString().orEmpty(),
          )
          dialog.dismiss()
          showSimpleMessage("已保存", "私有 Git HTTPS 凭据已加密保存，仅用于插件安装/更新。")
        } catch (t: Throwable) {
          token.error = t.message ?: "无法保存凭据"
        }
      }
    }
    dialog.show()
  }

  /** Built-in editor replacing Electron's "open config file" shell action. */
  private fun showConfigEditor() {
    val current = try { engineManager.readProfilePatch() } catch (t: Throwable) {
      showSimpleMessage("无法读取配置", t.message ?: t.javaClass.simpleName)
      return
    }
    val editor = android.widget.EditText(this).apply {
      setText(current)
      setSelection(text.length)
      textSize = 13f
      typeface = android.graphics.Typeface.MONOSPACE
      minLines = 18
      gravity = android.view.Gravity.TOP or android.view.Gravity.START
      inputType = android.text.InputType.TYPE_CLASS_TEXT or
        android.text.InputType.TYPE_TEXT_FLAG_MULTI_LINE or
        android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
      setHorizontallyScrolling(false)
      setPadding(24, 16, 24, 16)
    }
    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle("web / cordis.patch.yml")
      .setView(editor)
      .setNegativeButton("取消", null)
      .setPositiveButton("保存并应用", null)
      .create()
    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        val text = editor.text?.toString().orEmpty()
        dialog.dismiss()
        runProfileMutation("正在应用配置…") { engineManager.saveProfilePatch(text) }
      }
    }
    dialog.show()
  }

  /**
   * Desktop-like profile transaction boundary: stop the Host, mutate profile,
   * then start the same embedded Host and surface exact diagnostics.
   */
  /**
   * Recovery-screen safe mode is a persisted NEXT-BOOT choice, not a profile
   * mutation. A stuck old Node process must not prevent writing this preference.
   * If Android refuses to terminate that process, report the required system
   * force-stop instead of rolling the preference back to the broken profile.
   *
   * Normal in-Web settings still use runProfileMutation() to preserve the
   * transactional semantics of live settings changes.
   */
  /**
   * A reversible diagnostic: preserve every user MCP server and plugin file,
   * and omit only the Android-managed MCP launch overlay in normal mode.
   * Persist before stopping the old Node process so a system force-stop does
   * not undo this independent test.
   */
  /** Reproduce the normal HOME boot with only shipped Web bundles. No user
   * web profile or installed third-party bundle is modified or uninstalled. */
  private fun switchOfficialOnlyDiagnostic(enabled: Boolean) {
    if (engineFlowRunning.get() || !profileMutationRunning.compareAndSet(false, true)) {
      showSimpleMessage("操作进行中", "请先结束当前引擎操作")
      return
    }
    EngineManager.beginMaintenance()
    showStartingState("正在准备原数据目录的官方组件对照启动…",
      "只新增隔离测试 Profile；原 web、会话、凭据、插件清单均不修改。")
    Thread {
      try {
        if (!ShellState.setOfficialOnlyDiagnosticEnabled(this, enabled)) {
          runOnUiThread { showEngineFailure("无法保存官方组件对照设置") }
          return@Thread
        }
        // A control test must never retain a different normal-Web comparison.
        if (!ShellState.setNormalPrebootCompatDiagnosticEnabled(this, false)) {
          runOnUiThread { showEngineFailure("无法退出启动前兼容性对照模式") }
          return@Thread
        }
        if (!ShellState.setNormalMcpDiagnosticEnabled(this, false)) {
          runOnUiThread { showEngineFailure("无法恢复默认 MCP 诊断选择") }
          return@Thread
        }
        if (!ShellState.setSafeModeEnabled(this, false)) {
          runOnUiThread { showEngineFailure("无法退出安全模式，官方组件测试选择已保存") }
          return@Thread
        }
        try { stopService(Intent(this, EngineService::class.java)) } catch (_: Throwable) {}
        if (!engineManager.stopEngine()) {
          runOnUiThread {
            showEngineFailure("官方组件对照设置已保存，旧进程未退出")
            showSimpleMessage("需系统强行停止",
              "请在 Android 设置 → 应用 → DSH 中强行停止，再重新打开。不会删除插件和聊天记录。")
          }
          return@Thread
        }
        val started = engineManager.startEngine()
        val ready = started && waitForEngineReady()
        if (ready) {
          startEngineService()
          runOnUiThread { showWeb() }
        } else {
          if (engineManager.isEngineProcessAlive()) engineManager.recordGatewayStartupTimeout()
          runOnUiThread { showEngineFailure("官方组件对照启动仍未就绪") }
        }
      } catch (t: Throwable) {
        runOnUiThread { showEngineFailure("官方组件对照异常：" + (t.message ?: t.javaClass.simpleName)) }
      } finally {
        EngineManager.endMaintenance()
        profileMutationRunning.set(false)
      }
    }.start()
  }

  private fun switchNormalMcpDiagnostic(enabled: Boolean) {
    if (engineFlowRunning.get() || !profileMutationRunning.compareAndSet(false, true)) {
      showSimpleMessage("操作进行中", "请先结束当前引擎操作")
      return
    }
    EngineManager.beginMaintenance()
    showStartingState("正在准备正常模式 MCP 对照诊断…",
      "不会更改插件、API Key、MCP 服务器定义和历史会话")
    Thread {
      try {
        if (!ShellState.setNormalMcpDiagnosticEnabled(this, enabled)) {
          runOnUiThread { showEngineFailure("无法保存 MCP 对照诊断选择") }
          return@Thread
        }
        // Compare one variable at a time: no-MCP and no-compat are exclusive.
        if (!ShellState.setNormalPrebootCompatDiagnosticEnabled(this, false)) {
          runOnUiThread { showEngineFailure("无法退出启动前兼容性对照模式") }
          return@Thread
        }
        if (!ShellState.setOfficialOnlyDiagnosticEnabled(this, false)) {
          runOnUiThread { showEngineFailure("无法退出官方组件诊断 Profile") }
          return@Thread
        }
        if (!ShellState.setSafeModeEnabled(this, false)) {
          runOnUiThread { showEngineFailure("无法切换到正常模式；MCP 诊断选择已保存") }
          return@Thread
        }
        try { stopService(Intent(this, EngineService::class.java)) } catch (_: Throwable) {}
        if (!engineManager.stopEngine()) {
          runOnUiThread {
            showEngineFailure("已保存 MCP 对照设置，旧引擎无法退出")
            showSimpleMessage("请执行系统强行停止",
              "Android 设置 → 应用 → DSH → 强行停止，然后重新打开。此次选择已保存，不要清除数据。")
          }
          return@Thread
        }
        val started = engineManager.startEngine()
        val ready = started && waitForEngineReady()
        if (ready) {
          startEngineService()
          runOnUiThread { showWeb() }
        } else {
          if (engineManager.isEngineProcessAlive()) engineManager.recordGatewayStartupTimeout()
          runOnUiThread { showEngineFailure("正常模式 MCP 对照启动未就绪") }
        }
      } catch (t: Throwable) {
        runOnUiThread { showEngineFailure("MCP 对照诊断异常：" +
          (t.message ?: t.javaClass.simpleName)) }
      } finally {
        EngineManager.endMaintenance()
        profileMutationRunning.set(false)
      }
    }.start()
  }

  /**
   * Reproduce the full, previously failing Web profile while skipping only
   * Android's pre-start compatibility edits. All nine installed bundles,
   * the active Web patch and Android MCP remain enabled for this comparison.
   * The user's manifests, package trees and credentials are never rewritten.
   */
  private fun switchNormalPrebootCompatDiagnostic(enabled: Boolean) {
    if (engineFlowRunning.get() || !profileMutationRunning.compareAndSet(false, true)) {
      showSimpleMessage("操作进行中", "请先结束当前引擎操作")
      return
    }
    EngineManager.beginMaintenance()
    showStartingState("正在进行正常 Web 启动前兼容性对照…",
      "保留全部原始插件、配置、MCP、会话；只跳过 Android 启动前兼容性处理。")
    Thread {
      try {
        if (!ShellState.setNormalPrebootCompatDiagnosticEnabled(this, enabled)) {
          runOnUiThread { showEngineFailure("无法保存启动前兼容性对照设置") }
          return@Thread
        }
        // Isolate only one launch dimension. Persist before attempting to stop
        // an unresponsive old Host, so Android force-stop retains the choice.
        if (!ShellState.setOfficialOnlyDiagnosticEnabled(this, false) ||
            !ShellState.setNormalMcpDiagnosticEnabled(this, false) ||
            !ShellState.setSafeModeEnabled(this, false)) {
          runOnUiThread { showEngineFailure("诊断已保存，但无法恢复其他模式的默认选项") }
          return@Thread
        }
        try { stopService(Intent(this, EngineService::class.java)) } catch (_: Throwable) {}
        if (!engineManager.stopEngine()) {
          runOnUiThread {
            showEngineFailure("启动前兼容性对照已保存，旧 Host 仍在运行")
            showSimpleMessage("需系统强行停止",
              "Android 设置 → 应用 → DSH → 强行停止，然后重新打开。请勿清除数据。")
          }
          return@Thread
        }
        val started = engineManager.startEngine()
        val ready = started && waitForEngineReady()
        if (ready) {
          startEngineService()
          runOnUiThread { showWeb() }
        } else {
          if (engineManager.isEngineProcessAlive()) engineManager.recordGatewayStartupTimeout()
          // Restore the known-working official-only profile NOW, not merely
          // the SharedPreferences flag. A still-live trial Host would otherwise
          // be reused by startEngine(), even though the diagnostic claims
          // official-only was selected. The failed trial logs are preserved
          // by recoverFailedPrebootTrial() before the Host is stopped.
          if (!ShellState.recoverFailedPrebootTrial(this, "gateway-unavailable")) {
            runOnUiThread { showEngineFailure("正常 Web 诊断失败，无法保存官方组件回退状态") }
            return@Thread
          }
          if (!engineManager.stopEngine()) {
            runOnUiThread {
              showEngineFailure("官方组件回退已保存，但旧 Host 未退出；请在系统设置强行停止 DSH 并重开")
            }
            return@Thread
          }
          runOnUiThread {
            showStartingState("已退出失败的诊断 Host，正在恢复官方组件模式…",
              "全部原有插件、聊天记录、配置均保留。")
          }
          val officialStarted = engineManager.startEngine()
          val officialReady = officialStarted && waitForEngineReady()
          if (officialReady) {
            startEngineService()
            runOnUiThread { showWeb() }
          } else {
            if (engineManager.isEngineProcessAlive()) engineManager.recordGatewayStartupTimeout()
            runOnUiThread { showEngineFailure("已切换官方组件，但恢复启动仍未就绪") }
          }
        }
      } catch (t: Throwable) {
        ShellState.recoverFailedPrebootTrial(this, "trial-exception")
        runOnUiThread { showEngineFailure("启动前兼容性对照异常：" + (t.message ?: t.javaClass.simpleName)) }
      } finally {
        EngineManager.endMaintenance()
        profileMutationRunning.set(false)
      }
    }.start()
  }

  private fun switchRecoverySafeMode(enabled: Boolean) {
    if (engineFlowRunning.get() || !profileMutationRunning.compareAndSet(false, true)) {
      showSimpleMessage("操作进行中", "引擎操作尚未结束，暂时无法切换安全模式。")
      return
    }
    EngineManager.beginMaintenance()
    showStartingState(if (enabled) "正在准备安全模式…" else "正在恢复正常模式…",
      "先保存下次启动配置；如果旧进程无法停止，将提示系统强行停止，不会修改插件与会话。")
    Thread {
      var saved = false
      var stopped = false
      var running = false
      try {
        saved = ShellState.setSafeModeEnabled(this, enabled)
        if (!saved) {
          runOnUiThread { showEngineFailure("无法持久化安全模式设置，原配置未修改") }
          return@Thread
        }
        // Persist first, even when the old Host will not terminate.
        try { stopService(Intent(this, EngineService::class.java)) } catch (_: Throwable) {}
        stopped = engineManager.stopEngine()
        if (!stopped) {
          runOnUiThread {
            showEngineFailure("安全模式设置已保存，但旧进程未退出；请在 Android 系统设置中对 DSH 执行‘强行停止’，然后重新打开")
            showSimpleMessage("需由 Android 停止旧进程",
              (if (enabled) "下次启动的安全模式已保存。" else "下次启动的正常模式已保存。") +
                "请打开 Android 设置 → 应用 → DSH → 强行停止，然后重新打开 DSH；不要清除数据。")
          }
          return@Thread
        }
        val started = engineManager.startEngine()
        running = started && waitForEngineReady()
        if (running) {
          startEngineService()
          applyShizukuKeepAlive()
          runOnUiThread { showWeb() }
        } else {
          if (engineManager.isEngineProcessAlive()) engineManager.recordGatewayStartupTimeout()
          runOnUiThread {
            showEngineFailure(if (enabled) "已进入安全模式，但 Web Gateway 仍未就绪" else "已恢复正常模式，但 Web Gateway 仍未就绪")
          }
        }
      } catch (t: Throwable) {
        runOnUiThread {
          showEngineFailure("安全模式切换异常：" + (t.message ?: t.javaClass.simpleName))
        }
      } finally {
        EngineManager.endMaintenance()
        profileMutationRunning.set(false)
      }
    }.start()
  }

  private fun runProfileMutation(
    title: String,
    detail: String = "",
    onResult: ((PluginCommandResult, Boolean) -> Unit)? = null,
    rollbackOnBootFailure: (() -> Boolean)? = null,
    operation: () -> PluginCommandResult,
  ) {
    if (!profileMutationRunning.compareAndSet(false, true)) {
      showSimpleMessage("操作进行中", "已有 profile 操作尚未完成，请稍后再试。")
      return
    }
    showStartingState(title, detail)
    EngineManager.beginMaintenance()

    Thread {
      var result = PluginCommandResult(false, -3, "操作没有完成")
      var running = false
      try {
        try { stopService(Intent(this, EngineService::class.java)) } catch (_: Throwable) {}
        // Do not mutate the active profile until the previous Host is gone.
        // Otherwise a slow exit can race against the next Host's workspace IO.
        if (!engineManager.stopEngine()) {
          throw java.io.IOException("旧 DSH 进程未能完全退出；已取消 Profile 切换，原设置未修改")
        }
        Thread.sleep(200)
        result = try {
          operation()
        } catch (t: Throwable) {
          PluginCommandResult(false, -3, t.message ?: t.javaClass.simpleName)
        }

        var started = engineManager.startEngine()
        if (started) running = waitForEngineReady()
        // Capture the FIRST failure before any runtime repair/restart clears
        // engine.log. This is the only reliable diagnosis of safe-mode boot.
        val firstFailure = if (!running) engineManager.engineDiagnostics(8000) else ""
        if (!running && rollbackOnBootFailure == null) {
          // Only explicit non-mode profile mutations use generic recovery.
          // During safe-mode toggles it may modify unrelated user configuration,
          // and it destroys the original failure log before rollback.
          val recovery = engineManager.recoverFromBootFailure()
          if (recovery.ok) {
            result = result.copy(
              output = listOf(result.output.trim(), "[Android 自动恢复] " + recovery.output)
                .filter { it.isNotBlank() }
                .joinToString("\n\n"),
            )
            if (!engineManager.stopEngine()) {
              runOnUiThread { showEngineFailure("旧引擎未退出，已停止自动恢复") }
              return@Thread
            }
            started = engineManager.startEngine(runtimeAlreadyChecked = true)
            if (started) running = waitForEngineReady(45_000L)
          }
        }
        if (!running && rollbackOnBootFailure != null && result.ok) {
          // A failed isolated Profile must not replace or reset the normal
          // Profile. Restore only the persisted mode choice and restart once.
          val restored = runCatching { rollbackOnBootFailure() }.getOrDefault(false)
          if (restored) {
            if (!engineManager.stopEngine()) {
              runOnUiThread { showEngineFailure("原模式设置已恢复，但旧引擎未退出，已取消重新启动") }
              return@Thread
            }
            started = engineManager.startEngine(runtimeAlreadyChecked = true)
            running = started && waitForEngineReady(45_000L)
          }
          val rollbackFailure = if (!running) engineManager.engineDiagnostics(4000) else ""
          result = PluginCommandResult(false, -3, buildString {
            append(if (running)
              "安全模式切换失败；已恢复原模式，DSH 现在可以运行。"
              else if (restored) "安全模式切换失败；已恢复原模式设置，但 DSH 仍无法启动。"
              else "安全模式启动失败，回滚设置失败。")
            append("\n-3 是 Android 操作失败标记，不是 DSH 进程实际退出码。")
            if (firstFailure.isNotBlank()) append("\n\n--- 首次失败（回滚前）---\n").append(firstFailure)
            if (rollbackFailure.isNotBlank()) append("\n\n--- 回滚后失败 ---\n").append(rollbackFailure)
          })
        }
        if (running) {
          startEngineService()
          applyShizukuKeepAlive()
        }
      } catch (t: Throwable) {
        result = PluginCommandResult(false, -3, buildString {
          append(result.output)
          if (isNotEmpty()) append('\n')
          append(t.message ?: t.javaClass.simpleName)
        })
      } finally {
        EngineManager.endMaintenance()
        profileMutationRunning.set(false)
      }
      runOnUiThread {
        if (running) showWeb() else showEngineFailure("操作完成后 DSH 未能重新启动")
        if (onResult != null) onResult(result, running) else showProfileMutationResult(result, running)
      }
    }.start()
  }

  private fun probeWorkspaceStreamReadOnly() {
    val webView = webView
    if (webView == null || !isEngineSource(webView.url ?: "")) {
      showSimpleMessage("工作区数据流诊断", "DSH Host 页面未打开，不能执行数据流检查。")
      return
    }
    val source = runCatching {
      assets.open("dsh-workspace-stream-probe.js").bufferedReader(Charsets.UTF_8).use { it.readText() }
    }.getOrElse {
      showSimpleMessage("工作区数据流诊断", "诊断脚本不可用：" + (it.message ?: "unknown"))
      return
    }
    val token = "/*__DSH_WORKSPACE_PROBE_CAP__*/"
    if (!source.contains(token)) return
    webView.evaluateJavascript(source.replace(token, jsString(bridgeCapability)), null)
  }

  /** Read-only authenticated Host RPC, separate from the Android file index. */
  private fun probeHostSessionsReadOnly() {
    val webView = webView
    if (webView == null || !isEngineSource(webView.url ?: "")) {
      showSimpleMessage("Host 会话读取诊断", "没有已加载的 DSH Host 页面；无法判断会话是否存在。")
      return
    }
    val cap = jsString(bridgeCapability)
    val script = """
      (async () => {
        const report = (msg) => {
          try { window.androidBridge.reportHostSessionDiagnostic($cap, String(msg).slice(0, 2048)); } catch (_) {}
        };
        try {
          const response = await fetch(new URL('api/session/list', document.baseURI).href, {
            method: 'POST', credentials: 'include',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({
              type: 'client-request',
              rpcId: 'android-readonly-' + Date.now().toString(36),
              method: 'session/list', payload: {args: {_request: {}}}
            })
          });
          if (!response.ok) return report('会话接口 HTTP ' + response.status);
          const envelope = await response.json();
          if (!envelope?.result?.ok) return report('Host 返回失败：' +
            JSON.stringify(envelope?.result?.error || 'unknown').slice(0, 700));
          const value = envelope.result.value || {};
          const items = Array.isArray(value.items) ? value.items : null;
          report('Host 当前页会话数：' + (items ? items.length : '响应结构不同') +
            '\\n可能存在后续分页：' + Boolean(value.nextCursor || value.hasMore) +
            '\\n此结果不读取消息正文、不修改会话或工作区。');
        } catch (e) { report('Host 读取异常：' + String(e?.message || e).slice(0, 700)); }
      })();
    """.trimIndent()
    webView.evaluateJavascript(script, null)
  }

  /** Offline recovery remains available if the embedded DSH Host is broken. */
  private fun showSessionRescueDialog() {
    Thread {
      val report = runCatching { SessionDataRescue.describeSources(applicationContext) }
        .getOrElse { "无法读取数据目录：" + (it.message ?: it.javaClass.simpleName) }
      runOnUiThread {
        if (isFinishing || isDestroyed) return@runOnUiThread
        android.app.AlertDialog.Builder(this)
          .setTitle("救援原始会话与附件")
          .setMessage(report + "\n\n将原始目录以 ZIP 形式保存到你指定的位置。不会删除、迁移或修改已有文件；请勿将 ZIP 公开上传。")
          .setNegativeButton("取消", null)
          .setPositiveButton("选择保存位置") { _, _ ->
            rescueExportPicker.launch("DSH-session-rescue-" + System.currentTimeMillis() + ".zip")
          }
          .show()
      }
    }.start()
  }

  private fun showProfileMutationResult(result: PluginCommandResult, engineRunning: Boolean) {
    val title = if (result.ok) "操作完成" else "操作失败"
    val bodyText = buildString {
      if (result.output.isNotBlank()) append(result.output.trim())
      if (!result.ok) {
        if (isNotEmpty()) append("\n\n")
        append("退出码：${result.exitCode}")
        engineManager.pluginCompatibilityAdvice(result)?.let { advice ->
          append("\n\n--- 插件兼容性 ---\n").append(advice)
        }
      }
      if (!engineRunning) {
        if (isNotEmpty()) append("\n\n")
        append("DSH 引擎未恢复运行。\n")
        append(engineManager.engineDiagnostics(5000))
      }
    }.ifBlank { if (result.ok) "已应用到 web profile。" else "没有更多诊断。" }
    val body = TextView(this).apply {
      text = bodyText
      textSize = 13f
      setTextIsSelectable(true)
      setPadding(32, 16, 32, 16)
    }
    android.app.AlertDialog.Builder(this)
      .setTitle(title)
      .setView(android.widget.ScrollView(this).apply { addView(body) })
      .setPositiveButton("确定", null)
      .show()
  }

  private fun showSimpleMessage(title: String, message: String, retryGeneration: Long? = null) {
    if (isFinishing || isDestroyed) return
    android.app.AlertDialog.Builder(this)
      .setTitle(title)
      .setMessage(message)
      .apply {
        if (retryGeneration == null) setPositiveButton("确定", null)
        else {
          setNegativeButton("取消", null)
          setPositiveButton("重新连接页面") { _, _ ->
            if (retryGeneration == mainFrameNavigationGeneration.get()) showWeb()
          }
        }
      }
      .show()
  }

  /**
   * SAF 目录选择（带 All Files Access 引导）：外部工作区要求 bash 进程能
   * 直接访问所选真实路径；无权限时先跳系统授权页并提示页面侧重试。
   */
  /** DSH Host's workspace picker now offers both filesystem sources. */
  private fun pickDirectoryWithPermissionCheck(callbackId: String) {
    // A browser picker has one callback slot. Reject overlapping chooser calls
    // rather than replacing an unresolved callback from the prior request.
    if (workspaceChoicePending || pendingPickCallback != null) {
      webView?.evaluateJavascript(
        "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callbackId) + ", null)", null,
      )
      return
    }
    workspaceChoicePending = true
    android.app.AlertDialog.Builder(this)
      .setTitle("选择工作区")
      .setItems(arrayOf("用户外部存储", "应用私有存储（DSH HOME）")) { _, index ->
        workspaceChoicePending = false
        if (index == 0) {
          pickExternalWorkspaceDirectory(callbackId)
        } else {
          val privateRoot = java.io.File(filesDir, "home")
          if (!privateRoot.isDirectory && !privateRoot.mkdirs()) {
            webView?.evaluateJavascript(
              "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callbackId) + ", null)", null,
            )
            showSimpleMessage("私有工作区不可用", "无法打开应用私有存储目录。")
          } else {
            val resolved = privateRoot.canonicalPath
            ShellState.rememberWorkspacePath(this, resolved)
            webView?.evaluateJavascript(
              "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callbackId) + ", " +
                jsString(resolved) + ")", null,
            )
          }
        }
      }
      .setNegativeButton("取消") { _, _ ->
        workspaceChoicePending = false
        webView?.evaluateJavascript(
          "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callbackId) + ", null)", null,
        )
      }
      .setOnCancelListener {
        if (workspaceChoicePending) {
          workspaceChoicePending = false
          webView?.evaluateJavascript(
            "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callbackId) + ", null)", null,
          )
        }
      }
      .show()
  }

  /** Android SAF grants a real user-selected external cwd for the Host. */
  private fun pickExternalWorkspaceDirectory(callbackId: String) {
    if (android.os.Build.VERSION.SDK_INT < 30) {
      pendingPickCallback = callbackId
      if (hasLegacyStoragePermission()) {
        directoryPicker.launch(null)
      } else {
        legacyDirectoryPermissionPending = true
        requestLegacyStoragePermission()
      }
      return
    }
    if (android.os.Environment.isExternalStorageManager()) {
      pendingPickCallback = callbackId
      directoryPicker.launch(null)
      return
    }
    // Android 11+ has no directory picker result when All Files Access is
    // absent. Settle the original DSH pick request now: merely notifying the
    // Web page about permission leaves that request waiting indefinitely,
    // and a later picker attempt can stack on the stale callback.
    webView?.evaluateJavascript(
      "window.__dshBridge?.onDirectoryPicked?.(" + jsString(callbackId) + ", null)", null,
    )
    openAllFilesAccessSettings()
    webView?.evaluateJavascript(
      "window.__dshBridge?.onPermissionRequired?.()", null,
    )
  }

  private fun hasLegacyStoragePermission(): Boolean {
    if (Build.VERSION.SDK_INT >= 30) return true
    return checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
  }

  private fun requestLegacyStoragePermission() {
    if (Build.VERSION.SDK_INT >= 30 || hasLegacyStoragePermission()) return
    if (!legacyPermissionRequestRunning.compareAndSet(false, true)) return
    legacyStoragePermission.launch(arrayOf(
      Manifest.permission.READ_EXTERNAL_STORAGE,
      Manifest.permission.WRITE_EXTERNAL_STORAGE,
    ))
  }

  /**
   * Resolve the user-selected external tree to a real writable shell path.
   * Never silently redirect a denied external folder to app-private storage:
   * the user may switch to the explicit private workspace option instead.
   */
  private fun resolveWritableWorkspacePath(uri: Uri): String? {
    val resolved = AndroidBridge.resolvePickedPath(uri)
    if (!resolved.startsWith("/")) return null
    return try {
      val dir = java.io.File(resolved).canonicalFile
      if (dir.isDirectory && dir.canRead() && dir.canWrite() &&
          isExternalFileWorkspace(dir) && !isWorkspaceSymlink(java.io.File(resolved))) {
        dir.absolutePath
      } else null
    } catch (_: Throwable) { null }
  }

  private data class WorkspaceBrowserEntry(
    val file: java.io.File?,
    val parent: Boolean = false,
  )

  /** Accept a DSH Session cwd only when it is an existing writable directory. */
  private fun rememberActiveWorkspacePath(path: String): Boolean {
    return try {
      val requested = java.io.File(path)
      if (!requested.isAbsolute) return false
      val canonical = requested.canonicalFile
      if (!canonical.isDirectory || !canonical.canRead() || !canonical.canWrite()) return false
      ShellState.rememberWorkspacePath(this, canonical.absolutePath)
      true
    } catch (_: Throwable) {
      false
    }
  }

  private fun currentWorkspaceRoot(): java.io.File? {
    val raw = ShellState.lastWorkspacePath(this)?.takeIf { it.isNotBlank() } ?: return null
    return try {
      val root = java.io.File(raw).canonicalFile
      root.takeIf { it.isDirectory && it.canRead() && it.canWrite() }
    } catch (_: Throwable) {
      null
    }
  }

  private fun isInsideWorkspace(root: java.io.File, candidate: java.io.File): Boolean {
    return try {
      val r = root.canonicalFile
      val c = candidate.canonicalFile
      c.path == r.path || c.path.startsWith(r.path + java.io.File.separator)
    } catch (_: Throwable) {
      false
    }
  }

  private fun workspacePathLabel(root: java.io.File, current: java.io.File): String {
    val rel = try { root.toPath().relativize(current.toPath()).toString() } catch (_: Throwable) { "" }
    val base = root.name.ifBlank { root.absolutePath }
    return if (rel.isBlank()) base else base + java.io.File.separator + rel
  }

  private fun isWorkspaceSymlink(file: java.io.File): Boolean =
    try { java.nio.file.Files.isSymbolicLink(file.toPath()) } catch (_: Throwable) { true }

  private fun fileMatchesAccept(file: java.io.File, accepts: Array<String>): Boolean {
    if (accepts.isEmpty() || accepts.any { it.isBlank() || it == "*/*" }) return true
    val ext = file.extension.lowercase()
    val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)?.lowercase().orEmpty()
    return accepts.any { raw ->
      val accept = raw.trim().lowercase()
      when {
        accept.isBlank() || accept == "*/*" -> true
        accept.startsWith(".") -> file.name.lowercase().endsWith(accept)
        accept.endsWith("/*") -> mime.startsWith(accept.substringBefore('/') + "/")
        else -> mime == accept
      }
    }
  }

  /**
   * File input has two explicit workspaces. Neither is inferred from DSH_HOME
   * or the currently active session: attachment browsing may use a user-picked
   * shared directory, even when the Host's cwd remains private.
   */
  private fun showWorkspaceFileChooser(accepts: Array<String>, allowMultiple: Boolean) {
    if (filePathCallback == null) return
    val privateRoot = java.io.File(filesDir, "home")
    val preferredExternal = externalFileWorkspaceRoot()
    val options = mutableListOf("应用私有存储")
    if (preferredExternal != null) options.add("用户外部存储 · ${preferredExternal.absolutePath}")
    options.add("选择外部存储目录…")
    android.app.AlertDialog.Builder(this)
      .setTitle("添加文件 · 选择工作区")
      .setItems(options.toTypedArray()) { _, which ->
        when (options[which]) {
          "应用私有存储" -> {
            if (!privateRoot.isDirectory && !privateRoot.mkdirs()) {
              finishWorkspaceFileChooser(null)
              showSimpleMessage("私有工作区不可用", "无法创建应用私有工作区。")
            } else {
              openWorkspaceFileSelection(privateRoot.canonicalFile, accepts, allowMultiple)
            }
          }
          "选择外部存储目录…" -> chooseExternalFileWorkspace(accepts, allowMultiple)
          else -> {
            if (preferredExternal != null) {
              openWorkspaceFileSelection(preferredExternal, accepts, allowMultiple)
            } else {
              chooseExternalFileWorkspace(accepts, allowMultiple)
            }
          }
        }
      }
      .setNegativeButton("取消") { _, _ -> finishWorkspaceFileChooser(null) }
      .setOnCancelListener { finishWorkspaceFileChooser(null) }
      .show()
  }

  private fun isExternalFileWorkspace(root: java.io.File): Boolean {
    // The external attachment workspace must be physically outside the app's
    // private HOME; no selection may implicitly rewrite a Host session cwd.
    val privatePath = filesDir.canonicalPath
    val externalPath = android.os.Environment.getExternalStorageDirectory().canonicalPath
    return (root.path == externalPath || root.path.startsWith(externalPath + java.io.File.separator)) &&
      root.path != privatePath && !root.path.startsWith(privatePath + java.io.File.separator)
  }

  private fun externalFileWorkspaceRoot(): java.io.File? {
    val saved = ShellState.externalFileChooserDirectory(this) ?: return null
    return try {
      val root = java.io.File(saved).canonicalFile
      root.takeIf { it.isDirectory && it.canRead() && it.canWrite() &&
        isExternalFileWorkspace(it) && !isWorkspaceSymlink(java.io.File(saved)) }
    } catch (_: Throwable) { null }
  }

  private fun chooseExternalFileWorkspace(accepts: Array<String>, allowMultiple: Boolean) {
    if (Build.VERSION.SDK_INT >= 30 && !Environment.isExternalStorageManager()) {
      finishWorkspaceFileChooser(null)
      android.app.AlertDialog.Builder(this)
        .setTitle("外部存储权限未授权")
        .setMessage("DSH 需要直接访问用户选择的真实路径（例如 Download/work 或 Delta）。授权后重新点击“添加文件”选择外部目录。不会转为私有存储。")
        .setNegativeButton("取消", null)
        .setPositiveButton("授权文件访问") { _, _ -> requestWorkspaceStorageAccess() }
        .show()
      return
    }
    if (Build.VERSION.SDK_INT < 30 && !hasLegacyStoragePermission()) {
      finishWorkspaceFileChooser(null)
      requestLegacyStoragePermission()
      showSimpleMessage("需要存储权限", "授权后请重新添加文件并选择外部存储。")
      return
    }
    pendingExternalChooserAccepts = accepts
    pendingExternalChooserMultiple = allowMultiple
    try {
      externalFileWorkspacePicker.launch(null)
    } catch (t: Throwable) {
      pendingExternalChooserAccepts = null
      finishWorkspaceFileChooser(null)
      showSimpleMessage("选择外部目录失败", t.message ?: t.javaClass.simpleName)
    }
  }

  private fun finishWorkspaceFileChooser(files: Array<Uri>?) {
    val callback = filePathCallback ?: return
    filePathCallback = null
    callback.onReceiveValue(files)
  }

  private fun openWorkspaceFileSelection(
    root: java.io.File, accepts: Array<String>, allowMultiple: Boolean,
  ) {
    if (filePathCallback == null) return
    showWorkspaceFileSelection(root, accepts, allowMultiple) { files ->
      if (files.isNullOrEmpty()) {
        finishWorkspaceFileChooser(null)
        return@showWorkspaceFileSelection
      }
      val uris = files.mapNotNull { file ->
        try {
          val canonical = file.canonicalFile
          if (!canonical.isFile || isWorkspaceSymlink(file) || !isInsideWorkspace(root, canonical)) null
          else FileProvider.getUriForFile(this, "$packageName.workspace-files", canonical)
        } catch (_: Throwable) { null }
      }
      finishWorkspaceFileChooser(if (uris.isEmpty()) null else uris.toTypedArray())
    }
  }

  private fun showWorkspaceFileSelection(
    root: java.io.File,
    accepts: Array<String>,
    allowMultiple: Boolean,
    onResult: (List<java.io.File>?) -> Unit,
  ) {
    val selected = linkedSetOf<String>()
    var current = root
    var entries: List<WorkspaceBrowserEntry> = emptyList()
    var completed = false

    val pathView = android.widget.TextView(this).apply {
      setPadding(32, 20, 32, 16)
      textSize = 14f
    }
    val list = android.widget.ListView(this)
    val labels = mutableListOf<String>()
    val adapter = android.widget.ArrayAdapter(this, android.R.layout.simple_list_item_1, labels)
    list.adapter = adapter

    val body = android.widget.LinearLayout(this).apply {
      orientation = android.widget.LinearLayout.VERTICAL
      addView(pathView, android.widget.LinearLayout.LayoutParams(
        android.view.ViewGroup.LayoutParams.MATCH_PARENT,
        android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
      ))
      addView(list, android.widget.LinearLayout.LayoutParams(
        android.view.ViewGroup.LayoutParams.MATCH_PARENT,
        (360 * resources.displayMetrics.density).toInt(),
      ))
    }

    lateinit var reload: (java.io.File) -> Unit
    reload = { requested ->
      val dir = try { requested.canonicalFile } catch (_: Throwable) { current }
      if (!dir.isDirectory || isWorkspaceSymlink(requested) || !isInsideWorkspace(root, dir)) {
        Unit
      } else {
        current = dir
        val children = dir.listFiles().orEmpty()
          .filter { child ->
            !isWorkspaceSymlink(child) &&
              isInsideWorkspace(root, child) &&
              (child.isDirectory || (child.isFile && fileMatchesAccept(child, accepts)))
          }
          .sortedWith(compareBy<java.io.File>({ !it.isDirectory }, { it.name.lowercase() }))
        val next = mutableListOf<WorkspaceBrowserEntry>()
        if (dir.path != root.path) next += WorkspaceBrowserEntry(dir.parentFile, parent = true)
        next += children.map { WorkspaceBrowserEntry(it) }
        entries = next
        pathView.text = "工作目录 / " + workspacePathLabel(root, dir)
        labels.clear()
        labels += next.map { entry ->
          when {
            entry.parent -> "← 上一级"
            entry.file?.isDirectory == true -> "📁  " + entry.file.name
            entry.file != null && selected.contains(entry.file.absolutePath) -> "✓  " + entry.file.name
            else -> "    " + (entry.file?.name ?: "")
          }
        }
        adapter.notifyDataSetChanged()
      }
    }

    list.setOnItemClickListener { _, _, position, _ ->
      val entry = entries.getOrNull(position) ?: return@setOnItemClickListener
      if (entry.parent) {
        entry.file?.let(reload)
        return@setOnItemClickListener
      }
      val file = entry.file ?: return@setOnItemClickListener
      if (file.isDirectory) {
        reload(file)
      } else {
        val canonical = try { file.canonicalFile } catch (_: Throwable) { return@setOnItemClickListener }
        if (!isInsideWorkspace(root, canonical) || isWorkspaceSymlink(file)) return@setOnItemClickListener
        if (!allowMultiple) selected.clear()
        if (!selected.add(canonical.absolutePath)) selected.remove(canonical.absolutePath)
        reload(current)
      }
    }

    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle(if (allowMultiple) "从工作目录选择文件" else "从工作目录选择一个文件")
      .setView(body)
      .setNegativeButton("取消", null)
      .setPositiveButton("打开", null)
      .create()

    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_NEGATIVE).setOnClickListener {
        completed = true
        onResult(null)
        dialog.dismiss()
      }
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        val files = selected.mapNotNull { path ->
          try {
            val original = java.io.File(path)
            original.canonicalFile.takeIf {
              it.isFile && !isWorkspaceSymlink(original) && isInsideWorkspace(root, it)
            }
          } catch (_: Throwable) { null }
        }
        if (files.isEmpty()) {
          showTestNotification("请选择文件", "文件必须位于当前工作目录内")
        } else {
          completed = true
          onResult(files)
          dialog.dismiss()
        }
      }
    }
    dialog.setOnCancelListener {
      if (!completed) {
        completed = true
        onResult(null)
      }
    }
    reload(root)
    dialog.show()
  }

  /**
   * Destination picker for downloads/exports. Only directories below the
   * active Workspace are listed; the parent action stops at the Workspace root.
   */
  private fun showWorkspaceDirectorySelection(
    root: java.io.File,
    onResult: (java.io.File?) -> Unit,
  ) {
    var current = root
    var entries: List<WorkspaceBrowserEntry> = emptyList()
    var completed = false

    val pathView = android.widget.TextView(this).apply {
      setPadding(32, 20, 32, 16)
      textSize = 14f
    }
    val list = android.widget.ListView(this)
    val labels = mutableListOf<String>()
    val adapter = android.widget.ArrayAdapter(this, android.R.layout.simple_list_item_1, labels)
    list.adapter = adapter

    val body = android.widget.LinearLayout(this).apply {
      orientation = android.widget.LinearLayout.VERTICAL
      addView(pathView, android.widget.LinearLayout.LayoutParams(
        android.view.ViewGroup.LayoutParams.MATCH_PARENT,
        android.view.ViewGroup.LayoutParams.WRAP_CONTENT,
      ))
      addView(list, android.widget.LinearLayout.LayoutParams(
        android.view.ViewGroup.LayoutParams.MATCH_PARENT,
        (360 * resources.displayMetrics.density).toInt(),
      ))
    }

    lateinit var reload: (java.io.File) -> Unit
    reload = { requested ->
      val dir = try { requested.canonicalFile } catch (_: Throwable) { current }
      if (dir.isDirectory && !isWorkspaceSymlink(requested) && isInsideWorkspace(root, dir)) {
        current = dir
        val children = dir.listFiles().orEmpty()
          .filter { it.isDirectory && !isWorkspaceSymlink(it) && isInsideWorkspace(root, it) }
          .sortedBy { it.name.lowercase() }
        val next = mutableListOf<WorkspaceBrowserEntry>()
        if (dir.path != root.path) next += WorkspaceBrowserEntry(dir.parentFile, parent = true)
        next += children.map { WorkspaceBrowserEntry(it) }
        entries = next
        pathView.text = "工作目录 / " + workspacePathLabel(root, dir)
        labels.clear()
        labels += next.map { if (it.parent) "← 上一级" else "📁  " + (it.file?.name ?: "") }
        adapter.notifyDataSetChanged()
      }
    }

    list.setOnItemClickListener { _, _, position, _ ->
      entries.getOrNull(position)?.file?.let(reload)
    }

    val dialog = android.app.AlertDialog.Builder(this)
      .setTitle("选择工作目录内的导出位置")
      .setView(body)
      .setNegativeButton("取消", null)
      .setNeutralButton("新建文件夹", null)
      .setPositiveButton("保存到这里", null)
      .create()

    dialog.setOnShowListener {
      dialog.getButton(android.app.AlertDialog.BUTTON_NEGATIVE).setOnClickListener {
        completed = true
        onResult(null)
        dialog.dismiss()
      }
      dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).setOnClickListener {
        val selected = try { current.canonicalFile } catch (_: Throwable) { null }
        if (selected == null || !selected.isDirectory || !isInsideWorkspace(root, selected)) {
          showTestNotification("无法使用该目录", "导出位置必须位于当前工作目录内")
        } else {
          completed = true
          onResult(selected)
          dialog.dismiss()
        }
      }
      dialog.getButton(android.app.AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
        val input = android.widget.EditText(this).apply {
          hint = "文件夹名称"
          setSingleLine(true)
        }
        android.app.AlertDialog.Builder(this)
          .setTitle("新建文件夹")
          .setView(input)
          .setNegativeButton("取消", null)
          .setPositiveButton("创建") { _, _ ->
            val name = input.text?.toString()?.trim().orEmpty()
            if (name.isBlank() || name == "." || name == ".." || name.contains('/') || name.contains('\\') || name.indexOf('\u0000') >= 0) {
              showTestNotification("创建失败", "文件夹名称无效")
              return@setPositiveButton
            }
            try {
              val target = java.io.File(current, name)
              if (!isInsideWorkspace(root, target)) throw java.io.IOException("目标超出工作目录")
              if (!target.mkdir()) throw java.io.IOException("无法创建目录")
              reload(current)
            } catch (t: Throwable) {
              showTestNotification("创建失败", t.message ?: "未知错误")
            }
          }
          .show()
      }
    }
    dialog.setOnCancelListener {
      if (!completed) {
        completed = true
        onResult(null)
      }
    }
    reload(root)
    dialog.show()
  }

  private fun requestWorkspaceStorageAccess() {
    if (Build.VERSION.SDK_INT >= 30) {
      openAllFilesAccessSettings()
    } else if (!hasLegacyStoragePermission()) {
      requestLegacyStoragePermission()
    }
  }

  /** Open the system All Files Access screen for this app. */
  private fun openAllFilesAccessSettings() {
    if (android.os.Build.VERSION.SDK_INT < 30) return
    try {
      startActivity(
        Intent(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
          .setData(Uri.parse("package:$packageName")),
      )
    } catch (_: Exception) {
      // Some OEMs lack the per-app screen; fall back to the global one.
      try {
        startActivity(Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
      } catch (_: Exception) {
        // 无任何可用入口：静默忽略（引擎侧会以取消结算）。
      }
    }
  }

  /**
   * Download/export one same-origin DSH resource. Before network I/O starts,
   * the user chooses a destination inside the active DSH Workspace.
   */
  private fun downloadToWorkspace(url: String, contentDisposition: String?, hintedMime: String? = null) {
    if (!isEngineSource(url)) {
      showTestNotification("下载被拒绝", "仅支持从本机 DSH 引擎导出文件")
      return
    }
    val root = currentWorkspaceRoot()
    if (root == null) {
      showSimpleMessage("没有当前工作目录", "请先在 DSH 中打开工作区，再导出文件。")
      return
    }
    val key = url + "\n" + contentDisposition.orEmpty()
    if (!queuedDownloads.add(key)) return

    showWorkspaceDirectorySelection(root) { destination ->
      if (destination == null) {
        queuedDownloads.remove(key)
        return@showWorkspaceDirectorySelection
      }
      val canonicalDestination = try { destination.canonicalFile } catch (_: Throwable) { null }
      if (canonicalDestination == null || !canonicalDestination.isDirectory ||
        !isInsideWorkspace(root, canonicalDestination)
      ) {
        queuedDownloads.remove(key)
        showTestNotification("导出失败", "目标目录已离开当前工作目录")
        return@showWorkspaceDirectorySelection
      }
      downloadQueue.add(
        DownloadRequest(
          url = url,
          contentDisposition = contentDisposition,
          hintedMime = hintedMime,
          workspaceRoot = root.absolutePath,
          destinationDir = canonicalDestination.absolutePath,
          dedupeKey = key,
        ),
      )
      startDownloadWorker()
    }
  }

  private fun startDownloadWorker() {
    if (!downloadWorkerRunning.compareAndSet(false, true)) return
    Thread {
      try {
        while (true) {
          val request = downloadQueue.poll() ?: break
          try {
            performDownload(request)
          } finally {
            queuedDownloads.remove(request.dedupeKey)
          }
        }
      } finally {
        downloadWorkerRunning.set(false)
        if (downloadQueue.isNotEmpty()) startDownloadWorker()
      }
    }.start()
  }

  private fun clearDownloadQueue(reason: String) {
    while (true) {
      val request = downloadQueue.poll() ?: break
      queuedDownloads.remove(request.dedupeKey)
    }
    downloadWorkerRunning.set(false)
    showTestNotification("导出失败", reason)
  }

  private fun performDownload(request: DownloadRequest) {
    var conn: HttpURLConnection? = null
    try {
      val workspaceRoot = java.io.File(request.workspaceRoot).canonicalFile
      val destination = java.io.File(request.destinationDir).canonicalFile
      if (!workspaceRoot.isDirectory || !destination.isDirectory ||
        !isInsideWorkspace(workspaceRoot, destination)
      ) throw java.io.IOException("导出目标已离开工作目录")

      val c = URL(request.url).openConnection() as HttpURLConnection
      conn = c
      c.connectTimeout = 15_000
      c.readTimeout = 120_000
      c.requestMethod = "GET"
      c.instanceFollowRedirects = false
      c.setRequestProperty("Accept", "*/*")
      CookieManager.getInstance().getCookie(request.url)?.takeIf { it.isNotBlank() }?.let { cookie ->
        c.setRequestProperty("Cookie", cookie)
      }
      if (c.responseCode != HttpURLConnection.HTTP_OK) throw java.io.IOException("HTTP " + c.responseCode)
      val disposition = c.getHeaderField("Content-Disposition") ?: request.contentDisposition
      val mime = normalizeMime(c.contentType ?: request.hintedMime, request.url)
      val filename = sanitizeFilename(parseDownloadFilename(request.url, disposition, mime))
      val target = c.inputStream.use { input ->
        saveToWorkspaceStreamed(workspaceRoot, destination, filename, input)
      }
      val relative = try { workspaceRoot.toPath().relativize(target.toPath()).toString() } catch (_: Throwable) { target.name }
      runOnUiThread { showTestNotification("文件已导出", "工作目录/$relative") }
    } catch (t: Throwable) {
      runOnUiThread { showTestNotification("导出失败", t.message ?: "未知错误") }
    } finally {
      conn?.disconnect()
    }
  }

  private fun saveToWorkspaceStreamed(
    workspaceRoot: java.io.File,
    destination: java.io.File,
    filename: String,
    input: java.io.InputStream,
  ): java.io.File {
    // Snapshot the approved destination. A workspace switch must never redirect
    // an in-flight export into the new session's cwd.
    val root = workspaceRoot.canonicalFile
    val dir = destination.canonicalFile
    if (!root.isDirectory || !dir.isDirectory || isWorkspaceSymlink(dir) ||
      !isInsideWorkspace(root, dir)
    ) {
      throw java.io.IOException("导出目录不可用或已离开工作目录")
    }
    // Never reserve a visible destination name and reopen it by pathname:
    // another process could replace that entry between createNewFile() and
    // outputStream(), and an interrupted HTTP transfer would expose a partial
    // export as if it were complete.
    val temp = java.io.File(dir, ".dsh-export-${java.util.UUID.randomUUID()}.tmp")
    try {
      java.nio.channels.FileChannel.open(temp.toPath(),
        java.nio.file.StandardOpenOption.CREATE_NEW,
        java.nio.file.StandardOpenOption.WRITE).use { channel ->
        val output = java.nio.channels.Channels.newOutputStream(channel).buffered(128 * 1024)
        copyWithLimit(input, output, MAX_DOWNLOAD_BYTES, "导出文件超过 2 GB 上限")
        output.flush()
        channel.force(true)
      }
      // Existing importer already publishes a completed staging file with
      // no-replace semantics and a FUSE-compatible exclusive copy fallback.
      return publishWorkspaceImport(temp, dir, filename)
    } finally {
      // An interrupted download must never leave an incomplete final name.
      // publishWorkspaceImport removes the stage on success as well.
      temp.delete()
    }
  }

  private fun queryDisplayName(uri: Uri): String? {
    return try {
      contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (!cursor.moveToFirst()) return@use null
        val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
        if (index < 0) null else cursor.getString(index)
      }
    } catch (_: Throwable) {
      null
    }
  }

  private fun queryContentSize(uri: Uri): Long? {
    return try {
      contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { cursor ->
        if (!cursor.moveToFirst()) return@use null
        val index = cursor.getColumnIndex(OpenableColumns.SIZE)
        if (index < 0 || cursor.isNull(index)) null else cursor.getLong(index).takeIf { it >= 0 }
      }
    } catch (_: Throwable) { null }
  }

  private fun copyWithLimit(
    input: java.io.InputStream,
    output: java.io.OutputStream,
    maxBytes: Long,
    limitMessage: String,
  ): Long {
    val buffer = ByteArray(128 * 1024)
    var total = 0L
    while (true) {
      val n = input.read(buffer)
      if (n < 0) break
      total += n
      if (total > maxBytes) throw java.io.IOException(limitMessage)
      output.write(buffer, 0, n)
    }
    return total
  }

  /** 文件名净化：去路径分隔符/控制字符，限长。 */
  private fun sanitizeFilename(name: String): String {
    val cleaned = name.replace(Regex("[/\\\\\u0000-\u001f]"), "_").take(200)
    return if (cleaned.isBlank()) "dsh-download" else cleaned
  }

  /** Content-Disposition first, then URL path, then a MIME-derived fallback. */
  private fun parseDownloadFilename(url: String, contentDisposition: String?, mimeType: String): String {
    contentDisposition?.let { cd ->
      Regex("filename\\*=UTF-8''([^;]+)", RegexOption.IGNORE_CASE).find(cd)?.groupValues?.get(1)?.let {
        return try { java.net.URLDecoder.decode(it, "UTF-8") } catch (_: Throwable) { it }
      }
      Regex("filename=\\\"?([^\\\";]+)\\\"?", RegexOption.IGNORE_CASE).find(cd)?.groupValues?.get(1)?.let { return it }
    }
    try {
      val path = Uri.parse(url).lastPathSegment
      if (!path.isNullOrBlank() && path.contains('.')) return path
      val q = URL(url).query ?: ""
      val sid = q.split("&").mapNotNull { seg ->
        val kv = seg.split("=", limit = 2)
        if (kv.size == 2 && kv[0] == "sessionId") kv[1] else null
      }.firstOrNull()
      if (sid != null) return "dsh-session-$sid.zip"
    } catch (_: Exception) {}
    val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mimeType)
    return if (ext.isNullOrBlank()) "dsh-download" else "dsh-download.$ext"
  }

  private fun normalizeMime(value: String?, url: String): String {
    val clean = value?.substringBefore(';')?.trim()?.takeIf { it.contains('/') }
    if (clean != null && clean != "application/octet-stream") return clean
    val ext = try { MimeTypeMap.getFileExtensionFromUrl(url) } catch (_: Throwable) { "" }
    return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext.lowercase()) ?: "application/octet-stream"
  }

  /** 系统深色状态推送：某些厂商 WebView 的 prefers-color-scheme 不跟随
   *  uiMode（vivo/Android 16 实测），UI 插件经 matchMedia hook 消费此桥值
   *  （window.__dshThemeBridge.setDark）驱动上游 system 主题。 */
  private fun pushSystemDark(view: android.webkit.WebView) {
    val dark = (resources.configuration.uiMode and
      android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
      android.content.res.Configuration.UI_MODE_NIGHT_YES
    try {
      view.evaluateJavascript(
        "window.__dshThemeBridge && window.__dshThemeBridge.setDark(" + dark + ")", null,
      )
    } catch (_: Exception) {
      // 页面未就绪：onPageFinished 会再推一次。
    }
  }

  /**
   * 引擎源判定：精确匹配本机引擎的 scheme/host/port（防前缀欺骗，
   * 如 127.0.0.1:30800 或 127.0.0.1:3080.evil.com 误判为引擎源）。
   */
  private fun isEngineSource(url: String): Boolean {
    return try {
      val base = Uri.parse(EngineProbe.ENGINE_URL)
      val uri = Uri.parse(url)
      uri.scheme == base.scheme && uri.host == base.host && uri.port == base.port
    } catch (_: Exception) {
      false
    }
  }

  /** 命中判定：引擎源 + 会话导出路径 + GET（HEAD 是前端预检，不得触发跳转）。 */
  private fun isSessionExport(url: String, method: String): Boolean {
    // Match URI path, not query/fragment substrings or similarly prefixed
    // endpoints. A false-positive download would interrupt live WebView nav.
    return method == "GET" && isEngineSource(url) &&
      Uri.parse(url).path == SESSION_EXPORT_PATH
  }

  /**
   * 原子防重放的外部浏览器打开（非导出外链）。尽力而为：启动失败时
   * 静默（调用方不读返回值），不再有系统 Downloads 回退契约——导出仅
   * 存在于导出路径（downloadToWorkspace 内）。
   */
  private val exportLaunching = java.util.concurrent.atomic.AtomicBoolean(false)

  private fun openInExternalBrowser(uri: android.net.Uri): Boolean {
    if (!exportLaunching.compareAndSet(false, true)) return true // 已在途：吞掉重复触发
    return try {
      startActivity(Intent(Intent.ACTION_VIEW, uri))
      true
    } catch (_: Exception) {
      // 无浏览器可处理：回退工作目录导出路径
      false
    } finally {
      exportLaunching.set(false)
    }
  }

  private fun keepScreenOn(enable: Boolean) {
    if (enable) {
      window.addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    } else {
      window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }
  }

  private fun showTestNotification(title: String, text: String) {
    if (Build.VERSION.SDK_INT >= 33 &&
      checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      pendingNotifications.add(PendingNotification(title, text))
      if (notificationPermissionRunning.compareAndSet(false, true)) {
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
      }
      return
    }
    postNotification(title, text)
  }

  private fun postNotification(title: String, text: String) {
    val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26) {
      manager.createNotificationChannel(NotificationChannel("dsh", "dsh", NotificationManager.IMPORTANCE_DEFAULT))
    }
    val pending = android.app.PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java), android.app.PendingIntent.FLAG_IMMUTABLE,
    )
    val id = ((System.currentTimeMillis() xor title.hashCode().toLong()) and 0x7fffffff).toInt()
    manager.notify(
      id,
      NotificationCompat.Builder(this, "dsh")
        .setSmallIcon(android.R.drawable.stat_notify_chat)
        .setContentTitle(title)
        .setContentText(text)
        .setContentIntent(pending)
        .setAutoCancel(true)
        .build(),
    )
  }

  private fun buildGuideView(): android.widget.ScrollView {
    val padding = (24 * resources.displayMetrics.density).toInt()
    val guide = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(padding, padding, padding, padding)
      gravity = android.view.Gravity.CENTER
    }
    engineStatus = TextView(this).apply {
      text = "正在启动 DeepSeek Harness…"
      textSize = 16f
      setPadding(0, 0, 0, padding)
    }
    progressText = TextView(this).apply {
      text = "正在检查本机 DSH 引擎状态"
      textSize = 13f
      setPadding(0, 0, 0, padding)
      visibility = View.VISIBLE
      setTextIsSelectable(true)
    }
    retryPage = Button(this).apply {
      text = "重新连接页面"
      visibility = View.GONE
      setOnClickListener {
        pageRecovery.userRetry()
        startEngineFlow()
      }
    }
    val repairRuntime = Button(this).apply {
      text = "修复运行时"
      setOnClickListener { repairRuntimeFlow() }
    }
    val retry = Button(this).apply {
      text = "重试"
      // An existing Node process can remain alive after Gateway startup hangs.
      // A plain startEngine() call reuses it forever; explicit retry must first
      // replace that unresponsive process without touching HOME or profiles.
      setOnClickListener { startEngineFlow(forceRestartUnready = true) }
    }
    val safeMode = Button(this).apply {
      text = if (ShellState.safeModeEnabled(this@MainActivity)) "关闭安全模式并重启" else "进入安全模式并重启"
      setOnClickListener {
        val enabled = !ShellState.safeModeEnabled(this@MainActivity)
        android.app.AlertDialog.Builder(this@MainActivity)
          .setTitle(if (enabled) "进入安全模式" else "退出安全模式")
          .setMessage(if (enabled)
            "将重启 DSH 并暂时禁用额外插件、Skills 和 MCP；保留所有安装包和原始配置。"
            else "将重启 DSH，恢复之前安装和启用的插件、Skills 与 MCP。")
          .setNegativeButton("取消", null)
          .setPositiveButton("继续") { _, _ ->
            switchRecoverySafeMode(enabled)
          }
          .show()
      }
    }
    val noMcp = Button(this).apply {
      text = if (ShellState.normalMcpDiagnosticEnabled(this@MainActivity))
        "恢复正常模式 MCP 并重启"
      else "正常模式临时跳过 MCP 并重启"
      setOnClickListener {
        switchNormalMcpDiagnostic(!ShellState.normalMcpDiagnosticEnabled(this@MainActivity))
      }
    }
    val officialProbe = Button(this).apply {
      text = if (ShellState.officialOnlyDiagnosticEnabled(this@MainActivity))
        "退出官方组件对照模式并重启"
      else "原数据目录仅启动官方组件（诊断）"
      setOnClickListener {
        switchOfficialOnlyDiagnostic(!ShellState.officialOnlyDiagnosticEnabled(this@MainActivity))
      }
    }
    val noCompat = Button(this).apply {
      text = if (ShellState.normalPrebootCompatDiagnosticEnabled(this@MainActivity))
        "恢复正常 Web 启动前兼容处理并重启"
      else "正常 Web 保留所有插件，跳过启动前兼容处理（诊断）"
      setOnClickListener {
        switchNormalPrebootCompatDiagnostic(!ShellState.normalPrebootCompatDiagnosticEnabled(this@MainActivity))
      }
    }
    val resetConfig = Button(this).apply {
      text = "备份并重置 web 配置"
      setOnClickListener {
        android.app.AlertDialog.Builder(this@MainActivity)
          .setTitle("重置配置覆盖层")
          .setMessage("会先备份 cordis.patch.yml，再创建空覆盖层。插件包与会话不会删除。")
          .setNegativeButton("取消", null)
          .setPositiveButton("备份并重置") { _, _ ->
            runProfileMutation("正在恢复配置…") { engineManager.backupAndResetProfilePatch() }
          }
          .show()
      }
    }
    val rescue = Button(this).apply {
      text = "救援导出私人会话与附件"
      setOnClickListener { showSessionRescueDialog() }
    }
    val copyDiagnostics = Button(this).apply {
      text = "复制诊断"
      setOnClickListener {
        val diag = engineManager.engineDiagnostics(12000).ifBlank { "暂无引擎诊断。" }
        val clipboard = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("DSH diagnostics", diag))
        showTestNotification("诊断已复制", "可以直接粘贴发送错误日志")
      }
    }
    recoveryControls.clear()
    recoveryControls += listOf(repairRuntime, retry, safeMode, noMcp, officialProbe, noCompat, resetConfig, rescue, copyDiagnostics)
    recoveryControls.forEach { it.visibility = View.GONE }
    guide.addView(engineStatus)
    guide.addView(retryPage)
    guide.addView(retry)
    guide.addView(repairRuntime)
    guide.addView(safeMode)
    guide.addView(noMcp)
    guide.addView(officialProbe)
    guide.addView(noCompat)
    guide.addView(resetConfig)
    guide.addView(rescue)
    guide.addView(copyDiagnostics)
    guide.addView(progressText)
    // A full diagnostic tail and recovery buttons must fit even in landscape.
    return android.widget.ScrollView(this).apply {
      isFillViewport = true
      visibility = View.GONE
      addView(guide)
    }
  }

  /**
   * Engine-first flow: use an already-running engine, otherwise validate the
   * bundled runtime, self-heal an incomplete /usr extraction, and start DSH.
   * No external Termux installation is required.
   */
  private fun startEngineFlow(forceRestartUnready: Boolean = false) {
    if (isFinishing || isDestroyed || profileMutationRunning.get() ||
        !engineFlowRunning.compareAndSet(false, true)) return
    // Keep the service watchdog from racing an explicit stop/start retry.
    if (forceRestartUnready) EngineManager.beginMaintenance()
    runOnUiThread { showStartingState("正在连接 DeepSeek Harness…") }
    Thread {
      var coldStart = false
      try {
        // The previous Web trial may have fallen back in preferences while
        // its original Node Host is still alive. Never treat that stale Host
        // as proof that the official-only profile started successfully.
        if (engineManager.isManagedHostModeMismatched()) {
          EngineManager.beginMaintenance()
          try {
            runOnUiThread {
              showStartingState("正在关闭与当前模式不匹配的旧 Host…",
                "只停止旧引擎，不改动插件、会话、凭据或 Web 配置。")
            }
            if (!engineManager.stopEngine()) {
              runOnUiThread {
                showEngineFailure("旧 Host 的实际启动模式与当前设置不同，且无法安全停止；请强行停止应用再重开")
              }
              return@Thread
            }
          } finally {
            EngineManager.endMaintenance()
          }
        }
        if (EngineProbe.check(250).optBoolean("running", false)) {
          // Re-arm foreground ownership even when the Host survived an
          // Activity recreation or was already listening before this launch.
          startEngineService()
          applyShizukuKeepAlive()
          runOnUiThread { showWeb() }
          return@Thread
        }

        if (!forceRestartUnready) {
          EngineManager.beginMaintenance()
          coldStart = true
        }
        if (forceRestartUnready && engineManager.isEngineProcessAlive()) {
          runOnUiThread {
            showStartingState("正在重新启动无响应的 DSH 引擎…",
              "仅重启本机引擎进程，保留会话、插件、API Key 与文件。")
          }
          if (!engineManager.stopEngine()) {
            runOnUiThread { showEngineFailure("旧引擎未能完全停止，已取消再次启动") }
            return@Thread
          }
        }

        val health = engineManager.runtimeHealth()
        if (!health.ok) {
          runOnUiThread {
            progressText.visibility = View.VISIBLE
            progressText.text = health.describe()
            guideView.visibility = View.VISIBLE
            webView?.visibility = View.GONE
            engineStatus.text = "正在修复并解压内置运行时…"
          }
          val ok = engineManager.extractSnapshot { done, _ ->
            runOnUiThread {
              engineStatus.text = "正在解压运行时… " + done / 1024 / 1024 + " MB"
            }
          }
          if (!ok) {
            runOnUiThread { showEngineFailure("运行时解压/校验失败") }
            return@Thread
          }
        }

        runOnUiThread { showStartingState("正在启动 DSH 引擎…", "首次启动或插件较多时可能需要一些时间。") }
        var started = engineManager.startEngine(runtimeAlreadyChecked = true)
        var running = started && waitForEngineReady()

        // A concurrent Service boot may still be preparing plugins. Its log
        // still belongs to the previous process until the new child is spawned.
        if (!running && EngineManager.STARTING.get()) {
          runOnUiThread { showEngineFailure("引擎仍在准备启动，请稍后重试") }
          return@Thread
        }

        // A first-party plugin-tree collapse means /usr itself is incomplete.
        // Repair it transactionally once before touching any user profile state.
        if (!running && engineManager.bootFailureNeedsRuntimeRepair()) {
          runOnUiThread {
            showStartingState(
              "检测到核心运行时依赖损坏，正在自动修复…",
              "保留会话、配置、API Key 与插件清单，仅重建 APK 内置 /usr。",
            )
          }
          if (!engineManager.stopEngine()) {
            runOnUiThread { showEngineFailure("旧引擎尚未退出，已取消自动运行时修复") }
            return@Thread
          }
          engineManager.clearBrokenRuntime()
          val repaired = engineManager.extractSnapshot { done, _ ->
            runOnUiThread {
              engineStatus.text = "正在自动修复运行时… " + done / 1024 / 1024 + " MB"
            }
          }
          if (!repaired) {
            runOnUiThread { showEngineFailure("运行时自动修复失败，已停止后续启动") }
            return@Thread
          }
          started = engineManager.startEngine(runtimeAlreadyChecked = true)
          running = started && waitForEngineReady(60_000L)
        }

        // A broken plugin/config must not permanently lock the user out of
        // sessions, settings or credentials. Recover only after the Host has
        // produced a recognized plugin-tree failure, then retry once.
        if (!running) {
          val recovery = engineManager.recoverFromBootFailure()
          if (recovery.ok) {
            runOnUiThread {
              showStartingState("正在自动恢复 DSH…", recovery.output)
            }
            if (!engineManager.stopEngine()) {
              runOnUiThread { showEngineFailure("旧引擎未退出，已停止自动恢复") }
              return@Thread
            }
            started = engineManager.startEngine(runtimeAlreadyChecked = true)
            running = started && waitForEngineReady(45_000L)
          }
        }

        if (running) {
          startEngineService()
          applyShizukuKeepAlive()
          runOnUiThread { showWeb() }
          return@Thread
        }
        if (engineManager.isEngineProcessAlive()) engineManager.recordGatewayStartupTimeout()
        runOnUiThread {
          showEngineFailure(if (engineManager.isEngineProcessAlive()) "引擎启动超时" else "引擎启动后退出")
        }
      } catch (e: Exception) {
        if (e is InterruptedException) Thread.currentThread().interrupt()
        Log.e("DSH-Boot", "Host startup failed", e)
        runOnUiThread { showEngineFailure("引擎启动异常（" + e.javaClass.simpleName + "）") }
      } finally {
        if (forceRestartUnready) EngineManager.endMaintenance()
        if (coldStart) EngineManager.endMaintenance()
        engineFlowRunning.set(false)
      }
    }.start()
  }

  /**
   * Wait for the verified DSH HTTP listener with low perceived latency.
   *
   * Local connection-refused probes return immediately, so 100 ms polling is
   * cheap during the hot part of startup. The interval backs off afterwards
   * to avoid wasting CPU on unusually slow plugin trees.
   */
  private fun waitForEngineReady(timeoutMs: Long = 60_000L): Boolean {
    val startedAt = android.os.SystemClock.elapsedRealtime()
    while (android.os.SystemClock.elapsedRealtime() - startedAt < timeoutMs) {
      if (EngineProbe.check(250).optBoolean("running", false)) return true
      // The concurrent launch publishes ACTIVE_PROCESS before clearing STARTING.
      if (!EngineManager.STARTING.get() && !engineManager.isEngineProcessAlive()) return false

      val elapsed = android.os.SystemClock.elapsedRealtime() - startedAt
      val delay = when {
        elapsed < 3_000L -> 100L
        elapsed < 10_000L -> 250L
        else -> 500L
      }
      Thread.sleep(delay)
    }
    return false
  }

  /** Force-reinstall only the embedded /usr runtime; user data under HOME stays intact. */
  private fun repairRuntimeFlow() {
    if (!engineFlowRunning.compareAndSet(false, true)) return
    EngineManager.beginMaintenance()
    Thread {
      var safeToRestart = false
      try {
        runOnUiThread {
          showStartingState("正在修复运行时…", "保留会话/配置，仅重建 APK 内置运行时。")
        }
        try { stopService(Intent(this, EngineService::class.java)) } catch (_: Throwable) {}
        if (!engineManager.stopEngine()) {
          runOnUiThread { showEngineFailure("旧引擎仍在运行，已取消运行时修复") }
          return@Thread
        }
        engineManager.clearBrokenRuntime()
        safeToRestart = true
      } catch (t: Throwable) {
        runOnUiThread { showEngineFailure("运行时修复失败：" + (t.message ?: t.javaClass.simpleName)) }
      } finally {
        EngineManager.endMaintenance()
        engineFlowRunning.set(false)
      }
      if (safeToRestart) runOnUiThread { startEngineFlow() }
    }.start()
  }

  /** Show the actual runtime/preload/engine.log failure instead of a generic message. */
  private fun showEngineFailure(prefix: String) {
    if (isFinishing || isDestroyed) return
    showStartingState(prefix + "。", "正在读取诊断…")
    val generation = mainFrameNavigationGeneration.get()
    recoveryControls.forEach { it.visibility = View.VISIBLE }
    Thread({
      val diag = runCatching { engineManager.engineDiagnostics() }.getOrDefault("")
      runOnUiThread {
        if (!isFinishing && !isDestroyed && generation == mainFrameNavigationGeneration.get()) {
          progressText.text = diag.ifBlank { "未生成额外诊断日志。" }
        }
      }
    }, "dsh-boot-diagnostics").start()
  }

  /** Normal launches use a lightweight status view; recovery actions appear only after a real failure. */
  private fun showStartingState(message: String, detail: String = "") {
    if (isFinishing || isDestroyed) return
    mainFrameNavigationGeneration.incrementAndGet()
    pendingPage = false
    retryPage.visibility = View.GONE
    recoveryControls.forEach { it.visibility = View.GONE }
    engineStatus.text = message
    progressText.text = detail
    progressText.visibility = if (detail.isBlank()) View.GONE else View.VISIBLE
    webView?.visibility = View.GONE
    guideView.scrollTo(0, 0)
    guideView.visibility = View.VISIBLE
  }

  /** Run the runtime snapshot update; status mirrored to a file for adb verification. */
  private fun runUpdate() {
    intent?.action = null
    if (profileMutationRunning.get() || !engineFlowRunning.compareAndSet(false, true)) {
      showSimpleMessage("操作进行中", "请等待当前引擎操作完成后再更新。")
      return
    }
    showStartingState("正在检查运行时更新…")
    val statusFile = java.io.File(filesDir, "update-status.txt")
    val manager = UpdateManager(this)
    manager.checkAndApply(onFinished = {
      runOnUiThread {
        engineFlowRunning.set(false)
        if (!isFinishing && !isDestroyed) retryPage.visibility = View.VISIBLE
      }
    }) { status ->
      runOnUiThread { showStartingState(status) }
      try {
        statusFile.appendText(status + "\n")
      } catch (_: Exception) {
      }
    }
  }

  /** Start the foreground service (engine keep-alive + watchdog). */
  private fun startEngineService() {
    try {
      startForegroundService(Intent(this, EngineService::class.java))
      serviceStartDeferred = false
    } catch (e: Exception) {
      // Android can reject a foreground service if a long boot finished
      // while the screen was locked. Retry once the Activity is visible.
      serviceStartDeferred = true
      Log.w("DSH-Boot", "Foreground service deferred: " + e.javaClass.simpleName)
    }
  }

  /** Best-effort Shizuku keep-alive boost; outcome logged only. */
  private fun applyShizukuKeepAlive() {
    try {
      Thread {
        val result = ShizukuSupport.status(this)
        Log.i("dsh-shizuku", result)
      }.start()
    } catch (_: Throwable) {
    }
  }

  private fun showPageFailure(detail: String) {
    if (isFinishing || isDestroyed) return
    showStartingState("DSH 页面未能打开", detail)
    retryPage.visibility = View.VISIBLE
  }

  private fun showWeb() {
    if (isFinishing || isDestroyed) return
    pendingPage = !foreground
    if (pendingPage) return
    try {
      val view = webView ?: WebView(this).also { fresh ->
        fresh.id = View.generateViewId()
        webView = fresh
        root.addView(fresh, 0, FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val inspector = WebViewInspector(this, fresh, ::isEngineSource)
        webViewInspector = inspector
        configureWebView(fresh, inspector)
        inspector.start()
      }
      recoveryControls.forEach { it.visibility = View.GONE }
      retryPage.visibility = View.GONE
      guideView.visibility = View.GONE
      view.visibility = View.VISIBLE
      applyInterfaceModeSettings()
      loadHostPage(view, renewing = false)
    } catch (e: RuntimeException) {
      webView?.let { releaseMainWebView(it) }
      showPageFailure("无法初始化系统 WebView，请检查组件是否已启用并更新。" + e.javaClass.simpleName)
    }
  }

}
