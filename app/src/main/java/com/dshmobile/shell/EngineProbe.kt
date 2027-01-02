package com.dshmobile.shell

import java.net.HttpURLConnection
import java.net.Proxy
import java.net.URL
import org.json.JSONObject

/** Probes the local DSH Host and rejects unrelated processes that merely own port 3080. */
object EngineProbe {

  const val ENGINE_URL = "http://127.0.0.1:3080"
  private const val AUTH_CHALLENGE = "dsh web authentication required;"
  // Deliberately invalid, never derived from a real credential. Since DSH 0.3,
  // the token-auth middleware handles a root request with this query before the
  // generic Web Gateway admission path (whose bare-root 401 is not distinctive).
  private const val INVALID_PROBE_TOKEN = "dsh-android-readiness-probe-invalid"
  private const val MAX_PROBE_BODY = 16 * 1024
  private val STARTUP_TOKEN_URL = Regex("""(?i)(https?://(?:127\.0\.0\.1|localhost|\[::1\]):\d+/\?token=)[^\s]+""")

  /** Redact before truncating diagnostics, so a long token cannot leak at the tail boundary. */
  internal fun redactStartupTokens(log: String): String =
    STARTUP_TOKEN_URL.replace(log) { it.groupValues[1] + "[redacted]" }

  internal fun probeUrl(origin: String): URL = URL(origin.trimEnd('/') + "/?token=" + INVALID_PROBE_TOKEN)

  /**
   * One-shot DSH identity + reachability probe. Never redeems the real startup
   * token, creates a browser session, follows a redirect or relaxes Host auth.
   * Older DSH builds can still identify via their original challenge or HTML.
   */
  fun check(timeoutMs: Int = 800): JSONObject = checkEndpoint(probeUrl(ENGINE_URL), timeoutMs)

  internal fun checkEndpoint(endpoint: URL, timeoutMs: Int): JSONObject {
    var connection: HttpURLConnection? = null
    return try {
      val conn = endpoint.openConnection(Proxy.NO_PROXY) as HttpURLConnection
      connection = conn
      conn.connectTimeout = timeoutMs
      conn.readTimeout = timeoutMs
      conn.requestMethod = "GET"
      conn.instanceFollowRedirects = false
      conn.setRequestProperty("Accept", "text/html,text/plain;q=0.9")
      conn.setRequestProperty("Cache-Control", "no-store")
      // Keep the identity check independent of any process-wide CookieHandler.
      conn.setRequestProperty("Cookie", "")
      val start = System.currentTimeMillis()
      val code = conn.responseCode
      val contentType = conn.contentType.orEmpty()
      val stream = if (code >= 400) conn.errorStream else conn.inputStream
      val body = try {
        stream?.use { input ->
          val buffer = ByteArray(MAX_PROBE_BODY)
          var offset = 0
          while (offset < buffer.size) {
            val n = input.read(buffer, offset, buffer.size - offset)
            if (n <= 0) break
            offset += n
          }
          String(buffer, 0, offset, Charsets.UTF_8)
        }.orEmpty()
      } catch (_: Throwable) { "" }

      val authenticatedChallenge = code == 401 && body.startsWith(AUTH_CHALLENGE)
      val legacyHtml = code == 200 && contentType.contains("text/html", ignoreCase = true) &&
        (body.contains("DeepSeek Harness", ignoreCase = true) ||
          body.contains("dsh-client", ignoreCase = true) || body.contains("@deepseek-ai", ignoreCase = true))
      val running = authenticatedChallenge || legacyHtml
      JSONObject()
        .put("running", running)
        .put("verifiedDsh", running)
        .put("httpCode", code)
        .put("latencyMs", System.currentTimeMillis() - start)
        .apply { if (!running) put("error", "port 3080 responded but did not identify as DSH") }
    } catch (e: Exception) {
      JSONObject().put("running", false).put("verifiedDsh", false).put("error", e.message ?: "unknown")
    } finally {
      connection?.disconnect()
    }
  }
}
