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

JSON 里的参数容器字段名支持：`arguments` / `args` / `params` / `parameters` / `input`；`filterUsableCalls()` 还会按 JSON Schema 纠偏基础标量、`object` 与多级嵌套 `object[]`（例如 `present.files` 与 `ask_user_question.questions[].options[]` 自动兼容字符串数组、单对象未套数组、顶层拍平与缺失问题 `id` 补全、`file_path`/`prompt`/`desc`/`name` 等常见别名，并按 `additionalProperties: false` 清理多余字段），同时剥离未闭合的 `<parameter name="success">true` 等平台残余外壳，以及正文里只写了一半的调用抬头（如 `{"name": "pwsh", "arguments":` 后面直接接人话、没有参数值，且工具名命中工具表）。另外代理会把思考内容（`reasoning_content`）里代码块/行内代码之外的 `$` 转义成 `\$`，避免 DSH 思考面板把 PowerShell 的 `$env:X ... $y` 误当 KaTeX 公式渲染成「花体字」。

代理会通过 system 提示**要求模型统一使用第 3 种格式**（温度设为 `0` 时实测几乎 100% 严格遵循），其余写法为兜底容错。

**桥接模式的特性：**
- 参数在工具块闭合后一次性下发（标准 `<toolcall>` 会提前发工具名 header）
- 极端情况下模型若发明未覆盖的新写法，会降级为纯文本或被标记过滤

---

## 多 Agent 应用：工具块必须写进 `task_done` 的 `final_response`

**这是多 Agent 协作模式应用上工具调用能不能用的关键**，旧的单 Agent 应用没有这个约束。

多 Agent 应用每轮**强制**模型调用平台内置的 `task_done`，回复正文就是它的 `final_response` 参数。实测原始帧（`token_stat.procedures[2].debugging.agent.output`）：

```json
[{"function":{"name":"task_done","arguments":"{\"success\": true, \"final_response\": \"已将 hi 写入 E:/tmp/hello.txt。\"}"}}]
```

平台函数表里只有 `ask_user` / `task_done`，系统提示还写着「只能使用给定工具，不要使用不存在的工具」「每轮调用一个工具」。代理的 `system_role` 落在平台的 `user_specific_task_goals` 段，**不是真函数表**，所以模型会把 `write` / `edit` 当成不存在的工具 —— 直接幻觉「已写入」然后收尾，一个 `<toolcall>` 都不吐。模型思考原话：

> the tools available are: ask_user, task_done... the user_specific_task_goals mention write, edit, read, bash tools. However the actual function list only includes ask_user and task_done... "You can ONLY use the given tools, DO NOT use tools that do not exist."

所以 `buildToolBlock()` 的提示词写成顺着平台规矩走：明确告诉模型「回复正文就是 `task_done` 的 `final_response`，客户端看不见 `task_done` 本身，只收 `final_response` 文本，所以调它不会终止外部多轮循环；把 `<toolcall>` 块原样写进 `final_response`」，并禁止它声称自己已经写好文件、也禁止只写口头预告不附 `<toolcall>`。**实测**（改完后端到端 4 轮）：

| 轮 | 动作 | 耗时 | 结果 |
|---|---|---|---|
| 1 | `write` 骨架 | 419 秒 | 落盘 7,111 字，`finish_reason=tool_calls` |
| 2 | `edit` 补自行车 | 100 秒 | 文件涨到 11,756 字 |
| 3 | `edit` 补鹈鹕 | 17 秒 | 文件涨到 15,552 字 |
| 4 | 不再调工具 | 19 秒 | `finish_reason=stop`，HTML 闭合、两个预留插槽全部替换 |

短任务实测：`write` 一次 → `tool_calls` → 客户端真落盘 → 回传结果 → 第二轮 `stop` 收尾。

