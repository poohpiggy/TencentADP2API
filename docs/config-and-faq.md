# 配置项与故障排查

## 配置项

在 `config.txt`（也支持 `config.ini` / `config.cfg` / `.env`）里修改，或通过系统环境变量传入（系统环境变量优先级更高）：

### 1. 模型与 AppKey（`[models]` 段）

```ini
[models]
deepseek-flash=你的128位AppKey
# minimax-m4-highspeed=你的MiniMax应用AppKey
# kimi=你的Kimi应用AppKey
```

- 在 `[models]` 下面一行写一个 `模型名=AppKey`：只用一个模型写一行即可；挂多个模型后 `/v1/models` 会把全部模型列给客户端，按请求 `model` 路由到对应 `AppKey`（像中转站一样单端口切换）。
- 每个 `AppKey` 的**并发门禁（`ADP_MAX_CONCURRENT` / `460011` 冷却）相互独立**；在 `session` 模式下中途切换模型时，代理会自动用 `flattenCompact` 压缩前文历史并无缝续传给新模型（并失效旧模型绑定，来回切换也不丢中间轮）。
- 纯环境变量可传 `ADP_MODELS=name1=key1,name2=key2`；旧版 `ADP_APPKEY=` + `ADP_MODEL=` 仍向后兼容。

### 2. 其余全局参数

| 变量 | 默认 | 说明 |
|---|---|---|
| `ADP_MODELS` | 空 | 环境变量形式的多模型映射（`m1=k1,m2=k2`），优先级高于配置文件 `[models]` |
| `PORT` | `8848` | 监听端口 |
| `HOST` | `127.0.0.1` | 改 `0.0.0.0` 可局域网访问 |
| `PROXY_KEY` | 空 | 设了之后客户端要带 `Authorization: Bearer <值>` |
| `ADP_MODEL` | `deepseek-flash` | 请求未传 `model`（或仅单 `ADP_APPKEY` 兼容模式）时使用的默认模型名；若不在 `[models]` 里则取第一行 |
| `COPY_MODE` | `stateless`（`config.example` 默认 `session`） | `session` = 服务端记上下文；`stateless` = 每轮重发历史 |
| `NODE` | `node` | `启动.cmd` 使用的 Node.js 路径（未加 PATH 时可填 `node.exe` 完整路径） |
| `ADP_MAX_SESSIONS` | `500` | `session` 模式下最多记多少个会话，超了按 LRU 淘汰最早的 |

