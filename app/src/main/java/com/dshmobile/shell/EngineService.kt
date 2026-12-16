package com.dshmobile.shell

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.IBinder
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * Foreground service owning the embedded Host lifecycle. The Activity may be
 * destroyed/backgrounded without interrupting long-running DSH tasks.
 */
class EngineService : Service() {

  private lateinit var engineManager: EngineManager
  private var watchdog: ScheduledExecutorService? = null
  // Service lifecycle operations are serialized: a delayed Stop cannot kill
  // a newer Start, and a queued Restart cannot run after explicit Stop.
  private val lifecycleExecutor = Executors.newSingleThreadExecutor()
  private val lifecycleGeneration = java.util.concurrent.atomic.AtomicLong(0L)
  private val restartInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
  private val stopRequested = java.util.concurrent.atomic.AtomicBoolean(false)
  private val restartPolicy = HostRestartPolicy()
  // Only accessed on the main thread. Even a discarded RESTART advances
  // Android's service startId and invalidates the original stopSelf request.
  private var ignoredRestartId: Int? = null
  private var stopVerified = false
  private var failedAliveProbes = 0
  @Volatile private var degradedNotificationVisible = false
  @Volatile private var crashLoopNotificationVisible = false
  // A failed explicit stop must remain visible even if the old Host still
  // answers HTTP. The probe-success path must not erase that diagnosis.
  @Volatile private var stopFailureVisible = false
  private val degradedProbeThreshold = 12 // One minute at 5-second intervals.
  private val notificationManager by lazy {
    getSystemService(NOTIFICATION_SERVICE) as NotificationManager
  }

  private fun clearProbeFailures() {
    failedAliveProbes = 0
    val stable = restartPolicy.healthyProbe()
    if (degradedNotificationVisible || (stable && crashLoopNotificationVisible)) {
      degradedNotificationVisible = false
      if (stable) crashLoopNotificationVisible = false
      notificationManager.notify(NOTIFICATION_ID, buildNotification())
    }
  }

  private fun markUnresponsiveHost() {
    failedAliveProbes = (failedAliveProbes + 1).coerceAtMost(degradedProbeThreshold)
    if (failedAliveProbes == degradedProbeThreshold && !degradedNotificationVisible) {
      degradedNotificationVisible = true
      // No forced kill: a long-running tool can block HTTP transiently.
      // Give the user an explicit, reversible choice to restart the Host.
      notificationManager.notify(NOTIFICATION_ID, buildNotification(unresponsive = true))
      Log.w("DSH-Watchdog", "DSH Host has not answered 12 consecutive probes")
    }
  }

  private fun restartOnUserRequest(generation: Long) {
    lifecycleExecutor.execute {
      try {
        if (stopRequested.get() || lifecycleGeneration.get() != generation ||
            EngineManager.isMaintenanceMode() || EngineManager.STARTING.get()) return@execute
        EngineManager.beginMaintenance()
        try {
          val stopped = try {
            engineManager.stopEngine()
          } catch (t: Throwable) {
            Log.e("DSH-Watchdog", "Explicit restart failed during stop", t)
            false
          }
          if (stopped && !stopRequested.get()) {
            // Stop and Start both invalidate queued restarts. Keep maintenance
            // active until the replacement Host has finished launching.
            if (lifecycleGeneration.get() == generation && !EngineManager.STARTING.get()) {
              try {
                // Explicit retry bypasses the delay, without resetting the
                // backoff or claiming that a spawned process is HTTP-ready.
                restartPolicy.beginAttempt(SystemClock.elapsedRealtime(), true)
                if (engineManager.startEngine()) {
                  stopFailureVisible = false
                }
              } catch (t: Throwable) {
                Log.e("DSH-Watchdog", "Explicit restart failed during boot", t)
              }
            }
          } else if (!stopped) {
            Log.w("DSH-Watchdog", "Explicit restart blocked: old Host is still alive")
          }
        } finally {
          EngineManager.endMaintenance()
        }
      } finally {
        // Keep the degraded Host warning until a subsequent verified probe
        // succeeds. A failed manual stop or failed relaunch is not recovery.
        restartInFlight.set(false)
      }
    }
  }

