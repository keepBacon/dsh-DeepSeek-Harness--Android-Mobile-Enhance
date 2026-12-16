package com.dshmobile.shell

import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import org.json.JSONObject

/** Probes the local DSH Host and rejects unrelated processes that merely own port 3080. */
object EngineProbe {

  const val ENGINE_URL = "http://127.0.0.1:3080"
  private const val AUTH_CHALLENGE = "dsh web authentication required;"
  private const val MAX_PROBE_BODY = 16 * 1024

  /**
   * One-shot DSH identity + reachability probe. Safe on any background thread.
   * DSH 0.1.5-rc.2 and 0.2.2-rc.5 answer an unauthenticated GET / with a 401
   * challenge. Older builds may answer the actual HTML; those are accepted
   * only when the body contains DSH-specific markers.
   */
  fun check(timeoutMs: Int = 800): JSONObject {
    val start = System.nanoTime()
    val timeout = timeoutMs.coerceAtLeast(1) // URLConnection treats zero as infinite.
    val result = JSONObject()
    val running = try {
      val conn = URL(ENGINE_URL).openConnection() as HttpURLConnection
      try {
        conn.connectTimeout = timeout
        conn.readTimeout = timeout
        conn.requestMethod = "GET"
        conn.instanceFollowRedirects = false
        conn.useCaches = false
        conn.setRequestProperty("Accept", "text/html,text/plain;q=0.9")
        conn.setRequestProperty("Cache-Control", "no-cache, no-store")
        val code = conn.responseCode
        result.put("httpCode", code)
        verify(conn, code, start, timeout)
      } finally {
        conn.disconnect()
      }
    } catch (e: Exception) {
      result.put("error", e.message ?: "unknown")
      false
    }
    if (!running && !result.has("error")) {
      result.put("error", "port 3080 responded but did not identify as DSH")
    }
    return result.put("running", running).put("verifiedDsh", running)
      .put("latencyMs", (System.nanoTime() - start) / 1_000_000L)
  }

  private fun verify(conn: HttpURLConnection, code: Int, start: Long, timeout: Int): Boolean {
    // A socket read timeout resets on every chunk. Bound the whole read loop
    // as well, even if a stalled Host continues trickling bytes.
    fun checkDeadline() {
      if (System.nanoTime() - start >= timeout * 1_000_000L) {
        throw SocketTimeoutException("DSH probe deadline exceeded")
      }
    }
    checkDeadline()
    val stream = when {
      code == 401 -> conn.errorStream
      code == 200 && conn.contentType.orEmpty().contains("text/html", ignoreCase = true) -> conn.inputStream
      else -> return false
    } ?: return false
    val body = stream.use { input ->
      // The ASCII challenge only needs a prefix. Never wait for its trailing text.
      val buffer = ByteArray(if (code == 401) AUTH_CHALLENGE.length else MAX_PROBE_BODY)
      var offset = 0
      while (offset < buffer.size) {
        val n = input.read(buffer, offset, buffer.size - offset)
        checkDeadline()
        if (n <= 0) break
        offset += n
      }
      String(buffer, 0, offset, Charsets.UTF_8)
    }
    if (code == 401) return body == AUTH_CHALLENGE
    return body.contains("DeepSeek Harness", ignoreCase = true) ||
      body.contains("dsh-client", ignoreCase = true) || body.contains("@deepseek-ai", ignoreCase = true)
  }
}
