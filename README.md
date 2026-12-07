# TencentADP2API

**把学校 / 教育版的腾讯智能体开发平台（ADP / LKE）应用，反代成 OpenAI 兼容接口。**
零依赖、单进程、Node.js 18+ 直接运行，主要面向 **[DSH](https://github.com/deepseek-ai/deepseek-harness)** 开发与测试。

> ⚠️ 非官方第三方工具，与腾讯公司无隶属关系。使用你自己在平台控制台创建的 AppKey 调用官方公开对话接口。
>
> 📌 **适用范围提醒**：推荐在控制台建**多 Agent 协作模式**的应用（只挂 1 个 Agent、`DeepSeek-V4.1-Flash-1017（原厂）`、深度思考开、推理强度深度）。短 / 中等任务开箱即用；**长任务（写大文件、长代码）能出完整正文，但要在 `config.txt` 里放开代理刹车**：`ADP_MAX_THINK_CHARS=0`、`ADP_THINK_HANG_MS=600000`、`ADP_THINK_DONE_MS=600000`、`ADP_IDLE_MS=300000`（实测整篇 HTML 拿到 15,870 字、闭合，耗时 524 秒；期间会有 160～240 秒的空帧期，**那不是假死**）。平台单轮输出还受控制台「最大输出长度」约束（设 `8000` 时约 1.6 万字被截断，`128000` 无此截断）。叠加 50 轮会话记忆与文本级工具桥接，**本工具适合日常问答、轻量脚本与中小型任务，不适合大型多文件工程项目**。

---

## 核心能力

| 能力 | 说明 |
|---|---|
| 标准 OpenAI 协议 | 流式 `chat.completion.chunk`、思考过程 `reasoning_content`、真实 `usage` |
| **文本级工具调用桥接** | 将模型输出还原为标准 `tool_calls`，支持并行调用与参数 Schema 类型纠正 |
| **并发限流保护** | 内置在途并发控制、平滑发车间隔与 `460011` 全局冷却重试，突发并发不雪崩 |
| 上下文续传 | 支持服务端会话记忆（`session`）与无状态全量历史（`stateless`） |

### 实测效果（鹈鹕骑自行车 SVG 基准）

通过本代理 + DSH 调用 `DeepSeek-V4.1-Flash-1017（原厂）` 直接完成的完整 SVG（含多轮工具调用、XML 校验与文件交付），无降智、无截断：

![Pelican Riding a Bicycle](docs/img/pelican-bicycle.svg)

---

## 快速开始

1. **安装 Node.js 18+**（[nodejs.org](https://nodejs.org) 下载 LTS 版）。
2. **填写配置**：把 `config.example` 复制为 `config.txt`（或直接双击一次 `启动.cmd` 自动生成），填入你的 `ADP_APPKEY`：
   ```ini
   ADP_APPKEY=你的128位AppKey
   ```
   > 不会获取 AppKey？看 [图文教程：创建智能体与获取 AppKey](docs/appkey-guide.md)。
3. **双击 `启动.cmd`**，看到以下输出即启动成功：
   ```
   TencentADP2API on http://127.0.0.1:8848/v1  model=deepseek-flash  ctx=session  key=ok
   ```
4. **客户端（DSH）配置**：
   - **Base URL**：`http://127.0.0.1:8848/v1`
   - **API Key**：随便填（设了 `PROXY_KEY` 才校验）
   - **模型名**：`deepseek-flash`

---

## 详细文档

- 📖 **[如何获取 AppKey 与控制台推荐参数](docs/appkey-guide.md)** — 图文教程：创建多 Agent 协作模式智能体、选模型、温度 `0`、最大输出长度 `128000`、深度思考 + 推理强度深度、发布与复制 AppKey
- 🛠️ **[工具调用桥接与 9 种已支持格式](docs/tool-calling.md)** — 为什么教育版不能用官方原生网关，以及解析器说明
- ⚙️ **[全部配置项、故障排查与更新记录](docs/config-and-faq.md)** — 环境变量说明、常见报错排查、兼容性限制与 Changelog
- 🧪 **[控制台模型配置实测记录](docs/console-config-tests.md)** — 多 Agent 模式的实测矩阵、长任务必须放开的代理参数、空帧期现象，以及单 Agent 模式的历史数据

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
