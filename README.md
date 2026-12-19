# TencentADP2API

**把学校 / 教育版的腾讯智能体开发平台（ADP / LKE）应用，反代成 OpenAI 兼容接口。**
零依赖、单进程、Node.js 18+ 直接运行，主要面向 **[DSH](https://github.com/deepseek-ai/deepseek-harness)** 开发与测试。

> ⚠️ 非官方第三方工具，与腾讯公司无隶属关系。使用你自己在平台控制台创建的 AppKey 调用官方公开对话接口。
>
> 📌 **适用范围提醒**：推荐在控制台建**多 Agent 协作模式**的应用（只挂 1 个 Agent；实测 **`MiniMax-M4-Highspeed`** 日常编码最快、几乎无空帧（控制台现选版本，模型 ID `minimax-m4-highspeed`，短/中任务更快，长任务吞吐持平但思考更少；本地槽位别名仍可叫 `minimax-m4`），**`DeepSeek-V4.1-Flash-1214`**（控制台最新版，原 `1017` 那套参数直接套用即可、效果更好）超大单文件 7.5 万字与短中文最稳，**`Kimi`** 工具合规度与长网页最丰满但速度较慢；实测数据见 [实测记录](docs/console-config-tests.md)）。短 / 中等任务开箱即用；长任务也能出完整正文，代理不用改任何参数。平台单轮输出还受控制台「最大输出长度」约束（`128000` / `204800` 无 1.6 万字截断线）。叠加 50 轮会话记忆、**单端口多模型中转**与文本级工具桥接，**本工具适合日常问答、轻量脚本与中小型任务，不适合大型多文件工程项目**。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| 标准 OpenAI 协议 | 流式 `chat.completion.chunk`、思考过程 `reasoning_content`、真实 `usage` |
| **单端口多模型中转** | 一个端口挂多个应用 `AppKey`，客户端直接选模型，切模型自动压缩上下文无缝续传 |
| **文本级工具调用桥接** | 将模型输出还原为标准 `tool_calls`，支持并行调用与参数 Schema 类型纠正 |
| **按应用独立限流隔离** | 每个 `AppKey` 独立并发控制、平滑发车间隔与 `460011` 冷却重试，多模型互不拖累 |
| **本地图片与文件交付** | 本地 `![...]` 截图自动转成同源 HTTP 预览地址直出；支持 `present` 原生文件交付卡片与 `object[]` 参数纠偏 |
| 上下文续传 | 支持服务端会话记忆（`session`）与无状态全量历史（`stateless`） |

### 实测效果（鹈鹕骑自行车 SVG 动画 HTML）

**完整可运行的成品**（单文件 HTML，下载后双击即可打开，车轮转动 + 腿蹬踏动画）：[docs/examples/pelican-bicycle.html](docs/examples/pelican-bicycle.html)

![成品 HTML 动图](docs/img/pelican-bicycle-html.gif)

> 上面这张动图就是仓库里那个 HTML 的实际画面（静态截图见 [docs/img/pelican-bicycle-html.png](docs/img/pelican-bicycle-html.png)）。
>
> 这是**一次请求**直接吐出来的整篇 HTML，没有分段、没有续写、没有人工修补 —— 代理默认配置（不改任何参数）跑长任务的实测产物：思考 115,099 字、正文 15,438 字、HTML 完整闭合、耗时 484.7 秒、`finish_reason=stop`。生成过程与更多实测数据见 [控制台模型配置实测记录](docs/console-config-tests.md)。

---

## 快速开始

1. **安装 Node.js 18+**（[nodejs.org](https://nodejs.org) 下载 LTS 版）。
2. **填写配置**：把 `config.example` 复制为 `config.txt`（或直接双击一次 `启动.cmd` 自动生成），在 `[models]` 下面按「**模型名=AppKey**」填好（只接一个模型就写一行；多个模型按行往下加，即可像中转站一样在一个端口里切换）：
   ```ini
   [models]
   deepseek-flash=你的128位AppKey
   # 多模型示例（把 # 去掉再填对应应用密钥即可）：
   # minimax-m4=你的MiniMax应用AppKey
   # kimi=你的Kimi应用AppKey
   ```
   > 不会获取 AppKey？看 [图文教程：创建智能体与获取 AppKey](docs/appkey-guide.md)。
3. **双击 `启动.cmd`**，看到以下输出即启动成功：
   ```
   TencentADP2API on http://127.0.0.1:8848/v1  models=[deepseek-flash]  default=deepseek-flash  ctx=session  keys=ok
   ```
4. **客户端（DSH）配置**：
   - **Base URL**：`http://127.0.0.1:8848/v1`
   - **API Key**：随便填（设了 `PROXY_KEY` 才校验）
   - **模型列表**：刷新即可看到你在 `[models]` 下配好的全部模型（单模型默认即 `deepseek-flash`）

---

## 详细文档

- 📖 **[如何获取 AppKey 与控制台推荐参数](docs/appkey-guide.md)** — 图文教程：创建多 Agent 协作模式智能体、选模型、温度 `0`、最大输出长度 `128000`、深度思考 + 推理强度深度、发布与复制 AppKey
- 🛠️ **[工具调用桥接与 9 种已支持格式](docs/tool-calling.md)** — 为什么教育版不能用官方原生网关，以及解析器说明
- ⚙️ **[全部配置项与故障排查](docs/config-and-faq.md)** — 环境变量说明、常见报错排查、兼容性与已知限制
- 📝 **[更新记录](docs/changelog.md)** — 各版本改动明细（v1.0.0 起）
- 🧪 **[控制台模型配置实测记录](docs/console-config-tests.md)** — 多 Agent 模式的实测矩阵、空帧期现象、`is_final` 收尾信号与截断对照实验，以及单 Agent 模式的历史数据

---

## 目录一览

| 文件 | 用途 |
|---|---|
| `tencent-adp-2api.mjs` | 主程序（零依赖，Node 18+） |
| `parsers.mjs` | 工具调用文本解析器（9 种格式） |
| `启动.cmd` | Windows 一键启动脚本（自动读取 `config.txt`） |
| `config.example` | 配置文件模板 |
| `docs/` | 详细文档与截图 |

---

## 许可与免责声明

- 本仓库源代码采用 **MIT 许可**（见 [LICENSE](LICENSE)），不包含、不分发腾讯任何代码，亦不构成对腾讯服务的授权。
- 请使用你自己的 AppKey，自行遵守腾讯云 / 教育版平台服务条款，切勿将本工具包装为对外公共 API 服务。
- 上游接口由腾讯控制，可能随时变更或下线（`/v1/qbot/chat/sse` 官方标注 2026-12-31 下线），本项目按现状提供。