  override fun onCreate() {
    super.onCreate()
    // A sticky foreground service may start before MainActivity after a crash.
    ShellState.recoverInterruptedPrebootTrial(this)
    engineManager = EngineManager(this, ShellState.pickToken(this))
    startForeground(NOTIFICATION_ID, buildNotification())
    armWatchdog()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      userStopped = true
      stopRequested.set(true)
      ignoredRestartId = null
      stopVerified = false
      val generation = lifecycleGeneration.incrementAndGet()
      watchdog?.shutdownNow()
      watchdog = null
      // Queue the stop after any in-flight Start/Restart. It is important
      // that Stop is serialized, not merely moved to another independent thread.
      lifecycleExecutor.execute {
        val stopped = try {
          EngineManager.beginMaintenance()
          try {
            engineManager.stopEngine().also { success ->
              if (!success) Log.w("DSH-Watchdog",
                "Explicit stop failed: retain foreground owner and live Host handle")
            }
          } finally {
            EngineManager.endMaintenance()
          }
        } catch (t: Throwable) {
          Log.e("DSH-Watchdog", "Explicit Host stop failed", t)
          false
        }
        android.os.Handler(android.os.Looper.getMainLooper()).post {
          // An older stop cannot remove a newer START/RESTART owner.
          if (stopRequested.get() && lifecycleGeneration.get() == generation) {
            if (stopped) {
              stopVerified = true
              stopForeground(STOP_FOREGROUND_REMOVE)
              val newerId = ignoredRestartId
              if (newerId != null) stopSelf(newerId) else stopSelf(startId)
            } else {
              // stopEngine() intentionally keeps handles when SIGTERM/SIGKILL
              // fails. Removing this service would orphan that live process,
              // hide the stop failure and prevent the watchdog from recovering.
              stopFailureVisible = true
              userStopped = false
              stopRequested.set(false)
              notificationManager.notify(NOTIFICATION_ID, buildNotification())
              armWatchdog()
            }
          }
        }
      }
      return START_NOT_STICKY
    }
    if (intent?.action == ACTION_RESTART) {
      // STOP wins if a restart notification is delivered during teardown.
      if (stopRequested.get()) {
        if (stopVerified) stopSelf(startId) else ignoredRestartId = startId
        return START_NOT_STICKY
      }
      if (restartInFlight.compareAndSet(false, true)) {
        val generation = lifecycleGeneration.incrementAndGet()
        restartOnUserRequest(generation)
      }
      return START_STICKY
    }
    userStopped = false
    stopRequested.set(false)
    if (stopVerified) {
      // Android may have queued a newer START while the successful stop
      // removed our foreground notification, keeping this instance alive.
      stopVerified = false
      stopFailureVisible = false
      startForeground(NOTIFICATION_ID, buildNotification())
    } else if (stopFailureVisible) {
      stopFailureVisible = false
      notificationManager.notify(NOTIFICATION_ID, buildNotification())
    }
    val generation = lifecycleGeneration.incrementAndGet()
    ensureEngine(generation)
    armWatchdog()
    return START_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    stopRequested.set(true)
    lifecycleGeneration.incrementAndGet()
    watchdog?.shutdownNow()
    watchdog = null
    lifecycleExecutor.shutdown()
    // Do not kill the Host here: Android may recreate a foreground service.
    // Explicit user stop goes through ACTION_STOP above.
    super.onDestroy()
  }

  /** Start the engine if it is not listening yet. */
  private fun ensureEngine(generation: Long) {
    // Probe, runtime validation, and cold startup all run off the main thread.
    // Newer lifecycle requests invalidate any queued older ensure task.
    lifecycleExecutor.execute { startIfMissing(generation) }
  }

  /** Both service starts and watchdog retries share the same launch budget. */
  private fun startIfMissing(generation: Long) {
    try {
      if (!canAutoStart(generation)) return
      if (engineManager.isEngineProcessAlive()) return
      if (EngineProbe.check(350).optBoolean("running", false)) return
      if (stopRequested.get() || lifecycleGeneration.get() != generation) return
      if (engineManager.engineReady && canAutoStart(generation) &&
          !engineManager.isEngineProcessAlive() &&
          restartPolicy.beginAttempt(SystemClock.elapsedRealtime(), false)) {
        engineManager.startEngine(runtimeAlreadyChecked = true)
      }
    } catch (t: Throwable) {
      Log.e("DSH-Watchdog", "Automatic Host recovery failed", t)
    }
  }

  private fun canAutoStart(generation: Long): Boolean =
    !stopRequested.get() && lifecycleGeneration.get() == generation &&
      !EngineManager.isMaintenanceMode() && !restartInFlight.get() && !EngineManager.STARTING.get()

  /**
   * Always arm the watchdog, even when MainActivity started the Host before
   * this service. The old implementation returned early in that case and had
   * no watchdog at all.
   */
  private fun armWatchdog() {
    if (watchdog != null) return
    watchdog = Executors.newSingleThreadScheduledExecutor().also { exec ->
      exec.scheduleWithFixedDelay({
        try {
          if (stopRequested.get() || EngineManager.isMaintenanceMode() || restartInFlight.get()) {
            // A pending restart does not prove the Host recovered. Preserve
            // the actionable warning until a live Host responds again.
            return@scheduleWithFixedDelay
          }
          val generation = lifecycleGeneration.get()
          if (EngineManager.STARTING.get()) return@scheduleWithFixedDelay
          val probe = EngineProbe.check(650)
          if (!canAutoStart(generation)) return@scheduleWithFixedDelay
          if (probe.optBoolean("running", false)) {
            clearProbeFailures()
            return@scheduleWithFixedDelay
          }
          restartPolicy.failedProbe()
          if (!engineManager.engineReady) {
            failedAliveProbes = 0
            return@scheduleWithFixedDelay
          }
          // A living Node process can be temporarily blocked by expensive
          // tool execution or an overloaded Gateway. Do not spawn a duplicate
          // Host or kill active sessions simply because HTTP timed out.
          if (engineManager.isEngineProcessAlive()) {
            if (stopRequested.get() || generation != lifecycleGeneration.get()) return@scheduleWithFixedDelay
            markUnresponsiveHost()
            // Avoid logging the possibly sensitive HTTP error body every 5 s.
            return@scheduleWithFixedDelay
          }
          if (!canAutoStart(generation)) return@scheduleWithFixedDelay
          failedAliveProbes = 0
          if (restartPolicy.repeatedExits() && !crashLoopNotificationVisible) {
            crashLoopNotificationVisible = true
            notificationManager.notify(NOTIFICATION_ID, buildNotification())
          }
          // Reserve before dispatch so slow preflight cannot build up an
          // unbounded queue. Revalidate on the worker after any earlier action.
          if (!restartPolicy.reserveWatchdog(SystemClock.elapsedRealtime())) return@scheduleWithFixedDelay
          try {
            lifecycleExecutor.execute {
              try {
                startIfMissing(generation)
              } finally {
                restartPolicy.releaseWatchdog()
              }
            }
          } catch (_: RejectedExecutionException) {
            restartPolicy.releaseWatchdog()
          }
        } catch (t: Throwable) {
          Log.w("DSH-Watchdog", "Host watchdog check failed", t)
        }
      }, 5, 5, TimeUnit.SECONDS)
    }
  }

  private fun buildNotification(unresponsive: Boolean = degradedNotificationVisible): android.app.Notification {
    val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
    if (Build.VERSION.SDK_INT >= 26) {
      manager.createNotificationChannel(NotificationChannel("engine", "dsh 引擎", NotificationManager.IMPORTANCE_LOW))
    }
    val open = PendingIntent.getActivity(
      this, 0, Intent(this, MainActivity::class.java),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val stop = PendingIntent.getService(
      this, 1, Intent(this, EngineService::class.java).setAction(ACTION_STOP),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val restart = PendingIntent.getService(
      this, 2, Intent(this, EngineService::class.java).setAction(ACTION_RESTART),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    return NotificationCompat.Builder(this, "engine")
      .setSmallIcon(android.R.drawable.stat_notify_chat)
      .setContentTitle("DeepSeek Harness")
      .setContentText(when {
        stopFailureVisible -> "停止失败：旧 Host 仍在运行；请重试停止或强行停止应用（勿清除数据）"
        crashLoopNotificationVisible -> "Host 多次退出，已延长重试间隔（最长 2 分钟），可手动重启"
        unresponsive -> "Host 长期无响应；可手动重启（保留数据）"
        else -> "本机 DSH 引擎运行中"
      })
      .setContentIntent(open)
      .apply { if (unresponsive || crashLoopNotificationVisible) addAction(0, "重启引擎", restart) }
      .addAction(0, "停止", stop)
      .setOngoing(true)
      .build()
  }

  companion object {
    // The Activity can outlive this Service. Its automatic page recovery must
    // not undo an explicit Stop, even after the foreground owner is gone.
    @Volatile var userStopped = false
      private set
    private const val NOTIFICATION_ID = 2
    const val ACTION_STOP = "com.dshmobile.shell.action.STOP_ENGINE"
    const val ACTION_RESTART = "com.dshmobile.shell.action.RESTART_ENGINE"
  }
}
