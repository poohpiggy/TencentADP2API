# 配置项、故障排查与更新记录

## 配置项

在 `config.txt`（也支持 `config.ini` / `config.cfg` / `.env`）里修改，或通过系统环境变量传入（系统环境变量优先级更高）：

| 变量 | 默认 | 说明 |
|---|---|---|
| `ADP_APPKEY` | 必填 | 应用密钥。没填会直接拒绝启动 |
| `PORT` | `8848` | 监听端口 |
| `HOST` | `127.0.0.1` | 改 `0.0.0.0` 可局域网访问 |
| `PROXY_KEY` | 空 | 设了之后客户端要带 `Authorization: Bearer <值>` |
| `ADP_MODEL` | `deepseek-flash` | 客户端里显示的模型名 |
| `COPY_MODE` | `stateless`（`config.example` 默认 `session`） | `session` = 服务端记上下文；`stateless` = 每轮重发历史 |
| `NODE` | `node` | `启动.cmd` 使用的 Node.js 路径（未加 PATH 时可填 `node.exe` 完整路径） |
| `ADP_MAX_SESSIONS` | `500` | `session` 模式下最多记多少个会话，超了按 LRU 淘汰最早的 |
| `ADP_IDLE_MS` | `90000` | 上游多少毫秒无有效正文/思考输出就判定假死并中断（**多 Agent 应用跑长任务要调到 `300000`**） |
| `ADP_THINK_HANG_MS` | `25000` | 思考已停止但迟迟未出正文时的假死判定阈值（毫秒）（**多 Agent 应用跑长任务要调到 `600000`**） |
| `ADP_THINK_DONE_MS` | `8000` | 上游连续推送「思考已完成」空帧后仍不出正文的假死判定阈值（毫秒）（**多 Agent 应用跑长任务要调到 `600000`**，实测空帧期可达 240 秒） |
| `ADP_THINK_RETRIES` | `1` | 思考后假死/断流未出正文时自动附带精简提示重试的次数 |
| `ADP_MAX_THINK_CHARS` | `12000` | 单轮思考字数上限（超限自动刹车并带草稿结论重试；设为 `0` 关闭）（**多 Agent 应用跑长任务要设 `0`**，实测思考会涨到 11 万字以上） |
| `ADP_DRAFT_CHARS` | `2500` | 假死救场时附带的「思考草稿」长度 |
| `ADP_SUMMARY_RETRIES` | `0` | 救场重试用尽仍是 0 正文时，再开新会话发一轮「把结论直接写成正文」的次数（`0` = 关闭） |
| `ADP_SESSION_MAX_TURNS` | `0` | `session` 模式跑满 N 轮后主动丢掉会话，下一轮自动灌压缩历史续传（`0` = 关闭） |
| `ADP_CHUNK_CHARS` | `6000` | 单轮正文 / 单次工具参数的建议字数（工具提示与截断重试共用，上限按 4/3 算，默认即 6000～8000） |
| `ADP_AUTO_CONTINUE` | `0` | 正文被截断或达到单轮字数上限时，自动再要一轮「继续输出剩余部分」（`0` = 关闭） |
| `ADP_MAX_CONTINUES` | `1` | 单次请求最多自动续写几轮 |
| `ADP_SEGMENT_CHARS` | `0` | 主动分段：大于 `0` 时在 `system_role` 里要求模型每段正文不超过 N 字、没写完就在结尾打 `<未完>`，代理自动续下一段（**只在旧的单 Agent 应用上有效**；多 Agent 应用实测不需要，分段反而压短正文） |
| `ADP_MAX_SEGMENTS` | `4` | 单次请求最多自动续几段 |
| `ADP_THROTTLE` | `5` | 上游分片节流（毫秒），调大更省流量、更不流畅 |
| `ADP_MAX_CONCURRENT` | `3` | 上游同时在途请求上限（防 `460011`；`0` 表示不限制） |
| `ADP_MIN_INTERVAL_MS` | `350` | 发往上游请求的最小启动间隔（毫秒），用于平滑突发并发 |
| `ADP_MAX_RETRIES` | `4` | 未吐首字前遇到 `460011` / `429` 时的最大自动退避重试次数 |
| `ADP_RETRY_BASE_MS` | `2500` | 触发限流后的全局冷却基础时长（毫秒，连续触发时指数退避） |
| `ADP_SSE_URL` | 平台默认地址 | 换接口地址时用，一般不用改 |

