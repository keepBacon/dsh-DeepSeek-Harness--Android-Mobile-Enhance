package com.dshmobile.shell

import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketException
import java.net.URL
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.*
import org.junit.Test

class EngineProbeTest {
  private fun withServer(answer: (String, String?, String?) -> Triple<Int, String, String>, run: (String) -> Unit) {
    val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
    val failure = AtomicReference<Throwable?>(null)
    val worker = Thread {
      try {
        while (!server.isClosed) server.accept().use { socket ->
          socket.soTimeout = 2500
          val reader = socket.getInputStream().bufferedReader(Charsets.US_ASCII)
          val request = reader.readLine() ?: return@use
          val headers = mutableMapOf<String, String>()
          while (true) {
            val line = reader.readLine() ?: break
            if (line.isEmpty()) break
            headers[line.substringBefore(':').lowercase()] = line.substringAfter(':', "").trim()
          }
          val query = request.split(' ', limit = 3)[1].substringAfter('?', "")
          val (code, contentType, body) = answer(query, headers["authorization"], headers["cookie"])
          val bytes = body.toByteArray(Charsets.UTF_8)
          val response = "HTTP/1.1 $code Test\r\nContent-Type: $contentType\r\nContent-Length: " +
            bytes.size + "\r\nConnection: close\r\n\r\n"
          socket.getOutputStream().apply {
            write(response.toByteArray(Charsets.US_ASCII))
            write(bytes)
            flush()
          }
        }
      } catch (t: SocketException) {
        if (!server.isClosed) failure.set(t)
      } catch (t: Throwable) { failure.set(t) }
    }.apply { isDaemon = true; start() }
    try {
      run("http://127.0.0.1:" + server.localPort)
    } finally {
      server.close()
      worker.join(3500)
    }
    failure.get()?.let { throw it }
    assertFalse("mock server must stop", worker.isAlive)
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
