# 工具调用桥接与平台说明

## 为什么不用官方 Gateway（原生 function calling）

腾讯云 ADP **确实有一个 OpenAI 形状的原生网关**，支持原生 function calling：

```
POST https://api.adp.cloud.tencent.com/chat/completions
Authorization: Bearer <ADP_API_KEY>
```

> 注意：**没有 `/v1`**，跟标准 OpenAI 路径不同。

**但学校 / 教育版用户拿不到 `ADP_API_KEY`（Tool Key）。**

| 凭据 | 长度 | 官方 Gateway | AppKey SSE |
|---|---|---|---|
| `ADP_API_KEY`（Tool Key） | — | ✅ 唯一可用 | — |
| 应用 AppKey | 128 位 | ❌ 401 | ✅ |
| 教育版 API Key | 36 位 UUID | ❌ 401 | ❌ |
| 教育版登录 token | 64 位 | ❌ 401 | ✅ |

`ADP_API_KEY` 只在公云（`adp.cloud.tencent.com/adp#/key-manage`）和独立站（`adp.tencent.com/adp#/key-manage`）创建，**教育版控制台（`edu.tencent.com`）没有这个入口**。

所以本项目只能走 **AppKey + Agent SSE**，工具调用靠文本级桥接实现。

> 如果你有公云 / 独立站账号、能拿到 Tool Key，建议直接用 [腾讯官方 DSH 插件](https://github.com/TencentCloudADP/Tencent-ADP-dsh-plugin)。

---

## 文本级工具调用（已支持的写法）

上游接口不支持 function calling，模型只能把调用“写”在正文里，代理负责识别这些文本并转成标准 `tool_calls` 返回给客户端。

| # | 形态 |
|---|---|
| 1 | `<toolcall name="pwsh"><parameter name="command">dir</parameter></toolcall>` |
| 2 | `<toolcall><toolname>pwsh</toolname><arguments>{"command":"dir"}</arguments></toolcall>` |
| 3 | `<toolcall>{"name":"pwsh","arguments":{...}}</toolcall>`（`tool_call` / `tool-call` / `tool call`、参数直接拍平在顶层如 `{"name":"pwsh","command":"dir"}`、或 `arguments` 为 JSON 字符串都认） |
| 4 | `<tool_call name="pwsh">{"command":"dir"}</tool_call>`（名字在属性、体内是裸参数） |
| 5 | `< \|\|DSML\|\| invoke name="pwsh">…</ \|\|DSML\|\| invoke>`（全角竖线、带空格、或把 JSON 参数包在 `parameter name="arguments"` 里都认） |
| 6 | `pwsh(command="dir C:\\")` 伪代码 |
| 7 | 裸 JSON：`{"command":"dir C:\\"}` |
| 8 | 围栏块：```` ```pwsh\ndir C:\\\n``` ````（`powershell` / `ps` / `shell` 等别名也认） |
| 9 | `<tool>\ncommand: dir\n</tool>`（参数以 `键: 值` 写在体内） |

JSON 里的参数容器字段名支持：`arguments` / `args` / `params` / `parameters` / `input`。

代理会通过 system 提示**要求模型统一使用第 3 种格式**（温度设为 `0` 时实测几乎 100% 严格遵循），其余写法为兜底容错。

**桥接模式的特性：**
- 参数在工具块闭合后一次性下发（标准 `<toolcall>` 会提前发工具名 header）
- 极端情况下模型若发明未覆盖的新写法，会降级为纯文本或被标记过滤

[← 返回首页](../README.md)
