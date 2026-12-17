#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
cat > "$tmp/NetworkProxyTest.java" <<'JAVA'
import com.dshmobile.shell.NetworkProxyPolicy;
import java.util.*;
public class NetworkProxyTest {
  public static void main(String[] args) {
    var empty = Map.<String,String>of();
    assert NetworkProxyPolicy.environment(null,-1,false,List.of(),empty).isEmpty();
    assert NetworkProxyPolicy.environment("localhost",8080,true,List.of(),empty).isEmpty();
    assert NetworkProxyPolicy.mode("localhost",8080,true,empty).equals("pac");
    assert NetworkProxyPolicy.staticProxyUrl("proxy.example",8080,false).equals("http://proxy.example:8080");
    assert NetworkProxyPolicy.staticProxyUrl("2001:db8::1",8080,false).equals("http://[2001:db8::1]:8080");
    for (String invalid : List.of("user@proxy.example","proxy.example/path","proxy.example#x","proxy.example\n","http://proxy.example"," proxy.example")) {
      assert NetworkProxyPolicy.staticProxyUrl(invalid,8080,false)==null : invalid;
    }
    var policy = NetworkProxyPolicy.environment("127.0.0.1",7890,false,List.of("*.local","internal.example"),empty);
    assert policy.get("HTTPS_PROXY").equals("http://127.0.0.1:7890");
    assert policy.get("http_proxy").equals(policy.get("HTTPS_PROXY"));
    assert policy.get("NODE_USE_ENV_PROXY").equals("1");
    assert policy.get("NO_PROXY").contains("127.0.0.1") && policy.get("NO_PROXY").contains("*.local");
    var explicit=Map.of("HTTPS_PROXY","http://my-proxy.example:8080","NO_PROXY","example.com","NODE_USE_ENV_PROXY","0");
    var existing=NetworkProxyPolicy.environment("127.0.0.1",7890,false,List.of(),explicit);
    assert !existing.containsKey("HTTPS_PROXY");
    assert !existing.containsKey("NODE_USE_ENV_PROXY");
    assert existing.get("NO_PROXY").contains("example.com");
    assert existing.get("NO_PROXY").contains("localhost");
    assert NetworkProxyPolicy.mode("127.0.0.1",7890,false,explicit).equals("inherited");
    System.out.println("[OK] Android static proxy validation, explicit precedence, PAC refusal and loopback protection");
  }
}
JAVA
javac -d "$tmp" app/src/main/java/com/dshmobile/shell/NetworkProxyPolicy.java "$tmp/NetworkProxyTest.java"
java -ea -cp "$tmp" NetworkProxyTest
