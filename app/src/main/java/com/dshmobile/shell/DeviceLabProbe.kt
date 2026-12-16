package com.dshmobile.shell

import android.os.Process
import android.os.SystemClock
import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File
import kotlin.system.exitProcess

/** Constructed by Shizuku in its own short-lived process, never by the Android app. */
class DeviceLabProbe : IDeviceLabProbe.Stub() {
  override fun sample(): String = JSONObject()
    .put("backend", when (Process.myUid()) { 2000 -> "adb"; 0 -> "root"; else -> "other" })
    .put("kernel", Os.uname().release)
    .put("pageBytes", Os.sysconf(OsConstants._SC_PAGESIZE))
    .put("uptimeMs", SystemClock.elapsedRealtime())
    .put("cpuCount", Runtime.getRuntime().availableProcessors())
    .put("perfettoExecutable", File("/system/bin/perfetto").canExecute())
    .put("pressure", JSONObject(DevicePressure.sample()))
    .toString()

  // Shizuku's destroy transaction is served only in the isolated UserService process.
  override fun destroy() {
    exitProcess(0)
  }
}
