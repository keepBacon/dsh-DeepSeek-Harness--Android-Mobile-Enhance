# Android Host 启动超时后无法重试

## 问题与原因

截图中的启动阶段是 `node-live-http-timeout`，随后重试提示“旧引擎未完全停止，已取消再次启动”。旧代码先调用 `Process.destroy()`，再调用 `Process.destroyForcibly()`，但把第二次调用直接解释成“已发送 SIGKILL”。

Android 的 AOSP `UNIXProcess` 没有覆写 `destroyForcibly()`；基类实现会再次调用 `destroy()`，其 native 实现发送的是 SIGTERM。如果 Node 或插件的关闭流程没有结束，两次 TERM 都无法解除重启阻塞。

依据：

- [Android UNIXProcess](https://android.googlesource.com/platform/libcore/+/refs/heads/main/ojluni/src/main/java/java/lang/UNIXProcess.java)
- [Android UNIXProcess native signal implementation](https://android.googlesource.com/platform/libcore/+/refs/heads/main/ojluni/src/main/native/UNIXProcess_md.c)
- [Android API 35 Process base implementation](https://android.googlesource.com/platform/prebuilts/fullsdk/sources/+/refs/heads/androidx-constraintlayout-release/android-35/java/lang/Process.java)

这解释了停止失败的代码缺陷；截图本身不能说明最初 HTTP 未就绪由哪个插件或配置引起。`Previous Web trial auto-recovery: gateway-unavailable` 是上次试运行的记录。

## 修复行为

1. Host 启动时先加载 APK 自带的 `dsh-host-identity.cjs`，在其他 Node preload 与 DSH 插件执行前，把该进程的 `/proc/self/stat` 写到本次启动专用的私有文件。
2. 一次性环境变量在 preload 中立即删除，避免后续 Node 子进程或 worker 复用、覆盖父进程身份。原有 Node 兼容 preload 和直接启动／系统 linker 回退顺序保持兼容。
3. `ManagedHostProcess` 包装实际的 Java Process。TERM 等待后，核对记录和当前 `/proc` 中的 PID、父 PID、启动时钟以及应用 UID，再通过 `android.system.Os.kill(..., SIGKILL)` 明确发送强制终止信号。
4. 信号发出后仍等待真实退出。无法核验身份、信号失败或仍未退出时，保留旧进程引用并阻止第二个 Host。诊断显示实际强制终止状态。
5. 启动后的短暂退出检查绑定不可变的 `launched` 引用；旧启动回调不能清除其他启动的进程引用或诊断。两个遗漏检查的恢复分支也必须等停止成功后再启动。

## 自动验证

运行：

```sh
bash scripts/test-android-host-process.sh
node scripts/test-android-engine-stop-contract.mjs
node scripts/test-android-boot-timeout-recovery.mjs
node scripts/test-android-engine-service-threading.mjs
node scripts/test-android-watchdog-recovery.mjs
node scripts/test-android-stale-host-mode-recovery.mjs
node scripts/test-android-preboot-crash-recovery.mjs
```

行为测试编译生产环境使用的 Java 包装类，并启动真实 Node 子进程模拟忽略 TERM 的 Host；它也覆盖身份不匹配时拒绝发送信号、失败时保留记录以及退出后清理。Linux 测试使用注入的系统 KILL 实现，Android 构建由 CI 编译验证实际 `Os.kill` 接线。

## 设备验收

覆盖安装包含此修复的 APK 后，检查正常启动、启动超时后的“重试”、安全模式切换以及快速重复点击恢复按钮。每次重启都应先确认旧 Host 退出，再出现一个新 Host。若仍遇到 HTTP 启动超时，复制包含 `engine.log` 与 `Host force-stop` 的完整诊断以定位原始 Gateway 问题。

自动测试不能替代真机验收。本次不删除会话、附件、插件清单或用户 profile 配置；安装新版本也无需清除应用数据。
