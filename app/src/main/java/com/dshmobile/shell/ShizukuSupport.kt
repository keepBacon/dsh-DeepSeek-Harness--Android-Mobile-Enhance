package com.dshmobile.shell

import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.display.DisplayManager
import android.os.Build
import android.os.PowerManager
import android.view.Display
import org.json.JSONArray
import org.json.JSONObject
import rikka.shizuku.Shizuku

/** Passive diagnostics only. Requests and probes require an explicit native UI action. */
object ShizukuSupport {
  private const val PREFS = "device_lab"
  private const val DENIED = "shizuku_denied"

  internal data class State(
    val state: String,
    val api: Int = -1,
    val online: Boolean = false,
  ) {
    val authorized get() = state == "granted"
    val canRequest get() = state == "needs_permission" || state == "denied"
    val canProbe get() = DeviceLabPolicy.canProbe(api, state)
    val message: String get() = when (state) {
      "granted" -> "Shizuku v$api 已授权" + if (canProbe) "" else "，独立进程自测需要 v13 或更新版本"
      "unsupported" -> "Shizuku 版本过低，请更新到 v13 或更新版本"
      "manage_permission" -> "Shizuku 已拒绝再次申请，请在 Shizuku 管理器中修改"
      "denied" -> "Shizuku v$api 上次请求被拒绝，可手动重试"
      "needs_permission" -> "Shizuku v$api 已连接，尚未授权"
      "offline" -> "Shizuku 未连接。请检查服务是否启动，设备重启后可能需要重新启动服务"
      else -> "Shizuku 状态读取失败，请刷新"
    }
  }

  internal fun recordPermission(context: Context, granted: Boolean) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
      .putBoolean(DENIED, !granted).apply()
  }

  internal fun inspect(context: Context?): State {
    return try {
      if (!Shizuku.pingBinder()) return State("offline")
      val api = if (Shizuku.isPreV11()) -1 else Shizuku.getVersion()
      val granted = api >= 11 && Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED
      val blocked = api >= 11 && !granted && Shizuku.shouldShowRequestPermissionRationale()
      val denied = context?.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        ?.getBoolean(DENIED, false) == true
      State(DeviceLabPolicy.permission(true, api, granted, blocked, denied), api, true)
    } catch (_: Exception) {
      State("unavailable")
    }
  }

  fun isAvailable(): Boolean = inspect(null).authorized
  /** The launch-time check is passive. The device lab alone owns the optional probe. */
  fun status(context: Context): String =
    inspect(context).message + "。当前仅检测状态，未应用额外保活策略"

  internal fun deviceProfile(context: Context): JSONObject {
    val metrics = context.resources.displayMetrics
    val report = JSONObject()
      .put("sdk", Build.VERSION.SDK_INT)
      .put("android", Build.VERSION.RELEASE)
      .put("abis", JSONArray(Build.SUPPORTED_ABIS.toList()))
      .put("widthPx", metrics.widthPixels)
      .put("heightPx", metrics.heightPixels)
      .put("densityDpi", metrics.densityDpi)
    runCatching {
      val display = context.getSystemService(DisplayManager::class.java)
        ?.getDisplay(Display.DEFAULT_DISPLAY)
      display?.let { report.put("refreshHz", it.refreshRate.toDouble()) }
      context.getSystemService(PowerManager::class.java)?.let {
        report.put("powerSave", it.isPowerSaveMode)
      }
      context.getSystemService(ActivityManager::class.java)?.let {
        val mem = ActivityManager.MemoryInfo()
        it.getMemoryInfo(mem)
        report.put("totalMiB", mem.totalMem / 1048576)
          .put("availableMiB", mem.availMem / 1048576)
          .put("lowMemory", mem.lowMemory)
          .put("appHeapMiB", it.memoryClass)
      }
    }
    return report
  }

  fun statusJson(context: Context): JSONObject {
    val state = inspect(context)
    return JSONObject()
      .put("device", deviceProfile(context))
      .put("shizuku", JSONObject()
        .put("state", state.state)
        .put("message", state.message)
        .put("online", state.online)
        .put("apiVersion", if (state.api >= 0) state.api else JSONObject.NULL)
        .put("authorized", state.authorized)
        .put("canRequest", state.canRequest)
        .put("canProbe", state.canProbe))
      .put("accessibility", JSONObject()
        .put("connected", DeviceLabAccessibilityService.connected)
        .put("active", DeviceLabAccessibilityService.active)
        .put("scope", "device_lab_test_button_only"))
  }
}
