# Android 子代模型选择

## 修复的行为

DSH 0.2.2-rc.5 原先将没有记录模型策略的会话限制为父代理的当前模型。即使另一个模型已经在“模型”页面配置完成，`list_subagent_models` 仍可能隐藏它，显式指定时也会出现 `explicit selection is limited to the parent route`。标准、PTC 和 Cordis 的 `subagent_fork` 预设还没有开启模型选择参数。

Android 独立运行时现在采用以下行为：

| 场景 | 行为 |
| --- | --- |
| 会话没有记录模型策略，包括恢复的历史会话 | 可显式选择任意已注册提供商下、适配器能够解析的模型 |
| 同一提供商下切换模型 | 使用请求的模型，不要求与父模型相同 |
| 切换到另一已配置提供商 | 使用请求的提供商及模型 |
| 模型没有出现在自动发现目录，但已知准确 ID | 可以查询准确 ID，由适配器解析并在创建子代前预检 |
| 会话已有显式允许列表 | 继续执行该会话保存的列表；不会改写历史记录 |
| 未指定子代模型 | 保持原有继承与预设默认行为 |
| 提供商未注册、模型不受支持或推理强度无效 | 报告错误，不创建子代，也不静默切回父模型 |

此默认变化由 `DSH_ANDROID_STANDALONE=1` 控制，非 Android 环境保持上游行为。模型配置、认证、工具权限和审批机制沿用原有实现。“任意模型”指当前 DSH 的适配器可以实际调用的模型。

## 使用方式

先在模型设置中配置并验证目标提供商和模型。然后让主代理使用指定的提供商 ID、模型 ID 创建子代。主代理可以通过以下查询确认可选项：

```text
list_subagent_models({})
list_subagent_models({"provider":"已配置的提供商 ID"})
list_subagent_models({"provider":"已配置的提供商 ID","model":"准确模型 ID"})
```

普通 `subagent` 和继承上下文的 `subagent_fork` 都支持成对指定 `provider`、`model`，以及目标模型支持的 `reasoning_effort`。显式切换模型时，没有指定推理强度就使用目标模型的默认值，避免携带不兼容的父模型推理强度。不指定模型时，fork 仍然继承父模型。

Fork 的继承历史还可能包含父模型的请求记录，其优先级高于创建时的默认模型参数。因此，新建带历史的 Android 子代会在首次执行前记录实际选定的模型，使选择真正影响首轮请求；冷恢复继续重放子代自己的模型选择，不覆盖它后续的切换。

“子代模型”设置中的显式允许列表仍用于限制新会话。修改设置不会追溯覆盖已保存的会话策略；要使用新的列表，应新建会话。没有保存策略的旧会话直接受益于本次修复，不需要清除数据。自定义预设若自行关闭 `modelSelection`，仍需在该预设中启用它。

## Codex 产品子代的边界

通过已配置 LLM 提供商调用某个模型，与启动 Codex CLI 的产品子代是两条路径。运行时组装发现已安装的 `@deepseek-ai/dsh-subagent-codex` 时，会修正其将 JavaScript 入口交给 `process.execPath` 的问题：当宿主由 Android linker 启动时，该值可能是 `linker64`；补丁明确选择内置 Node，再由已有进程执行桥启动。该产品包不在默认 Host 依赖图中，本次不改变默认安装清单。

社区 Codex 订阅插件的兼容补丁也使用实际 Node 进行语法检查，保留输入、超时和输出上限。

这两项启动修正不安装 Codex 原生 app-server，也不创建 CLI 登录凭据。产品子代能否完整运行，仍取决于设备上是否有可运行的原生程序和有效认证；本次未进行 Android 真机 app-server 验证。

## 构建与验证

补丁针对实际发布的 `0.2.2-rc.5` 包，接入 Termux 构建和 GitHub ARM64 运行时组装流程。修改时逐项检查唯一锚点、JavaScript 语法和重复应用结果；不认识的上游结构会终止构建。

主要文件：

- `scripts/android-subagent-model-routing-patch.mjs`：模型发现和实际委派路由。
- `scripts/android-subagent-fork-model-patch.mjs`：新建 fork 的实际模型选择，防止继承历史盖过请求参数。
- `scripts/android-subagent-ui-presets-patch.mjs`：基础与 Web 预设，以及八种语言的设置说明。
- `scripts/android-codex-subagent-launch-patch.mjs`：Codex 产品子代的 Node 入口。
- `app/src/main/assets/codex-subagent-compat.mjs`：社区订阅插件兼容补丁的 Android 语法检查入口。

回归命令：

```bash
node scripts/test-android-subagent-model-routing.mjs
node scripts/test-android-subagent-fork-model.mjs
node scripts/test-android-subagent-ui-presets.mjs
node scripts/test-android-codex-subagent-launch.mjs
node app/src/main/assets/codex-subagent-compat.mjs --self-test
```

前三项无参测试会下载固定版本的 npm 发布包到临时目录；不会安装依赖或发起模型推理请求。也可以向它们传入已经安装的 `node_modules` 路径。Codex 测试接受 `--published` 来单独下载并检查固定版本发布包，或接受 `--bundle /path/to/dsh-subagent-codex/lib/index.js` 来检查已有包；两种方式均不修改锁定的 Host 依赖图。

测试执行变换后的生产路由函数，覆盖发现、同提供商和跨提供商选择、spawn/fork、精确自定义 ID、旧会话、已保存策略、错误与取消、推理强度和补丁幂等性。预设测试检查每个工具作用域仅注册一次模型发现工具。CI 另外对完整固定版本依赖图应用两次运行时补丁，并进行现有构建验证。

真机验收应在安装包含本次修复的 APK 后，用实际可用的两个模型各创建一个子代，再检查子代实际模型与续聊行为。源码测试和编译通过不代表设备已经更新，也不替代带真实凭据的端到端推理验证。
