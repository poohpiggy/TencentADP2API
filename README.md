# TencentADP2API

**把学校 / 教育版的腾讯智能体平台（ADP / LKE）应用，接成 OpenAI 兼容接口。**

对外是标准 OpenAI 协议，主要在 **DSH** 下开发和测试。

> ⚠️ 本项目为**非官方第三方工具**，与腾讯公司无隶属关系。
> 鉴权使用平台控制台生成的 AppKey，调用官方公开的对话接口。

---

## 它能做什么

| 能力 | 说明 |
|---|---|
| 流式对话 | 标准 `chat.completion.chunk` |
| 思考过程 | 输出 `reasoning_content`，客户端可折叠显示 |
| **工具调用** | 把模型的文本输出桥接成标准 `tool_calls`（见下方说明） |
| 真实用量 | `usage` 里的 input / output tokens |
| 上下文续传 | 支持服务端会话记忆 |

---

## 兼容性说明

> ⚠️ **本项目主要在 [DSH](https://github.com/deepseek-ai/deepseek-harness)（DeepSeek Harness）下开发和测试。**

协议层是标准 OpenAI 接口，理论上任何客户端都能连。但代理内部有几处**针对 DSH 的内容处理**：

- 剥除 `<ctx>` 时间戳注入
- 剥除 `<system-reminder>` 技能清单
- 识别 `Time sampled while…` 这类元信息消息
- 按"本次对话的第一句话"识别会话（因为 DSH 不同对话传同一个 user）

这些逻辑只在匹配到 DSH 的痕迹时触发，其他客户端一般不受影响——但**没有系统验证过**。

| 客户端 | 状态 |
|---|---|
| **DSH** | ✅ 主要测试环境 |
| Cherry Studio / ChatBox | ⚠️ 未验证 |
| Codex CLI | ⚠️ 部分可用（需 `wire_api = "chat"`；system prompt 47K、单轮 12K+ token，偶发上游断流） |
| Cline / Roo Code | ⚠️ 未验证 |

提 issue 时请附上：**客户端名称与版本 + 代理终端日志**（每次请求都会打印 `req` / `resp` 两行）。

---

## 快速开始

### 1. 装 Node.js

https://nodejs.org 下载 LTS 版，一路下一步。

### 2. 填 AppKey

打开 `启动.cmd`，把这一行填上你的密钥：

```bat
set ADP_APPKEY=你的密钥
```

> 怎么拿？见下面的 [如何获取 AppKey](#如何获取-appkey)。

### 3. 启动

双击 `启动.cmd`，看到这行就成了：

```
TencentADP2API on http://127.0.0.1:8791/v1  model=deepseek-flash  key=ok
```

### 4. 客户端配置

| 项 | 值 |
|---|---|
| Base URL | `http://127.0.0.1:8791/v1` |
| API Key | 随便填（本地不校验；设了 `PROXY_KEY` 才校验） |
| 模型名 | `deepseek-flash` |

工具调用是自动的：客户端请求里带 `tools` 就会启用，不需要改模型名。

---

## 如何获取 AppKey

### 前提：应用必须已发布

AppKey 只有在应用**发布之后**才生效。没发布的话调用会返回 `4505004 应用密钥无效`。

---

### 操作步骤（校园版控制台 `edu.tencent.com`）

> 本项目面向**学校 / 教育版**用户。以下流程以校园版控制台为例，其他专属版界面类似。

#### 第一步：进入「我的智能体」

```
https://edu.tencent.com/agent/#/agent/personSpace?school_code=<你的学校代码>
```

登录后，左侧菜单点「**我的智能体**」。

![我的智能体](docs/img/01-my-agents.png)

> `school_code` 是你学校专属的，别对外分享。

#### 第二步：创建智能体

点右上角「**创建智能体**」：

![创建智能体](docs/img/02-create-agent.png)

| 字段 | 填什么 |
|---|---|
| 名称 | 随便起，比如「本地助手」 |
| 简介 | **写中性的**，比如「通用问答助手」。别写"可执行命令"之类 |
| 模式 | **单 Agent 对话模式** |

#### 第三步：配置模型

进入智能体 → 「模型设置」：

![模型设置](docs/img/03-model-settings.png)

| 项 | 建议值 |
|---|---|
| **思考模型** | `DeepSeek-V4.1-Flash-1017（原厂）` |
| **生成模型** | 同上，**别用 Auto**（用 Auto 可能落到别的模型，前后风格不一致） |
| 温度 | `0.3`（工具调用需要稳定，别用 0.7） |
| 最大输出长度 | `128000` |
| **深度思考** | **打开** |
| **推理强度** | **高** |
| 上下文轮数 | `10` |

其余项（多模态、文档解析、Prompt 改写、一键优化）**保持默认**，它们只在对应功能开启时才用。

![模型参数](docs/img/04-model-params.png)

#### 第四步：角色指令留空

「角色指令 / 提示词」这一栏**必须留空**（或只写一句「你是助手」）。

> 平台上预置的人设会让模型坚信"我没有执行能力"，工具调用会时好时坏，
> 甚至把工具清单判定成"提示词注入"直接拒绝。留空就没有这个包袱。

#### 第五步：发布

点右上角「**发布**」，等待约 3 分钟生效。

![发布](docs/img/05-publish.png)

> 不需要"上架到广场"，发布到个人空间就够了。

#### 第六步：创建 AppKey

1. 点顶部「**应用发布**」→「**服务状态**」

![应用发布](docs/img/06-app-release.png)
2. 往下翻，找到「**API 调用**」区块
3. 点右上角「**创建 AppKey**」
4. 列表里出现一条 `Q****V`，状态「已启用」

![API 调用](docs/img/07-api-key.png)
5. 点「**复制**」

#### 第七步：填进配置

粘贴到 `启动.cmd` 里：

```bat
set ADP_APPKEY=你刚才复制的那串
```

---

### 注意事项

- **必须复制粘贴**，不要手打——这串密钥很长，认错一个字符就报 `4505004`
- 密钥等同于账号权限，**不要提交到 Git、不要贴到公开群**
- 一个密钥对应一个应用，切换应用就要换密钥
- 应用重名没关系，AppKey 是绑应用 ID 的

---

## 为什么不用官方 Gateway（原生 function calling）

腾讯云 ADP **确实有一个 OpenAI 形状的原生网关**，支持 function calling：

```
POST https://api.adp.cloud.tencent.com/chat/completions
Authorization: Bearer <ADP_API_KEY>
```

> 注意：**没有 `/v1`**，跟标准 OpenAI 路径不同。

如果能用这条路，本项目那套文本级工具调用桥接就完全没必要了——工具调用会是原生的，首字延迟低、参数逐字流、不会出现标记泄漏。

**但学校 / 教育版用户拿不到 `ADP_API_KEY`。**

| 凭据 | 长度 | 官方 Gateway | AppKey SSE |
|---|---|---|---|
| `ADP_API_KEY`（Tool Key） | — | ✅ 唯一可用 | — |
| 应用 AppKey | 128 位 | ❌ 401 | ✅ |
| 教育版 API Key | 36 位 UUID | ❌ 401 | ❌ |
| 教育版登录 token | 64 位 | ❌ 401 | ✅ |

`ADP_API_KEY` 只在下面两个入口创建，**教育版控制台（`edu.tencent.com`）没有这个页面**：

- 公云：`https://adp.cloud.tencent.com/adp#/key-manage`
- 独立站：`https://adp.tencent.com/adp#/key-manage`

上表中三种凭据打 `api.adp.cloud.tencent.com` 都实测返回：

```json
{"error":{"code":"AuthenticationError","message":"模型认证失败，凭证无效或已过期。"}}
```

所以本项目只能走 **AppKey + agent SSE**，工具调用只能靠文本桥接。这是平台限制，不是实现偷懒。

> 如果你有公云 / 独立站账号，能拿到 Tool Key，建议直接用
> [腾讯官方的 DSH 插件](https://github.com/TencentCloudADP/Tencent-ADP-dsh-plugin)，
> 它走原生 Gateway，不需要桥接。

---

## 关于工具调用（重要）

平台接口**本身不支持 function calling**。模型只能把调用"写"在正文里。

本项目做的事是：识别这些文本，转成标准 `tool_calls` 返回给客户端。

已支持的写法：

| # | 形态 |
|---|---|
| 1 | `<toolcall name="pwsh"><parameter name="command">dir</parameter></toolcall>` |
| 2 | `<toolcall><toolname>pwsh</toolname><arguments>{"command":"dir"}</arguments></toolcall>` |
| 3 | `<toolcall>{"name":"pwsh","arguments":{...}}</toolcall>`（`tool_call` / `tool-call` / `tool call` 都认） |
| 4 | `<tool_call name="pwsh">{"command":"dir"}</tool_call>`（名字在属性、体内是裸参数） |
| 5 | `< \|\|DSML\|\| invoke name="pwsh">…</ \|\|DSML\|\| invoke>`（全角竖线、带空格都认） |
| 6 | `pwsh(command="dir C:\\")` 伪代码 |
| 7 | 裸 JSON：`{"command":"dir C:\\"}` |
| 8 | 围栏块：```` ```pwsh\ndir C:\\\n``` ````（`powershell` / `ps` / `shell` 等别名也认） |
| 9 | `<tool>\ncommand: dir\n</tool>`（参数以 `键: 值` 写在体内） |

JSON 里的参数容器字段名，以下写法都认：
`arguments` / `args` / `params` / `parameters` / `input`。

代理会通过 system 提示**要求模型统一使用第 3 种格式**，上面的其余写法是模型不听话时的兜底。

**这意味着：**
- 首字延迟比原生 function calling 高（要等模型把整段写完才能解析）
- 极端情况下模型会发明新写法，代理解析不了就只能降级成纯文本回答
- 参数是最后一次性下发的，不是逐字流

---

## 配置项

在 `启动.cmd` 里改，或用环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ADP_APPKEY` | 必填 | 应用密钥 |
| `PORT` | 8791 | 端口 |
| `HOST` | 127.0.0.1 | 改 `0.0.0.0` 可局域网访问 |
| `PROXY_KEY` | 空 | 设了之后客户端要带 `Authorization: Bearer <值>` |
| `ADP_MODEL` | `deepseek-flash` | 客户端里显示的模型名 |
| `COPY_MODE` | `stateless` | `session` = 服务端记上下文；`stateless` = 每轮重发历史 |

---

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `4505004 应用密钥无效` | 密钥错 / 应用没发布 | 重新复制；确认已发布 |
| 回复里出现 `< \|\|DSML \|\|` 等标记 | 模型又发明了新写法 | 提 issue，附上原文 |
| "工具没有返回结果"、反复重试 | 工具结果没回传 | 更新到最新版本 |
| 首句回"请告诉我需要完成的任务" | 客户端注入的元信息被当成提问 | 更新到最新版本 |
| 端口被占用 | 8791 冲突 | 改 `PORT` |
| 客户端报 404 | baseURL 少了 `/v1` | 补上 |

日志里每次请求会打：

```
req content=… tools=33 useTools=true stream=true
resp text=… calls=1 clean=0字 usage=1234
```

`clean=0` 是理想状态（正文干净、只有工具调用）。

---

## 已知限制

- **客户端适配**：以 DSH 为主，其他客户端未系统验证（见上方「兼容性说明」）
- **基于旧版接口**：`/v1/qbot/chat/sse` 官方标注 **2026-12-31 下线**，新版是 `/adp/v2/chat`（事件结构不同，迁移中）
- **缓存命中率**：接口不返回，客户端显示 0% 属于"未知"
- **采样参数**：温度 / max_tokens 由平台应用配置决定，请求里传了也无效
- **模型选择**：由应用绑定，请求里的 `model` 字段被忽略
- **多用户**：同一 AppKey 共享额度，无内置配额控制

---

## 文件

| 文件 | 用途 |
|---|---|
| `tencent-adp-2api.mjs` | 主程序，零依赖，Node 18+ |
| `parsers.mjs` | 工具调用解析（7 种格式） |
| `启动.cmd` | Windows 启动脚本（GBK + CRLF） |
| `config.example` | 配置项示例 |
| `docs/img/` | AppKey 获取流程截图 |

---

## 更新记录

### v1.0.1

- **修复**：回复中的 Markdown 表格被误判为 DSML 标记而整段丢弃
- **修复**：`<tool_call name="...">{"参数":...}</tool_call>` 因体内无 `name` 字段被丢弃
- **修复**：围栏块写法（含 `powershell` 等语言别名、`pwsh: 命令` 形式）解析失败
- **修复**：`<tool>\ncommand: ...\n</tool>` 形式未被识别
- **改进**：system 提示显式约定调用格式，减少模型自创写法
- **改进**：参数容器支持 `params` / `parameters` / `input`
- **改进**：连续 40 次工具调用实测 40/40 成功

### v1.0.0

- 首个公开版本：OpenAI 兼容接口、流式输出、7 种工具调用文本格式解析

---

## 许可

本项目的**源代码**采用 MIT 许可（见 [LICENSE](LICENSE)）。

### 与腾讯的关系

- 本项目是**非官方第三方工具**，与腾讯公司无隶属关系，未获其背书
- 代码完全原创，**不包含、不分发**腾讯的任何代码
- MIT 许可只覆盖本仓库的代码，**不构成对腾讯服务的任何授权**
- 项目名中的 `Tencent` 仅用于指明所连接的平台，属指代性使用

### 使用者责任

- 请使用**你自己**的 AppKey，不要共享或转售
- 使用本工具即表示你同意自行遵守腾讯云 / 教育版平台的**服务条款**
- 产生的费用、配额消耗、账号风险由使用者自行承担
- 请勿将本工具包装成对外公共 API 服务，那可能违反平台条款

### 接口变更

上游接口由腾讯控制，可能随时变更或下线。本项目按现状提供，不承诺长期可用。
