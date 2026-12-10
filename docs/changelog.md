# 更新记录

> v1.0.3 里带「实测」字样的条目，数据都来自**旧的单 Agent 对话模式应用**。当前推荐的多 Agent 应用实测见 [控制台模型配置实测记录](console-config-tests.md)。

### v1.0.5

<details><summary><b>新增</b> · 多模型中转、图片内嵌预览、可点击文件链接、两个新开关（4 项）</summary>

- **新增**：**单端口多模型中转** —— `config.txt` 新增 `[models]` 配置段（`模型名=128位AppKey`，单模型写一行即可，多模型按行添加；也支持环境变量 `ADP_MODELS` 与旧版 `ADP_APPKEY` 向后兼容）。`/v1/models` 返回全部已配模型，`/v1/chat/completions` 按请求 `model` 自动路由到对应 `AppKey`，[启动.cmd](../启动.cmd) 与 [config.example](../config.example) 同步更新
- **新增**：**本地图片自动转 HTTP 预览（`/_img/`）、DSH 原生可点击文件链接与 `present` / `ask_user_question` 交互支持** —— ① 针对前端客户端拦截 `file:///` 或内联 `data:` 图片的限制，代理在回复流式与非流式输出中识别非代码块内的本地图片 `![说明](路径)`（支持 `file:///`、Windows 路径、空格/括号、`%20` 编码及基于请求上下文目录的相对路径），通过 `takeSafe()` 暂扣 `!` 与 `buildCodeMask()` 跳过代码块对齐重写，并新增 128-bit 随机 token 端点 `/_img/<token>.<ext>` 仅托管 `.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`/`.ico` 光栅图（禁止 `.svg`、禁止路径穿越与任意读取）；同时在 `buildToolBlock()` 与 `rewriteFileLinks()` 统一剥除普通文件链接 `[文件名](file:///...)` 的 `file:///` 前缀（工作区内基于 `cwd` 转为相对路径、工作区外保留正斜杠裸路径），避免客户端误判成打不开的 `🌐` 外链，恢复原生可点击文件芯片；② `buildToolBlock()` 在工具清单含 `present` 或 `ask_user_question` 时放宽描述截断（280 字）并明确引导通过 `<toolcall>` 调用交互交付卡片（禁调平台原生 `ask_user`），`parsers.mjs` 的 `filterUsableCalls()` 同步支持多级 `object[]` 嵌套参数纠偏（兼容字符串数组、字符串化 JSON、顶层拍平 `path`/`question`、嵌套 `options` 与缺失 `id` 自动补全、`file_path`/`prompt`/`desc` 别名及 `additionalProperties:false` 清理）；同步修复未闭合 `<parameter name="success">true` 泄漏到正文的问题
- **新增**：`ADP_ESCAPE_THINK_DOLLAR`（默认 `1`）—— 思考 `$` 转义的开关。默认把 `reasoning_content` 里代码块与行内代码之外的 `$` 转义成 `\$`（避免 DSH 当 KaTeX 渲染成斜体），但这会连带把思考里真正的 LaTeX 公式（`$x^2 + y^2$`）也转义掉；设 `0` 可关闭、保留原始 `$`。**实测**（mock 上游端到端）：开 / 关两种模式下 PowerShell 变量、行内代码与围栏里的 `$`、已转义的 `\$` 行为均符合预期，唯一差异就是公式那一段。同步更新 [config.example](../config.example) 与 [配置说明](config-and-faq.md)
- **新增**：`ADP_SESSION_RESET_RETRIES`（默认 `1`）—— 400400 换新会话重试的次数。之前写死 1 次，现在可配（`0` = 关闭）。同步更新 [config.example](../config.example) 与 [配置说明](config-and-faq.md)

</details>

<details><summary><b>改进</b> · 按 AppKey 隔离并发与限流、日志去噪（2 项）</summary>

- **改进**：**按 `AppKey` 独立隔离并发门禁与 `460011` 退避冷却**，不同应用之间互不阻塞；`session` 会话键纳入模型名并记录对话当前模型，在同一对话中途切换模型时失效旧模型绑定、通过 `flattenCompact` 压缩前文历史（含未完成工具结果）并无缝续传给新模型（来回切换也不丢中间轮）
- **改进**：终端 `req` 日志去掉恒为 `null` 的 `user=` 字段 —— 实测 DSH 根本不发 `body.user`，每条请求都打 `user=null` 纯属噪音，还让本就很长的 `req` 行更容易折行。会话键里的 `body.user` 保留（现在恒为空串，零成本；哪天 DSH 开始发 `user` 了能自动多一层区分）

</details>

<details><summary><b>修复</b> · 回显泄漏、裸 JSON 壳、字面标签、会话串线、400400 重试（13 项）</summary>

