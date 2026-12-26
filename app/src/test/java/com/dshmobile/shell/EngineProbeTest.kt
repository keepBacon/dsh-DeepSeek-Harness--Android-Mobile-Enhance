package com.dshmobile.shell

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.URL
import org.junit.Assert.*
import org.junit.Test

class EngineProbeTest {
  private fun withServer(answer: (String, String?, String?) -> Triple<Int, String, String>, run: (String) -> Unit) {
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.createContext("/") { exchange ->
      val (code, contentType, body) = answer(
        exchange.requestURI.rawQuery.orEmpty(),
        exchange.requestHeaders.getFirst("Authorization"),
        exchange.requestHeaders.getFirst("Cookie")
      )
      val bytes = body.toByteArray(Charsets.UTF_8)
      exchange.responseHeaders.set("Content-Type", contentType)
      exchange.sendResponseHeaders(code, bytes.size.toLong())
      exchange.responseBody.use { it.write(bytes) }
    }
    server.start()
    try {
      run("http://127.0.0.1:" + server.address.port)
    } finally { server.stop(0) }
  }

  @Test fun currentTokenMiddlewareIsIdentifiableWithoutValidCredentials() {
    withServer({ query, authorization, cookie ->
      assertNull(authorization)
      assertTrue(cookie.isNullOrEmpty())
      if (query == "token=dsh-android-readiness-probe-invalid")
        Triple(401, "text/plain", "dsh web authentication required; reopen the URL printed by dsh web.\n")
      else Triple(401, "text/plain", "unauthorized")
    }) { origin ->
      val bare = EngineProbe.checkEndpoint(URL(origin), 1500)
      assertFalse(bare.getBoolean("running"))
      val probe = EngineProbe.checkEndpoint(EngineProbe.probeUrl(origin), 1500)
      assertTrue(probe.getBoolean("verifiedDsh"))
      assertEquals(401, probe.getInt("httpCode"))
    }
  }

  @Test fun genericErrorsAndUnrelatedHtmlNeverCountAsReady() {
    for ((code, type, body) in listOf(
      Triple(401, "text/plain", "unauthorized"),
      Triple(401, "text/html", "<html><title>Connect to this Host</title></html>"),
      Triple(403, "text/plain", "dsh web authentication required;"),
      Triple(503, "text/plain", "authentication unavailable"),
      Triple(200, "text/html", "<html>Other service</html>")
    )) withServer({ _, _, _ -> Triple(code, type, body) }) { origin ->
      assertFalse(EngineProbe.checkEndpoint(EngineProbe.probeUrl(origin), 1500).getBoolean("running"))
    }
  }

  @Test fun legacyDshHtmlStillCountsAsReady() {
    withServer({ _, _, _ -> Triple(200, "text/html", "<html><title>DeepSeek Harness</title></html>") }) { origin ->
      assertTrue(EngineProbe.checkEndpoint(EngineProbe.probeUrl(origin), 1500).getBoolean("running"))
    }
  }

  @Test fun startupTokensAreRemovedFromDiagnosticOutput() {
    val log = "dsh web: http://127.0.0.1:3080/?token=sample-private-token\nother log"
    val redacted = EngineProbe.redactStartupTokens(log)
    assertFalse(redacted.contains("sample-private-token"))
    assertTrue(redacted.contains("?token=[redacted]"))
    assertTrue(redacted.endsWith("other log"))
  }
}
