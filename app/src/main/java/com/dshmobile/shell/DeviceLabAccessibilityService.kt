package com.dshmobile.shell

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import java.lang.ref.WeakReference

/**
 * Single-shot self-test, confined to one resource in the native device lab. There is no
 * event recording, WebView traversal, text extraction, gesture channel or action queue.
 */
class DeviceLabAccessibilityService : AccessibilityService() {
  internal data class Check(val message: String, val passed: Boolean = false)

  companion object {
    @Volatile internal var epoch = 0L
      private set
    @Volatile private var current = WeakReference<DeviceLabAccessibilityService>(null)
    @Volatile private var busy = false
    val connected get() = current.get() != null
    val active get() = busy && connected

    internal fun stop() {
      current.get()?.let {
        it.disableSelf()
        it.detach()
      }
    }

    internal fun check(activity: DeviceLabActivity, click: Boolean): Check {
      val service = current.get() ?: return Check("请先在系统设置中启用 DSH 设备自测服务")
      if (busy || !activity.canRunTest()) return Check("测试页不可用，请将测试按钮滚动到可见位置")
      busy = true
      return try {
        service.inspect(activity, click)
      } catch (_: Exception) {
        Check("系统没有返回测试控件，请检查服务连接并重试")
      } finally {
        busy = false
      }
    }
  }

  override fun onServiceConnected() {
    super.onServiceConnected()
    epoch++
    current = WeakReference(this)
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
  override fun onInterrupt() { epoch++; busy = false }

  private fun detach() {
    if (current.get() === this) {
      busy = false
      epoch++
      current.clear()
    }
  }

  override fun onUnbind(intent: Intent?): Boolean {
    detach()
    return super.onUnbind(intent)
  }

  override fun onDestroy() {
    detach()
    super.onDestroy()
  }

  @Suppress("DEPRECATION")
  private fun inspect(activity: DeviceLabActivity, click: Boolean): Check {
    val target = activity.findViewById<Button>(R.id.device_lab_target)
      ?: return Check("测试控件不存在")
    val expectedId = resources.getResourceName(R.id.device_lab_target)
    val source = target.createAccessibilityNodeInfo()
    val window = try { source.windowId } finally { source.recycle() }
    val root = rootInActiveWindow ?: return Check("系统未提供当前窗口")
    try {
      if (root.packageName?.toString() != packageName || window < 0 || root.windowId != window) {
        return Check("前台窗口已变化，已停止")
      }
      val matches = root.findAccessibilityNodeInfosByViewId(expectedId)
      try {
        val node = matches.singleOrNull() ?: return Check("目标数量为 ${matches.size}，需要唯一可见的测试按钮")
        val allowed = DeviceLabPolicy.acceptsButton(
          packageName, window, expectedId, node.packageName?.toString(), node.windowId,
          node.viewIdResourceName, node.isVisibleToUser, node.isEnabled, node.isClickable,
          node.isPassword || node.isEditable,
        )
        if (!allowed || !activity.canRunTest() || current.get() !== this || !busy) {
          return Check("控件或窗口不再符合自测条件，已停止")
        }
        if (!click) return Check("找到唯一测试按钮，可见且可点击", true)
        return if (node.performAction(AccessibilityNodeInfo.ACTION_CLICK)) {
          Check("系统接受了单次点击，请核对下方计数", true)
        } else {
          Check("系统拒绝了本次点击")
        }
      } finally {
        matches.forEach { it.recycle() }
      }
    } finally {
      root.recycle()
    }
  }
}
