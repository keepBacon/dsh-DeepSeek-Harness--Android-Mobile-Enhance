# DSH 安卓分析工作台

适用基线为 GitHub ARM64 的 DSH 0.2.2-rc.5 运行时。升级时需同时更新 Android 壳和内置 Node 脚本。分析工作台分两批增加 44 个工具定义。完整目录共 256 项，包含 mobile_tools 的 204 项和 basic_tools 的 52 项。精简模式下，20 个只读分析工具由 tool_route 代理，目录中不再逐项列出。数量不代表设备拥有所有可选组件。

## 从两版 APK 开始

1. 先在 DSH 中打开一个可写的工作区，放入要对比的两份 APK。使用拆分安装包时，准备 base APK 和对应 splits。
2. 在「应用设置」勾选「显示 APK 分析工作台入口」，点「打开 APK 分析工作台」。这个开关默认关闭，控制原生入口的显示。内置 MCP 有独立开关。
3. 在工作台选择版本对比，先选旧版再选新版。查看清单、资源体积、各 ABI 原生库和 DEX 统计变化。每包最多统计 64 个 DEX，方法引用数按文件相加，可能包含重复引用。遇到不支持或不完整的数据，先查看缺失原因。拆分包检查会提示缺少依赖、循环依赖以及包名和版本不一致。保存历史只记录工作区内的选择和参数，重新打开会重算。文件一旦移走就需要重选。
4. 从 DEX 类或方法详情查看字节码，或用可选 JADX 查看近似代码。签名核验依赖 apksigner，资源表和布局详情依赖 aapt2。缺少工具时请保留原有证据和失败信息。ZIP64 和 DEX 041 不在这一批支持范围内。
5. 选择「交给 AI」前可编辑摘要。确认后会尝试填入当前会话的空白输入框，已有草稿会保留。检查文本后手动发送。APK 原件不随草稿提交。

## 采样与证据

在设置中启动 10、30 或 60 秒前台采样，返回 DSH 重现卡顿。长按停止键可把采样控件切换到屏幕另一侧，也可提前保存或取消。切入后台会取消采样。在工作台内采样可记录留在对话框时的基线。完成后选择工作区里的 dsh-self-*.csv，检查曲线并对比相同操作。采集范围仅限前台 DSH 应用进程。

工作台提供可读摘要、时间线筛选和翻页。需要分享时可确认导出 TXT 摘要到当前工作区。导出内容仍可能包含文件名、类名和方法名，分享前请检查。

- Choreographer 间隔反映回调调度延迟，不能作为 GPU 帧耗时。CPU 以单核为基准，Java 堆用量不包含整机或另一个 Node 进程。
- 外部测试构建可以提供 CSV、JSONL、已脱敏的崩溃或 ANR 日志、am start -W 输出。方法耗时取决于输入中的 method 和 methodMs。trace_case 可读取 Perfetto TrackEvent 切片和 sched_switch 调度统计，也可读取 Chrome JSON 的 B/E/X 事件及 gzip 轨迹。不能跨时钟或写入序列拼接。比较时注意同名事件可能来自不同线程。
- 同一次对比要保留一致的设备、场景、启动方式和方法标识。数值缺失时留空。用 metrics_table 先检查样本量，再用 trace_compare 或 metrics_compare 比对。
- 图片对比支持尺寸相同的 8 位 RGB 或 RGBA PNG。OCR 需要 Tesseract 和所选语言包。录屏分析需要 FFmpeg，仅检查 MP4 前 60 秒的场景切换和疑似冻结。

可用于工作区的示例数据如下。

```csv
timestampMs,device,build,scenario,launchType,firstFrameMs,readyMs,frameMs,refreshHz,cpuPct,memoryMiB,threads,gcCount,method,methodMs
0,phone-A,dev-1,home,cold,425,560,18,60,33,88,47,0,loadHome,35
500,phone-A,dev-1,home,cold,,,25,60,27,91,49,1,loadHome,40
```

## 设备与 MCP

