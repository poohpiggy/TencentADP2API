# 更新记录

> v1.0.3 里带「实测」字样的条目，数据都来自**旧的单 Agent 对话模式应用**。当前推荐的多 Agent 应用实测见 [控制台模型配置实测记录](console-config-tests.md)。

### v1.0.4

**破坏性改动：删掉了为旧单 Agent 应用设计的全部「刹车」**（多 Agent 应用跑长任务时它们必然误杀）

- **删除**：思考字数上限 `ADP_MAX_THINK_CHARS`、思考后假死判定 `ADP_THINK_HANG_MS`、空帧快判 `ADP_THINK_DONE_MS`。实测多 Agent 应用跑长任务时思考涨到 117,583 字、空帧期长达 160～240 秒，这三条必然把流掐掉
- **改进**：空闲超时改为「**上游推任何一帧都算活动**」（含内容为空的 thought 帧），并新增单轮总时长上限 `ADP_MAX_TURN_MS`（默认 30 分钟）。空帧期自然熬过去，真断流（一帧都不来）仍按 `ADP_IDLE_MS=90000` 收尾
- **删除**：分段输出（`ADP_SEGMENT_CHARS` / `ADP_MAX_SEGMENTS`）、总结轮（`ADP_SUMMARY_RETRIES`）、自动续写（`ADP_AUTO_CONTINUE` / `ADP_MAX_CONTINUES`）。实测分段在多 Agent 应用上会把正文压短、续段还会撞上限报错
- **默认值**：`ADP_THINK_RETRIES` 由 `1` 改为 `0` —— 救场重试在真实长任务上从没成功过，只会白烧一整轮（长任务一轮 5～9 分钟）
- **修复**：`finish_reason=length` 误报 —— 原先「没有 `success` token_stat 就判截断」在长任务上必然误报（平台长任务本来就不给 token_stat）。改为「没有 token_stat **且** 没有 `is_final` 收尾帧」才报 `length`；同时跳过自带 `is_final:true` 的用户消息回显帧，并让空 content 的收尾帧也参与判定。**实测**：正常收尾的长任务（15,438 / 67,578 字、HTML 闭合）改报 `stop`；真截断（7,235 字、HTML 未闭合、最后一条 reply `is_final:false`）仍报 `length`。终端 `resp` 日志新增 `is_final=` 字段便于排查
- **修复**：`usage` 统计只读 `token_stat.procedures[0]` —— 平台一整轮会推好几次 `token_stat`，`procedures` 里可能有好几跳（先决定调知识库/工具、再出正文），只读第一跳会让 `prompt + completion` 和 `total` 对不上（实测帧：`procedures[0]=2011/260`、`procedures[2]=2334/1452`、`token_count=6057`）。改为对所有 procedure 累加 `input_count` / `output_count`。**实测**：改完后 `4212+1300=5512`、`4249+1770=6019`、`2011+1385=3396` 三轮全部自洽
- **新增**：正常收尾但平台不给 `success` token_stat 时，按实测字/token 比例估算 `usage`，不再给客户端全 0。**实测**输出比例 8 次真 token_stat 样本：2.08 / 2.12 / 2.24 / 2.25 / 2.32 / 2.33 / 2.54 / 2.94，均值 2.35，系数取 **2.3**（误差约 ±20%，代码类内容偏高）。`prompt_tokens` 只算代理自己发出去的内容 —— 平台 `input_count` 还含平台侧注入的系统提示，实测同样 80 字左右的输入，触发知识库路由时 4212 token、不触发时 35 token，差 120 倍，没有固定基数可补。终端 `resp` 日志的 `usage=` 会标 `(估算)`
- **改进**：工具调用被截断时的自动精简重试，判定条件加上「没有 `is_final` 收尾帧」，正常收尾的长工具调用不再被误判成截断
- **删除**：工具提示里的思考刹车（「平台对单次请求有思考时长限制…严禁在思考中草拟完整代码…思考只列 3～5 行简短提纲」）与救场重试提示里的「思考不超过 200 字」。实测多 Agent 应用思考能涨到 11.7 万字，这两句话和实测结论正好相反
- **文档**：[AppKey 教程](appkey-guide.md) 整体改写为**多 Agent 协作模式**流程 —— 只挂 1 个 Agent、模型选 `DeepSeek-V4.1-Flash-1017（原厂）`（别用 Auto）、温度 `0`、最大输出长度 `128000`、深度思考开、推理强度深度、提示词留空、发布时只勾「API 调用」；配 13 张新截图
- **文档**：[实测记录](console-config-tests.md) 改为以多 Agent 实测为主 —— 短 / 中等任务正常收尾（`stop` + usage）；长任务正文 1.4～1.6 万字、HTML 闭合（369～524 秒）；记录了 160～240 秒的空帧期（**不是假死**）、`is_final` 收尾信号（平台长任务不给 `success` token_stat）、以及分段输出在新应用上无效
- **归档**：旧的单 Agent 方案文档（教程 / 实测记录 / 配置说明）与 7 张控制台截图移入 [`docs/archive/`](archive/)，仅作试错记录保留
- **实测回归**：改完后用**默认配置**跑短 / 中 / 长任务 —— 短任务 `stop` + usage（5.6 秒，519 字）、中等任务 `stop` + usage（11.0 秒，1,649 字）、长任务 **14,646 字、HTML 闭合**（369.1 秒，空帧期约 155 秒，三条旧刹车一条都没触发）。`finish_reason` 修复后又跑了一轮长任务：**115,099 字思考 / 15,438 字正文、HTML 闭合 / 484.7 秒 / `stop`**，这次就是仓库里收录的成品。明细见 [实测记录](console-config-tests.md#改完后的回归实测默认配置不改任何参数)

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