调试开关（平时不用开）：`ADP_DEBUG=1` 打印解析失败原文，`ADP_DUMP_HEADERS=1` 打印请求头。

---

## 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `4505004 应用密钥无效` | 密钥错 / 应用没发布 | 重新复制 128 位 AppKey；确认已发布 |
| `上游思考 XXXX 字后被平台断流` / `0 正文` | 代理自己刹车了：多 Agent 应用跑长任务时，思考会涨到 11 万字以上、空帧期长达 160～240 秒，默认阈值会提前判死 | 在 `config.txt` 里放开刹车：`ADP_MAX_THINK_CHARS=0`、`ADP_THINK_HANG_MS=600000`、`ADP_THINK_DONE_MS=600000`、`ADP_IDLE_MS=300000`；**不要**开 `ADP_SEGMENT_CHARS`。详见 [实测记录](console-config-tests.md#长任务必须放开的代理参数) |
| `460011 超出并发数限制` / `429` | 突发请求触发上游限流 | 代理已内置并发控制与重试；仍触发可调大 `ADP_MIN_INTERVAL_MS` 或降低 `ADP_MAX_CONCURRENT` |
| 回复里出现 `< \|\|DSML \|\|` 等标记 | 模型发明了新写法 | 提 issue 并附上原文 |
| “工具没有返回结果”、反复重试 | 工具结果没回传 | 更新到最新版本 |
| 首句回“请告诉我需要完成的任务” | 客户端注入的元信息被当成提问 | 更新到最新版本 |
| 端口被占用 | `8848` 冲突 | 在 `config.txt` 里改 `PORT` |
| 客户端报 404 | Base URL 少了 `/v1` | 补上 `/v1` |

终端日志每次请求都会打印 `req` / `resp`：

```
req content=… system=… tools=33 useTools=true stream=true ctx=session
resp text=… think=… calls=1 clean=0字 usage=1234 system=sent
```

---

## 兼容性与已知限制

- **适用范围**：推荐用**多 Agent 协作模式**的应用（只挂 1 个 Agent、`DeepSeek-V4.1-Flash-1017（原厂）`、深度思考开、推理强度深度，见 [AppKey 教程](appkey-guide.md)）。短 / 中等任务开箱即用；长任务能出完整正文（实测 15,870 字、HTML 闭合），但要在 `config.txt` 里放开代理刹车（`ADP_MAX_THINK_CHARS=0`、`ADP_THINK_HANG_MS=600000`、`ADP_THINK_DONE_MS=600000`、`ADP_IDLE_MS=300000`），并且要能忍受 160～240 秒的空帧期和 5～9 分钟的总耗时。平台单轮输出还受控制台「最大输出长度」约束 —— 实测设为 `8000` 时约 1.6 万字即被截断，`128000` 没有这条线。叠加 50 轮上下文记忆与文本级工具桥接，**适合日常辅助与中小型任务，不适合大型多文件工程项目**（大项目建议使用原生 function calling 网关）。
- **已知误报**：长任务正常结束时平台不给 `success` token_stat，代理会把 `finish_reason` 报成 `length`，但内容其实是完整的（实测 15,870 字、HTML 闭合）。修正方案待验证，见 [实测记录](console-config-tests.md#is_final-与-finish_reason实测--待修)。
- **客户端适配**：以 **[DSH](https://github.com/deepseek-ai/deepseek-harness)** 为主，内部含针对 DSH 的元信息剥离（`<ctx>`、`<system-reminder>`、`Time sampled while…`）与首句会话识别；其他客户端（Cherry Studio / ChatBox / Codex CLI / Cline 等）未系统验证。
- **接口版本**：当前基于 `/v1/qbot/chat/sse`（官方标注 **2026-12-31 下线**），新版 `/adp/v2/chat` 迁移规划中。
- **采样参数 / 模型选择**：温度、`max_tokens` 与底层模型由平台应用配置决定，请求里的字段会被忽略。
- **多模态**：当前仅支持纯文本，不支持直接传本地图片给上游。
- **缓存命中率**：平台不返回，客户端显示 0% 属正常现象。
- **控制台配置怎么调**：深度思考开在哪一行、输出上限设多少会直接决定会不会断流，各组合的实测数据见 [控制台模型配置实测记录](console-config-tests.md)。

---

## 更新记录

> v1.0.3 里带「实测」字样的条目，数据都来自**旧的单 Agent 对话模式应用**。当前推荐的多 Agent 应用实测见 [控制台模型配置实测记录](console-config-tests.md)。

### v1.0.4

- **文档**：[AppKey 教程](appkey-guide.md) 整体改写为**多 Agent 协作模式**流程 —— 只挂 1 个 Agent、模型选 `DeepSeek-V4.1-Flash-1017（原厂）`（别用 Auto）、温度 `0`、最大输出长度 `128000`、深度思考开、推理强度深度、提示词留空、发布时只勾「API 调用」；配 13 张新截图
- **文档**：[实测记录](console-config-tests.md) 改为以多 Agent 实测为主 —— 短 / 中等任务正常收尾（`stop` + usage）；长任务 15,870 字、HTML 闭合（524.4 秒），但必须放开代理刹车（`ADP_MAX_THINK_CHARS=0`、`ADP_THINK_HANG_MS=600000`、`ADP_THINK_DONE_MS=600000`、`ADP_IDLE_MS=300000`）；记录了 160～240 秒的空帧期（**不是假死**）、`is_final` 收尾信号（平台长任务不给 `success` token_stat）、以及分段输出在新应用上无效
- **文档**：`config.example` 新增「长任务放开刹车」注释块；`ADP_SEGMENT_CHARS` 注明只在旧单 Agent 应用上验证过
- **归档**：旧的单 Agent 方案文档（教程 / 实测记录 / 配置说明）与 7 张控制台截图移入 [`docs/archive/`](archive/)，仅作试错记录保留
- **已知问题**：长任务正常结束时 `finish_reason` 会被报成 `length`（误报），修正方案待验证
- 本版**无代码改动**

### v1.0.3

- **修复**：上游没返回 `success` token_stat（说明这一轮没正常收尾、多半被截断）时不再伪装成正常结束，`finish_reason` 改为 `length`（有工具调用时仍为 `tool_calls`），客户端能区分「答完了」和「被掐了」
- **修复**：救场重试不再关闭思考字数上限（`ADP_MAX_THINK_CHARS`）；实测关掉上限后第二轮思考会一路烧到 3 万多字再假死，留着上限能在 1.2 万字就止损
- **改进**：新增假死快速判定（`ADP_THINK_DONE_MS=8000`）：上游连续推送 `status=success` 的「思考已完成」空帧 2 次后，等待上限从 `ADP_THINK_HANG_MS` 缩到 8 秒，实测两轮假死总耗时 18 秒（原约 50 秒）；只出现一帧不误判
- **修复**：流式收尾补发工具调用之后的正文时，原串前缀对不上（`clean` 会压掉 3+ 换行并 trim）就两边归一化再比一次，避免「调用前后都有正文」时整段尾巴被丢弃，同时不误删缩进
- **修复**：`启动.cmd` 读取配置文件改用 `%%~B`，去掉值两侧引号
- **文档**：新增 [控制台模型配置实测记录](console-config-tests.md)，记录深度思考双开 / 单开、输出上限 `8000` / `128000` / 关闭各组合的实测数据与推荐配置
- **新增**：假死兜底加强 —— 思考草稿长度可配（`ADP_DRAFT_CHARS`）；救场重试用尽后可再转「总结轮」，在新会话里把结论直接逼成正文（`ADP_SUMMARY_RETRIES`，默认关闭）。**实测提醒**：总结轮在真实上游的长任务上无效（生成模型开深度思考时，模型照样把内容写进思考），只在短/中等任务或思考量小的场景有意义
- **新增**：`session` 模式跑满 `ADP_SESSION_MAX_TURNS` 轮后主动换新会话，下一轮自动灌压缩历史续传（默认关闭）
- **新增**：正文被截断或达到单轮字数上限时自动续写剩余部分（`ADP_AUTO_CONTINUE` / `ADP_MAX_CONTINUES`，默认关闭），单轮建议字数统一成 `ADP_CHUNK_CHARS`
- **修复**：0 正文时的报错文案区分「代理主动刹车 / 上游假死 / 平台断流」三种情况，不再一律写成「被平台断流」
- **新增**：主动分段（`ADP_SEGMENT_CHARS` / `ADP_MAX_SEGMENTS`，默认关闭）—— 在 `system_role` 里要求模型每段正文不超过 N 字、没写完就打 `<未完>`，代理看到标记自动续下一段，标记不会流给客户端。**实测**：双开 + `ADP_SEGMENT_CHARS=3000` + `ADP_MAX_THINK_CHARS=3000` 时，整篇 HTML 拿到 12,506 字完整正文（79.1 秒）；不带分段要求时同样的任务是 0 正文

- **修复**：客户端中途点停止/断连时改为监听 `res.close` + `req.aborted`，立即 `reader.cancel()` 中止云端上游请求并释放并发槽位（修复 Node 18+ 下 `req.close` 在读完 body 后即触发导致无法取消上游的问题）
- **修复**：新增思考字数主动刹车（`ADP_MAX_THINK_CHARS=12000`，设 `0` 关闭）、思考后假死检测（`ADP_THINK_HANG_MS=25000`）与自动救场重试（`ADP_THINK_RETRIES=1`），思考超长/假死/断流均自动带草稿切新会话重试
- **修复**：单次 `<toolcall>` 输出撞平台 ~1.6 万字截断线（`usage=0`）时，自动要求模型精简为 6000 字内骨架重试并复用已发出的 `file_path`；空 DSML 外壳自动重试一次
- **修复**：`parsers.mjs` 升级多字段容错 JSON 修复（兼容 `write` 与 `edit` 多字段裸换行及漏转义双引号），并自动解包 DSML `parameter name="arguments"` 嵌套 JSON
- **修复**：`session` 模式重启代理后若命中已有历史，自动用紧凑历史（`flattenCompact`）续传新会话不再失忆
- **改进**：补齐 OpenAI 兼容细节（流式 15s `: ping` 心跳、`developer` 角色、`tool_choice` 强制指定、`response_format`、`GET /v1/models/:id`、标准错误体与 `file_path` 提前显示）；清理主程序顶部注释

### v1.0.2

- **修复**：上游并发限流 `460011` —— 增加全局在途并发上限（`ADP_MAX_CONCURRENT=3`）、平滑发车间隔（`ADP_MIN_INTERVAL_MS=350`）与遇限流全局冷却（首字前自动重试，耗尽返回标准 HTTP `429`）
- **修复**：工具调用兼容参数拍平在顶层（如 `{"name":"pwsh","command":"dir"}`）以及 `arguments` 为 JSON 字符串的写法
- **修复**：工具参数中的 `<...>`（泛型、HTML、比较运算符等）不再被误删
- **修复**：`stateless` 模式下 `flatten()` 保留 `assistant.tool_calls`
- **修复**：优化流式 `tool_calls` 发送（标准 `<toolcall>` 提前发 header、收尾复用同 ID 补发参数，消除错位并改善前台状态显示）；优化 `takeSafe` 放行普通反引号与尖括号、防长参数泄漏；工具清单附带参数类型与对象子字段结构
- **修复**：上游假死时忽略心跳空帧、严格按有效内容输出判定空闲超时；0 字正文断流时明确返回 `upstream_error` 不再静默结束
- **改进**：独立配置文件支持（`config.txt` / `config.ini` / `config.cfg` / `.env`），默认端口调整为 `8848`；补充流式首块 `role: assistant`、中文启动错误提示与 `sessions` LRU 上限

### v1.0.1

- **修复**：Markdown 表格被误判为 DSML 标记丢弃、`<tool_call name="...">` 体内无 `name` 被丢弃、围栏块与 `<tool>` 键值对解析
- **改进**：system 提示显式约定调用格式，参数容器支持 `params` / `parameters` / `input`

### v1.0.0

- 首个公开版本：OpenAI 兼容接口、流式输出、基础工具调用文本桥接

[← 返回首页](../README.md)
