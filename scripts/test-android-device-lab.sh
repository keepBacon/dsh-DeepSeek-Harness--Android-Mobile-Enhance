#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
java -m jdk.compiler/com.sun.tools.javac.Main -encoding UTF-8 -d "$work" \
  app/src/main/java/com/dshmobile/shell/DeviceLabPolicy.java scripts/DeviceLabPolicyRegressionTest.java \
  app/src/main/java/com/dshmobile/shell/DevicePressure.java scripts/DevicePressureRegressionTest.java
java -cp "$work" com.dshmobile.shell.DevicePressureRegressionTest
java -cp "$work" com.dshmobile.shell.DeviceLabPolicyRegressionTest
python3 - <<'PY'
from pathlib import Path
from xml.etree import ElementTree as ET

app = Path("app/src/main")
shell = app / "java/com/dshmobile/shell"
android = "{http://schemas.android.com/apk/res/android}"
manifest = ET.parse(app / "AndroidManifest.xml").find("application")

def component(kind, name):
    matches = [x for x in manifest.findall(kind) if x.get(android + "name") == name]
    assert len(matches) == 1, name
    return matches[0]

assert component("activity", ".DeviceLabActivity").get(android + "exported") == "false"
provider = component("provider", "rikka.shizuku.ShizukuProvider")
assert provider.get(android + "authorities") == "${applicationId}.shizuku"
assert provider.get(android + "exported") == "true"
assert provider.get(android + "multiprocess") == "false"
assert provider.get(android + "permission") == "android.permission.INTERACT_ACROSS_USERS_FULL"
service = component("service", ".DeviceLabAccessibilityService")
assert service.get(android + "permission") == "android.permission.BIND_ACCESSIBILITY_SERVICE"
assert service.find("meta-data").get(android + "resource") == "@xml/device_lab_accessibility"
config = ET.parse(app / "res/xml/device_lab_accessibility.xml").getroot()
assert config.get(android + "packageNames") == "com.dshmobile.shell"
assert config.get(android + "canPerformGestures") != "true"
assert config.get(android + "canTakeScreenshot") != "true"
assert config.get(android + "accessibilityFlags") == "flagReportViewIds"
assert ET.parse(app / "res/values/device_lab.xml").find("item").get("name") == "device_lab_target"
ui = (shell / "DeviceLabActivity.kt").read_text()
for name in ("BinderDead", "BinderReceived", "RequestPermissionResult"):
    assert "Shizuku.add" + name + "Listener" in ui
    assert "Shizuku.remove" + name + "Listener" in ui
assert ".daemon(false)" in ui and "Shizuku.unbindUserService(args, previous, true)" in ui
assert "aidl = true" in Path("app/build.gradle.kts").read_text()
aidl = (app / "aidl/com/dshmobile/shell/IDeviceLabProbe.aidl").read_text()
assert "void destroy() = 16777114;" in aidl and "String sample() = 1;" in aidl
probe = (shell / "DeviceLabProbe.kt").read_text()
assert '.put("pressure", JSONObject(DevicePressure.sample()))' in probe
pressure = (shell / "DevicePressure.java").read_text()
assert pressure.count('read("/proc/') == 4
assert all(term not in probe + pressure for term in ["ProcessBuilder", ".exec(", "Thread.sleep", "/proc/self"])
code = (shell / "DeviceLabAccessibilityService.kt").read_text()
assert code.count(".performAction(") == 1 and "node.performAction(AccessibilityNodeInfo.ACTION_CLICK)" in code
assert "node.isPassword || node.isEditable" in code
assert "root.windowId != window" in code
assert all(term not in code for term in ["node.text", "event.text", "dispatchGesture", "performGlobalAction"])
trial = (shell / "DeviceButtonTrial.kt").read_text()
assert "buttonTrial.cancel" in ui and "if (buttonTrial.running) return" in ui
for hook in ("onPause", "onDestroy", "onWindowFocusChanged"):
    assert "buttonTrial.cancel" in ui.split("override fun " + hook, 1)[1].split("\n  }", 1)[0]
assert trial.count("DeviceLabAccessibilityService.check(activity, true)") == 1
assert trial.count("DeviceLabAccessibilityService.check(activity, false)") == 2
assert "handler.removeCallbacks(tick)" in trial and "epoch++" in code
assert "WindowManager.LayoutParams.FLAG_SECURE" in trial and "target.draw(canvas)" in trial
assert "target.id != R.id.device_lab_target" in trial and "frame.recycle()" in trial
assert "share.setOnClickListener" in trial and trial.count("AndroidLab.offerUiRun(") == 1
assert all(term not in trial for term in ("performAction(", "performClick(", "takeScreenshot", "rootInActiveWindow",
                                        "performGlobalAction", "target.text", "event.text", "node.text", "java.io."))
print("Device lab wiring and resource contracts passed")
PY
