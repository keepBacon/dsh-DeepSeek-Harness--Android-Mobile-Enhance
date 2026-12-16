package com.dshmobile.shell

import org.json.JSONObject

/** Holds only counter samples of this foreground run. No arbitrary strings enter the CSV. */
internal class PressureSeries {
  private val fields = listOf(
    "memAvailableKiB", "memTotalKiB", "swapFreeKiB", "swapTotalKiB",
    "cpuSome10", "cpuSome60", "cpuSome300", "memorySome10", "memorySome60", "memorySome300",
    "ioSome10", "ioSome60", "ioSome300"
  )
  private val rows = ArrayList<String>()
  private var lastMs = -1L
  var firstPressure: JSONObject? = null
    private set
  var last: JSONObject? = null
    private set
  val size: Int get() = rows.size

  fun add(ms: Long, reading: JSONObject) {
    if (ms !in 0L..60000L || ms <= lastMs || rows.size >= 61) return
    val counters = reading.optJSONObject("pressure") ?: return
    val values = fields.map { name ->
      val raw = counters.opt(name) as? Number
      val value = raw?.toDouble()
      when {
        value == null || !value.isFinite() || value < 0 -> ""
        name.endsWith("KiB") -> if (value <= 9007199254740991.0 && value % 1.0 == 0.0) value.toLong().toString() else ""
        value <= 100.0 -> value.toString()
        else -> ""
      }
    }
    if (values.none { it.isNotEmpty() }) return
    if (rows.isEmpty()) firstPressure = counters
    last = reading
    lastMs = ms
    rows.add("$ms,dsh-pressure,foreground-device," + values.joinToString(","))
  }

  fun asCsv(): String {
    check(rows.isNotEmpty())
    return "timestampMs,source,scenario," + fields.joinToString(",") + "\n" + rows.joinToString("\n", postfix = "\n")
  }
}
