# Android 引擎与页面恢复

## 运行行为

| 现象 | 应用如何处理 |
| --- | --- |
| 界面与后台服务同时冷启动 | 共享运行时安装锁。插件准备期间继续等待，不把尚未创建的 Node 进程判为已退出。 |
| 主页面渲染进程退出 | 清理旧页面、文件选择回调和诊断监听器。回到前台后只重建页面。60 秒内再次退出时显示原生重试按钮。 |
| 弹窗或空间实验室渲染进程退出 | 关闭对应窗口，保留未受影响的页面。 |
| 本机主文档返回 401 或 403 | 尝试重新登录一次。错误页完成加载不会重置次数，过期的异步回调也不会覆盖新页面。 |
| Host 仍存活但 HTTP 超时 | 不主动结束进程。连续 12 次探测失败时，在通知中提供手动重启入口。 |
| Host 已退出 | 后台首次发现后尝试恢复。重试间隔依次为 5、10、20、40、80、120 秒，上限 120 秒。连续三次探测成功后重置。 |
| 用户从通知中停止引擎 | 当前进程内的页面断线回调尊重停止操作，允许手动重新连接。 |
| 长时间运行积累大量日志 | 诊断按需读取文件尾部。登录地址在后台分段查找，诊断文本中的登录令牌会被遮盖。 |

页面重建会丢失只存在于渲染进程中的临时输入。手动重启 Host 可能中断正在执行的任务。恢复逻辑不会主动删除会话、插件或工作区。

## 验证

在仓库根目录执行以下回归测试。第一组使用生产 Java 类和模拟时钟，第二组启动实际的测试子进程，后两项检查 Android 回调的接线。

```sh
bash scripts/test-android-runtime-stability.sh
bash scripts/test-android-host-process.sh
node scripts/test-android-mainframe-error-recovery.mjs
node scripts/test-android-engine-service-threading.mjs
```

GitHub 的 Validate build preflight 使用占位运行时编译调试 APK。真机验收需要包含完整 ARM64 运行时的构建。

### 真机验收清单

- 首次解压时切换前后台，再旋转屏幕。确认只安装一次，启动后能打开工作区。
- 在测试会话中执行长任务，锁屏、解锁并返回。确认页面正常时没有强制刷新，任务仍在继续。
- 在调试设备上模拟系统回收渲染进程。确认页面回到前台后恢复、Host 进程未变，短时间再次回收会显示手动重试。
- 从通知停止引擎后切换前后台。确认页面错误不会自行启动 Host，再手动连接。
- 在小屏横屏下查看较长的启动诊断。确认能滚动查看日志并操作重试、复制诊断及安全模式。
- 使用测试用更新入口触发失败。确认进度结束后可以回到 DSH。

## 参考实现

- [DSHA 的服务探测与重试](https://github.com/DSH-APP/DSHA/blob/cf2a6a9ca4230ca190afcb439cb2b26e18259c32/app/src/main/java/com/deepseekharness/app/HarnessService.java#L509-L570) 提供了启动期间跳过检查、丢弃过期结果和限制重启频率的思路。
- [dsh-mobile-apk 的前台页面恢复](https://github.com/kelai141/dsh-mobile-apk/blob/d41878dec506bf90c673347f7aa0db3ba2f9e5ba/app/src/main/java/com/dsharnessmobile/shell/ForegroundPageRecoveryPolicy.kt) 将页面恢复与引擎保活分开。
- [DSHLocal 的进程退出处理](https://github.com/adetion/DSH-for-Android/blob/3a423f5607b508f58c63fe69084a6875d57166ac/DSHLocal/app/src/com/dsh/phone/local/LocalRuntime.java#L1069-L1101) 区分主动停止和意外退出。
- [Android WebViewClient 回调契约](https://developer.android.com/reference/android/webkit/WebViewClient#onRenderProcessGone(android.webkit.WebView,%20android.webkit.RenderProcessGoneDetail)) 要求单独处理每个受影响的 WebView。
