# DSH Claude WebAPI Bridge

这是一个可安装到 DSH 0.2.2-rc.5 Web profile 的 bundle 插件。它把
[claude-webapi](https://github.com/zlexdev/claude-webapi) 提供的 OpenAI
兼容网关注册为 DSH 模型提供商，不会自行实现 Claude 私有接口，也不会在
DSH 中读取或保存 Claude 浏览器 Cookie。

## 注册内容

| 项目 | 配置 |
| --- | --- |
| DSH 提供商 | `Claude WebAPI` |
| Provider route | `claude-webapi` |
| 协议 | `openai-completions` |
| 默认地址 | `http://127.0.0.1:8081/v1` |
| 凭据引用 | `CLAUDE_WEBAPI_GATEWAY_KEY` |
| 自动重试 | 关闭，避免限额错误时重复提交 |

模型 ID 来自上游 `claude-webapi` 当前的 `ClaudeModel` 定义：

- `claude-sonnet-4-6`
- `claude-opus-4-6`
- `claude-haiku-4-5`

三个模型以保守元数据注册：上下文窗口 200,000、单次输出上限 8,192。
这两个值是 DSH 侧的安全配置，不代表上游账户的真实配额或模型极限。

## Android / Termux 连接方式

插件只负责 DSH 模型注册。网关必须独立运行：

1. 在 Termux 或另一台可被 DSH Host 访问的机器上，按照上游仓库的说明安装并启动 `claude-webapi` Gateway。
2. 确认 Gateway 的 OpenAI 兼容接口可访问：`GET /v1/models` 与 `POST /v1/chat/completions`。
3. 如果 Gateway 与 DSH 运行在同一台 Android 设备，默认使用 `127.0.0.1:8081`。如果 Gateway 在局域网或云服务器，将 DSH Models 页面里的 Base URL 改成对应的 `http(s)://主机:端口/v1`。
4. 在 DSH 的 **Models → Claude WebAPI** 中填写 Gateway 自己签发的 API Key。它不是 Anthropic API Key。
5. 保存后选择 Claude WebAPI 下的模型，发送一条普通文本消息验证。

不要把 Claude 的 `sessionKey`、Cloudflare Cookie 或其他网页登录凭据填进 DSH 的模型 API Key 栏。DSH 只需要 Gateway API Key；上游 Gateway 的账户认证由 Gateway 自己管理。

## 安装

在 DSH 的 **Plugins** 页面安装这个 GitHub 仓库中的子目录：

```text
keepBacon/dsh-DeepSeek-Harness--Android-Mobile-Enhance
path:plugins/dsh-claude-webapi-bridge
```

建议固定到完整 commit SHA，而不是跟随可变分支。安装后打开 **Models** 页面，确认出现
`Claude WebAPI` provider。该 bundle 只增加一个 route，不会替换其他 pi-ai provider 的
用户凭据；如果你的 profile 自己又对 `llm-pi-ai` 整行写了 config 覆盖，则应合并该
route，避免覆盖已有的静态 provider 配置。

## 限制

- 依赖 DSH 0.2.2-rc.5 的 `@deepseek-ai/dsh-llm-pi-ai`，其他版本不在本插件的验证范围内。
- 流式输出由上游 OpenAI 兼容 Gateway 提供；此插件不代理、不启动 Gateway 进程。
- 此版本只注册文本输入能力，不宣称图片、工具调用或多模态能力已经通过端到端验证。
- 上游项目说明其对 claude.ai 账户的自动化可能违反 Anthropic 服务条款。请自行核对适用条款；本插件不提供绕过登录、访问控制或账户配额的功能。

## 本地检查

在本目录执行：

```bash
npm test
```