> **`session` 模式下同首句的两个对话不会串线。** DSH 不发 `body.user`，会话键只能靠「首句提问」定位，所以两个开头一字不差的对话原本会共用同一个上游 `session_id`。代理现在按**历史状态指纹的前缀**查分支表（已存状态必须是当前历史的前缀才算同一段对话的延续），并要求续接时当前历史比槽位存的时候更长、同一个槽位只被续接一次，第二次来的判定为另一条分支、换新会话重新灌压缩历史。算种子与指纹时会排除 DSH 注入的噪声用户消息（审批策略变更通知、环境元信息、`<ctx>` / `<system-reminder>` 包壳），否则它们一出现就整张表查不到、每轮重灌压缩历史；上行 `content` 不受影响。正常多轮续接不受影响；代价是同开头的第二个对话在第 2 轮要重发一次压缩历史。
| `ADP_IDLE_MS` | `90000` | 上游多少毫秒**一帧都不推**就判定断流并收尾（空帧期上游一直在推帧，不受影响） |
| `ADP_MAX_TURN_MS` | `1800000` | 单轮总时长上限（毫秒），防止上游只发心跳永远不断 |
| `ADP_THINK_RETRIES` | `0` | 思考完没出正文时自动附带思考草稿重试的次数（实测长任务上从没成功过，默认关闭） |
| `ADP_PROMISE_RETRIES` | `2` | 工具模式下模型只输出「我先确认/查看/开始搭建 / 正在确认/把内容写入…」空头预告而漏附 `<toolcall>` 时的自动重试次数（`0` = 关闭） |
| `ADP_EMPTY_RETRIES` | `1` | 上游正常收尾（带 `usage` 或 `is_final`）却输出 0 正文且 0 工具调用时，携带思考草稿换新会话自动纠偏的次数（`0` = 关闭） |
| `ADP_SESSION_RESET_RETRIES` | `1` | 上游返回 `400400`（会话异常或历史过大）时，换新会话并灌入压缩历史重试的次数（`0` = 关闭）。正文已经流给客户端后不再重试，避免重复回答；只流过思考时仍可重试 |
| `ADP_CALL_CONTINUE_RETRIES` | `1` | 上游正常收尾（带 `usage` / `is_final`）但工具调用的 JSON 写到一半被截断、尾巴整段丢弃时，自动换新会话要求重新输出完整调用的次数（`0` = 关闭）。客户端已经收到过正文就不重试，避免重复回答 |
| `ADP_ESCAPE_THINK_DOLLAR` | `1` | 把思考（`reasoning_content`）里代码块与行内代码之外的 `$` 转义成 `\$`，避免 DSH 当 KaTeX 公式渲染成斜体。设 `0` 关闭、保留原始 `$`（思考里真写 LaTeX 公式时用） |
| `ADP_DRAFT_CHARS` | `2500` | 救场重试时附带的「思考草稿」长度 |
| `ADP_SESSION_MAX_TURNS` | `0` | `session` 模式跑满 N 轮后主动丢掉会话，下一轮自动灌压缩历史续传（`0` = 关闭） |
| `ADP_CHUNK_CHARS` | `6000` | 工具调用被平台截断后，自动精简重试时要求的单次字数（上限按 4/3 算，默认即 6000～8000）。不再参与工具提示 |
| `ADP_THROTTLE` | `5` | 上游分片节流（毫秒），调大更省流量、更不流畅。2026-12-19 实测设 `0` 不提速（5 轮中位 152 vs 170 字/s），保持默认即可 |
| `ADP_MAX_CONCURRENT` | `3` | 单个 `AppKey` 的上游同时在途请求上限（防 `460011`；`0` 表示不限制） |
| `ADP_MIN_INTERVAL_MS` | `350` | 单个 `AppKey` 发往上游请求的最小启动间隔（毫秒），用于平滑突发并发 |
| `ADP_MAX_RETRIES` | `4` | 未吐首字前遇到 `460011` / `460701` / `429` 时的最大自动退避重试次数 |
| `ADP_RETRY_BASE_MS` | `2500` | 触发限流后的冷却基础时长（毫秒，连续触发时按该 `AppKey` 指数退避）；`460701` TPM 配额限流按 6 倍起步（默认 15 秒），最长 60 秒 |
| `ADP_SSE_URL` | 平台默认地址 | 换接口地址时用，一般不用改 |
| `ADP_VISITOR_BIZ_ID` | `dsh` | 上游请求体的访客标识，控制台「用户」列显示的就是它。原先写死成 `copy`，所有会话在控制台里都归到同一个用户名下 |

调试开关（平时不用开）：`ADP_DEBUG=1` 打印解析失败原文，`ADP_DUMP_HEADERS=1` 打印请求头。

---

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `未配置模型 "xxx"` | 请求里的 `model` 不在 `[models]` 列表内 | 在 `config.txt` 的 `[models]` 下补上 `xxx=AppKey` 或在客户端改选列表里已有的模型名 |
| `4505004 应用密钥无效` | 密钥错 / 应用没发布 | 重新复制 128 位 AppKey；确认已发布 |
| `上游思考 XXXX 字后被平台断流` / `0 正文` | 平台在思考结束后把流掐了（无 usage）；也可能是单轮上下文过大 | 发「继续」或精简上下文重试；想自动救场可开 `ADP_THINK_RETRIES=1`（实测长任务上没成功过） |
| `460011 超出并发数限制` / `429` | 突发请求触发对应应用限流 | 代理已按 `AppKey` 内置并发控制与重试（不拖累其他模型）；仍触发可调大 `ADP_MIN_INTERVAL_MS` 或降低 `ADP_MAX_CONCURRENT` |
| `460701 ErrCorpResourceLimitTPM` | 账号级 TPM（每分钟 token）配额限流，平台界面可能译成「达到并发上限」 | 代理按 `AppKey` 以更长冷却（默认 15 秒起步、最长 60 秒）自动退避重试；仍频繁触发说明该账号这一刻的 token 消耗超配额，稍后重试或降低并发 |
| `460502 触发腾讯 ADP 平台内容安全审核` | 输入、思考或生成内容命中平台内容风控 | 代理已清除当前异常会话防止死循环；请替换提示词或素材里的敏感/暴力词后再试 |
| `400400 模型请求失败` | 上游会话历史过大或平台状态异常 | 代理会在未吐字前自动换新会话灌压缩历史重试 1 次并清除旧绑定；仍触发请开新对话或设 `ADP_SESSION_MAX_TURNS=12` 定期压缩续传 |
| 回复里出现 `< \|\|DSML \|\|` 等标记 | 模型发明了新写法 | 提 issue 并附上原文 |
| “工具没有返回结果”、反复重试 | 工具结果没回传 | 更新到最新版本 |
| 首句回“请告诉我需要完成的任务” | 客户端注入的元信息被当成提问 | 更新到最新版本 |
| 端口被占用 | `8848` 冲突 | 在 `config.txt` 里改 `PORT` |
| 客户端报 404 | Base URL 少了 `/v1` | 补上 `/v1` |