- **修复**：`quotedTailEnd` / `findLeftoverMark` 在流式末尾同一行出现多段单反引号行内代码时的奇偶配对翻转缺陷（之前曾导致 `MiniMax-M4` 解释协议时尾部 `228` 字被误丢）
- **修复**：强化空头行动预告防护，解决 `MiniMax-M4` 偶发连续两轮只吐预告停机（首轮预告触发重试后仍吐「正在确认工作目录与本机环境…」却不附 `<toolcall>`）：收紧 `buildToolBlock()` 要求 `final_response` 直接以 `<toolcall>` 开头（禁写前置开场白）；将 `ADP_PROMISE_RETRIES` 默认由 `1` 提高到 `2`（同步更新 [config.example](../config.example) 与 [配置说明](config-and-faq.md)），修复重试前把 `holdingPromiseDone` 置真导致第 1 次重试泄露正文并卡死后续重试的缺陷，重试时在 `systemRole` 与 `content` 同步加压并列出可用工具名；扩充 `PROMISE_START_RE` / `PROMISE_PREFIX_RE` 与 `takeSafe()` 200 字暂扣覆盖「我正在… / 下面我将… / 正在使用/通过/调用…」（排除「正在运行/执行/处理/使用/查看的…」等正常陈述）
- **修复**：补全上游 `payload.error` 嵌套错误解析（如 `460502` 改为清晰提示「触发腾讯 ADP 平台内容安全审核」而非直接甩出裸 JSON，并同步更新 [配置与故障排查](config-and-faq.md)），同时让 `session` 模式在新对话首轮或中途遇到上游报错 / 超时截断时自动清掉旧会话绑定，避免同开头新对话误继承上一盘上下文或卡死在损坏会话里
- **修复**：剥除闭合 `</toolcall>` 与平台外壳 `</task_done>` / `</final_response>` / `<success>true|false</success>`（同时保留裸 `<toolcall>` 提及与代码块示例，仅输出空外壳时自动重试），并在 `buildToolBlock()` 与第 2 轮起请求末尾补充 `[协议提醒]` 锚点、暂扣并纠偏「工具不存在 / 执行通道不可用」幻觉拒答，以及未吐字前遇到 `400400` 时自动换新会话灌入压缩历史无感重试 1 次（同步更新 [工具调用桥接与平台说明](tool-calling.md)）
- **修复**：思考面板「花体字」与漏出的残缺调用抬头 —— ① DSH 把思考内容里的 `$...$` 当 KaTeX 公式渲染，PowerShell 的 `$env:MU=...` / `$u=...` 被成对配成数学斜体；代理现在对 `reasoning_content` 里代码块与行内代码之外的 `$` 转义为 `\$`（状态跨流式分片保留，已转义的不重复转义）；② 正文里残留的 `{"name": "pwsh", "arguments":` 这类只写了一半、没有参数值的调用抬头（工具名命中工具表、后面直接接人话）统一由 `stripDegenerateShells()` 剥掉，不再漏给客户端
- **修复**：`usage` 存在但 `text` 为空且 `calls=0` 时静默按 `finish_reason=stop` 停机 —— 实测长对话中模型偶发思考完「`Let me just do the edit tool`」后滑去原生调用或传空 `final_response`，上游仍返回 `token_stat` 与 `is_final:true` 导致跳过原先仅判断 `!result.usage` 的报错兜底而无声停机；现新增 `ADP_EMPTY_RETRIES=1`（正常收尾却 0 正文 0 调用时自动携带思考草稿换新会话纠偏），若重试后仍为空也绝不假装空 `stop`，明确清会话并报错（同步更新 [config.example](../config.example) 与 [配置说明](config-and-faq.md)）
- **修复**：正文里漏出字面 `</toolcall>` —— `stripTagsOnly()`（流式尾巴）与 `stripResidualShellTags()`（`clean`）原先按**计数**判定开闭标签配对、不看距离：前面只要出现过一个未配对的 `<toolcall>` 提及，后面任意位置（哪怕隔几百字）的孤立 `</toolcall>` 都会被当成「配对」保留，客户端就看到字面标签。现在闭标签一律剥除，裸 `<toolcall>` 提及照旧保留（模型解释协议时用户得能看到它在说什么）；配对计数用的 `state.open` / `openDepth` 与 `scrubTail` 里预扫 `sentText` 的整段一并删除（净 −23 行）。**实测**（mock 上游端到端 12 例 + 压力 7 组）：5 个泄漏用例闭标签残留 1 → 0；4 个真调用用例（单个 / 两个 / 真调用后跟孤立闭标签 / 裸提及夹真调用）的 `finish_reason`、分片数、参数内容逐字节不变；50 个反引号引用与围栏里 50 个引用完全不受影响（代码片段整段跳过，闭标签在反引号里原样保留）；压力 7 组（最多 500 开 + 500 闭）全部正常返回、最慢 3.9 ms、无抛错；28 例解析器新旧对照行为变化仍是 11 例、无新增。详见 [工具调用桥接与平台说明](tool-calling.md#闭合标签一律剥除2026-12-09)
- **修复**：上游把工具调用截断时，客户端会拿到一个**「有路径没内容」的半截调用** —— `emitEarlyStandardCalls()` 原来一看到 `file_path` 就把 `{"file_path":"a.txt"` 提前流出去，上游中途截断后收尾只能补个 `}` 让 JSON 合法，客户端于是收到 `write` + `{"file_path":"a.txt"}`（缺 `content`）外加 `finish_reason=length`，DSH 若照常执行就可能报错或写出一个空文件。现在 `file_path` 前缀**只在整个 JSON 对象花括号配平后才提前发**，工具名 header 照旧第一时间发；被截断的调用因此不再漏半截路径，收尾发 `{}`。**实测**（mock 上游端到端）：真截断用例累计 `arguments` 由 `{"file_path":"a.txt"}` 变为 `{}`、`finish_reason=length` 不变；真调用用例（单个 / 两个 / 后面跟孤立闭标签）分片数与参数内容完全不变。代价是长调用写完前不再提前显示文件名，工具名仍即时显示
- **修复**：`session` 模式下**同首句的两个对话会共用上游 `session_id` 串线** —— 实测 DSH 根本不发 `body.user`（全 `null`），会话键只剩「首句提问」一条防线，两个开头一字不差的对话会拿到同一个上游会话、互相看到对方上下文。改为按「上一句用户提问」的指纹查分支表（`convoBranches`），**同一个槽位只允许被续接一次**，第二次来的判定为另一条分支、换新会话重新灌压缩历史；新对话首轮若发现该开头已有别的对话，会把自己的槽位标成「已被续接」让后来者一律走分支。原 `activeConvo` 单槽结构删除。**实测**（mock 上游，记录每个请求带上来的 `session_id`）：① 顺序推进 `A1→A2→A3` 全程同一个 session、正常续接不受影响；② 同首句的 `B2` 拿到独立 session（改之前与 `A2` 同为 `dc9e40f3…`）；③ 最刁钻的交错顺序 `A1 B1 A2 B2 A3 B3` 下 A/B 全程各用各的、无一次串；④ 模型切换（`modelA`→`modelB`）照旧失效旧绑定并灌压缩历史续传。代价：同开头的第二个对话在第 2 轮要重发一次压缩历史。详见 [配置说明](config-and-faq.md)
- **修复**：**平台把回显帧归一化时，整段历史被当成模型回复流给客户端** —— 回显判定原先是 `c === content` 逐字节比，平台只要多一个尾空格或把 `\r\n` 归一成 `\n`，回显就掉进 `onText`。实测用 24,129 字的历史构造请求，客户端会先收到整段历史再看到 400400 报错。改为归一化后比较（`normEcho`：统一换行、去行尾空白、trim），实测同样场景客户端正文由 77 字降为 0 字
- **修复**：**400400 自动重试在两种情况下根本不触发** —— 重试条件用的是 `!emittedAny`（一个字节都没流给客户端），而实测「先吐了思考再报错」和「回显被归一化」都会把它置真，日志里连 `⚠ 上游返回 400400` 那行都没有就直接 `chat error`。现在把 `emittedAny` 拆成 `emittedText` / `emittedThink`：400400 与限流重试只看「正文流出去过没有」，只流过思考时仍可重试（思考只是给人看的，重复一段不影响正确性）。**实测**（mock 上游 4 种行为）：改之前只有「回显逐字节一致」会重试（2 次上游请求），另外两种各只发 1 次；改之后 4 种全部发 2 次
- **修复**：**平台把 `task_done` 的原始调用 JSON 当正文推回来时，裸 JSON 壳直接丢给客户端** —— 实测（带工具的请求）整段 `{"success":true,"final_response":"…"}` 被扣到流式收尾后原样发出，客户端看到一整坨带 `\n` 转义的 JSON。新增 `unwrapTaskDoneJson()`：只有当 JSON 对象是内容的**最后一段**、且同时含 `success` 与字符串 `final_response` 时，才解出 `final_response` 的值替换掉整个壳；非流式、有调用时的 `restClean`、流式尾巴三个出口都接上。**实测**（mock 上游）：纯裸 JSON 由 110 字降为 68 字（只剩正文）、正文+裸 JSON 由 118 字降为 76 字（前面的正文保留）、正文里用反引号举例的形状 51 字原样不动、正常回复不变；仓库测试套件 21 正例 / 17 反例 + 27 个 E2E 场景全过，12 例回归逐字节一致
- **修复**：**会话分支表按用户提问查，导致工具循环里每轮都判定成另一条分支、每轮重灌整段压缩历史** —— 这是 v1.0.5 分支表自身的回归：工具循环中连续几轮只是回传工具结果、用户提问并不推进，`prevUserFp` 永远是那句已被标记「已续接」的话，于是每轮都换新会话。实测每轮重灌 24,009 字压缩历史，很可能就是随后 400400「历史过大」的来源。改为按**历史状态指纹的前缀**查（已存状态必须是当前历史的前缀才算同一段对话的延续），并要求续接时当前历史比槽位存的时候**更长** —— 两个开头相同的对话若在某一轮历史逐字节相同，光看状态分不出谁是谁，但同一长度的第二次到达必然是另一条对话。**实测**（mock 上游，逐个记录 `session_id`）：工具循环 4 轮（含两轮纯工具结果回传）全程同一个 session、**零重灌**；同首句的两个对话各自独立、交错推进也不串；顺序多轮续接正常。仓库测试套件 21 正例 / 17 反例 + 27 个 E2E 场景全过（含「同开头分支第 2 轮必须与之前的对话隔离」），12 例回归逐字节一致

</details>

<details><summary><b>文档</b> · 多模型横向实测对照（1 项）</summary>

- **文档**：[控制台模型配置实测记录](console-config-tests.md) 新增 **`MiniMax-M4` / `DeepSeek-V4.1-Flash` / `Kimi` / `智谱 GLM-5.4`** 四模型横向实测与选型建议；[README](../README.md)、[AppKey 教程](appkey-guide.md)、[配置说明](config-and-faq.md) 与 [工具调用桥接与平台说明](tool-calling.md) 同步更新为 `[models]` 配置写法与本地 HTTP 预览说明

</details>

### v1.0.4

**破坏性改动：删掉了为旧单 Agent 应用设计的全部「刹车」**（多 Agent 应用跑长任务时它们必然误杀）

<details><summary><b>破坏性改动</b> · 删掉全部旧单 Agent「刹车」（6 项）</summary>

- **删除**：思考字数上限 `ADP_MAX_THINK_CHARS`、思考后假死判定 `ADP_THINK_HANG_MS`、空帧快判 `ADP_THINK_DONE_MS`。实测多 Agent 应用跑长任务时思考涨到 117,583 字、空帧期长达 160～240 秒，这三条必然把流掐掉
- **删除**：分段输出（`ADP_SEGMENT_CHARS` / `ADP_MAX_SEGMENTS`）、总结轮（`ADP_SUMMARY_RETRIES`）、自动续写（`ADP_AUTO_CONTINUE` / `ADP_MAX_CONTINUES`）。实测分段在多 Agent 应用上会把正文压短、续段还会撞上限报错
- **默认值**：`ADP_THINK_RETRIES` 由 `1` 改为 `0` —— 救场重试在真实长任务上从没成功过，只会白烧一整轮（长任务一轮 5～9 分钟）
- **删除**：工具提示里的思考刹车（「平台对单次请求有思考时长限制…严禁在思考中草拟完整代码…思考只列 3～5 行简短提纲」）与救场重试提示里的「思考不超过 200 字」。实测多 Agent 应用思考能涨到 11.7 万字，这两句话和实测结论正好相反
- **归档**：旧的单 Agent 方案文档（教程 / 实测记录 / 配置说明）与 7 张控制台截图移入 [`docs/archive/`](archive/)，仅作试错记录保留
- **删除**：工具提示里要求「拆成多轮、单次 `write` 控制在 6000～8000 字、先写骨架再分次 `edit`」的那句话。**对照实测**（同一句提示词，只删这一句）：模型自己一次 `write` 写完 **12,526 字**完整 HTML（参数 12,838 字、JSON 闭合、`is_final=true`、无截断），2 轮收尾、共 **323 秒**；保留这句时同一任务要 4 轮、555 秒。`ADP_CHUNK_CHARS` 现在只作用于「工具调用被平台截断后的自动精简重试」，不再进工具提示。注意：这次单次 `write` 是 1.28 万字，仍低于旧单 Agent 应用上实测到的 ~1.6 万字截断线，新应用上更大的单次 `write` 没测过

</details>

<details><summary><b>新增</b> · 空帧期进度提示、usage 估算、访客标识（3 项）</summary>

- **新增**：空帧期进度提示 —— 思考停住后正文迟迟不来的那段（实测 155～240 秒）前台一个字都收不到，看着就像反代死了。现在静默超过 20 秒后每 30 秒往 `reasoning_content` 里插一行进度（`[代理提示：上游仍在推帧，没有断流；已静默 N 秒，思考 X 字、正文 Y 字]`），DSH 实时滚动思考时能直接看到。**实测**：一轮 279 秒的任务里空帧期 118 秒，插了 3 行（静默 30 / 60 / 90 秒），最后正文 11,367 字、思考 54,095 字、`is_final=true` 正常收尾。提示行只写给客户端，不进 `result.think`，所以不影响 usage 估算与截断判定（终端日志 `think=54095字` 与提示行里报的一致）
- **新增**：正常收尾但平台不给 `success` token_stat 时，按实测字/token 比例估算 `usage`，不再给客户端全 0。**实测**输出比例 8 次真 token_stat 样本：2.08 / 2.12 / 2.24 / 2.25 / 2.32 / 2.33 / 2.54 / 2.94，均值 2.35，系数取 **2.3**（误差约 ±20%，代码类内容偏高）。估算的 `prompt_tokens` 按整段历史加本轮要发的 system 算，估不到的只有平台侧注入的系统提示 —— 平台 `input_count` 实测同样 80 字左右的输入，触发知识库路由时 4212 token、不触发时 35 token，差 120 倍，没有固定基数可补。终端 `resp` 日志的 `usage=` 会标 `(估算)`
- **新增**：`ADP_VISITOR_BIZ_ID`（默认 `dsh`）—— 上游请求体的访客标识，控制台「用户」列显示的就是它；原先写死成 `copy`，所有会话在控制台里都归到同一个用户名下

</details>

<details><summary><b>改进</b> · 空闲超时口径、截断重试判定（2 项）</summary>

- **改进**：空闲超时改为「**上游推任何一帧都算活动**」（含内容为空的 thought 帧），并新增单轮总时长上限 `ADP_MAX_TURN_MS`（默认 30 分钟）。空帧期自然熬过去，真断流（一帧都不来）仍按 `ADP_IDLE_MS=90000` 收尾
- **改进**：工具调用被截断时的自动精简重试，判定条件加上「没有 `is_final` 收尾帧」，正常收尾的长工具调用不再被误判成截断

</details>

<details><summary><b>修复</b> · 多 Agent 上工具调用失效、finish_reason 误报、空壳与断壳（12 项）</summary>

- **修复**：`finish_reason=length` 误报 —— 原先「没有 `success` token_stat 就判截断」在长任务上必然误报（平台长任务本来就不给 token_stat）。改为「没有 token_stat **且** 没有 `is_final` 收尾帧」才报 `length`；同时跳过自带 `is_final:true` 的用户消息回显帧，并让空 content 的收尾帧也参与判定。**实测**：正常收尾的长任务（15,438 / 67,578 字、HTML 闭合）改报 `stop`；真截断（7,235 字、HTML 未闭合、最后一条 reply `is_final:false`）仍报 `length`。终端 `resp` 日志新增 `is_final=` 字段便于排查
- **修复**：`usage` 统计只读 `token_stat.procedures[0]` —— 平台一整轮会推好几次 `token_stat`，`procedures` 里可能有好几跳（先决定调知识库/工具、再出正文），只读第一跳会让 `prompt + completion` 和 `total` 对不上（实测帧：`procedures[0]=2011/260`、`procedures[2]=2334/1452`、`token_count=6057`）。改为对所有 procedure 累加 `input_count` / `output_count`。**实测**：改完后 `4212+1300=5512`、`4249+1770=6019`、`2011+1385=3396` 三轮全部自洽
- **修复**：收尾判定不再依赖「回显帧内容逐字节等于 `content`」—— 原先只要平台把回显归一化过（哪怕差一个空白），`sawFinal` 就会在**第一条 reply 帧**上被置真，`finish_reason=length` 从此再也报不出来。改为第一条 reply 帧一律不算收尾信号。**实测**三种内容（普通 / 带首尾空白与换行 / 换新 AppKey 后）回显都逐字节一致，所以这条是堵理论漏洞，不是修已观测到的故障
- **修复**：**多 Agent 应用上工具调用完全失效** —— 模型一个 `<toolcall>` 都不吐，直接把 HTML 当普通正文输出，或者说「当前会话不具备该权限，只能由你手动保存」。根因（实测原始帧 `token_stat.procedures[2].debugging.agent.output`）：多 Agent 应用每轮**强制**模型调用平台内置的 `task_done`，回复正文就是它的 `final_response` 参数；平台函数表里只有 `ask_user` / `task_done`，系统提示还写着「不要使用不存在的工具」，而代理的 `system_role` 落在平台的 `user_specific_task_goals` 段、不是真函数表，于是模型把 `write` / `edit` 当成不存在的工具，幻觉「已写入」后收尾。改法：`buildToolBlock()` 顺着平台规矩写 —— 明确要求模型把 `<toolcall>` 块原样写进 `final_response`，并禁止它声称自己已写好文件。**实测**（默认配置端到端）：短任务 `write` → `tool_calls` → 真落盘 → 回传 → 第二轮 `stop`；长任务 4 轮（`write` 骨架 7,111 字 / `edit` 补自行车 11,756 字 / `edit` 补鹈鹕 15,552 字 / `stop` 收尾），HTML 闭合、预留插槽全部替换。详见 [工具调用桥接与平台说明](tool-calling.md#多-agent-应用工具块必须写进-task_done-的-final_response)
- **修复**：模型吐出**退化的工具调用空壳**（`{"name":"edit","arguments": {"name":"edit","arguments":{}}}` —— 参数里又套了一层 `name`/`arguments`，没有任何真实参数）时，原先会原样漏到正文里，前台直接看到一块裸 JSON。现在代理把这类空壳从正文剥掉（`finalText` 与流式尾巴两个出口都剥 —— 尾巴走的是原始扣住文本，只改 `finalText` 不够），并且在本轮没解析出有效调用、且还没向客户端发过正文 / 工具 header 时，换新会话自动重试一次并要求模型「`arguments` 里直接写工具真正声明的参数名，不要再套一层」。**实测**（mock 上游端到端）：只有空壳 → 触发重试 → 客户端拿到正文 `好的。` + 正常 `write` 调用、`finish_reason=tool_calls`；空壳前面已有正文 → 不重试（正文已流出，重试会重复回答），只剥壳，客户端 `tool_calls=[]` + `finish_reason=stop`；两种情况正文里都没漏出空壳
- **修复**：正文里出现**被外壳包着的合法裸 JSON 调用**（`{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}`）时，`extractBareJsonArgs` 只记录内层参数对象的区间，剔掉后正文里残留断壳 `{"name":"write","arguments":}`。现在整层外壳一起剔掉（最多向上吃 3 层），前提是外壳的 `name` / `tool` 在工具表里或与匹配到的工具同名；外壳名字不在工具表里时保持原样，避免吃掉无关 JSON。**实测**（mock 上游端到端）：客户端收到 `先说明。\n\n后面一句。` + 正常 `write` 调用，无断壳。这条是解析器对照测试里发现的**既有**问题（旧解析器产出一致），真实上游还没观测到；解析器新旧对照 22 例里只有 8 例行为变化（就是上面这两类），其余 14 例逐字节一致
- **修复**：流式收尾的「尾巴里还有标记但没解析出调用」判定**误伤正文** —— 原先只要扣留文本里出现 `<toolcall>` / `DSML` / `invoke name=` 就整段丢弃，模型在正文里用行内代码引用协议（解释自己怎么写工具块）时会连带丢掉几千字正文（真实日志里 6 次合计约 14,515 字）。改为「开标签后面真的有调用体才算残缺调用」，并跳过反引号包住的片段；不再用 `scrubMarkup`（它会从标记一路吃到下一个非标记字符，把提到 DSML / `<toolcall>` 的整句话吃掉），改成只删标签本身。丢弃时多打一行命中片段便于排查。**实测**（mock 上游端到端 7 例）：引用协议 / 引用完整调用 / 裸标签提及都保留正文；真截断、工具不在表里的完整块仍丢弃并打命中片段；退化空壳剥离不受影响
- **修复**：**行内代码里引用的完整调用块会被照着执行** —— 模型在正文里举例（`` `<toolcall>{"name":"write","arguments":{...}}</toolcall>` ``）时，代理分不出是引用还是命令，会真的发一个 `write` 调用给客户端。现在单反引号行内代码里的调用一律跳过（三反引号围栏块照旧解析，那是受支持的调用格式），解析器、DSML 兜底、提前发 header 三个出口都跳。按位置过滤而不是先把反引号挖空再解析 —— 真调用的参数里经常带反引号（`write` 一个 Markdown 文件），先挖空会把真调用弄坏。流式收尾时用已发正文的最后一行回补反引号配对，否则引用块会被当成残缺调用整段丢弃。**实测**（mock 上游端到端）：引用完整调用块 → `tool_calls=[]` + 224 字完整正文（改之前客户端会收到一个 `write` 调用）；引用协议标签 → 206 字完整正文，标签不再被吃掉；真调用、围栏块、参数带反引号的真调用行为不变。解析器新旧对照 28 例里行为变化 11 例（8 例是空壳 / 断壳，3 例是反引号引用），其余 17 例逐字节一致。详见 [工具调用桥接与平台说明](tool-calling.md#行内代码里引用的调用不执行2026-12-07)
- **修复**：补齐真实上游端到端实测暴露出的两处问题 —— ① 非流式下，行内单反引号里被跳过执行的 `<toolcall>` / DSML / 裸 JSON 等示例不再从 `clean` 中被删空，流式与非流式正文均完整保留；② `write` / `edit` 等合法 JSON 参数里内嵌 `` `<toolcall>` ``、完整 `<toolcall>...</toolcall>` 或 `DSML` 字样时不再被截断：`extractToolcallXml()` 改用外层 JSON 花括号配平切边界，来自合法 JSON 的参数跳过 `sanitizeArg()` 截断（非 JSON 形态照常清洗），流式 `emitEarlyStandardCalls()` 跳过处于前一个 `{...}` 内部的匹配，防误发第二条 header。**实测**（真实多 Agent 上游端到端 + `dsh-path-test` 13/13 + `full-test` 22/22）：流式/非流式行内反引号引用均 `tool_calls=[]` 且正文一字未丢；`write` 写入含 `` `<toolcall>` `` 与完整嵌套 `<toolcall>` 的内容参数全部完整保留。详见 [工具调用桥接与平台说明](tool-calling.md#行内代码里引用的调用不执行2026-12-07)
- **修复**：模型在多 Agent 应用上偶发只在 `task_done.final_response` 里吐一句「我先确认工作目录/开始搭建…」空头预告却漏附 `<toolcall>`，导致客户端直接停机 —— ① 改强 `buildToolBlock()`，去掉诱导先写说明的「前面可以先写一句说明」，明确警告只写预告不附 `<toolcall>` 会立刻停机，并点破 `task_done` 只是单轮输出通道、不会终止外部多轮循环（免去模型在思考里反复怀疑机制）；② 新增空头行动预告兜底重试（`ADP_PROMISE_RETRIES=1`）：流式 `takeSafe()` 暂扣开头 160 字内疑似行动预告（带问号、长正文换行或非预告首字 0 延迟放行），若整轮真的只吐这句空话就结束且未流出正文，自动换新会话重试逼出工具调用。**实测**：mock 端到端 5 场景全过（流式/非流式空头预告自动救回 `tool_calls`、问号澄清与长正文 0 误杀、预告后跟 `<toolcall>` 正常保留正文并执行）；真实多 Agent 上游复测「顶级3D游戏开发工程师 + 创建游戏」首轮 7.1 秒直接返回 `working_directory` 调用，3 轮多轮闭环每轮仅 3.1～3.3 秒、思考 148～291 字零纠结，`dsh-path-test` 13/13 全通过
- **修复（B）**：流式提前下发标准 `<toolcall>` 的工具名 header（保留实时路径/工具名显示）后，若收尾时判定该调用残缺或无合法可执行调用，改为被丢弃条补发闭合参数（已发前缀补 `}`、未发补 `{}`）防止客户端 JSON 解析异常，并将 `finish_reason` 改报 `length`（不再误报 `stop`）
- **修复（C）**：裸 `<toolcall>` / `</toolcall>` 提及（无 `name=` 属性且无调用体）在非流式（`parsers.mjs`）与流式（`stripTagsOnly`）阶段均原样保留，不再被剥成空格或截断后文；带 `name=` 属性的退化空壳仍正常剥壳

</details>

<details><summary><b>文档</b> · AppKey 教程改写、实测记录、归档旧方案（8 项）</summary>

- **文档**：[AppKey 教程](appkey-guide.md) 整体改写为**多 Agent 协作模式**流程 —— 只挂 1 个 Agent、模型选 `DeepSeek-V4.1-Flash-1017（原厂）`（别用 Auto）、温度 `0`、最大输出长度 `128000`、深度思考开、推理强度深度、提示词留空、发布时只勾「API 调用」；配 13 张新截图
- **文档**：[AppKey 教程](appkey-guide.md) 补上「**应用 / Agent 名称会进系统提示词**」的说明 —— 原先写的是「名称随便起，比如『鲸鱼』」，容易让人以为只是个显示标签。**实测**：改名「本地助手」后问「你叫什么名字」，模型答「本地助手」，思考里写 `According to my role, I am 本地助手 (Local Assistant)`。教程里现在写清了起名要避开的三类词（暗示它有本机权限的、带「工程师 / 专家 / 全栈」的、太像指令的）、改名后要重新发布、以及截图里的「鲸鱼」只是占位名
- **文档**：[实测记录](console-config-tests.md) 改为以多 Agent 实测为主 —— 短 / 中等任务正常收尾（`stop` + usage）；长任务正文 1.4～1.6 万字、HTML 闭合（369～524 秒）；记录了 160～240 秒的空帧期（**不是假死**）、`is_final` 收尾信号（平台长任务不给 `success` token_stat）、以及分段输出在新应用上无效
- **文档**：[AppKey 教程](appkey-guide.md) 的名称推荐值改为 **「通用助手」** —— 「本地助手」实测可用（模型每轮都能把「我叫本地助手」和「我没有本机权限」这对矛盾正确解开），但名字里的「本地」正好跟工具协议里「你没有任何本机权限」打架，每轮要多花几十个思考 token 去圆这个矛盾，所以只算「可用」不算推荐值
- **文档**：[工具调用桥接与平台说明](tool-calling.md) 新增「退化空壳与断壳」一节
- **文档**：[工具调用桥接与平台说明](tool-calling.md) 新增「行内代码里引用的调用不执行」一节
- **文档（G / D / E / F / I）**：[config.example](../config.example) 补全 `# ADP_PROMISE_RETRIES=1` 注释；[配置、日志与常见问题](config-and-faq.md)、[工具调用桥接与平台说明](tool-calling.md) 与 [实测记录](console-config-tests.md) 补充 `session` vs `stateless` 对照、单次 `write` 75,122 字实测、纯中文散文 `1.763` 字/token 验证与多 Agent 40 路并发 `0` 次 `460011` 数据
- **文档（Agent 高级设置）**：[AppKey 教程](appkey-guide.md) 与 [工具调用桥接与平台说明](tool-calling.md) 补充控制台「Agent 高级设置」入口与选项 4 张截图及推荐配置（拉高「上下文轮数」、关闭「澄清询问」使底层仅保留 `task_done`、保持「文本格式」勿选 `JSON格式`），附关闭「澄清询问」后直连/代理与普通问答的实测结果

</details>

<details><summary><b>实测回归</b> · 默认配置跑短 / 中 / 长任务（1 项）</summary>

- **实测回归**：改完后用**默认配置**跑短 / 中 / 长任务 —— 短任务 `stop` + usage（5.6 秒，519 字）、中等任务 `stop` + usage（11.0 秒，1,649 字）、长任务 **14,646 字、HTML 闭合**（369.1 秒，空帧期约 155 秒，三条旧刹车一条都没触发）。`finish_reason` 修复后又跑了一轮长任务：**115,099 字思考 / 15,438 字正文、HTML 闭合 / 484.7 秒 / `stop`**，这次就是仓库里收录的成品。明细见 [实测记录](console-config-tests.md#改完后的回归实测默认配置不改任何参数)

</details>

### v1.0.3

<details><summary><b>新增</b> · 主动分段、自动续写、主动换会话、假死兜底（4 项）</summary>

- **新增**：假死兜底加强 —— 思考草稿长度可配（`ADP_DRAFT_CHARS`）；救场重试用尽后可再转「总结轮」，在新会话里把结论直接逼成正文（`ADP_SUMMARY_RETRIES`，默认关闭）。**实测提醒**：总结轮在真实上游的长任务上无效（生成模型开深度思考时，模型照样把内容写进思考），只在短/中等任务或思考量小的场景有意义
- **新增**：`session` 模式跑满 `ADP_SESSION_MAX_TURNS` 轮后主动换新会话，下一轮自动灌压缩历史续传（默认关闭）
- **新增**：正文被截断或达到单轮字数上限时自动续写剩余部分（`ADP_AUTO_CONTINUE` / `ADP_MAX_CONTINUES`，默认关闭），单轮建议字数统一成 `ADP_CHUNK_CHARS`
- **新增**：主动分段（`ADP_SEGMENT_CHARS` / `ADP_MAX_SEGMENTS`，默认关闭）—— 在 `system_role` 里要求模型每段正文不超过 N 字、没写完就打 `<未完>`，代理看到标记自动续下一段，标记不会流给客户端。**实测**：双开 + `ADP_SEGMENT_CHARS=3000` + `ADP_MAX_THINK_CHARS=3000` 时，整篇 HTML 拿到 12,506 字完整正文（79.1 秒）；不带分段要求时同样的任务是 0 正文

</details>

<details><summary><b>改进</b> · 假死快速判定、OpenAI 协议兼容细节（2 项）</summary>

- **改进**：新增假死快速判定（`ADP_THINK_DONE_MS=8000`）：上游连续推送 `status=success` 的「思考已完成」空帧 2 次后，等待上限从 `ADP_THINK_HANG_MS` 缩到 8 秒，实测两轮假死总耗时 18 秒（原约 50 秒）；只出现一帧不误判
- **改进**：补齐 OpenAI 兼容细节（流式 15s `: ping` 心跳、`developer` 角色、`tool_choice` 强制指定、`response_format`、`GET /v1/models/:id`、标准错误体与 `file_path` 提前显示）；清理主程序顶部注释

</details>

<details><summary><b>修复</b> · 截断判定、长思考刹车、点停止即中止上游（10 项）</summary>

- **修复**：上游没返回 `success` token_stat（说明这一轮没正常收尾、多半被截断）时不再伪装成正常结束，`finish_reason` 改为 `length`（有工具调用时仍为 `tool_calls`），客户端能区分「答完了」和「被掐了」
- **修复**：救场重试不再关闭思考字数上限（`ADP_MAX_THINK_CHARS`）；实测关掉上限后第二轮思考会一路烧到 3 万多字再假死，留着上限能在 1.2 万字就止损
- **修复**：流式收尾补发工具调用之后的正文时，原串前缀对不上（`clean` 会压掉 3+ 换行并 trim）就两边归一化再比一次，避免「调用前后都有正文」时整段尾巴被丢弃，同时不误删缩进
- **修复**：`启动.cmd` 读取配置文件改用 `%%~B`，去掉值两侧引号
- **修复**：0 正文时的报错文案区分「代理主动刹车 / 上游假死 / 平台断流」三种情况，不再一律写成「被平台断流」
- **修复**：客户端中途点停止/断连时改为监听 `res.close` + `req.aborted`，立即 `reader.cancel()` 中止云端上游请求并释放并发槽位（修复 Node 18+ 下 `req.close` 在读完 body 后即触发导致无法取消上游的问题）
- **修复**：新增思考字数主动刹车（`ADP_MAX_THINK_CHARS=12000`，设 `0` 关闭）、思考后假死检测（`ADP_THINK_HANG_MS=25000`）与自动救场重试（`ADP_THINK_RETRIES=1`），思考超长/假死/断流均自动带草稿切新会话重试
- **修复**：单次 `<toolcall>` 输出撞平台 ~1.6 万字截断线（`usage=0`）时，自动要求模型精简为 6000 字内骨架重试并复用已发出的 `file_path`；空 DSML 外壳自动重试一次
- **修复**：`parsers.mjs` 升级多字段容错 JSON 修复（兼容 `write` 与 `edit` 多字段裸换行及漏转义双引号），并自动解包 DSML `parameter name="arguments"` 嵌套 JSON
- **修复**：`session` 模式重启代理后若命中已有历史，自动用紧凑历史（`flattenCompact`）续传新会话不再失忆

</details>

<details><summary><b>文档</b> · 控制台模型配置实测记录（1 项）</summary>

- **文档**：新增 [控制台模型配置实测记录](console-config-tests.md)，记录深度思考双开 / 单开、输出上限 `8000` / `128000` / 关闭各组合的实测数据与推荐配置

</details>

### v1.0.2

<details><summary><b>改进</b> · 独立配置文件支持（1 项）</summary>

- **改进**：独立配置文件支持（`config.txt` / `config.ini` / `config.cfg` / `.env`），默认端口调整为 `8848`；补充流式首块 `role: assistant`、中文启动错误提示与 `sessions` LRU 上限

</details>

<details><summary><b>修复</b> · 460011 并发限流、拍平参数兼容、参数里的 &lt;&gt; 被误删（6 项）</summary>

- **修复**：上游并发限流 `460011` —— 增加全局在途并发上限（`ADP_MAX_CONCURRENT=3`）、平滑发车间隔（`ADP_MIN_INTERVAL_MS=350`）与遇限流全局冷却（首字前自动重试，耗尽返回标准 HTTP `429`）
- **修复**：工具调用兼容参数拍平在顶层（如 `{"name":"pwsh","command":"dir"}`）以及 `arguments` 为 JSON 字符串的写法
- **修复**：工具参数中的 `<...>`（泛型、HTML、比较运算符等）不再被误删
- **修复**：`stateless` 模式下 `flatten()` 保留 `assistant.tool_calls`
- **修复**：优化流式 `tool_calls` 发送（标准 `<toolcall>` 提前发 header、收尾复用同 ID 补发参数，消除错位并改善前台状态显示）；优化 `takeSafe` 放行普通反引号与尖括号、防长参数泄漏；工具清单附带参数类型与对象子字段结构
- **修复**：上游假死时忽略心跳空帧、严格按有效内容输出判定空闲超时；0 字正文断流时明确返回 `upstream_error` 不再静默结束

</details>

### v1.0.1

- **修复**：Markdown 表格被误判为 DSML 标记丢弃、`<tool_call name="...">` 体内无 `name` 被丢弃、围栏块与 `<tool>` 键值对解析
- **改进**：system 提示显式约定调用格式，参数容器支持 `params` / `parameters` / `input`

### v1.0.0

- 首个公开版本：OpenAI 兼容接口、流式输出、基础工具调用文本桥接

[← 返回首页](../README.md)