- 在「应用设置 → 设备实验室」中申请 Shizuku 权限。v13 及以上可手动运行一次独立进程自测。自测显示整机内存、交换空间以及 CPU、内存、I/O 的 PSI some 等待占比（10、60、300 秒）。再次自测可查看可用内存变化。设备缺少对应计数时显示横线。只有点选「将本次压力读数提供给 MCP」并返回 DSH 后，shizuku_status 才会在采样后 60 秒内附带读数。无障碍仅测试 DSH 设备自测页上的指定按钮，检查可见区域和请求用时。切换前台会终止自测。shizuku_status 和 device_profile 读取主页面最近一次回到前台时的快照，超过一分钟即标为过期。
- 在 MCP 管理中添加 stdio 或 Streamable HTTP 服务。对已启用的服务点「检测目录」会单独启动进程或发起连接，显示握手和目录耗时。mcp_refresh 比较最近一次已保存的目录，连接失败会标出旧目录。mcp_diagnose 显示近期探测记录和连续失败次数。mcp_resources 指定 server 后只显示已保存的资源和提示模板名称，不拉取外部内容。每个服务可单独设置启动超时（1–12 秒）和调用超时（1–300 秒），应用后重启引擎。外部服务的命令和来源需要由使用者确认。
- mobile_tools 本身通过 stdio 提供工具、资源目录、内置工具参数模板和中文提示模板。没有默认在手机上开放网络监听端口。
- 在应用设置开启按需加载，重启引擎后用 catalog_search 搜索「反编译」等意图。先传工具名给 tool_route 取参数，再附上 arguments 执行只读分析。写入类工具不能通过此入口执行。mcp_schema_budget 可对比完整和精简目录的 JSON 字节数。
- mcp_task_view 查看当前进程最近 32 项分析任务的状态。传入 id 和 cancel=true 可请求取消。以任务终态确认是否已停止。
- 对较长的分析结果，按 artifact_page 给出的 nextCursor 继续读取。结果引用仅在当前服务会话内有效，保留时限一小时。可用 discard 提前释放。
- [专业子任务及并行参数](DSH_ANDROID_SUBAGENT_PARALLEL.md)适用于 0.2.2 的子任务补丁。同一 MCP 服务按顺序处理大文件分析，可同时接受一个执行中任务和两个排队请求。排队超过 15 秒将返回超时，取消排队不会读取文件。单次可以请求最多三个任务，并发仍受 Host 限制。

## 浏览器与项目工具

在应用设置选择关闭、本机或云端。只有手动选择的模式生效。网站填写 HTTPS 源站。远端仅接受自有 Playwright 服务的 wss 地址，使用与客户端匹配的主次版本。云端会收到请求的网页地址。只用独立临时上下文读取批准的网站，不转移手机浏览器的个人状态。组件不可用时保持现有设置。

新版完整构建包含 playwright-core 1.62.0 客户端，不附带桌面浏览器二进制文件。解析位置为内置前缀下的 lib/dsh-browser、lib/dsh-dev-tools 或 DSH 同目录下的 node_modules/playwright-core。本机还需要能正常启动并具备沙箱的 Chromium。browser_preflight 默认只检查组件，传入 launch 为 true 才实际尝试启动或连接。browser_read、browser_flow、browser_test 分别返回渲染结果、指定文字的等待结果和多视口横向溢出数据。

项目记忆由 memory_store 显式保存，提供 project、key、text、source。各工作区使用不同的 project。memory_recall 支持键名、别名、文本和可选的同模型同维度外部向量。默认在本地按 Unicode 二元和三元片段计算字面相似度，适合检索中英文项目名和术语。修改或删除置顶记忆时，先读取最新 revision。

project_checkpoint 可用 save 保存摘要和后续步骤，list 列出记录，preview 检查引用的记忆是否已变化，forget 删除记录。预览不会还原文件或执行步骤。context_guard 是摘要检查工具，需要显式调用。它不自动重写会话或重试压缩。

build_triage 接收本地编译日志。regression_lab 接收两份测试结果数组，每项包含 name 和 pass、fail 或 skip 状态的 status。transfer_plan 只对比两份相对路径、SHA-256、字节数清单，字段为 path、sha256、bytes。release_stage 核验本地制品和 version、sha256、bytes 清单。这一批不执行远程构建、上传或发布。

## 验证

使用 Node 24、Python 3 与 JDK 17 或更新版本，在仓库根目录运行。

```bash
python3 scripts/validate-ci-mobile-esm-closure.py
bash scripts/test-android-apk-workbench.sh
bash scripts/test-android-device-lab.sh
bash scripts/test-android-self-profile.sh
node scripts/test-dsh-lab-memory.mjs
node scripts/test-dsh-lab-tasks.mjs
node scripts/test-dsh-apk-lab.mjs
node scripts/test-dsh-trace-lab.mjs
node scripts/test-dsh-mcp-lab.mjs
node scripts/test-dsh-lab-integration.mjs
bash scripts/check-remaining-fixes.sh
```

完整 Android 安装测试需要正式运行时快照。分支预检使用临时占位资产，只验证构建，不能用作可运行的发行包。真机验收时分别验证无授权、撤权、切后台、目录服务超时、低存储、不可解析样本、保留草稿及浏览器手动切换。