终端日志每次请求都会打印 `req` / `resp`：

```
req model=minimax-m4-highspeed content=… system=… tools=33 useTools=true stream=true ctx=session
resp model=minimax-m4-highspeed text=… think=… calls=1 clean=0字 usage=1234 is_final=true system=sent
```

`usage` 带 `(估算)` 后缀说明平台没给 `success` token_stat，是代理按 CJK 占比对应的字/token 比例（纯中文 ≈1.76、代码/英文 ≈2.3）估的；`is_final=false` 且 `usage=0` 才是没正常收尾。

### 健康检查 `GET /healthz`

返回运行时诊断，不包含任何 AppKey：

```json
{
  "ok": true, "mode": "adp", "model": "deepseek-flash",
  "models": ["deepseek-flash", "minimax-m4-highspeed"],
  "ctx": "session", "key": "present",
  "inFlight": 0, "queued": 0,
  "sessions": 3, "branches": 2,
  "gates": [
    { "models": ["deepseek-flash"], "inFlight": 0, "queued": 0, "cooldownMs": 0, "rateLimitStreak": 0, "limitKind": null }
  ]
}
```

- `sessions`：内存里保存的上游会话数；`branches`：会话分支表的种子数（按对话首句分组）。
- `gates`：按 AppKey 隔离的并发与限流门禁，**只列模型名、不暴露密钥**；`cooldownMs` 是剩余冷却毫秒数（>0 表示该模型正在退避），`rateLimitStreak` 是连续触发限流次数，`limitKind` 是最近一次限流类型（`tpm` = `460701` TPM 配额，`rate` = `460011` 并发/频率，`null` = 正常）。
- 顶层 `inFlight` / `queued` 是所有门禁的合计。

---

## 兼容性与已知限制