> 换回**旧的单 Agent 应用**（不强制 `task_done`）时，这套说法是假的，模型可能去调一个不存在的 `task_done` 函数。按当前推荐配置（多 Agent 应用，Agent 名建议「通用助手」）不用管。
>
> **补充实测（关闭控制台「澄清询问」开关）**：若在控制台「Agent 高级设置」里关闭「澄清询问」，实测平台会把 `ask_user` 从底层函数表里移除，模型思考原文变成 `The available tools are only task_done`，不再发生 `ask_user` vs `task_done` 纠结；带工具表的模糊指令也会直接调 `working_directory` 等探查工具动手，同时普通问答照常返回正常内容（见 [AppKey 教程 · Agent 高级设置](appkey-guide.md#agent-高级设置关键-3-项)）。

## 分轮 write/edit 提示已删除（2026-12-07）

上表那次 4 轮实测，工具提示里还带着一句「遇到复杂任务请拆成多轮小步推进：单次 `write` 控制在 6000～8000 字，大文件先 `write` 骨架再分次 `edit`」。这句现在已经删掉。

**对照实测**（同一句提示词「制作一个 HTML，内容是 SVG 绘制一个鹈鹕骑自行车的 2D 动画」，只删这一句，其余不变）：

| | 删掉分轮提示 | 保留分轮提示 |
|---|---|---|
| 轮数 | **2 轮** | 4 轮 |
| 总耗时 | **323 秒** | 555 秒 |
| 第 1 轮 | 一次 `write`，参数 12,838 字（JSON 闭合） | `write` 骨架 7,111 字 |
| 思考字数 | 69,409 | 101,826 |
| 落盘 | 12,526 字、`</html>` 闭合、1 个 `<svg>`、含动画 | 15,552 字（分 3 次写完） |
| 截断 | 无（`is_final=true`） | 无 |

保留的旧数据里，「单次 `<toolcall>` 撞 ~1.6 万字截断线」是**旧单 Agent 应用**上测到的，新应用上没复现过；这次单次 `write` 是 1.28 万字，仍低于那条线。`ADP_CHUNK_CHARS` 现在只用于「工具调用被平台截断后的自动精简重试」，不再进工具提示。

## 退化空壳与断壳（2026-12-07）

模型在多 Agent 应用上偶发吐出**没有真实参数的空壳**，典型形态是参数里又套了一层 `name`/`arguments`：

```json
{"name":"edit","arguments": {"name":"edit","arguments":{}}}
```

它既不是有效调用（`filterUsableCalls` 会丢掉），原先还会**原样漏到正文里**，前台就看到一块裸 JSON。代理现在做两件事：

1. **剥掉**：把这类空壳从正文里剔掉 —— `finalText` 与流式尾巴（`scrubMarkup(pendingText)`）两个出口都剥，尾巴走的是原始扣住文本，只改 `finalText` 不够
2. **重试**：本轮一个有效调用都没解析出来、且还没向客户端发过任何正文 / 工具 header 时，换新会话自动重试一次，并明确要求模型「`arguments` 里直接写工具真正声明的参数名，不要再套一层」

判定条件是：`name` 命中工具表，但参数对象里**一个声明过的参数名都没有**。

另一类老问题是**断壳**：正文里出现被外壳包着的合法裸 JSON 调用时

```json
{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}
```

`extractBareJsonArgs` 只记录**内层**参数对象的区间，剔掉后正文里残留一个断壳 `{"name":"write","arguments":}`。现在会把整层外壳一起剔掉（最多向上吃 3 层），前提是外壳的 `name` / `tool` 是工具表里的名字、或与匹配到的工具同名；外壳名字不在工具表里时不动，避免吃掉无关 JSON（例：`{"name":"张三","arguments":{...}}` 保持原样）。

**实测**（mock 上游端到端，工具表 `write` / `edit`）：

| 上游正文 | 代理行为 | 客户端收到 |
|---|---|---|
| 只有退化空壳 | `⚠ 模型输出了 1 个退化的工具调用空壳…自动重试一次` | 正文 `好的。` + 正常 `write` 调用，`finish_reason=tool_calls`，空壳没漏 |
| 正文 + 退化空壳 | 不重试（正文已流出，重试会重复回答）；`⚠ 尾巴里有 1 个退化的工具调用空壳，已剥掉` | 只有正文，`tool_calls=[]`，`finish_reason=stop`，空壳没漏 |
| 正文 + 带外壳的合法裸 JSON | 整层外壳一起剔掉 | 正文 `先说明。\n\n后面一句。` + 正常 `write` 调用，无断壳 |

解析器新旧对照 22 例（标准 `<toolcall>` / DSML / 伪代码 / 围栏块 / `<tool>` 键值 / 无关 JSON 等）：只有 8 例行为变化，全部是上面这两类；其余 14 例输出逐字节一致。

## 行内代码里引用的调用不执行（2026-12-07）

模型经常在正文里**用行内代码引用协议**来解释自己是怎么写工具调用的，比如：

> 我会把 `` `<toolcall>{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}</toolcall>` `` 这种块写进 `task_done` 的 `final_response`。

那只是**举例**，不是真的在下命令。代理分不出来，会照着执行——客户端于是收到一个凭空冒出来的 `write` 调用。

**判定：单反引号行内代码（`` `...` ``）里的调用块一律跳过；三反引号围栏块照旧解析**（围栏块是上面表格里的第 8 种受支持写法）。

三个出口都要跳：解析器 `extractCalls`、DSML 兜底 `looseDsmlCalls`、提前发 header 的 `emitEarlyStandardCalls`。

**按位置过滤，不是先把反引号挖空再解析。** 真调用的参数里经常带反引号（`write` 一个 Markdown 文件，内容里全是 `` ` ``），先挖空会把真调用弄坏。所以每个调用都记下自己在原文里的位置 `_pos`，解析完再按行内代码区间筛掉。

**流式收尾要回补配对。** 行内代码开头的反引号在流式过程中会先放行给客户端，收尾时代理手里的扣留文本已经看不到它了，于是引用块会被当成「残缺调用」整段丢弃。现在收尾时由 `quotedTailEnd` 用 `splitCodeSpans` 精准判断已发正文最后一行末尾是否留有未闭合单反引号，并连同闭合反引号本身一并越过（返回 `close + 1`），`findLeftoverMark` 与 `scrubTail` 先跳过这段已配对前缀再扫描后续文本，避免同一行连写多个反引号示例时后续配对奇偶翻转吞掉尾巴。

**实测**（mock 上游端到端 + 真实多 Agent 上游端到端，工具表 `write` / `edit` / `pwsh`）：

| 上游正文 | 代理行为 | 客户端收到 |
|---|---|---|
| 行内代码引用协议 `` `<toolcall>` `` | 保留原文 | 206 字完整正文，标签不再被吃掉（mock） |
| 行内代码引用**完整调用块**（流式 & 非流式，含同一行连用多个反引号片段） | 不执行、不删示例、不翻转奇偶 | 完整正文原样保留、`tool_calls=[]`（真实上游 `DeepSeek` `235/235` 字、`MiniMax-M4` `209/209` 字、`Kimi` `242/242` 字均完整保留） |
| 真调用 `write`，参数里带 `` `<toolcall>` `` 与反引号 | 外层跳过、内层保留 | `write` 参数完整写入，不再从 `<toolcall>` 处被 `sanitizeArg` 腰斩（真实上游实测） |
| 真调用 `write`，参数里带完整 `<toolcall>{"name":"pwsh",...}</toolcall>` | 按外层 JSON 花括号配平切边界，且流式 `emitEarlyStandardCalls` 跳过外层括号内部 | **仅 1 个 `write` 调用**，完整保留内嵌调用文本，不提前截断也不误发第二条 header（真实上游实测） |
| 裸 `<toolcall>` / `</toolcall>` 标签（后面没有调用体） | **标签本身一律剥除**（仅正文，思考流不剥；含 `</ toolcall>`、`< toolcall>` 这类带空白的变体），周围正文原样保留、不断开后文；代码块与行内代码里的标签不动。调用轮多余空壳及 `task_done` / `final_response` / `<success>true</success>` 平台外壳同样剥除 | 例：`我会输出 <toolcall> 块` → `我会输出  块`；`</final_response> <success>true</success> </task_done>` 不再漏进聊天正文，仅输出空外壳时自动重试 |
| 真被截断的调用（残缺块） | 丢弃并打出命中片段；若流式已提前发出 `header`，收尾时为被丢弃的调用补 `{}` 并改报 `finish_reason=length` | 保留实时提前显示工具名的能力；**`file_path` 前缀只在整个 JSON 对象花括号配平后才提前发**，所以被截断的调用不会漏出半截路径（2026-12-09 之前会漏成 `{"file_path":"a.txt"}` 这种「有路径没内容」的 write） |
| 工具不在工具表里的完整块 | 仍丢弃，并打出命中片段 | 不变 |
| 退化空壳（如带 `name=` 的空壳 `<toolcall name="pwsh"></toolcall>`） | 仍剥壳 | 不变 |

另外：**来自合法 JSON 解析出的字符串参数不再过 `sanitizeArg()` 截断**（非 JSON 的 XML / DSML / 伪代码 / `<tool>` 参数照常清洗尾部粘连标记），避免写代码或文档时参数里出现 `<toolcall>`、`DSML`、`<parameter>` 被腰斩。

## 闭合标签一律剥除（2026-12-09）

`stripTagsOnly()`（流式尾巴）与 `stripResidualShellTags()`（`clean`）原先都会**数开闭标签的配对**：前面只要出现过一个未配对的 `<toolcall>` 提及，后面**任意位置**的孤立 `</toolcall>` 都会被当成「配对」保留下来，客户端就看到字面 `</toolcall>`。配对是按计数判的、不看距离，所以隔几百字也算一对 —— `我会输出 <toolcall> 块。…（400 字正文）… 收尾 </toolcall> 完。` 这种就会漏。

现在闭标签一律剥掉，开标签提及照旧保留：正文里出现字面 `</toolcall>` 没有任何意义，而裸 `<toolcall>` 提及要留着是因为模型解释协议时用户得能看到它在说什么。副作用是「`<toolcall> 只是提及 </toolcall>`」这种会变成只剩 `<toolcall>`，少个尾巴、不影响阅读。

**实测**（mock 上游端到端 12 例 + 压力 7 组）：

| | 结果 |
|---|---|
| 5 个泄漏用例（未配对提及 + 孤立闭标签，含裸提及夹真调用那种） | 闭标签残留 1 → **0** |
| 4 个真调用用例（单个 / 两个 / 真调用后跟孤立闭标签 / 裸提及夹真调用） | `finish_reason`、分片数、参数内容**逐字节不变** |
| 50 个反引号引用、围栏里 50 个引用 | **完全不受影响**（代码片段整段跳过，闭标签在反引号里原样保留） |
| 压力 7 组（最多 500 开 + 500 闭） | 全部正常返回，最慢 3.9 ms，无抛错 |
| 28 例解析器新旧对照 | 行为变化仍是 **11 例**，无新增 |

配对计数用的 `state.open` / `openDepth` 与 `scrubTail` 里预扫 `sentText` 的那整段已一并删除（净 −23 行）。

此前 28 例新旧对照与真实上游 `dsh-path-test` 13/13 均已通过；B/C 改动后已通过解析器单元与 mock 端到端（含 11 种格式写法、反引号/嵌套调用、裸 `<toolcall>` 提及 B1/B2/C1/C2）以及真实上游多 Agent 工具调用验证，真调用、围栏块、参数含反引号/内嵌 `<toolcall>` 的真调用，以及裸 `<toolcall>` 提及与截断提前 header 收尾均可正确处理。

## 裸标签一律剥除（2026-12-10）

2026-12-09 那版只剥闭标签、保留无属性的裸开标签，理由是「模型解释协议时用户得看到它在说什么」。实测下来这条保留规则漏得比留的多：

- 裸开标签 `<toolcall>` 在 13 种形状里有 11 种会漏到聊天窗（空壳对、空壳对夹正文、`final_response` / `task_done` 壳里、落单反引号之后……）；
- 闭标签写成 `</ toolcall>`（斜杠后带空格）根本匹配不上剥除正则 —— 剥闭标签的正则不允许 `<` / `/` 后有空白，而找开标签的正则允许 `< toolcall`，两边不一致。

**正文**里的 `<toolcall>` / `</toolcall>` 标签本身一律剥掉，统一用 `TOOLCALL_TAG_RE = /<\s*\/?\s*tool[\s_-]?call\b[^>]*>/gi`（`parsers.mjs` 与主程序各一份），`stripResidualToolTags()` / `stripResidualShellTags()` / `stripTagsOnly()` 共用。**代码块与行内代码原样保留** —— 模型想展示协议格式得用反引号包住。

**思考流（`reasoning_content`）不剥**，模型写的标签原样显示。v1.0.6 曾用 `createThinkTagStripper()` 连思考一起剥，当天就撤掉了：思考里的标签只是模型在复述协议，剥掉后句子中间会留下一个空档（`final_response 以 <toolcall> 块开头` 变成 `final_response 以  块开头`），比看到标签本身更难受。

`findLeftoverMark()` 的「空标签不算命中」保持不变 —— 空壳对不该让整段尾巴被丢弃，剥掉标签、保留周围正文才是对的。

**实测**（mock 上游端到端）：

| | 结果 |
|---|---|
| 16 种正文形状（空壳对 / 带空白变体 / 大写 / 带属性 / 平台外壳里 / 落单反引号 / 夹正文） | 裸标签残留 **0**；围栏块与行内代码里的按设计保留 |
| 思考流（标签跨帧拆成 `<tool` + `call>`） | 流式与非流式都原样输出 `<toolcall>`，不扣字、不留空档 |
| 仓库测试套件 | 21 正例 / 17 反例 + E2E 全过（Scenario 18 按新行为改写） |
| 4 个真调用用例 | `finish_reason`、分片数、参数内容**逐字节不变** |

## `task_done` 原始调用 JSON 的解包（2026-12-10）

平台偶尔会把 **`task_done` 的原始调用 JSON 当 reply 帧推回来**，而不是只给 `final_response` 的文本。客户端于是收到一整坨带 `\n` 转义的壳：

```json
{"success":true,"final_response":"## 五项歌单写操作 —— 全部实测完成\n\n| 操作 | 结果 |..."}
```

带工具的请求下这段会被 `takeSafe()` 扣到流式收尾才整段发出（实测：正文分片数 = 1）。

**判定（`unwrapTaskDoneJson()`）** —— 以下条件同时成立才解包：

1. `{` 不在反引号 / 围栏代码区域内（代码示例原样保留）
2. JSON 对象后面只剩空白或 **≤200 字**的短尾巴
3. 对象里同时有 `success` 和**字符串**类型的 `final_response`

满足就把整个壳替换成 `final_response` 的值，并保留前后的文字；否则原样不动。所以正文里用反引号或围栏举例的形状（`` `{"success":true,"final_response":"x"}` ``）不会被误伤。

三个出口都接上了：非流式 `mergedText`、有调用时的 `restClean` 差额补发、流式尾巴。

**实测**（mock 上游，带工具）：

| 上游正文 | 客户端收到 |
|---|---|
| 纯裸 JSON | 110 字 → **68 字**，只剩 `final_response` 的内容 |
| 正文 + 裸 JSON | 118 字 → **76 字**，前面的正文保留、壳剥掉 |
| 正文里用反引号提到这个形状 | 51 字，**原样不动** |
| 正常回复 | 不变 |

**局限**：JSON 后面的非空白内容超过 200 字时**不剥**；反引号与围栏代码里的示例原样保留。宁可少剥，也不误伤模型正常举例。

[← 返回首页](../README.md)
