package com.dshmobile.shell;

import java.net.URI;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

/** Map an already-configured, trusted Android HTTP proxy into Node's env.
 *  No service-specific routing, PAC guessing, credential injection or TLS changes. */
public final class NetworkProxyPolicy {
  private NetworkProxyPolicy() {}
  public static final List<String> KEYS = Arrays.asList(
      "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy",
      "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY");
  private static final List<String> PROXY_KEYS = KEYS.subList(0, 6);

  private static boolean present(String value) { return value != null && !value.trim().isEmpty(); }

  public static String staticProxyUrl(String host, int port, boolean pac) {
    if (pac || !present(host) || port < 1 || port > 65535) return null;
    try {
      String trimmed = host.trim();
      if (!trimmed.equals(host) || trimmed.indexOf('/') >= 0 || trimmed.indexOf('@') >= 0 ||
          trimmed.indexOf('?') >= 0 || trimmed.indexOf('#') >= 0 || trimmed.indexOf('%') >= 0) return null;
      URI uri = new URI("http", null, trimmed, port, null, null, null);
      if (uri.getHost() == null || uri.getUserInfo() != null || uri.getPort() != port) return null;
      return uri.toASCIIString();
    } catch (Exception invalid) { return null; }
  }

  public static String mode(String host, int port, boolean pac, Map<String,String> inherited) {
    for (String key : PROXY_KEYS) if (present(inherited.get(key))) return "inherited";
    if (pac) return "pac";
    if (staticProxyUrl(host, port, false) != null) return "android-static";
    return "system-route";
  }

  /** Return only overrides. Existing explicit env proxies take precedence. */
  public static Map<String,String> environment(String host, int port, boolean pac,
      List<String> exclusions, Map<String,String> inherited) {
    Map<String,String> out = new LinkedHashMap<>();
    String mode = mode(host, port, pac, inherited);
    boolean realProxy = "inherited".equals(mode) || "android-static".equals(mode);
    if ("android-static".equals(mode)) {
      String url = staticProxyUrl(host, port, false);
      for (String key : Arrays.asList("HTTP_PROXY","HTTPS_PROXY","http_proxy","https_proxy")) out.put(key, url);
    }
    if (realProxy) {
      // DSH's Host, WebView, MCP and OAuth loopback callbacks must stay local.
      // Honor the user's explicit no-proxy rules and Android system exclusions.
      Set<String> bypasses = new LinkedHashSet<>(Arrays.asList("localhost", "127.0.0.1", "::1", "[::1]"));
      for (String key : Arrays.asList("NO_PROXY","no_proxy")) addExclusions(bypasses, inherited.get(key));
      if ("android-static".equals(mode) && exclusions != null)
        for (String exclusion : exclusions) addExclusions(bypasses, exclusion);
      String noProxy = String.join(",", bypasses);
      out.put("NO_PROXY", noProxy);
      out.put("no_proxy", noProxy);
      // Node 24 built-in fetch/http proxy support. Respect explicit opt-outs.
      if (!present(inherited.get("NODE_USE_ENV_PROXY"))) out.put("NODE_USE_ENV_PROXY", "1");
    }
    return out;
  }

  private static void addExclusions(Set<String> into, String input) {
    if (input == null) return;
    for (String value : input.split(",")) {
      String trimmed = value.trim();
      // Accept domain suffixes, wildcard, IP literals and optional ports.
      if (!trimmed.isEmpty() && trimmed.length() <= 253 &&
          trimmed.matches("[A-Za-z0-9.*:_\\[\\]/-]+")) into.add(trimmed.toLowerCase(Locale.ROOT));
    }
  }
}