- **适用范围**：推荐用**多 Agent 协作模式**的应用（只挂 1 个 Agent、最新的 `DeepSeek-V4.1-Flash-1214`、深度思考开、推理强度深度，见 [AppKey 教程](appkey-guide.md)）。短 / 中等任务开箱即用；长任务也能出完整正文（早期单轮 15,438 字 HTML 闭合；后续实测单次 `write` 工具调用写入 **75,122 字符**完整闭合 HTML，参数 76,611 字，耗时 520.1 秒、真实 `token_stat`=63,414 无截断），但要能忍受 160～240 秒的空帧期和数分钟总耗时。v1.0.4 起代理默认不再对长思考和空帧期动手，**不需要额外配置**。平台单轮输出还受控制台「最大输出长度」约束 —— 实测设为 `8000` 时约 1.6 万字即被截断，`128000` 没有这条线。多轮与并发实测对照（`session` vs `stateless`、并发突发型/窗口期压测）见 [实测记录](console-config-tests.md#补充实测d--e--f--i多-agent-专项验证)。叠加 50 轮上下文记忆与文本级工具桥接，**适合日常辅助与中小型任务，不适合大型多文件工程项目**（大项目建议使用原生 function calling 网关）。
- **截断判定**：长任务正常结束时平台不给 `success` token_stat，但**最后一条 `reply` 帧一定带 `is_final:true`**（可能是空 content 的收尾帧）；被平台真截断时流直接断，没有收尾帧。代理据此判定「没有 token_stat **且** 没有 `is_final` 收尾帧」才报 `finish_reason=length`；此外若流式阶段已提前下发工具名 header、收尾时该调用被判残缺而丢弃，代理会先按 `ADP_CALL_CONTINUE_RETRIES` 自动要求重出完整调用，仍失败才补齐闭合 JSON（`}` / `{}`）并改报 `finish_reason=length`。截断或空回复报错后会保留原上游会话，用户发「继续」时接着原上下文，不需要换新会话重灌压缩历史。注意第一条 `reply` 是用户消息回显、自带 `is_final:true`，必须排除。实测对照见 [实测记录](console-config-tests.md#is_final-与-finish_reason实测已修)。
- **空帧期进度提示**：思考停住后正文迟迟不来的那段（实测 155～240 秒）上游一直在推空帧，代理一个分片都不发，DSH 上完全静止、像反代死了。静默超过 20 秒后每 30 秒会在 `reasoning_content` 里插一行进度（`[代理提示：上游仍在推帧，没有断流；已静默 N 秒，思考 X 字、正文 Y 字]`）。提示行只写给客户端，不进 `result.think`，不影响 usage 估算与截断判定。
- **用量统计（usage）**：平台给了 `success` token_stat 就用真实值（对 `procedures` 里所有跳累加 `input_count` / `output_count`，不是只取第一跳）。平台不给时（长任务正常收尾的常态）按 CJK 字符占比动态插值估算字/token 比例（代码/HTML 为主 ≈2.3，纯中文 ≈1.76；纯中文 6 轮真 `token_stat` 均值为 **1.763 字/token**，代码/HTML 8 轮均值 2.35），终端 `resp` 日志会标 `usage=…(估算)`。估算的 `prompt_tokens` 按整段历史（`flattenCompact` 后的全部非 system 消息）加本轮要发的 system 算 —— OpenAI 语义下 `prompt_tokens` 就是模型这一轮看到的全部，`session` 模式下上游会话里留着的历史也算。估不到的是**平台侧自己注入的系统提示**：平台 `input_count` 实测能差 120 倍（同样 80 字输入：触发知识库路由 4212 token，不触发 35 token），所以别拿它当精确计费依据。
- **客户端适配**：以 **[DSH](https://github.com/deepseek-ai/deepseek-harness)** 为主，内部含针对 DSH 的元信息剥离（`<ctx>`、`<system-reminder>`、`Time sampled while…`）与首句会话识别；其他客户端（Cherry Studio / ChatBox / Codex CLI / Cline 等）未系统验证。
- **接口版本**：当前基于 `/v1/qbot/chat/sse`（官方标注 **2026-12-31 下线**），新版 `/adp/v2/chat` 迁移规划中。
- **采样参数 / 模型选择**：温度、`max_tokens` 与底层模型由平台应用配置决定，请求里的字段会被忽略。
- **多模态**：当前仅支持纯文本，不支持直接传本地图片给上游。
- **本地图片 HTTP 预览与文件交付**：虽然上行只走纯文本，但模型回复正文里用 `![说明](本地图片路径)` 贴出本地截图或图片时，代理会自动按 128-bit 随机 token 转成同源 HTTP 地址（`/_img/<token>.<ext>`，仅托管 `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`/`.ico`，跳过代码块并防越权读取），让前端聊天窗可直接内嵌显示；普通成品文件（`.html`/`.md`/`.csv`/文档等）走客户端原生 `present` 交付卡片，正文提及的文件链接则通过 `rewriteFileLinks()` 剥除 `file:///` 前缀并转为工作区相对路径或裸绝对路径，使客户端直接渲染为可点击文件芯片而不改写成 HTTP URL。
- **缓存命中率**：平台不返回，客户端显示 0% 属正常现象。
- **已知问题**：无。唯一没验证到的是「新应用被平台真截断时的收尾形态」—— 试过 500 页教程、1500 遍重复、2 万个整数读法、哥德巴赫证明，模型要么正常写完、要么直接拒绝，一次真截断都没逼出来。所以 `is_final` 判定在真截断一侧只有旧应用的 1 次样本，见 [实测记录](console-config-tests.md#is_final-与-finish_reason实测已修)。
- **控制台配置怎么调**：深度思考开在哪一行、输出上限设多少会直接决定会不会断流，各组合的实测数据见 [控制台模型配置实测记录](console-config-tests.md)。

---

各版本的改动明细见 [changelog.md](changelog.md)。

[← 返回首页](../README.md)
