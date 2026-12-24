#!/usr/bin/env node
/**
 * TencentADP2API — 腾讯 ADP → OpenAI 兼容代理
 * ---------------------------------------------------------------
 * 零依赖、单进程、Node.js 18+，主要面向 DSH（文本级工具调用桥接）。
 *
 *   - system 提示词透传（system_role）
 *   - 工具调用文本解析与 Schema 类型纠正（见 parsers.mjs）
 *   - 并发门禁 + 平滑发车 + 460011 退避重试
 *   - 上下文模式（COPY_MODE）：session（服务端记忆）/ stateless（全量历史）
 *
 * 自动读取同目录 config.txt / config.ini / config.cfg / .env（系统环境变量优先）
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractCalls, filterUsableCalls, stripDegenerateShells, maskPlatformWrapperTags, stripPlatformWrapperTags, isInsideInlineCode, matchBrace,
} from './parsers.mjs';

// 自动读取同目录配置文件（按优先级取第一个存在的；不覆盖已有的系统环境变量）
const envHadAppKey = 'ADP_APPKEY' in process.env;
const envHadModels = 'ADP_MODELS' in process.env;
let legacySingleMode = false;
const cfgModels = new Map();
const GLOBAL_CFG_KEY_RE = /^(?:PORT|HOST|PROXY_KEY|NODE|COPY_MODE|ADP_[A-Z0-9_]+)$/i;
for (const cfgName of ['config.txt', 'config.ini', 'config.cfg', '.env']) {
  const cfgUrl = new URL(cfgName, import.meta.url);
  if (!fs.existsSync(cfgUrl)) continue;
  try {
    const raw = fs.readFileSync(cfgUrl, 'utf8').replace(/^\uFEFF/, '');
    let section = '';
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith(';')) continue;
      const sec = t.match(/^\[([^\]]+)\]$/);
      if (sec) { section = sec[1].trim().toLowerCase(); continue; }
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (!k) continue;
      // [models] 下如果混写或紧跟着 PORT / COPY_MODE / ADP_* 等全局配置键，仍按环境变量处理，不当成模型名
      if ((section === 'models' || section === 'model') && !GLOBAL_CFG_KEY_RE.test(k)) {
        if (v) cfgModels.set(k, v);
      } else if (!(k in process.env)) {
        process.env[k] = v;
      }
    }
  } catch { /* 读取失败时忽略 */ }
  break;
}

const ENV = process.env;
const SSE_URL = ENV.ADP_SSE_URL || 'https://wss.lke.cloud.tencent.com/v1/qbot/chat/sse';
const PORT = Number(ENV.PORT || 8848);
const HOST = ENV.HOST || '127.0.0.1';
const PROXY_KEY = ENV.PROXY_KEY || '';
const MODEL_NAME = ENV.ADP_MODEL || 'deepseek-flash';
const THROTTLE = Number(ENV.ADP_THROTTLE || 5);
const MODE = (ENV.COPY_MODE || 'stateless').toLowerCase();
// 上游请求体里的访客标识，控制台「用户」列显示的就是它
const VISITOR_BIZ_ID = ENV.ADP_VISITOR_BIZ_ID || 'dsh';

// 模型路由表（modelName -> AppKey）：
// 优先读配置文件 [models] 段（单模型写一行、多模型写多行）；兼容环境变量 ADP_MODELS 与旧版单 Key（ADP_APPKEY）
const modelMap = new Map();
if (envHadAppKey && ENV.ADP_APPKEY && !ENV.ADP_MODELS) {
  modelMap.set(MODEL_NAME, ENV.ADP_APPKEY);
  legacySingleMode = true;
} else {
  if (!(envHadModels && ENV.ADP_MODELS)) {
    for (const [k, v] of cfgModels) modelMap.set(k, v);
  }
  if (ENV.ADP_MODELS) {
    for (const part of String(ENV.ADP_MODELS).split(/[,;\n]+/)) {
      const s = part.trim();
      if (!s) continue;
      const sep = s.search(/[=:]/);
      if (sep <= 0) continue;
      const name = s.slice(0, sep).trim();
      let key = s.slice(sep + 1).trim();
      if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) key = key.slice(1, -1);
      if (name && key) modelMap.set(name, key);
    }
  }
  if (!modelMap.size && ENV.ADP_APPKEY) {
    modelMap.set(MODEL_NAME, ENV.ADP_APPKEY);
    legacySingleMode = true;
  }
}

const defaultModel = modelMap.has(MODEL_NAME) ? MODEL_NAME : (modelMap.keys().next().value || MODEL_NAME);
function resolveModel(requested) {
  const req = String(requested || '').trim();
  if (!req) {
    const key = modelMap.get(defaultModel);
    return key ? { model: defaultModel, key } : null;
  }
  if (modelMap.has(req)) return { model: req, key: modelMap.get(req) };
  const lower = req.toLowerCase();
  for (const [name, key] of modelMap) {
    if (name.toLowerCase() === lower) return { model: name, key };
  }
  if (legacySingleMode) {
    const key = modelMap.get(defaultModel);
    return key ? { model: defaultModel, key } : null;
  }
  return null;
}

const MAX_SESSIONS = Number(ENV.ADP_MAX_SESSIONS || 500);
const MAX_CONCURRENT = Number(ENV.ADP_MAX_CONCURRENT ?? 3);
const MIN_INTERVAL_MS = Number(ENV.ADP_MIN_INTERVAL_MS ?? 350);
const MAX_RETRIES = Number(ENV.ADP_MAX_RETRIES ?? 4);
const RETRY_BASE_MS = Number(ENV.ADP_RETRY_BASE_MS ?? 2500);
// 上游返回 400400（会话异常或历史过大）时换新会话灌压缩历史重试的次数（0 = 关闭）
const SESSION_RESET_RETRIES = Number(ENV.ADP_SESSION_RESET_RETRIES ?? 1);
// 工具调用的 JSON 被上游截断、尾巴整段丢弃时，自动换新会话要求重新输出完整调用的次数（0 = 关闭）
const CALL_CONTINUE_RETRIES = Number(ENV.ADP_CALL_CONTINUE_RETRIES ?? 1);
// 工具调用被平台截断后，自动精简重试时要求的单次字数（上限按 4/3 算，默认即 6000～8000）
const CHUNK_CHARS = Number(ENV.ADP_CHUNK_CHARS ?? 6000);
const CHUNK_MAX_CHARS = Math.round(CHUNK_CHARS * 4 / 3);
// 救场重试时带上的「思考草稿」长度
const DRAFT_CHARS = Number(ENV.ADP_DRAFT_CHARS ?? 2500);
// session 模式跑满 N 轮后主动丢掉会话，下一轮自动灌压缩历史续传（0 = 关闭）
const SESSION_MAX_TURNS = Number(ENV.ADP_SESSION_MAX_TURNS ?? 0);
// 模型只吐一句「我先确认/查看/开始搭建…」或「正在确认/写入…」却漏放 <toolcall> 时的自动重试次数（0 = 关闭）
const PROMISE_RETRIES = Number(ENV.ADP_PROMISE_RETRIES ?? 2);
// 上游正常收尾（带 usage 或 is_final）却既没吐正文也没吐工具调用时的自动纠偏重试次数（0 = 关闭）
const EMPTY_RETRIES = Number(ENV.ADP_EMPTY_RETRIES ?? 1);
// 把思考里代码块/行内代码之外的 $ 转义成 \$，避免 DSH 当 KaTeX 公式渲染成斜体（0 = 关闭，保留原始 $）
const ESCAPE_THINK_DOLLAR = String(ENV.ADP_ESCAPE_THINK_DOLLAR ?? '1') !== '0';
const PROMISE_GREET_HEAD = '(?:(?:好的|好(?=[，,！!\\s])|明白(?=[，,。！!\\s])|收到(?=[，,。！!\\s])|没问题(?=[，,。！!\\s])|(?:请)?稍[等候](?:一下)?)[，,。！!\\s]*)*';
const PROMISE_MODAL = '(?:就|这就|将|会|要|正在|在|需要|准备|打算)';
const PROMISE_ADV = '(?:先|现在|马上|立刻|接下来|下面|下一步|继续|一起|依次|分别)';
const PROMISE_ACT = '(?:去|来|开始|着手)';
const PROMISE_BEN = '(?:(?:为|帮|替)(?:您|你|大家))';
const PROMISE_OBJ = '(?:(?:把|将|用|使用|通过|借助|调用)[^\\n。，,！？?!]{1,30})';
const PROMISE_ACTOR_HEAD = `(?:那)?(?:(?:现在|接下来|下面|下一步|首先)(?:我(?:们)?)?|我(?:们)?(?:${PROMISE_MODAL}|${PROMISE_ADV}|${PROMISE_ACT}|${PROMISE_BEN})|正在|即将|立刻|先|让我(?:们)?|这就|需要|准备|打算)`;
const PROMISE_MOD_TAIL = `${PROMISE_MODAL}?${PROMISE_ADV}?${PROMISE_ACT}?${PROMISE_BEN}?${PROMISE_ACT}?${PROMISE_OBJ}?${PROMISE_ACT}?`;
const PROMISE_VERBS = '(?:确认|核对|核实|查看|检查|检测|探测|读取|浏览|列出|搜索|查找|探索|分析|排查|定位|规划|设计|搭建|构建|编写|制作|创建|修改|编辑|写入|写到|保存|生成|新建|实现|运行|执行|测试|验证|梳理|获取|了解|看看|查一下|准备)';
const PROMISE_HEAD_CH = /^[好明收没请稍那我先现正即接下马让首需准打这]/;
const PROMISE_PREFIX_RE = new RegExp(`^${PROMISE_GREET_HEAD}(?:那)?(?:我(?:们)?(?:[就这现先马立接下将会正在需准打去来为帮替]|$)|(?:现在|接下来|下面|下一步|先|让|首先|正在|即将|立刻|这就|需要|准备|打算)|$)`);
const PROMISE_START_RE = new RegExp(`^${PROMISE_GREET_HEAD}${PROMISE_ACTOR_HEAD}${PROMISE_MOD_TAIL}${PROMISE_VERBS}`);
const isActionPromiseOnly = (s) => {
  const t = String(s || '').trim();
  // 「正在运行的是…」属正常陈述，不当成行动预告误拦；正文已带内嵌图片也不算空头预告
  if (/^正在(?:运行|执行|处理|使用|查看)(?:的|在|着)/.test(t)) return false;
  if (/!\[[^\]\r\n]*\]\([^)\r\n]+\)/.test(t)) return false;
  return t.length > 0 && t.length <= 200 && !/[？?]\s*$/.test(t) && PROMISE_START_RE.test(t);
};
const REFUSAL_HEAD_CH = /^[本执工所当抱]/;
const REFUSAL_HEAD_RE = /^(?:本轮(?:未能|无法)|(?:所有|当前)(?:命令|文件|本地|本机|执行)?(?:工具|通道|环境)|执行(?:通道|环境)|工具(?:不存在|不可用|通道)|抱歉[，,！!\s]*(?:本轮|当前|所有|执行|我(?:无法|未能)))/;
const isToolChannelRefusal = (s) => {
  const t = String(s || '').trim();
  if (!t || t.length > 600) return false;
  return /(?:工具不存在|执行通道不可用|执行环境[^。\n]{0,12}(?:挂了|不可用|失效)|所有[^。\n]{0,16}(?:工具|通道)[^。\n]{0,12}(?:不存在|不可用|失效)|tool\s+does\s+not\s+exist)/i.test(t)
    && /(?:无法|未能|不可用|挂了|不存在|不能|没有可用|重试)/i.test(t);
};

const sessions = new Map();
const sessionTurns = new Map();
// 会话分支表：convoSeed -> [{ count, fp, sessionKey, model, continued }]
// DSH 不发 body.user，会话键只剩「首句提问」一条防线，两个同首句的对话会共用上游 session_id 串线。
// 槽位按「历史状态指纹」存，续接时要求已存状态是当前历史的前缀；同一槽位只允许被续接一次，
// 第二次来的判定为另一条分支、换新会话重新灌压缩历史。
const convoBranches = new Map();
const log = (...a) => console.log(new Date().toISOString(), ...a);

// 按 AppKey 独立隔离的并发门禁与 460011 退避冷却：
// 同一端口挂多模型时，各自应用在腾讯平台独立限流，某一个撞冷却不应卡死其他模型。
const gates = new Map();
function getGate(appKey) {
  let g = gates.get(appKey);
  if (!g) {
    g = { appKey, inFlight: 0, lastLaunchAt: 0, cooldownUntil: 0, rateLimitStreak: 0, lastLimitKind: null, waiters: [], pumpTimer: null };
    gates.set(appKey, g);
  }
  return g;
}

function pumpQueue(g) {
  g.pumpTimer = null;
  while (g.waiters.length) {
    if (g.waiters[0].aborted) { g.waiters.shift(); continue; }
    if (MAX_CONCURRENT > 0 && g.inFlight >= MAX_CONCURRENT) return;

    const now = Date.now();
    const delay = Math.max(g.cooldownUntil - now, g.lastLaunchAt + MIN_INTERVAL_MS - now);
    if (delay > 0) {
      g.pumpTimer = setTimeout(() => pumpQueue(g), delay);
      return;
    }

    const w = g.waiters.shift();
    g.inFlight++;
    g.lastLaunchAt = now;
    w.resolve();
  }
}

function schedulePump(g) {
  if (!g.pumpTimer) pumpQueue(g);
}

function acquireSlot(g, signal) {
  if (signal?.aborted) {
    const e = new Error('aborted');
    e.name = 'AbortError';
    return Promise.reject(e);
  }
  return new Promise((resolve, reject) => {
    const entry = {
      aborted: false,
      resolve: () => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      },
    };
    const onAbort = () => {
      entry.aborted = true;
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
      schedulePump(g);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    g.waiters.push(entry);
    schedulePump(g);
  });
}

function releaseSlot(g) {
  if (g.inFlight > 0) g.inFlight--;
  schedulePump(g);
}

function triggerRateLimitCooldown(g, isTpm = false) {
  g.rateLimitStreak++;
  g.lastLimitKind = isTpm ? 'tpm' : 'rate';
  const exp = Math.min(g.rateLimitStreak - 1, 3);
  const jitter = Math.floor(Math.random() * 600);
  // 460701 ErrCorpResourceLimitTPM 是账号级每分钟 token 配额限流，恢复比 460011 并发限流慢，起步和上限都放大
  const base = isTpm ? RETRY_BASE_MS * 6 : RETRY_BASE_MS;
  const cap = isTpm ? 60000 : 20000;
  const backoff = Math.min(cap, base * (2 ** exp)) + jitter;
  g.cooldownUntil = Math.max(g.cooldownUntil, Date.now() + backoff);
  return backoff;
}

const isTpmLimitText = (code, msg) => String(code) === '460701' || /460701|ErrCorpResourceLimitTPM/i.test(`${code || ''} ${msg || ''}`);
const isRateLimitText = (code, msg) => String(code) === '460011' || /460011|并发|频率|rate\s*limit/i.test(String(msg || '')) || isTpmLimitText(code, msg);

function sseSplitter() {
  let buf = '';
  const parseFrame = (frame) => {
    const lines = frame.split('\n');
    const ev = lines.find((l) => l.startsWith('event:'))?.slice(6).trim() || 'message';
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
    return data ? { event: ev, data } : null;
  };
  return (chunk, flush = false) => {
    if (chunk) buf += chunk.replace(/\r\n/g, '\n');
    const out = [];
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const item = parseFrame(buf.slice(0, i));
      buf = buf.slice(i + 2);
      if (item) out.push(item);
    }
    if (flush && buf.trim()) {
      const item = parseFrame(buf);
      buf = '';
      if (item) out.push(item);
    }
    return out;
  };
}

const textOfMsg = (m) => {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (Array.isArray(m.content)) return m.content.map((p) => p?.text || '').join('');
  return '';
};

function flatten(msgs) {
  const parts = [];
  for (const m of msgs || []) {
    const role = String(m?.role || 'user');
    const txt = textOfMsg(m);
    if (role === 'assistant') {
      const tc = Array.isArray(m?.tool_calls) && m.tool_calls.length
        ? m.tool_calls.map((c) => {
            const fn = c?.function || {};
            let args = fn.arguments || '{}';
            try { args = JSON.parse(args); } catch { /* 保持原串 */ }
            return `<toolcall>\n${JSON.stringify({ name: fn.name || '', arguments: args })}\n</toolcall>`;
          }).join('\n')
        : '';
      const combined = [txt, tc].filter(Boolean).join('\n');
      if (combined) parts.push(`[助手]\n${combined}`);
      continue;
    }
    if (!txt) continue;
    // 调用方已过滤 system / developer，这里只会是 tool 与 user
    if (role === 'tool') parts.push(`[工具结果 ${m?.name || m?.tool_call_id || ''}]\n${txt}`);
    else parts.push(`[用户]\n${txt}`);
  }
  return parts.join('\n\n');
}

/** 紧凑版历史拍平：用于重启后新会话续传与救场重试，保留首句任务和最近几轮；只有整段超出预算时才压缩较早的工具输出 */
function flattenCompact(msgs, maxChars = 24000) {
  const list = Array.isArray(msgs) ? msgs : [];
  const keepRecent = 6;
  const entries = [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    const role = String(m?.role || 'user');
    const isRecent = i >= list.length - keepRecent;
    let txt = textOfMsg(m);
    if (role === 'user') {
      txt = txt
        .replace(/<ctx>[\s\S]*?<\/ctx>/gi, '')
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
        .trim();
      if (!txt || /^(time sampled|browser time zone|current working directory|current dsh file policy|you are the root agent|# current)/i.test(txt)) continue;
      entries.push({ role: 'user', isRecent, txt });
      continue;
    }
    if (role === 'assistant') {
      const calls = Array.isArray(m?.tool_calls) && m.tool_calls.length
        ? m.tool_calls.map((c) => {
            const fn = c?.function || {};
            return { name: fn.name || '', rawArgs: fn.arguments || '{}' };
          })
        : [];
      if (txt || calls.length) entries.push({ role: 'assistant', isRecent, txt, calls });
      continue;
    }
    if (!txt) continue;
    if (role === 'tool') entries.push({ role: 'tool', isRecent, txt, label: m?.name || m?.tool_call_id || '' });
    else entries.push({ role: 'user', isRecent, txt });
  }
  const render = (toolCap, argCap) => entries.map((e) => {
    if (e.role === 'assistant') {
      const tc = e.calls.map((c) => {
        let rawArgs = c.rawArgs;
        if (!e.isRecent && rawArgs.length > argCap) rawArgs = rawArgs.slice(0, argCap) + `...（已省略 ${rawArgs.length - argCap} 字）`;
        let args = rawArgs;
        try { args = JSON.parse(rawArgs); } catch { /* 保持原串 */ }
        return `<toolcall>\n${JSON.stringify({ name: c.name, arguments: args })}\n</toolcall>`;
      }).join('\n');
      const combined = [e.txt, tc].filter(Boolean).join('\n');
      return combined ? `[助手]\n${combined}` : '';
    }
    if (e.role === 'tool') {
      let body = e.txt;
      if (!e.isRecent && body.length > toolCap) body = body.slice(0, toolCap) + `\n...（已省略 ${body.length - toolCap} 字）`;
      return `[工具结果 ${e.label}]\n${body}`;
    }
    return `[用户]\n${e.txt}`;
  }).filter(Boolean);
  const fullParts = render(Infinity, Infinity);
  const full = fullParts.join('\n\n');
  if (full.length <= maxChars) return full;
  // 超预算时逐档收紧较早的工具输出 / 调用参数，尽量在 24K 内多留住工具引用内容，最后才退回首尾截断
  for (const [toolCap, argCap] of [[6000, 3000], [3000, 1500], [1500, 800], [800, 400], [400, 200], [150, 100]]) {
    const joined = render(toolCap, argCap).join('\n\n');
    if (joined.length <= maxChars) return joined;
  }
  const head = fullParts[0] || '';
  const tailBudget = Math.max(4000, maxChars - head.length - 60);
  return `${head}\n\n...（更早历史已压缩）...\n\n${full.slice(-tailBudget)}`;
}

/** 估算字/token 比例：代码/HTML 为主 ≈2.3，纯中文实测 ≈1.76，按 CJK 字符占比线性插值 */
function estimateCharsPerToken(s) {
  const str = String(s || '');
  if (!str.length) return 2.3;
  let cjk = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if ((c >= 0x3000 && c <= 0x303f) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff)
      || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++;
  }
  const share = Math.min(1, cjk / str.length);
  return 2.3 - (2.3 - 1.76) * share;
}

/** 与 extractCalls() 里 clean 的收尾处理保持一致（压掉 3+ 换行再 trim），用于比较
 *  「已发正文」和「解析后的干净正文」；否则已发正文末尾的空白被 trim 掉会让前缀对不上 */
const normTail = (s) => String(s || '').replace(/\n{3,}/g, '\n\n').trim();

/** 把文本切成「反引号片段」和「普通片段」，下标保持不变。
 *  模型经常在正文里用行内代码引用协议（`<toolcall>` blocks inside `final_response`），
 *  那只是引用，不是真的吐了调用。 */
function splitCodeSpans(s) {
  const src = String(s || '');
  const parts = [];
  const re = /```[\s\S]*?(?:```|$)|`[^`\n]*`?/g;
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    if (m.index > last) parts.push({ code: false, text: src.slice(last, m.index) });
    parts.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push({ code: false, text: src.slice(last) });
  return parts;
}

/** 扣住的尾巴里是否还留着「真的像残缺工具调用」的标记；返回命中片段与位置，没有则 null。
 *  反引号包住的一律不算；只有标签本身、后面没有调用体的空壳也不算（剥标签就行，不该把周围正文一起丢）。 */
function findLeftoverMark(text, quoteEnd = -1) {
  const src = String(text || '');
  // 仅跳过在 sentText 里已打开的那半截行内代码，并对纯平台 success 外壳先做等长空格屏蔽（不误丢紧跟正文）
  const headLen = quoteEnd > 0 ? quoteEnd : 0;
  const maskedBody = splitCodeSpans(src.slice(headLen))
    .map((p) => (p.code ? ' '.repeat(p.text.length) : maskPlatformWrapperTags(p.text)))
    .join('');
  const masked = ' '.repeat(headLen) + maskedBody;

  const hit = (re) => {
    const m = re.exec(masked);
    return m ? { index: m.index, snippet: src.slice(m.index, m.index + 120) } : null;
  };

  // 命中就整段丢弃尾巴；只留标签本身（没有调用体）的空壳不算命中，交给 scrubTail 剥标签后保留周围正文
  const dsml = hit(/<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML\s*(?:[|｜]\s*){1,2}[^>]*>/i)
    || hit(/<\s*(?:[|｜]\s*){2}/);
  if (dsml) return dsml;
  const invoke = hit(/invoke\s+name\s*=\s*"[^"]*"/i) || hit(/parameter\s+name\s*=\s*"[^"]*"/i);
  if (invoke) return invoke;

  const attrOpen = hit(/<\s*tool[\s_-]?call\b[^>]*\bname\s*=/i);
  if (attrOpen) return attrOpen;

  // <toolcall> 家族：开标签后面有调用体才算，光秃秃的 <toolcall> 只是提及
  const openRe = /<\s*tool[\s_-]?call\b[^>]*>/gi;
  let m;
  while ((m = openRe.exec(masked))) {
    const after = masked.slice(m.index + m[0].length);
    if (/^\s*(?:<\s*\/\s*tool[\s_-]?call\b|$)/i.test(after)) continue;   // 空标签：只是提及
    const look = after.slice(0, 200);
    const hasBody = /^\s*(?:[{<]|"?name"?\s*[:=])/i.test(after)
      || /\{\s*"|<\s*parameter\b|<\s*tool[\s_-]?name\b|<\s*arguments\b|invoke\s+name\s*=/i.test(look);
    if (hasBody) return { index: m.index, snippet: src.slice(m.index, m.index + 120) };
  }
  return null;
}

// 任意形态的 <toolcall> / </toolcall> 标签本身：'<' 与 '/' 后允许空白，属性任意
const TOOLCALL_TAG_RE = /<\s*\/?\s*tool[\s_-]?call\b[^>]*>/gi;

/** 只把残余标签本身删掉（含 </task_done> / </final_response> / <parameter name="success">true 与任意形态的 <toolcall> 标签），
 *  不吃标签后面的正文。裸标签是协议标记，漏到聊天窗里就是噪声。 */
function stripTagsOnly(s) {
  return stripPlatformWrapperTags(s)
    .replace(/<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML\s*(?:[|｜]\s*){1,2}[^>]*>/gi, '')
    .replace(TOOLCALL_TAG_RE, '')
    .replace(/<\/?\s*(?:tool[\s_-]?name|parameter|invoke|arguments|function_calls)\b[^>]*>/gi, '');
}

/** 已发出去的正文末尾若留着一个未配对的单反引号，说明扣住的尾巴开头是行内代码引用。
 *  返回尾巴里属于那段行内代码的结束下标（含闭合反引号本身），配不上则 -1。 */
function quotedTailEnd(prefix, text) {
  const p = String(prefix || '');
  const t = String(text || '');
  const parts = splitCodeSpans(p);
  const last = parts[parts.length - 1];
  if (!last || !last.code || !last.text.startsWith('`') || last.text.startsWith('```') || (last.text.length > 1 && last.text.endsWith('`'))) {
    return -1;
  }
  const close = t.indexOf('`');
  if (close < 0 || t.slice(0, close).includes('\n')) return -1;
  return close + 1;
}

/** 尾巴里属于行内代码的部分原样保留，其余只删标签本身 */
function scrubTail(text, quoteEnd = -1, sentText = '') {
  const src = String(text || '');
  const head = quoteEnd > 0 ? src.slice(0, quoteEnd) : '';
  const body = splitCodeSpans(src.slice(head.length))
    .map((p) => (p.code ? p.text : stripTagsOnly(p.text)))
    .join('');
  const out = head + body;
  if (out === src) return out;
  return sentText ? out.replace(/[ \t]+\n/g, '\n').trimEnd() : out.trim();
}

// 仅托管本地常见光栅图片作内嵌图（刻意排除 .svg，避免内嵌脚本风险）；
// 普通文件直接由客户端 `present` 交付卡片或原生路径打开，不走 HTTP；
// 一律只通过反代签发的 128-bit 随机 token 暴露已校验存在的图片文件，绝不开放任意路径读取接口。
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};
const MAX_LOCAL_IMAGE_BYTES = 25 * 1024 * 1024;
const MAX_LOCAL_IMAGES = 500;
const localImages = new Map();     // token -> { filePath, normKey, ext, mime }
const localImageByKey = new Map(); // normKey -> token
const MD_TARGET_GROUP = '([^\\]\\r\\n]{0,200})\\]\\((<(?:[^>\\r\\n]+)>|(?:[^()\\r\\n]|(?:\\([^()\\r\\n]*\\))){1,500})\\)';
const MD_IMG_RE = new RegExp('!\\[' + MD_TARGET_GROUP, 'g');
const MD_IMG_START_RE = new RegExp('^!\\[' + MD_TARGET_GROUP);
const MD_LINK_RE = new RegExp('(?<!!)\\[' + MD_TARGET_GROUP, 'g');
const MD_LINK_START_RE = new RegExp('^\\[' + MD_TARGET_GROUP);

const normFsKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);

function registerLocalImage({ abs, ext, mime }) {
  const normKey = normFsKey(abs);
  const existingTok = localImageByKey.get(normKey);
  if (existingTok && localImages.has(existingTok)) {
    const entry = localImages.get(existingTok);
    localImages.delete(existingTok);
    entry.filePath = abs;
    localImages.set(existingTok, entry);
    return `${existingTok}${entry.ext}`;
  }
  if (localImages.size >= MAX_LOCAL_IMAGES) {
    const oldest = localImages.keys().next().value;
    const oldEntry = localImages.get(oldest);
    localImages.delete(oldest);
    if (oldEntry) localImageByKey.delete(oldEntry.normKey);
  }
  const token = crypto.randomBytes(16).toString('hex');
  localImages.set(token, { filePath: abs, normKey, ext, mime });
  localImageByKey.set(normKey, token);
  return `${token}${ext}`;
}

function isSensitiveImagePath(absPath) {
  const parts = path.resolve(absPath).split(/[\\/]+/).filter(Boolean);
  return parts.some((p) => {
    const low = p.toLowerCase();
    return low === '.git' || low === '.svn' || low === '.ssh' || low === '.gnupg';
  });
}

function extractWorkspaceDirs(msgs) {
  const cwdDirs = [];
  const cwdSeen = new Set();
  const allDirs = [];
  const seen = new Set();
  const tryDir = (d, list, set) => {
    if (!d) return false;
    const cleanD = /^[a-zA-Z]:\\\\/.test(d) ? d.replace(/\\{2,}/g, '\\') : d;
    const key = normFsKey(cleanD);
    if (set.has(key) || set.size >= 16) return false;
    try {
      const st = fs.statSync(cleanD);
      if (st.isDirectory()) {
        set.add(key);
        list.push(cleanD);
        return true;
      }
    } catch { /* 忽略不存在的路径 */ }
    return false;
  };
  const addCwdDir = (raw) => {
    if (!raw) return;
    let clean = String(raw).trim().replace(/[.,;:!?)'"`>\]]+$/, '');
    if (/^[a-zA-Z]:\\\\/.test(clean)) clean = clean.replace(/\\{2,}/g, '\\');
    if (!clean) return;
    try {
      const abs = path.resolve(clean);
      tryDir(abs, cwdDirs, cwdSeen);
    } catch { /* 忽略非法路径 */ }
  };
  const addPath = (raw) => {
    if (!raw || seen.size >= 16) return;
    let clean = String(raw).trim().replace(/[.,;:!?)'"`>\]]+$/, '');
    if (/^[a-zA-Z]:\\\\/.test(clean)) clean = clean.replace(/\\{2,}/g, '\\');
    if (!clean) return;
    try {
      const abs = path.resolve(clean);
      const st = fs.statSync(abs);
      if (st.isDirectory()) { tryDir(abs, allDirs, seen); return; }
      if (st.isFile()) { tryDir(path.dirname(abs), allDirs, seen); return; }
    } catch {
      tryDir(path.dirname(clean), allDirs, seen);
    }
  };

  const list = Array.isArray(msgs) ? msgs : [];
  const blobs = [];
  const cwdRe = /(?:cwd|working directory|workspace|工作区|当前目录)\s*[:：=]\s*["'`]?([a-zA-Z]:[\\/][^\r\n"'`<>|*?]+|\/[^\r\n"'`<>|*?]+)/gi;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    const chunks = [];
    const txt = textOfMsg(m);
    if (txt) chunks.push(txt);
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        if (tc?.function?.arguments) chunks.push(String(tc.function.arguments));
      }
    }
    const blob = chunks.join('\n').slice(0, 60000);
    if (!blob) continue;
    blobs.push(blob);
    cwdRe.lastIndex = 0;
    let cm;
    while ((cm = cwdRe.exec(blob)) && cwdSeen.size < 16) addCwdDir(cm[1]);
  }
  // 真实工作区 cwd 必须排在前面，避免子目录写入后反客为主导致相对路径错位
  for (const d of cwdDirs) { allDirs.push(d); seen.add(normFsKey(d)); }
  const winRe = /[a-zA-Z]:[\\/][^\s"'`<>()[\]{}|*?,;]+/g;
  for (const blob of blobs) {
    if (seen.size >= 16) break;
    winRe.lastIndex = 0;
    let cm;
    while ((cm = winRe.exec(blob)) && seen.size < 16) addPath(cm[0]);
  }
  return { cwdDirs, allDirs };
}

/** 拆解 Markdown 目标里的本地路径（支持 <...>、"title"、file:///、#L行号与 %XX 解码），外链返回 null */
function parseLocalTarget(rawSrc) {
  let s = String(rawSrc || '').trim();
  if (!s) return null;
  let titlePart = '';
  if (s.startsWith('<') && s.endsWith('>')) {
    s = s.slice(1, -1).trim();
  } else {
    const titled = s.match(/^(.+?)\s+("[^"]*"|'[^']*')\s*$/);
    if (titled) {
      s = titled[1].trim();
      titlePart = titled[2];
    }
    if (s.startsWith('<') && s.endsWith('>')) s = s.slice(1, -1).trim();
  }
  if (!s) return null;
  if (/^(?:https?:|data:|blob:|mailto:|tel:|javascript:|#)/i.test(s)) return null;
  const hashIdx = s.search(/[?#]/);
  const suffix = hashIdx >= 0 ? s.slice(hashIdx) : '';
  let base = (hashIdx >= 0 ? s.slice(0, hashIdx) : s).trim();
  if (!base) return null;

  const hasFileScheme = /^file:\/\//i.test(base);
  let candidate = '';
  if (hasFileScheme) {
    const fixed = base.replace(/^file:\/\/([a-zA-Z]:)/, 'file:///$1');
    try {
      candidate = fileURLToPath(fixed);
    } catch {
      let rest = fixed.replace(/^file:\/\/\//i, '');
      try { rest = decodeURIComponent(rest); } catch { /* 保留原样 */ }
      if (/^\/?[a-zA-Z]:[\\/]/.test(rest)) rest = rest.replace(/^\//, '');
      else if (!rest.startsWith('/')) rest = '/' + rest;
      candidate = rest;
    }
  } else {
    if (/%[0-9a-fA-F]{2}/.test(base)) {
      try { base = decodeURIComponent(base); } catch { /* 保留原样 */ }
    }
    candidate = base;
  }
  if (/^[a-zA-Z]:\\\\/.test(candidate)) candidate = candidate.replace(/\\{2,}/g, '\\');
  if (!candidate) return null;
  return { candidate, suffix, hasFileScheme, titlePart };
}

function resolveLocalImagePath(rawSrc, baseDirs = []) {
  const parsed = parseLocalTarget(rawSrc);
  if (!parsed) return null;
  const { candidate } = parsed;

  const checkExistingImage = (p) => {
    if (!p) return null;
    const ext = path.extname(p).toLowerCase();
    if (!IMAGE_MIME[ext]) return null;
    try {
      const abs = path.resolve(p);
      if (isSensitiveImagePath(abs)) return null;
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_IMAGE_BYTES) return null;
      return { abs, ext, mime: IMAGE_MIME[ext] };
    } catch {
      return null;
    }
  };

  if (path.isAbsolute(candidate) || /^[a-zA-Z]:[\\/]/.test(candidate)) {
    return checkExistingImage(candidate);
  }
  for (const dir of baseDirs) {
    const hit = checkExistingImage(path.resolve(dir, candidate));
    if (hit) return hit;
  }
  return null;
}

function buildCodeMask(src, sentPrefix = '') {
  // 若流式前半截 sentPrefix 留在未闭合围栏或单反引号里，先跳过本段的受保护前缀，
  // 确保与最终整串 splitCodeSpans() 的代码区间完全对齐。
  let skipLen = 0;
  if (sentPrefix) {
    const parts = splitCodeSpans(sentPrefix);
    const last = parts[parts.length - 1];
    if (last && last.code) {
      if (last.text.startsWith('```') && (last.text.length < 6 || !last.text.endsWith('```'))) {
        const closeFence = src.indexOf('```');
        skipLen = closeFence < 0 ? src.length : closeFence + 3;
      } else if (last.text.startsWith('`') && !last.text.startsWith('```') && (last.text.length === 1 || !last.text.endsWith('`'))) {
        const nl = src.indexOf('\n');
        const tick = src.indexOf('`');
        if (tick >= 0 && (nl < 0 || tick < nl)) skipLen = tick + 1;
        else if (nl >= 0) skipLen = nl;
        else skipLen = src.length;
      }
    }
  }
  const codeRanges = skipLen > 0 ? [[0, skipLen]] : [];
  let pos = skipLen;
  for (const p of splitCodeSpans(src.slice(skipLen))) {
    const end = pos + p.text.length;
    if (p.code) codeRanges.push([pos, end]);
    pos = end;
  }
  return (idx) => codeRanges.some(([s, e]) => idx >= s && idx < e);
}

/** 把非代码块里的本地 ![alt](路径) 转成同源随机 token HTTP URL，让客户端可直接内嵌预览 */
function rewriteLocalImages(text, origin, baseDirs = [], cache = null, sentPrefix = '') {
  const src = String(text || '');
  if (!src || !src.includes('![')) return src;
  const isInCode = buildCodeMask(src, sentPrefix);

  MD_IMG_RE.lastIndex = 0;
  return src.replace(MD_IMG_RE, (full, alt, rawSrc, offset) => {
    if (isInCode(offset) || isInCode(offset + full.length - 1)) return full;
    const destStart = offset + 2 + alt.length + 2;
    if (isInCode(destStart)) return full;

    const key = rawSrc.trim();
    if (cache && cache.has(key)) {
      const cachedUrl = cache.get(key);
      return cachedUrl ? `![${alt}](${cachedUrl})` : full;
    }
    const resolved = resolveLocalImagePath(key, baseDirs);
    if (!resolved) {
      if (cache && !/^(?:https?:|data:|blob:|mailto:|tel:|javascript:|#)/i.test(key)) cache.set(key, null);
      return full;
    }
    const slug = registerLocalImage(resolved);
    const imgUrl = `${origin}/_img/${slug}`;
    if (cache) cache.set(key, imgUrl);
    log(`🖼 本地图片转 HTTP 预览: ${resolved.abs} -> ${imgUrl}`);
    return `![${alt}](${imgUrl})`;
  });
}

/** DSH 的思考面板把 `$...$` 当 KaTeX 公式渲染，模型思考里写的 PowerShell `$env:MU=...` / `$u=...` 会被成对配成数学斜体「花体字」。
 *  思考文本只给人看，把代码块/行内代码之外的 `$` 转义成 `\$` 即可原样显示；状态跨流式分片保留（反引号游程可能被切开）。 */
function createThinkMathEscaper() {
  let run = 0;        // 当前连续反引号个数（等下一个非反引号字符来了再结算）
  let fence = false;  // 在三反引号围栏里
  let inline = 0;     // 在多长的行内代码里（反引号个数），0 表示不在
  let prev = '';
  const settle = () => {
    if (!run) return;
    if (run >= 3 && !inline) fence = !fence;
    else if (!fence) {
      if (!inline) inline = run;
      else if (inline === run) inline = 0;
    }
    run = 0;
  };
  return (delta) => {
    let out = '';
    for (const ch of String(delta || '')) {
      if (ch === '`') { run++; out += ch; prev = ch; continue; }
      settle();
      if (ch === '\n' && inline) inline = 0;
      if (ch === '$' && !fence && !inline && prev !== '\\') out += '\\$';
      else out += ch;
      prev = ch;
    }
    return out;
  };
}

/** DSH 等客户端把带 file:/// 的普通链接识别成外链（🌐 图标且点不开）；
 *  非代码块里的普通 [名称](file:///...) 与工作区内绝对路径统一规范为相对工作区或裸绝对路径，恢复原生可点击文件芯片 */
function rewriteFileLinks(text, cwdDirs = [], sentPrefix = '') {
  const src = String(text || '');
  if (!src || !src.includes('](')) return src;
  const isInCode = buildCodeMask(src, sentPrefix);

  MD_LINK_RE.lastIndex = 0;
  return src.replace(MD_LINK_RE, (full, label, rawTarget, offset) => {
    if (offset === 0 && sentPrefix && sentPrefix.endsWith('!')) return full;
    if (isInCode(offset) || isInCode(offset + full.length - 1)) return full;
    const destStart = offset + 1 + label.length + 2;
    if (isInCode(destStart)) return full;

    const parsed = parseLocalTarget(rawTarget);
    if (!parsed) return full;
    const { candidate, suffix, hasFileScheme, titlePart } = parsed;
    const isAbs = path.isAbsolute(candidate) || /^[a-zA-Z]:[\\/]/.test(candidate);
    if (!hasFileScheme && !isAbs) return full;

    let abs = candidate;
    try { abs = path.resolve(candidate); } catch { /* 保留 candidate */ }
    let nextPath = '';
    for (const dir of cwdDirs) {
      const rel = path.relative(dir, abs);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        nextPath = rel.replace(/\\/g, '/');
        break;
      }
    }
    if (!nextPath) {
      if (!hasFileScheme) return full;
      nextPath = candidate.replace(/\\/g, '/');
    }
    const nextDest = `${nextPath}${suffix}`;
    const wrapped = /[\s()]/.test(nextDest) ? `<${nextDest}>` : nextDest;
    return `[${label}](${wrapped}${titlePart ? ` ${titlePart}` : ''})`;
  });
}

/** 把 JSON Schema 压缩成简短类型提示（递归最多 3 层），让模型首次调用复杂嵌套工具就能写对 */
function fmtParamType(s, depth = 0) {
  if (!s || typeof s !== 'object') return '';
  if (!s.type && !s.properties && !s.enum && Array.isArray(s.anyOf || s.oneOf)) {
    const branch = (s.anyOf || s.oneOf).find((b) => b && b.type !== 'null');
    if (branch) return fmtParamType(branch, depth);
  }
  if (Array.isArray(s.enum) && s.enum.length) return `:${s.enum.slice(0, 6).join('|')}`;
  const fmtObj = (obj) => {
    if (depth >= 3) return '';
    const props = obj?.properties || {};
    const req = obj?.required || [];
    const keys = Object.keys(props);
    if (!keys.length) return '';
    return `{${keys.map((k) => `${k}${req.includes(k) ? '' : '?'}${fmtParamType(props[k], depth + 1)}`).join(',')}}`;
  };
  if (s.type === 'array') {
    const it = s.items || {};
    if (it.type === 'object' || it.properties) return `:object[]${fmtObj(it)}`;
    if (it.type === 'array') return `:${it.items?.type || 'any'}[][]`;
    return `:${it.type || 'any'}[]`;
  }
  if (s.type === 'object' || s.properties) return `:object${fmtObj(s)}`;
  if (s.type && s.type !== 'string') return `:${s.type}`;
  return '';
}

/**
 * 工具清单（只在有 tools 时追加，不覆盖客户端自己的 system）
 *
 * 实测：多 Agent 应用每轮强制模型调用平台内置的 task_done，回复正文就是它的 final_response 参数；
 * 平台函数表里只有 ask_user / task_done，还写着「不要使用不存在的工具」。
 * 所以工具说明必须顺着这个规矩走 —— 让模型把 <toolcall> 块原样写进 final_response，
 * 否则模型会把 write/edit 当成不存在的工具，直接幻觉「已写入」然后收尾。
 */
function buildToolBlock(tools) {
  if (!tools?.length) return '';
  const fns = tools.map((t) => t.function || t).filter((f) => f?.name);
  const hasPresent = fns.some((f) => f.name === 'present');
  const hasAskUser = fns.some((f) => f.name === 'ask_user_question');
  const defs = fns.map((fn) => {
    const propsObj = fn.parameters?.properties || {};
    const props = Object.keys(propsObj);
    const req = fn.parameters?.required || [];
    const ps = props.map((k) => `${k}${req.includes(k) ? '' : '?'}${fmtParamType(propsObj[k])}`).join('、');
    const descLimit = (fn.name === 'present' || fn.name === 'ask_user_question') ? 280 : 90;
    return `- ${fn.name}：${String(fn.description || '').slice(0, descLimit)}${ps ? `（参数：${ps}）` : ''}`;
  }).join('\n');
  const presentHint = hasPresent
    ? '\n- 若产出了给用户查看/打开的成品文件（如 *.html、*.md、*.csv、文档/报告等，每次最多 4 个），强烈建议在最终回答前先在 `final_response` 开头写 `<toolcall>{"name":"present","arguments":{"files":[{"path":"文件路径","description":"简短说明"}]}}</toolcall>` 调用本机 `present` 工具交付成可一键打开的文件卡片（调用 `present` 后客户端会回传结果让你继续写最终总结，不会提前结束任务；无需因怕多一步而跳过 `present`）；'
    : '';
  const askUserHint = hasAskUser
    ? '\n- 向用户提问是允许的正常操作，不是被禁止的行为。需要用户做选择、补齐关键信息或确认不可逆操作时，在 final_response 开头写 `<toolcall>{"name":"ask_user_question","arguments":{"questions":[{"id":"q1","question":"具体问题","header":"短标题","options":[{"label":"选项A","description":"简短说明"},{"label":"选项B"}],"multi_select":false}]}}</toolcall>`：客户端会真的弹出问题框，用户选完把结果发回给你，你接着做。'
      + '\n- 只在缺了就没法往下做时才问；信息够就直接动手，不要为了提问而提问。'
    : '';
  return '\n\n【本机工具调用协议】\n'
    + '本平台每轮都会强制你调用 task_done 工具，你写给用户的回复正文，就是 task_done 的 final_response 参数内容。\n'
    + '注意：客户端根本看不见 task_done 调用本身，只接收 final_response 的文本 —— 所以调用 task_done 只是本轮的输出通道，绝对不会提前终止你的外部多轮任务循环；只要 final_response 里写了 <toolcall>，客户端就会在本地执行工具并把结果发回给你开启下一轮。\n'
    + '你没有任何本机权限，也没有下面这些平台函数 —— 它们只能通过 final_response 里的纯文本 <toolcall> 块来调用，由客户端解析后真正执行。\n'
    + '⚠️ 严禁通过平台原生函数调用去直接调用下方工具名（如 read / edit / write / pwsh / grep / glob / subagent / present / ask_user_question 等）—— 绝不能用原生调用替代 `<toolcall>` 文本块！\n'
    + '若执行中遇到平台返回「工具不存在」，说明你刚才错用成了原生函数调用，绝不代表工具真的不可用；严禁再尝试其他原生工具名，也严禁向用户声称「工具不存在 / 执行通道不可用」，请立即改调 task_done 并把 <toolcall> 块写进 final_response 开头！\n'
    + '\n需要调用本机工具时，final_response 必须直接以 <toolcall> 块开头（不要加代码块或别的包装，也不要在前面写「我先…」「正在确认/查看/写入…」等开场白或进度说明）：\n'
    + '<toolcall>\n{"name": "工具名", "arguments": {"参数名": "参数值"}}\n</toolcall>\n'
    + '\n严禁只输出「我先确认/查看/开始搭建…」「正在确认/检查/写入…」之类的准备预告而不附带 <toolcall> —— 只要 final_response 里没有 <toolcall>，客户端就会认为你已答完并立刻停机等待用户，不会自动进入下一轮。'
    + '\n一次要调用多个工具就写多个 <toolcall> 块。不需要工具时，final_response 直接写正常回答，不要出现 <toolcall>。'
    + '\n严禁在 final_response 里声称你已经写好了文件 / 跑完了命令 —— 你做不到，只有客户端执行 <toolcall> 之后才算数。\n'
    + `\n可用工具（本机执行，调用后客户端会真的跑，结果会回传给你）：\n${defs}\n`
    + '\n注意：当前接口仅支持纯文本，不支持直接查看图片，请勿调用读取图片类工具。'
    + '\n另外，在最终回答里交付、确认或展示内容时（仅限已知真实路径，不要瞎编不确定路径，也不要自己另起临时文件服务器）：'
    + presentHint
    + askUserHint
    + '\n- 若要在聊天里直接内嵌显示本地图片/截图（.png/.jpg/.webp/.gif 等），请直接写标准 Markdown 图片语法并带上已知路径（如 `![说明](shot.png)` 或 `![说明](E:/目录/shot.png)`，Windows 用正斜杠，无需 `file:///`），代理会自动转成本地 HTTP 图片预览地址；'
    + '\n- 若在正文或表格里提及普通文件，必须写成不含 `file:///` 的 Markdown 链接才能让客户端点击打开（工作区内写相对路径，如 `[index.html](index.html)`、`[src/app.mjs](src/app.mjs)`；工作区外写正斜杠绝对路径，如 `[note.md](E:/目录/note.md)`；严禁加 `file:///` 前缀或 `./`，也不要只用反引号裸包文件名）。';
}

/** 回显帧内容判定：容忍平台归一化（CRLF、行尾空白、整体首尾空白）。
 *  逐字节比会漏判 —— 平台多一个尾空格，整段回显就被当成模型回复流给客户端。 */
const normEcho = (s) => String(s || '').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
const isEchoOf = (c, content) => c === content || normEcho(c) === normEcho(content);

/** 平台偶尔把 task_done 的原始调用 JSON（{"success":true,"final_response":"…"}）当正文推回来，
 *  解出 final_response 的值再给客户端，别把裸 JSON 壳丢出去。
 *  JSON 后面只允许空白或短尾巴（≤200 字），反引号/围栏代码里的例子原样保留。 */
function unwrapTaskDoneJson(s) {
  const t = String(s || '');
  const codeRanges = [];
  {
    let off = 0;
    for (const p of splitCodeSpans(t)) {
      if (p.code) codeRanges.push([off, off + p.text.length]);
      off += p.text.length;
    }
  }
  const inCode = (idx) => codeRanges.some(([a, b]) => idx >= a && idx < b);
  for (let i = t.indexOf('{'), n = 0; i >= 0 && n < 20; i = t.indexOf('{', i + 1), n++) {
    if (inCode(i)) continue;
    const end = matchBrace(t, i);
    if (end < 0) continue;
    const before = t.slice(0, i);
    const after = t.slice(end);
    if (after.trim().length > 200) continue;
    let obj;
    try { obj = JSON.parse(t.slice(i, end)); } catch { continue; }
    if (obj && typeof obj.final_response === 'string' && obj.success !== undefined) {
      return before + obj.final_response + after;
    }
  }
  return t;
}

async function chat({ content, systemRole, signal, onText, onThink, sessionKey, freshSession = false, live, appKey, gate }) {
  let sessionId = crypto.randomBytes(16).toString('hex');
  if (MODE === 'session' && sessionKey) {
    sessionId = (!freshSession && sessions.get(sessionKey)) || sessionId;
    // 有上限的 LRU：Map 保留插入顺序，超了删最早那条，
    // 否则长时间运行 sessions 只增不减。
    sessions.delete(sessionKey);
    sessions.set(sessionKey, sessionId);
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
      sessionTurns.delete(oldest);
    }
  }

  const body = {
    request_id: crypto.randomUUID(),
    content,
    session_id: sessionId,
    bot_app_key: appKey,
    visitor_biz_id: VISITOR_BIZ_ID,
    incremental: true,
    streaming_throttle: THROTTLE,
  };
  if (systemRole) body.system_role = systemRole;

  const r = await fetch(SSE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  });
  if (!r.ok) {
    const rawErr = (await r.text().catch(() => '')).slice(0, 200);
    const err = new Error(`上游 HTTP ${r.status}: ${rawErr}`);
    if (isTpmLimitText(r.status, rawErr)) err.tpmLimit = true;
    if (r.status === 429 || isRateLimitText(r.status, rawErr)) {
      err.isRateLimit = true;
      err.code = r.status;
    }
    throw err;
  }

  const split = sseSplitter();
  const dec = new TextDecoder();
  let text = '';
  let think = '';
  let usage = null;
  let echoed = false;
  let sawFinal = false;

  // 上游推任何一帧都算活动（含内容为空的 thought 帧）：实测思考结束后会有 160～240 秒的空帧期，
  // 期间上游一直在推帧但没有有效内容，按「有效内容」判死会把长任务掐掉。
  // 真断流（一帧都不来）仍按 IDLE_MS 收尾；整轮总时长另设上限，防止上游只发心跳永远不断。
  const IDLE_MS = Number(ENV.ADP_IDLE_MS || 90000);
  const MAX_TURN_MS = Number(ENV.ADP_MAX_TURN_MS || 1800000);
  const startedAt = Date.now();
  let lastActivityAt = Date.now();
  if (live) live.lastActivityAt = lastActivityAt;
  const reader = r.body.getReader();
  const nextLimit = () => {
    const now = Date.now();
    const idleLeft = IDLE_MS - (now - lastActivityAt);
    const turnLeft = MAX_TURN_MS - (now - startedAt);
    return idleLeft <= turnLeft
      ? { left: idleLeft, code: 'IDLE', limit: IDLE_MS }
      : { left: turnLeft, code: 'TURN_MAX', limit: MAX_TURN_MS };
  };
  const makeTimeoutErr = ({ code, limit }) => {
    const err = new Error('upstream timeout');
    err.code = code;
    err.limit = limit;
    return err;
  };
  const readChunk = () => {
    const { left } = nextLimit();
    if (left <= 0) return Promise.reject(makeTimeoutErr(nextLimit()));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(makeTimeoutErr(nextLimit())), left);
      reader.read().then(
        (v) => { clearTimeout(timer); resolve(v); },
        (e) => { clearTimeout(timer); reject(e); }
      );
    });
  };

  const handleFrames = (frames) => {
    for (const { event, data } of frames) {
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      lastActivityAt = Date.now();

      if (event === 'error') {
        const errSrc = j?.payload?.error || j?.error || j?.payload || j || {};
        const errCode = errSrc.code ?? j?.error?.code ?? j?.payload?.code ?? '';
        let errMsg = errSrc.message || j?.error?.message || j?.payload?.message || JSON.stringify(j).slice(0, 200);
        if (String(errCode) === '460502') {
          errMsg = `触发腾讯 ADP 平台内容安全审核（${String(errMsg).trim()}），请调整提示词或素材中可能敏感的描述后重试`;
        }
        const err = new Error(errCode ? `${errCode} ${errMsg}` : errMsg);
        if (errCode !== '') err.upstreamCode = String(errCode);
        if (isTpmLimitText(errCode, errMsg)) err.tpmLimit = true;
        if (isRateLimitText(errCode, errMsg)) {
          err.isRateLimit = true;
          err.code = errCode || '460011';
        }
        throw err;
      }

      if (event === 'reply') {
        const c = j?.payload?.content;
        const isFinal = j?.payload?.is_final === true;
        // 第一条 reply 帧是用户消息回显，自带 is_final=true，一律不能当收尾信号。
        // 原先靠「内容逐字节等于 content」识别回显，平台一旦归一化过就会漏判，
        // sawFinal 在开头被置真，finish_reason=length 从此再也报不出来。
        const isEcho = !echoed;
        if (isEcho) echoed = true;
        if (typeof c === 'string' && c) {
          // 回显判定要容忍平台归一化：原先逐字节比，平台只要多一个尾空格或把 \r\n 归一成 \n，
          // 整段回显就会被当成模型回复流给客户端（实测 24,129 字的历史被灌进聊天窗口）。
          if (isEcho && isEchoOf(c, content)) continue;
          if (gate) { gate.rateLimitStreak = 0; gate.lastLimitKind = null; }
          text += c;
          onText?.(c, text);
        } else if (isEcho) {
          continue;
        }
        if (isFinal && !isEcho) sawFinal = true;
        continue;
      }

      if (event === 'thought' || event === 'thinking' || event === 'reasoning') {
        const procs = j?.payload?.procedures;
        const c = Array.isArray(procs) && procs.length
          ? procs.map((p) => p?.debugging?.content || '').join('')
          : (j?.payload?.content ?? j?.payload?.text ?? '');
        if (typeof c !== 'string' || !c) continue;
        if (gate) { gate.rateLimitStreak = 0; gate.lastLimitKind = null; }
        think += c;
        onThink?.(c);
        continue;
      }

      if (event === 'token_stat' && j?.payload?.status_summary === 'success') {
        // 实测：一整轮里平台会推好几次 token_stat，procedures 里可能有好几跳（先决定调知识库/工具、再出正文）。
        // 只读 procedures[0] 拿到的是第一跳的 input/output_count，而 total 又取 payload.token_count（各跳之和），
        // 两边对不上。实测帧：procedures[0]=2011/260、procedures[2]=2334/1452、token_count=6057。
        const p = j.payload;
        const procs = Array.isArray(p.procedures) ? p.procedures : [];
        if (procs.length) {
          let promptTokens = 0;
          let completionTokens = 0;
          for (const proc of procs) {
            promptTokens += proc?.input_count || 0;
            completionTokens += proc?.output_count || 0;
          }
          usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: p.token_count || promptTokens + completionTokens,
          };
        }
      }
    }
    if (live) { live.think = think.length; live.text = text.length; live.lastActivityAt = lastActivityAt; }
  };

  let timedOut = false;
  const onAbort = () => { reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      if (signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      const { value, done } = await readChunk();
      if (done) break;
      handleFrames(split(dec.decode(value, { stream: true })));
    }
    // 冲掉解码器与 SSE 缓冲区里最后一帧（防尾部缺少 \n\n 时丢 usage/正文）
    handleFrames(split(dec.decode(), true));
  } catch (e) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (e && (e.code === 'IDLE' || e.code === 'TURN_MAX')) {
      timedOut = true;
      log(e.code === 'TURN_MAX'
        ? `⚠ 上游单轮总时长超过 ${MAX_TURN_MS}ms，按超时收尾（正文 ${text.length} 字 / 思考 ${think.length} 字）`
        : `⚠ 上游 ${IDLE_MS}ms 一帧都没推，按超时收尾（正文 ${text.length} 字 / 思考 ${think.length} 字）`);
      try { await reader.cancel(); } catch { /* ignore */ }
    } else {
      throw e;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  return { text, think, usage, timedOut, sawFinal };
}

/** 带按 AppKey 独立门禁与首字前 460011 自动退避重试的 chat 包装 */
async function chatWithGate(opts) {
  // 默认关闭：实测救场重试在真实长任务上从没成功过，只会白烧一整轮（长任务一轮 5～9 分钟）
  const THINK_RETRIES = Number(ENV.ADP_THINK_RETRIES ?? 0);
  const gate = getGate(opts.appKey);
  // 正文与思考分开记：思考只是给人看的，重试时重复一段不影响正确性；
  // 正文一旦流给客户端就不能重试，否则会重复回答。
  let emittedText = false;
  let emittedThink = false;
  let thinkRetries = 0;
  let sessionResetRetries = 0;
  let curContent = opts.content;
  // 调用方（空 DSML / 截断重试）要新会话时直接带上：上游会话里已经留着失败的那一轮，
  // 再灌一遍全量历史只会让上下文翻倍
  let freshSession = !!opts.freshSession;
  const wrapped = {
    ...opts,
    gate,
    onText: (d, full) => { emittedText = true; opts.onText?.(d, full); },
    onThink: (d) => { emittedThink = true; opts.onThink?.(d); },
  };

  for (let attempt = 0; ; attempt++) {
    await acquireSlot(gate, opts.signal);
    try {
      const res = await chat({ ...wrapped, content: curContent, freshSession });
      // 上游偶发 0 字秒断（既无正文、无思考也无 usage），在未向客户端输出任何内容前自动重试一次
      if (!res.text && !res.think && !res.usage && !emittedText && !emittedThink && attempt < 1) {
        log(`⚠ [${opts.modelLabel || 'upstream'}] 上游返回空流（0 字无 usage），自动重试一次`);
        continue;
      }
      // 思考完没出正文（超时或被平台断流）时，附带思考尾部结论自动救场重试（默认关闭）
      if (!res.text && res.think && !res.usage && thinkRetries < THINK_RETRIES) {
        thinkRetries++;
        const reason = res.timedOut ? '超时' : '断流';
        log(`⚠ [${opts.modelLabel || 'upstream'}] 上游思考 ${res.think.length} 字后${reason}未出正文，自动救场重试（${thinkRetries}/${THINK_RETRIES}）`);
        opts.onThink?.(`\n\n[代理提示：上游思考后${reason}未出正文，正在自动精简重试…]\n\n`);
        const base = opts.fullContent || opts.content;
        const tail = res.think.slice(-DRAFT_CHARS).trim();
        curContent = `${base}\n\n[你刚才已完成的思考草稿末尾]\n${tail}\n\n[系统提示：上一轮因思考过长被平台${reason}，未输出正文。请直接基于以上草稿，立刻输出最终正文或 <toolcall> 工具调用！]`;
        freshSession = true;
        continue;
      }
      gate.rateLimitStreak = 0;
      gate.lastLimitKind = null;
      return res;
    } catch (e) {
      if (e?.isRateLimit && !emittedText && attempt < MAX_RETRIES) {
        const isTpm = !!(e?.tpmLimit || isTpmLimitText(e?.code, e?.message));
        const backoff = triggerRateLimitCooldown(gate, isTpm);
        log(`⚠ [${opts.modelLabel || 'upstream'}] 上游${isTpm ? ' TPM 配额' : ''}限流 (${e.code || (isTpm ? '460701' : '460011')})，冷却 ${backoff}ms 后第 ${attempt + 1}/${MAX_RETRIES} 次重试`);
        continue;
      }
      if ((String(e?.upstreamCode) === '400400' || /\b400400\b/.test(e?.message || '')) && !emittedText && sessionResetRetries < SESSION_RESET_RETRIES) {
        sessionResetRetries++;
        opts.onSessionReset?.();
        log(`⚠ [${opts.modelLabel || 'upstream'}] 上游返回 400400（会话异常或历史过大），自动换新会话并灌入压缩上下文重试（${sessionResetRetries}/${SESSION_RESET_RETRIES}）`);
        curContent = opts.fullContent || opts.content;
        freshSession = true;
        continue;
      }
      throw e;
    } finally {
      releaseSlot(gate);
    }
  }
}

/** 兜底解析：模型偶尔用一种我们没覆盖的 DSML 变体，
 *  只要看见 parameter name="command"，就把命令抓出来当 pwsh 调用，
 *  宁可参数少一点，也不要整段丢弃导致"这轮什么都没发生"。 */
function looseDsmlCalls(text, tools) {
  if (!/DSML/i.test(text)) return [];
  const shell = (tools || []).map((t) => t.function || t)
    .find((f) => f?.name && /^(pwsh|bash|shell|powershell|cmd)$/i.test(f.name));
  if (!shell) return [];

  const calls = [];
  const re = /parameter\s+name\s*=\s*"[^"]*"[^>]*>([\s\S]*?)(?=<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML|<\/?\|{1,2}\s*\/?\s*invoke|$)/gi;
  let m;
  while ((m = re.exec(text))) {
    if (isInsideInlineCode(text, m.index)) continue;   // 行内代码里只是举例
    const v = m[1].replace(/<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML[^>]*>/gi, '').trim();
    if (!v) continue;
    calls.push({
      id: 'call_' + crypto.randomBytes(8).toString('hex'),
      type: 'function',
      function: { name: shell.name, arguments: JSON.stringify({ command: v }) },
    });
  }
  return calls;
}

const sendJson = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  });
  res.end(body);
};

const readBody = (req) => new Promise((resolve, reject) => {
  // 必须先收 Buffer 再整体按 utf8 解码：逐块 `raw += c` 会把跨块的多字节字符解成 U+FFFD，
  // 同一段历史在不同请求大小下坏在不同位置，前缀指纹就永远对不上 —— 会话每轮都丢。
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve(raw ? JSON.parse(raw) : {});
    } catch (e) { reject(e); }
  });
  req.on('error', reject);
});

const pick = (id, delta, finish = null, model = MODEL_NAME) => ({
  id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model,
  choices: [{ index: 0, delta, finish_reason: finish }],
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS' });
    return res.end();
  }

  if (url.pathname === '/healthz') {
    const now = Date.now();
    let inFlight = 0;
    let queued = 0;
    for (const g of gates.values()) {
      inFlight += g.inFlight;
      queued += g.waiters.filter((w) => !w.aborted).length;
    }
    const modelsByKey = new Map();
    for (const [name, key] of modelMap) {
      if (!modelsByKey.has(key)) modelsByKey.set(key, []);
      modelsByKey.get(key).push(name);
    }
    const gateStatus = [...modelsByKey.entries()].map(([key, models]) => {
      const g = gates.get(key);
      return {
        models,
        inFlight: g?.inFlight || 0,
        queued: g ? g.waiters.filter((w) => !w.aborted).length : 0,
        cooldownMs: g ? Math.max(0, g.cooldownUntil - now) : 0,
        rateLimitStreak: g?.rateLimitStreak || 0,
        limitKind: g?.lastLimitKind || null,
      };
    });
    return sendJson(res, 200, {
      ok: true, mode: 'adp', model: defaultModel, models: [...modelMap.keys()], ctx: MODE,
      key: modelMap.size ? 'present' : 'missing',
      inFlight, queued,
      sessions: sessions.size,
      branches: convoBranches.size,
      gates: gateStatus,
    });
  }

  if (url.pathname === '/v1/models' || url.pathname === '/models') {
    return sendJson(res, 200, {
      object: 'list',
      data: [...modelMap.keys()].map((id) => ({ id, object: 'model', created: 0, owned_by: 'tencent-adp', name: id })),
    });
  }

  if (url.pathname.startsWith('/_img/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const slug = url.pathname.slice('/_img/'.length);
    const m = slug.match(/^([0-9a-f]{32})(\.[a-z0-9]+)?$/i);
    const entry = m ? localImages.get(m[1].toLowerCase()) : null;
    if (!entry || (m[2] && m[2].toLowerCase() !== entry.ext) || isSensitiveImagePath(entry.filePath)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    try {
      const st = await fs.promises.stat(entry.filePath);
      if (!st.isFile() || st.size <= 0 || st.size > MAX_LOCAL_IMAGE_BYTES) throw new Error('invalid');
      const headers = {
        'content-type': entry.mime,
        'content-length': st.size,
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, max-age=3600',
        'access-control-allow-origin': '*',
      };
      if (req.method === 'HEAD') {
        res.writeHead(200, headers);
        return res.end();
      }
      const buf = await fs.promises.readFile(entry.filePath);
      res.writeHead(200, headers);
      return res.end(buf);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
  }

  if (url.pathname.startsWith('/v1/models/') && req.method === 'GET') {
    const mid = decodeURIComponent(url.pathname.slice('/v1/models/'.length)).trim();
    const resolved = resolveModel(mid);
    if (!resolved) {
      return sendJson(res, 404, { error: { message: `未配置模型 "${mid}"，当前已配置: ${[...modelMap.keys()].join(', ')}`, type: 'invalid_request_error', code: 'model_not_found' } });
    }
    return sendJson(res, 200, { id: resolved.model, object: 'model', created: 0, owned_by: 'tencent-adp', name: resolved.model });
  }

  if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && req.method === 'POST') {
    if (PROXY_KEY) {
      const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (t !== PROXY_KEY) {
        return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error', code: 'invalid_api_key' } });
      }
    }
    if (!modelMap.size) return sendJson(res, 500, { error: { message: '未配置任何模型 AppKey（请在 config.txt 的 [models] 下按 模型名=AppKey 填写）', type: 'server_error', code: 'missing_appkey' } });

    let body;
    try { body = await readBody(req); } catch {
      return sendJson(res, 400, { error: { message: 'bad json', type: 'invalid_request_error', code: 'invalid_json' } });
    }

    const resolved = resolveModel(body.model);
    if (!resolved) {
      return sendJson(res, 400, {
        error: {
          message: `未配置模型 "${String(body.model || '').trim()}"，可用模型: ${[...modelMap.keys()].join(', ')}`,
          type: 'invalid_request_error',
          code: 'model_not_found',
        },
      });
    }
    const reqModel = resolved.model;
    const reqAppKey = resolved.key;
    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const rawHost = String(req.headers.host || '').trim();
    const hostHeader = /^[a-z0-9.\-:\[\]]+$/i.test(rawHost) ? rawHost : '';
    const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    const proto = (protoHeader === 'http' || protoHeader === 'https') ? protoHeader : 'http';
    const fallbackHost = `${HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST}:${PORT}`;
    const reqOrigin = `${proto}://${hostHeader || fallbackHost}`;
    const thinkEscaper = ESCAPE_THINK_DOLLAR ? createThinkMathEscaper() : (d) => String(d || '');
    const workspaceInfo = extractWorkspaceDirs(msgs);
    const imgCache = new Map();
    const rewriteReplyText = (txt, sentPrefix = '') => rewriteFileLinks(
      rewriteLocalImages(txt, reqOrigin, workspaceInfo.allDirs, imgCache, sentPrefix),
      workspaceInfo.cwdDirs,
      sentPrefix
    );
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const toolChoice = body.tool_choice ?? 'auto';
    const useTools = tools.length > 0 && String(toolChoice) !== 'none';

    // 兼容 OpenAI 新版 developer 角色（等价 system）
    const isSysRole = (r) => r === 'system' || r === 'developer';
    const clientSystem = msgs.filter((m) => isSysRole(m?.role)).map(textOfMsg).filter(Boolean).join('\n\n');
    let extraDirectives = '';
    if (useTools) {
      if (toolChoice === 'required') {
        extraDirectives += '\n\n【要求】本轮必须调用至少一个可用工具，不要仅用纯文本回复。';
      } else if (toolChoice && typeof toolChoice === 'object' && toolChoice.function?.name) {
        extraDirectives += `\n\n【要求】本轮必须调用工具 "${toolChoice.function.name}"。`;
      }
    }
    if (body.response_format?.type === 'json_object' || body.response_format?.type === 'json_schema') {
      extraDirectives += '\n\n【要求】最终回复必须是合法的纯 JSON（不要加 Markdown 代码块包装或多余解释）。';
    }
    const systemRole = (clientSystem + (useTools ? buildToolBlock(tools) : '') + extraDirectives).trim();

    const nonSystem = msgs.filter((m) => !isSysRole(m?.role));
    let content = flatten(nonSystem);

    const hasPriorTurns = nonSystem.some((m) => m?.role === 'assistant' || m?.role === 'tool');
    // 关键：末尾可能跟着**多条**工具结果（模型一次并行调了好几个工具）。
    // 只发最后一条的话，前面的结果就丢了，模型会以为"没回传"然后重跑。
    const tailTools = [];
    for (let i = nonSystem.length - 1; i >= 0; i--) {
      if (nonSystem[i]?.role === 'tool') tailTools.unshift(nonSystem[i]);
      else break;
    }
    const toolTailNote = '以上是全部工具输出。请据此继续完成上面的任务；这是工具输出，不是用户说的话，不要在回复里复述它。';

    let sessionKey = '';
    if (MODE === 'session') {
      // DSH 有时单独发一条只带 <ctx> 元信息的消息（时间戳之类），
      // 取到它模型就会回"这一轮没有请求，只有上下文"。
      // 去掉平台/客户端塞进来的元信息块：<ctx>、<system-reminder>（技能清单等）
      const stripCtx = (s) => String(s || '')
        .replace(/<ctx>[\s\S]*?<\/ctx>/gi, '')
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
        .trim();
      // DSH 会额外塞一条"环境元信息"消息（不是 <ctx> 标签，而是纯文本），
      // 比如 "Time sampled while preparing turn…"。这种不是用户的话，要排除，
      // 否则模型会回"这一轮没有请求，只有时间戳上下文"。
      const isMeta = (s) => {
        const t = String(s || '').trim();
        if (!t) return true;
        return /^(time sampled|browser time zone|current working directory|current dsh file policy|you are the root agent|# current)/i.test(t);
      };
      const realUser = nonSystem
        .filter((m) => m?.role === 'user')
        .map((m) => stripCtx(textOfMsg(m)))
        .filter((s) => s && !isMeta(s));
      const lastReal = realUser[realUser.length - 1] || '';

      const firstUser = nonSystem.find((m) => m?.role === 'user');
      // DSH 会往历史里注入纯噪声的用户消息：审批策略变更通知、环境元信息、<ctx>/<system-reminder> 包壳。
      // 它们在轮次之间出现或消失，一旦进了「会话种子」或「历史前缀指纹」，槽位表就整张查不到，
      // 于是换新会话并重灌 24K 压缩历史。种子与分支表都按归一化文本算，上行内容不动。
      const stripNotice = (s) => String(s || '')
        .replace(/The user changed the approval policy from "[^"]*" to "[^"]*"\.?/gi, '')
        .trim();
      const branchText = (m) => (m?.role === 'user' ? stripNotice(stripCtx(textOfMsg(m))) : textOfMsg(m));
      const branchMsgs = nonSystem.filter((m) => {
        if (m?.role !== 'user') return true;
        const t = branchText(m);
        return !!t && !isMeta(t);
      });
      // 对话种子：用「user + 本次对话的第一句真人提问」定位同一段开头。
      const firstRealUser = realUser.map(stripNotice).find((s) => s && !isMeta(s)) || '';
      const convoRaw = `${body.user || ''}|${firstRealUser || textOfMsg(firstUser) || 'default'}`;
      const convoSeed = crypto.createHash('sha256').update(convoRaw).digest('hex').slice(0, 16);

      // 分支表按「历史状态指纹」查：已存状态必须是当前历史的**前缀**才算同一段对话的延续。
      // 不能按用户提问查 —— 工具循环里连续几轮只是回传工具结果、用户提问并不推进，
      // 按提问查会每轮都撞上「已续接」而判定成另一条分支，每轮重灌整段压缩历史。
      const fp = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 16);
      const dg = (s) => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 8);
      // 严格指纹：连工具结果正文、tool_call 参数一起算。
      const strictSig = (m) => JSON.stringify([
        m?.role || '',
        branchText(m),
        m?.tool_call_id || '',
        m?.name || '',
        (m?.tool_calls || []).map((tc) => `${tc?.function?.name || ''}:${tc?.function?.arguments || ''}`).join('|'),
      ]);
      // 结构指纹：只认「哪一步调了哪个工具」。tool_call id 每次调用随机生成，两条不同分支
      // 不可能撞出同一串 id，所以它足以区分分支；而工具结果正文与调用参数会被中间层
      // （token-saver 压缩、输出留存、清洗）逐轮改写，算进去就会整张表查不到、每轮重灌。
      const looseSig = (m) => JSON.stringify([
        m?.role || '',
        m?.role === 'tool' ? '' : branchText(m),
        m?.tool_call_id || '',
        m?.name || '',
        (m?.tool_calls || []).map((tc) => `${tc?.id || ''}:${tc?.function?.name || ''}`).join('|'),
      ]);
      // 客户端插件的断流恢复 / 续写会在请求末尾追加合成消息（英文指令）。它们只存在于这一次
      // 请求里，不会进持久历史 —— 算进指纹的话，重试会把父槽位吃掉、又留下一条「带合成尾巴」
      // 的槽位，下一轮真实历史两头都对不上，于是每轮都换新会话重灌。
      const SYNTH_TAIL = [
        'The previous response was interrupted before its final answer.',
        'You reached the output token limit and your answer was cut off mid-way.',
      ];
      let synthTail = 0;
      {
        const last = branchMsgs[branchMsgs.length - 1];
        const lastText = last?.role === 'user' ? branchText(last) : '';
        if (SYNTH_TAIL.some((p) => lastText.startsWith(p))) {
          synthTail = 1;
          const prev = branchMsgs[branchMsgs.length - 2];
          if (prev?.role === 'assistant' && !(prev?.tool_calls || []).length) synthTail = 2;
        }
      }
      const coreMsgs = synthTail > 0 ? branchMsgs.slice(0, branchMsgs.length - synthTail) : branchMsgs;
      const sigs = coreMsgs.map(strictSig);
      const lsigs = coreMsgs.map(looseSig);
      const prefixFp = (n) => fp(sigs.slice(0, n).join('\u0001'));
      const prefixLFp = (n) => fp(lsigs.slice(0, n).join('\u0001'));
      const curFp = prefixFp(sigs.length);
      const curLFp = prefixLFp(sigs.length);
      // 骨架指纹：再把「注入噪声」整条踢出去 —— 包着 <system-reminder>/<ctx> 的、或元信息文本。
      // 它们不是用户说的话，却会随文件策略、工作目录、AGENTS.md 更新、采样时间逐轮重排或重渲染；
      // 只要它们在轮次之间变了，前缀就对不上，于是每轮重灌。
      const isNoiseUser = (m) => {
        if (m?.role !== 'user') return false;
        const raw = textOfMsg(m);
        if (/<system-reminder>/i.test(raw) || /<ctx>/i.test(raw)) return true;
        const t = stripNotice(stripCtx(raw));
        return !t || isMeta(t);
      };
      const skelMsgs = [];
      const skelIdx = [];
      coreMsgs.forEach((m, i) => { if (!isNoiseUser(m)) { skelMsgs.push(m); skelIdx.push(i); } });
      const ksigs = skelMsgs.map(looseSig);
      const prefixKFp = (n) => fp(ksigs.slice(0, n).join('\u0001'));
      const curKFp = prefixKFp(ksigs.length);
      // 逐条摘要只用于「为什么没接上」的诊断，且只留给每个对话最新的 3 个槽位。
      const DIGEST_CAP = 1024;
      const packDg = (arr) => ({ dgs: arr.slice(Math.max(0, arr.length - DIGEST_CAP)).join(''), off: Math.max(0, arr.length - DIGEST_CAP) });
      const dgAt = (packed, i) => {
        if (!packed || i < packed.off) return '';
        const at = (i - packed.off) * 8;
        return at + 8 > packed.dgs.length ? '' : packed.dgs.slice(at, at + 8);
      };
      const curDg = packDg(sigs.map(dg));
      const curLDg = packDg(lsigs.map(dg));

      let slots = convoBranches.get(convoSeed);
      if (!slots) { slots = []; convoBranches.set(convoSeed, slots); }
      if (convoBranches.size > MAX_SESSIONS) convoBranches.delete(convoBranches.keys().next().value);
      if (slots.length > 12) slots.splice(0, slots.length - 12);

      const newSessionKey = () => crypto.createHash('sha256')
        .update(`${reqModel}|${convoRaw}|${crypto.randomBytes(8).toString('hex')}`).digest('hex').slice(0, 16);
      const pushSlot = (key, continued) => {
        slots.push({
          count: sigs.length, fp: curFp, lfp: curLFp, dg: curDg, ldg: curLDg,
          kcount: ksigs.length, kfp: curKFp,
          sessionKey: key, model: reqModel, continued,
        });
        for (const old of slots.slice(0, -3)) { delete old.dg; delete old.ldg; }
      };
      const strictSet = new Set(slots.filter((s) => s.count <= sigs.length && prefixFp(s.count) === s.fp));
      const looseSet = new Set(slots.filter((s) => s.lfp && s.count <= sigs.length && prefixLFp(s.count) === s.lfp));
      const skelSet = new Set(slots.filter((s) => s.kfp && s.kcount <= ksigs.length && prefixKFp(s.kcount) === s.kfp));
      // 三档指纹从严到宽：严格（含工具正文与参数）→ 结构（不含）→ 骨架（再踢掉注入噪声）。
      // 合并取**最长**命中 —— 不能因为严格命中了一条短的槽位就放弃更长的命中，那样反而会把会话弄丢。
      const cands = [];
      for (const s of slots) {
        const kind = strictSet.has(s) ? 'strict' : looseSet.has(s) ? 'loose' : skelSet.has(s) ? 'skeleton' : '';
        if (!kind) continue;
        const covered = kind === 'skeleton' ? (skelIdx[s.kcount - 1] ?? 0) + 1 : s.count;
        cands.push({ s, kind, covered, rank: kind === 'strict' ? 3 : kind === 'loose' ? 2 : 1 });
      }
      const matching = cands.map((c) => c.s);

      let switchedFrom = '';
      if (!hasPriorTurns) {
        // 新对话首轮：永远开新会话（不继承同开头的旧上下文）。若已存在开头状态完全相同的槽位
        // （另一个同首句的对话），把它和新建的槽位都标成不可续接 —— 两边第 2 轮都会走分支，谁也接不上谁。
        for (const s of matching) s.continued = true;
        sessionKey = newSessionKey();
        pushSlot(sessionKey, matching.length > 0);
        if (matching.length) log(`↺ 检测到新对话首轮（${reqModel}），同开头已有别的对话，本次走独立分支`);
      } else {
        // 续接要求：槽位未被续接过，且当前历史比槽位存的时候**更长**。
        // 「更长」这条是关键 —— 两个开头相同的对话如果在某一轮历史逐字节相同，光看状态分不出谁是谁，
        // 但同一长度的第二次到达必然是另一条对话，不能接上第一个的 session。
        // 工具循环里历史一直在增长（回传工具结果），所以正常续接不受影响。
        // 例外：断流恢复 / 续写重试只是把合成尾巴接在原历史后面，长度不变，必须允许它接上。
        const best = cands
          .filter((c) => !c.s.continued && (c.covered < sigs.length || (synthTail > 0 && c.covered === sigs.length)))
          .sort((a, b) => (b.covered - a.covered) || (b.rank - a.rank))[0];
        if (best) {
          const slot = best.s;
          sessionKey = slot.sessionKey;
          slot.continued = true;
          if (synthTail > 0 && best.covered === sigs.length) {
            log(`↺ 断流恢复/续写重试（${reqModel}），沿用会话 ${sessionKey}｜本次${branchMsgs.length}条（末尾合成${synthTail}条不计入指纹）`);
          } else if (best.kind === 'loose') {
            log(`↺ 历史前缀只有工具结果正文/调用参数变了（${reqModel}），按结构指纹续接会话 ${sessionKey}｜本次${sigs.length}条`);
          } else if (best.kind === 'skeleton') {
            log(`↺ 历史前缀只有注入噪声消息变了（${reqModel}），按骨架指纹续接会话 ${sessionKey}｜本次${sigs.length}条`);
          }
          if (slot.model !== reqModel) {
            // 中途切换模型：失效旧模型的 session 绑定，随后新模型会因 !sessions.has(sessionKey) 自动灌压缩历史续传
            switchedFrom = slot.model;
            sessions.delete(sessionKey);
            sessionTurns.delete(sessionKey);
            slot.model = reqModel;
          }
          // 重试不改历史，所以补一条同前缀的槽位：下一轮真实历史要能接上同一个 session。
          pushSlot(sessionKey, false);
        } else {
          // 兜底：客户端把历史拦腰重写（上下文压缩）后首句已换，按种子查不到槽位、也当不了任何槽位的前缀；
          // 但本次历史的尾部若与某个存活会话的尾部逐条一致，就还是同一段对话 —— 续接它，
          // 省掉重灌 2.4 万字、也保住平台侧的会话记忆。公共尾部必须够长且唯一，宁可重灌也不串线。
          const TAIL_MIN_MATCH = 8;
          const TAIL_SKIP_MAX = 4;
          const tailNeed = Math.max(TAIL_MIN_MATCH, Math.ceil(sigs.length / 2));
          const curDgs = sigs.map((x) => dg(x));
          const curLDgs = lsigs.map((x) => dg(x));
          const tailLen = (packed, cur, skip) => {
            if (!packed) return 0;
            const total = packed.off + packed.dgs.length / 8;
            const curEnd = cur.length - skip;
            let n = 0;
            while (n < curEnd && n < total) {
              const a = dgAt(packed, total - 1 - n);
              if (!a || a !== cur[curEnd - 1 - n]) break;
              n += 1;
            }
            return n;
          };
          // 每个 sessionKey 只认最后推的那条槽位：更早的槽位说明上游已经收过更多内容，接上去会串线。
          const newestBySession = new Map();
          for (const list of convoBranches.values()) {
            for (const s of list) newestBySession.set(s.sessionKey, s);
          }
          let tailBest = 0;
          const tailHits = [];
          for (const s of newestBySession.values()) {
            if (s.continued || s.model !== reqModel || !sessions.has(s.sessionKey)) continue;
            let len = 0;
            let kind = 'strict';
            // 压缩后客户端可能又追加了几条新消息（摘要回复、续写指令），允许跳过本次历史末尾这几位再对齐
            for (let skip = 0; skip <= TAIL_SKIP_MAX && skip < sigs.length; skip += 1) {
              const strictLen = tailLen(s.dg, curDgs, skip);
              const looseLen = tailLen(s.ldg, curLDgs, skip);
              const best = Math.max(strictLen, looseLen);
              if (best > len) { len = best; kind = strictLen >= looseLen ? 'strict' : 'loose'; }
            }
            if (len > tailBest) tailBest = len;
            if (len >= tailNeed) tailHits.push({ s, len, kind });
          }
          const tailTop = tailHits.sort((a, b) => b.len - a.len)[0];
          const tailAmbiguous = !!tailTop && tailHits.some((h) => h.len === tailTop.len && h.s.sessionKey !== tailTop.s.sessionKey);
          if (tailTop && !tailAmbiguous) {
            sessionKey = tailTop.s.sessionKey;
            tailTop.s.continued = true;
            pushSlot(sessionKey, false);
            log(`↺ 历史首句已被客户端改写（上下文压缩），按尾部指纹续接会话 ${sessionKey}｜本次${sigs.length}条｜公共尾部${tailTop.len}条（${tailTop.kind}）`);
          } else {
            sessionKey = newSessionKey();
            // 换新会话时把「为什么没接上」摊开：本次历史条数与首条、各槽位存了几条 / 是否已被续接 / 是不是别的模型
            const headMsg = branchMsgs[0];
            const head = headMsg ? `${headMsg.role || '?'}:${String(branchText(headMsg) || '').slice(0, 60).replace(/\s+/g, ' ')}` : '(空)';
            const slotInfo = slots.map((s) => `${s.count}条${s.continued ? '已续接' : '未续接'}${s.model !== reqModel ? `/${s.model}` : ''}`).join('、') || '无槽位';
            // 再摊开「差在哪一条」：第几条、什么角色、是不是只差工具正文/参数
            let mismatch = '';
            const probe = slots.filter((s) => s.dg).sort((a, b) => b.count - a.count)[0];
            if (probe) {
              const upTo = Math.min(probe.count, sigs.length);
              let first = -1;
              let diffs = 0;
              let volatile = 0;
              for (let i = 0; i < upTo; i += 1) {
                const a = dgAt(probe.dg, i);
                const b = dgAt(curDg, i);
                if (!a || !b || a === b) continue;
                diffs += 1;
                if (first < 0) first = i;
                const la = dgAt(probe.ldg, i);
                if (la && la === dgAt(curLDg, i)) volatile += 1;
              }
              if (first >= 0) {
                const m = coreMsgs[first];
                const now = String(branchText(m) || '').slice(0, 40).replace(/\s+/g, ' ');
                mismatch = `｜差在第${first + 1}条(${m?.role || '?'})共${diffs}处、其中${volatile}处只差工具正文/参数｜现文「${now}」`;
              } else if (probe.count > sigs.length) {
                mismatch = `｜最近槽位存了${probe.count}条，比本次长${probe.count - sigs.length}条`;
              }
            }
            const tailNote = `｜尾部兜底未命中（最长公共尾部${tailBest}条，需≥${tailNeed}条${tailAmbiguous ? '，且命中多个会话' : ''}）`;
            log((matching.length
              ? `⚠ 同开头的状态已被别的对话续接过（${reqModel}），本次判定为另一条分支并换新会话续传｜本次${sigs.length}条｜槽位${slotInfo}${mismatch}`
              : `⚠ 找不到可续接的会话分支（${reqModel}），换新会话续传｜本次${sigs.length}条｜首条${head}｜槽位${slotInfo}${mismatch}`) + tailNote);
            pushSlot(sessionKey, false);
          }
        }
      }
      if (!sessions.has(sessionKey) && hasPriorTurns) {
        // 代理重启、会话被淘汰或对话中途切换模型：首轮自动灌入紧凑历史续接上下文
        let seeded = flattenCompact(nonSystem);
        if (seeded) {
          if (tailTools.length) seeded += `\n\n${toolTailNote}`;
          content = seeded;
          log(switchedFrom
            ? `↻ 对话由 ${switchedFrom} 切换至 ${reqModel}，已自动压缩前文并无缝续传（${content.length} 字）`
            : `↻ 会话 ${sessionKey}（${reqModel}）尚未建立但存在历史，已自动续传紧凑上下文（${content.length} 字）`);
        }
      } else if (tailTools.length) {
        const blocks = tailTools.map((m, i) => {
          const nm = m.name || m.tool_call_id || `#${i + 1}`;
          return `[工具结果 ${i + 1}] 工具：${nm}\n${textOfMsg(m)}`;
        }).join('\n\n');
        content = (lastReal ? `[用户的任务]\n${lastReal}\n\n` : '')
          + `[工具执行结果]\n${blocks}\n\n${toolTailNote}`;
      } else if (lastReal) {
        content = lastReal;
      }
    }

    // 多轮会话中上行较短或上下文被平台窗口稀释后，模型容易忘掉文本协议转去原生调 read/pwsh 撞出「工具不存在」；
    // 后续轮次末尾附一句极短锚点，保住多轮稳定性。
    const protocolAnchor = (useTools && hasPriorTurns)
      ? '\n\n[协议提醒：请调用 task_done 并在 final_response 直接以 <toolcall> 块开头调用本机工具，切勿直接原生调用工具名；若平台报「工具不存在」说明错用了原生调用，请立即改回 <toolcall> 文本块。]'
      : '';
    if (content && protocolAnchor) content += protocolAnchor;
    let fullContent = flattenCompact(nonSystem);
    if (fullContent && tailTools.length) fullContent += `\n\n${toolTailNote}`;
    if (fullContent && protocolAnchor) fullContent += protocolAnchor;

    // 实测：平台不会把 system_role 存进会话，漏发一轮模型就恢复默认人格。
    // 所以每轮都必须发，这里不做"只发一次"的优化。
    const systemToSend = systemRole;
    // 救场重试会临时换新会话；最终若仍然失败，优先恢复这个原会话，下一轮「继续」能接着原上下文，不用重灌压缩历史
    const originalSessionId = (MODE === 'session' && sessionKey) ? sessions.get(sessionKey) : undefined;
    let sessionResetHappened = false;

    // 调试用：把客户端发来的 system 原文落盘，方便导入到别处
    if (ENV.COPY_DUMP_SYSTEM === '1' && systemRole) {
      try {
        fs.writeFileSync('system-prompt.txt', systemRole, 'utf8');
        log(`system prompt 已写入 system-prompt.txt（${systemRole.length} 字）`);
      } catch { /* 忽略 */ }
    }

    if (!content) return sendJson(res, 400, { error: { message: '没有可发送的内容', type: 'invalid_request_error', code: 'empty_messages' } });

    const stream = body.stream === true;
    const id = 'chatcmpl-' + crypto.randomBytes(10).toString('hex');
    const mk = (delta, finish = null) => pick(id, delta, finish, reqModel);
    const ac = new AbortController();
    let pingTimer = null;
    // 空帧期进度提示：实测思考停住后正文迟迟不来，这段能长达 155～240 秒，
    // 期间前台一个字都收不到，看着就像反代死了。chat() 会把「上游还在不在推帧」写进 live，
    // 这里据此往 reasoning_content 里插进度行（DSH 实时滚动显示思考）。
    const SILENCE_MS = 20000;
    const NOTE_EVERY_MS = 30000;
    const live = { think: 0, text: 0, lastActivityAt: Date.now() };
    let lastContentAt = Date.now();
    let nextNoteAt = lastContentAt + SILENCE_MS;
    const markContent = () => { lastContentAt = Date.now(); nextNoteAt = lastContentAt + SILENCE_MS; };
    // Node 18+ 中 req 在读完 POST body 后就已触发 close，必须监听 res.close 才能感知客户端中途点停止/断连
    const onClientDisconnect = () => {
      if (res.writableEnded) return;
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
      if (!ac.signal.aborted) {
        log('⏹ 客户端已断开，已中止上游请求');
        ac.abort();
      }
    };
    res.on('close', onClientDisconnect);
    req.on('aborted', onClientDisconnect);

    // 流式状态
    let pendingText = '';     // 可能是标记开头的尾巴
    let sentText = '';        // 已经发给客户端的正文
    let nextHoldLog = 2000;   // 长工具调用参数进度日志阈值
    let holdingPromiseDone = false; // 开头是否已确认不是空头行动预告
    const toolPropsByName = new Map(
      tools.map((t) => {
        const fn = t.function || t;
        return [fn?.name, fn?.parameters?.properties || {}];
      }).filter(([n]) => n)
    );
    const allowedToolNames = new Set(toolPropsByName.keys());
    const earlyEmitted = [];  // 标准 <toolcall> 提前发出的状态: { id, name, sentPrefix, firstKey }
    const EARLY_PATH_KEYS = new Set(['file_path', 'path', 'target_file']);

    // 只针对明确的标准 <toolcall>{"name":"合法工具名" 提前发 header 与文件路径参数（如 file_path），
    // 让 DSH 前台在写大文件时能立刻显示文件名，而不是光秃秃的「写入」。
    const emitEarlyStandardCalls = (fullText) => {
      if (!useTools || !stream) return;
      const re = /<tool[\s_-]?call\b[^>]*>\s*\{\s*"name"\s*:\s*"([^"]+)"/gi;
      let m;
      let idx = 0;
      let activeEnd = -1;
      while ((m = re.exec(fullText))) {
        if (m.index < activeEnd) continue;                      // 处于前一个未闭合/已配平的 <toolcall>{...} 内部
        if (isInsideInlineCode(fullText, m.index)) continue;   // 行内代码里只是举例，不提前发 header
        const name = m[1];
        if (!allowedToolNames.has(name)) continue;
        const braceStart = m.index + m[0].indexOf('{');
        let jsonClosed = true;
        if (braceStart >= 0) {
          const end = matchBrace(fullText, braceStart);
          jsonClosed = end > 0;
          activeEnd = jsonClosed ? end : fullText.length;
        }
        if (!earlyEmitted[idx]) {
          const callId = 'call_' + crypto.randomBytes(8).toString('hex');
          earlyEmitted[idx] = { id: callId, name, sentPrefix: '', firstKey: '' };
          res.write(`data: ${JSON.stringify(mk({
            tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: '' } }],
          }))}\n\n`);
        }
        const entry = earlyEmitted[idx];
        // 只有整个 JSON 对象已经配平才提前发 file_path 前缀：上游把调用截断时，半截路径已经流出去就收不回来，
        // 收尾只能补个 '}' 让 JSON 合法，客户端就拿到一个「有路径没内容」的 write。宁可只提前发工具名。
        if (!entry.sentPrefix && jsonClosed) {
          const slice = fullText.slice(m.index + m[0].length, m.index + m[0].length + 800);
          const kvRe = /"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"((?:\\.|[^"\\]){1,400})"\s*[,}]/g;
          const props = toolPropsByName.get(name) || {};
          let kv;
          while ((kv = kvRe.exec(slice))) {
            const k = kv[1];
            if (!EARLY_PATH_KEYS.has(k)) continue;
            if (props[k]?.type !== 'string') continue;
            let val;
            try { val = JSON.parse(`"${kv[2]}"`); } catch { continue; }
            if (!val || val.includes('<')) break;
            const prefix = `{${JSON.stringify(k)}:${JSON.stringify(val)}`;
            entry.sentPrefix = prefix;
            entry.firstKey = k;
            res.write(`data: ${JSON.stringify(mk({
              tool_calls: [{ index: idx, function: { arguments: prefix } }],
            }))}\n\n`);
            break;
          }
        }
        idx++;
      }
    };

    // 工具模式下 { 也可能是一段裸 JSON 调用，一并检查；! 和 [ 可能引出图片或 file:/// 文件链接，先扣住整段后再重写发布
    const hold = useTools ? /[<`{!\[]/ : /[<!\[]/;
    const holdMarkdownTarget = (b, minBracket, startRe) => {
      const m = startRe.exec(b);
      if (m) return m[0];
      if (!/[\r\n]/.test(b) && b.length <= 720) {
        const closeBracket = b.indexOf(']', minBracket);
        if (closeBracket === -1 && b.length <= 202) return '';
        if (closeBracket !== -1 && closeBracket <= 202 && (b.length === closeBracket + 1 || b[closeBracket + 1] === '(')) return '';
      }
      return b[0];
    };
    const isLikelyTagPrefix = (s) => {
      // 去掉开头 '<' 和紧跟空白，判断是否可能是调用标签或 DSML
      const rest = s.slice(1).replace(/^\s*/, '');
      if (!rest) return true;
      if (/^[|｜]/.test(rest)) return true;
      const w = rest.replace(/^\/\s*/, '').toLowerCase();
      if (!w) return true;
      const stems = ['tool', 'dsml', 'invoke', 'parameter', 'arguments', 'function_calls', 'task_done', 'final_response', 'success'];
      return stems.some((k) => k.startsWith(w) || w.startsWith(k));
    };
    const takeSafe = (buf) => {
      const idx = buf.search(hold);
      // 工具模式下刚开头若像「我先确认/正在确认…」行动预告，或误称「执行通道不可用 / 工具不存在」的拒答，
      // 先暂扣到出现下文或超过阈值，防止流给客户端后失去自动重试机会；普通问答首字不命中则 0 延迟放行。
      if (useTools && PROMISE_RETRIES > 0 && !sentText && !holdingPromiseDone) {
        const upTo = idx === -1 ? buf : buf.slice(0, idx);
        const trimmed = upTo.trimStart();
        if (trimmed) {
          const looksLikePromise = trimmed.length <= 8
            ? PROMISE_HEAD_CH.test(trimmed)
            : (PROMISE_START_RE.test(trimmed) || (trimmed.length <= 40 && PROMISE_PREFIX_RE.test(trimmed)));
          const looksLikeRefusal = trimmed.length <= 8
            ? REFUSAL_HEAD_CH.test(trimmed)
            : REFUSAL_HEAD_RE.test(trimmed);
          const brokeOutPromise = upTo.length >= 200
            || /[？?]/.test(upTo)
            || /\n\s*[^\s<`{!]/.test(upTo)
            || (idx >= 0 && buf.slice(idx).startsWith('!['));
          const brokeOutRefusal = upTo.length >= 450 || /[？?]/.test(upTo);
          if ((looksLikePromise && !brokeOutPromise) || (looksLikeRefusal && !brokeOutRefusal)) return '';
        } else if (idx === -1 && buf.length < 16) {
          return '';
        }
        holdingPromiseDone = true;
      }
      if (idx === -1) return buf;
      if (idx > 0) return buf.slice(0, idx);

      const ch = buf[0];
      if (ch === '!') {
        if (buf.length < 2) return '';
        if (buf[1] !== '[') return buf[0];
        return holdMarkdownTarget(buf, 2, MD_IMG_START_RE);
      }
      if (ch === '[') {
        return holdMarkdownTarget(buf, 1, MD_LINK_START_RE);
      }
      if (ch === '`') {
        // 只有三反引号围栏才扣住；行内单反引号直接放行，避免普通 Markdown 卡顿
        if (buf.length < 3) return /^`+$/.test(buf) ? '' : buf[0];
        if (buf.startsWith('```')) return '';
        return buf[0];
      }
      if (ch === '{') {
        // 只有像裸 JSON 对象的 {"..."} 才扣住，普通花括号直接放行
        const rest = buf.slice(1).replace(/^\s*/, '');
        if (!rest) return buf.length < 16 ? '' : buf[0];
        if (rest[0] === '"') return '';
        return buf[0];
      }
      if (ch === '<') {
        // 明确像工具/DSML/task_done 标签就一直扣到结尾（哪怕参数超 800 字也不泄漏）
        if (isLikelyTagPrefix(buf)) return '';
        // 长度够判断但仍含标记痕迹也扣住，否则放行 '<' 本身继续往后扫描
        if (buf.length < 16) return '';
        if (/DSML|tool[\s_-]?call|invoke\s+name|parameter\s+name|task_done|final_response|success|<\s*(?:[|｜]\s*){2}/i.test(buf.slice(0, 80))) return '';
        return buf[0];
      }
      return '';
    };

    if (stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(': start\n\n');
      // OpenAI 规范：流式第一个 chunk 要带 role，客户端据此初始化消息体
      res.write(`data: ${JSON.stringify(mk({ role: 'assistant', content: '' }))}\n\n`);
      // 定时发 SSE 注释心跳，防止扣住大文件 <toolcall> 或内部重试期间客户端读超时断连
      pingTimer = setInterval(() => {
        if (res.writableEnded) return;
        res.write(': ping\n\n');
        const now = Date.now();
        if (now < nextNoteAt) return;
        nextNoteAt = now + NOTE_EVERY_MS;
        const idleSec = Math.round((now - live.lastActivityAt) / 1000);
        const upstream = idleSec < 5 ? '上游仍在推帧，没有断流' : `上游已 ${idleSec} 秒没推帧`;
        const note = `\n\n[代理提示：${upstream}；已静默 ${Math.round((now - lastContentAt) / 1000)} 秒，思考 ${live.think} 字、正文 ${live.text} 字]\n\n`;
        res.write(`data: ${JSON.stringify(mk({ reasoning_content: note }))}\n\n`);
      }, 15000);
    }

    log(`req model=${reqModel} content=${content.length}字 system=${systemRole.length}字 tools=${tools.length} useTools=${useTools} stream=${stream} ctx=${MODE}`);
    // 只在预览里略过 DSH 注入的审批策略变更通知，上行内容原样不动
    const previewSrc = content.replace(/(?:\[用户\]\n)?The user changed the approval policy from "[^"]*" to "[^"]*"\.?\s*/g, '');
    log(`  content 预览: ${JSON.stringify(previewSrc.slice(0, 180))}`);
    if (ENV.ADP_DUMP_HEADERS === '1') {
      const h = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (['host', 'connection', 'accept-encoding'].includes(k)) continue;
        h[k] = String(v).slice(0, 80);
      }
      log(`  headers: ${JSON.stringify(h)}`);
    }

    try {
      const parseResult = (res) => {
        const parsed = useTools ? extractCalls(res.text, tools) : { calls: [], clean: res.text };
        let finalCalls = useTools ? filterUsableCalls(parsed.calls, tools) : [];
        // 兜底：标准解析没出东西，但正文里明明有 DSML 参数，就宽松抓一遍
        if (useTools && !finalCalls.length && /DSML/i.test(res.text)) {
          const loose = looseDsmlCalls(res.text, tools);
          if (loose.length) {
            log(`⚠ 标准解析失败，兜底抓到 ${loose.length} 个调用`);
            finalCalls = filterUsableCalls(loose, tools);
          }
        }
        return { finalCalls, finalText: rewriteReplyText(useTools ? parsed.clean : res.text), shells: useTools ? (parsed.shells || 0) : 0 };
      };

      const callOpts = {
        content,
        fullContent,
        systemRole: systemToSend,
        sessionKey,
        appKey: reqAppKey,
        modelLabel: reqModel,
        live,
        signal: ac.signal,
        onSessionReset: () => { sessionResetHappened = true; },
        onText: (d, full) => {
          if (!stream) return;
          markContent();
          pendingText += d;
          pendingText = rewriteReplyText(pendingText, sentText);
          let safe;
          while ((safe = takeSafe(pendingText))) {
            res.write(`data: ${JSON.stringify(mk({ content: safe }))}\n\n`);
            sentText += safe;
            pendingText = pendingText.slice(safe.length);
          }
          if (useTools && pendingText.length >= nextHoldLog) {
            log(`  ... 接收工具调用内容中: ${pendingText.length} 字`);
            nextHoldLog += 2000;
          }
          emitEarlyStandardCalls(full);
        },
        onThink: (d) => {
          if (!stream) return;
          markContent();
          res.write(`data: ${JSON.stringify(mk({ reasoning_content: thinkEscaper(d) }))}\n\n`);
        },
      };

      let result = await chatWithGate(callOpts);
      let { finalCalls, finalText, shells } = parseResult(result);

      let shellRetried = false;
      let promiseTries = 0;
      let emptyRetried = false;

      // 模型偶发吐出空的 DSML/toolcall 外壳（没有任何有效参数），未向客户端发过正文/header 前自动重试一次
      // 退化空壳（{"name":"edit","arguments":{"name":"edit","arguments":{}}}）同理：既不是有效调用，剥掉后如果这一轮啥也没产出就重试
      const retryShellOrMark = async () => {
        if (shellRetried || finalCalls.length || sentText || earlyEmitted.length) return;
        const shellRetry = useTools && shells > 0;
        const markRetry = !finalText && /DSML|tool[\s_-]?call|invoke\s+name|<\/?\s*(?:task_done|final_response)\b|<success\b|<\s*parameter\b/i.test(result.text);
        if (!shellRetry && !markRetry) return;
        shellRetried = true;
        log(shellRetry
          ? `⚠ 模型输出了 ${shells} 个退化的工具调用空壳（参数里又套了一层 name/arguments，没有真实参数），自动重试一次`
          : `⚠ 模型输出了空/残缺外壳或工具标记（${result.text.length} 字），自动重试一次`);
        pendingText = '';
        nextHoldLog = 2000;
        holdingPromiseDone = false;
        const base = callOpts.fullContent || content;
        result = await chatWithGate({
          ...callOpts,
          content: shellRetry
            ? `${base}\n\n[系统提示：上一轮你输出的工具调用是空壳 —— arguments 里又套了一层 {"name":...,"arguments":...}，里面没有任何真实参数。请严格使用 <toolcall>{"name":"工具名","arguments":{"参数名":"参数值"}}</toolcall> 格式重新输出完整参数，arguments 里直接写工具真正声明的参数名，不要再套一层，也不要留空！]`
            : `${base}\n\n[系统提示：上一轮你只输出了空/残缺的外壳标记（如空的 DSML、</toolcall>、</final_response> 或 </task_done>），没有提供任何实际回复或工具参数。如果需要调用工具，请直接以 <toolcall>{"name":"工具名","arguments":{"参数名":"参数值"}}</toolcall> 开头输出完整参数；如果无需工具，请直接给出完整最终答复，不要只输出标签！]`,
          freshSession: true,
        });
        ({ finalCalls, finalText, shells } = parseResult(result));
      };

      // 模型在多 Agent 上偶发只回一句「我先确认/正在确认…」却漏放 <toolcall>，或因误用原生工具名撞出「工具不存在」后误报「执行通道不可用」，
      // 此时开场白已被扣住未流给客户端（或非流式尚未回包），自动在 systemRole 与 content 同时加压换新会话重试。
      const retryActionPromises = async () => {
        const toolNamesHint = allowedToolNames.size ? `可用工具名：${[...allowedToolNames].join('、')}。` : '';
        const mustCallTool = toolChoice === 'required' || (toolChoice && typeof toolChoice === 'object');
        while (promiseTries < PROMISE_RETRIES && useTools && !finalCalls.length && !sentText && !earlyEmitted.length) {
          const isPromise = isActionPromiseOnly(finalText);
          const isRefusal = !isPromise && isToolChannelRefusal(finalText);
          if (!isPromise && !isRefusal) break;
          promiseTries++;
          const badReply = finalText.trim();
          log(isRefusal
            ? `⚠ 模型误用原生工具调用撞出「工具不存在」并声称执行通道不可用（${finalText.length} 字），自动重试纠偏（${promiseTries}/${PROMISE_RETRIES}）`
            : `⚠ 模型只输出了空头行动预告未附 <toolcall>（${finalText.length} 字），自动重试要求直接调用工具（${promiseTries}/${PROMISE_RETRIES}）`);
          if (stream) {
            res.write(`data: ${JSON.stringify(mk({
              reasoning_content: isRefusal
                ? `\n\n[代理提示：模型误用原生工具名触发「工具不存在」并误报通道不可用，正在纠偏改走文本级工具调用重试（${promiseTries}/${PROMISE_RETRIES}）…]\n\n`
                : `\n\n[代理提示：模型只输出了行动预告未调用工具，正在自动重试直接执行（${promiseTries}/${PROMISE_RETRIES}）…]\n\n`,
            }))}\n\n`);
          }
          pendingText = '';
          nextHoldLog = 2000;
          // 重试期间必须继续暂扣开头预告/拒答，否则第 1 次重试一吐出同类内容就会写实 sentText，直接卡死第 2 次重试
          holdingPromiseDone = false;
          const base = callOpts.fullContent || content;
          const forceRule = isRefusal
            ? '上一轮你错误地直接通过平台原生函数调用工具名，导致平台报错「工具不存在」并向用户误报「执行通道不可用」！'
              + '本机工具完全可用，只是平台函数表里只有 task_done，严禁原生调用 read/pwsh/edit/grep/glob 等工具名！'
              + `请立刻调用 task_done，并在 final_response 第一个字符就写 <toolcall>{"name":"工具名","arguments":{...}}</toolcall>！${toolNamesHint}`
            : `上一轮你的 final_response 只输出了空头预告「${badReply}」，没有任何 <toolcall>，导致客户端停机等待！`
              + '本轮严禁再写任何「正在…」「我先…」开场白或进度说明，final_response 第一个字符必须就是 <toolcall>！'
              + `${toolNamesHint}请直接输出 <toolcall>{"name":"工具名","arguments":{...}}</toolcall> 立即执行`
              + (mustCallTool ? '！' : '（只有确定完全不需要任何本机工具时，才直接给出完整最终答复，禁止再写行动预告）！');
          result = await chatWithGate({
            ...callOpts,
            systemRole: systemToSend ? `${systemToSend}\n\n【紧急纠偏】${forceRule}` : `【紧急纠偏】${forceRule}`,
            content: `${base}\n\n[系统提示：第 ${promiseTries} 次纠偏 —— ${forceRule}]`,
            freshSession: true,
          });
          ({ finalCalls, finalText, shells } = parseResult(result));
        }
      };

      // 上游正常收尾（有 token_stat 或 is_final）却返回 0 正文且 0 工具调用，多半是长对话里模型偶发滑去原生调 edit/read
      // 被平台吞掉或传了空 final_response；携带思考草稿末尾换新会话纠偏重试 1 次，避免给客户端吐空 stop 无故停机。
      const retryEmptyReply = async () => {
        if (EMPTY_RETRIES <= 0 || emptyRetried || finalCalls.length || sentText || earlyEmitted.length) return;
        if (finalText.trim()) return;
        if (!(result.usage || result.sawFinal)) return;
        emptyRetried = true;
        const toolNamesHint = allowedToolNames.size ? `可用工具名：${[...allowedToolNames].join('、')}。` : '';
        log(`⚠ 模型正常收尾（usage=${result.usage?.total_tokens || 0}，is_final=${result.sawFinal}）但正文与工具调用均为空（思考 ${result.think.length} 字），自动换新会话纠偏重试（1/1）`);
        if (stream) {
          res.write(`data: ${JSON.stringify(mk({
            reasoning_content: '\n\n[代理提示：模型思考后未输出正文或工具调用（可能误用了平台原生调用或提交了空回复），正在自动纠偏重试（1/1）…]\n\n',
          }))}\n\n`);
        }
        pendingText = '';
        nextHoldLog = 2000;
        holdingPromiseDone = false;
        const base = callOpts.fullContent || content;
        const draft = result.think ? `\n\n[你刚才已完成的思考草稿末尾]\n${result.think.slice(-DRAFT_CHARS).trim()}` : '';
        const forceRule = useTools
          ? '上一轮你思考后直接结束了回复，正文和 <toolcall> 均为空（极可能是误通过平台原生函数调用了工具名，或调用 task_done 时将 final_response 留空）！'
            + '严禁原生调用 read/edit/write/pwsh 等工具名！请立刻调用 task_done：若需继续操作，在 final_response 第一行直接写 <toolcall>{"name":"工具名","arguments":{...}}</toolcall>；若任务已完成，请给出完整文本答复，严禁留空。'
            + toolNamesHint
          : '上一轮你思考后没有输出任何回复正文，请直接给出完整答复。';
        result = await chatWithGate({
          ...callOpts,
          systemRole: useTools
            ? (systemToSend ? `${systemToSend}\n\n【紧急纠偏】${forceRule}` : `【紧急纠偏】${forceRule}`)
            : systemToSend,
          content: `${base}${draft}\n\n[系统提示：${forceRule}]`,
          freshSession: true,
        });
        ({ finalCalls, finalText, shells } = parseResult(result));
      };

      await retryShellOrMark();
      await retryActionPromises();
      await retryShellOrMark();
      await retryEmptyReply();
      if (emptyRetried && !finalCalls.length) {
        await retryShellOrMark();
        await retryActionPromises();
        await retryShellOrMark();
      }

      // 工具调用输出过长被上游中途截断（无 usage、无 is_final 收尾帧、未闭合）时，自动要求模型精简为 6000 字内骨架重试一次，
      // 复用已发出的 earlyEmitted header/file_path，让 DSH 无感接续完成任务。
      const isTruncatedCall = (res, calls) => useTools && !calls.length && !res.usage && !res.sawFinal
        && res.text.length > 500 && /<tool[\s_-]?call/i.test(res.text);
      if (isTruncatedCall(result, finalCalls)) {
        const early0 = earlyEmitted[0];
        const toolHint = early0
          ? `请立即重新调用同一个工具 ${early0.name}${early0.sentPrefix ? `（保持相同参数 ${early0.sentPrefix}）` : ''}，`
          : '请立即重新调用工具，';
        log(`⚠ 工具调用输出到 ${result.text.length} 字时被上游截断，自动要求模型精简为 ${CHUNK_CHARS} 字内骨架重试（1/1）`);
        if (stream) res.write(`data: ${JSON.stringify(mk({ reasoning_content: '\n\n[代理提示：单次工具调用过长被平台截断，正在自动要求精简分块重试…]\n\n' }))}\n\n`);
        pendingText = '';
        nextHoldLog = 2000;
        const base = callOpts.fullContent || content;
        result = await chatWithGate({
          ...callOpts,
          content: `${base}\n\n[系统提示：上一轮你的工具调用输出达到 ${result.text.length} 字，触发平台单轮上限被强行截断！${toolHint}将单次内容严格精简在 ${CHUNK_CHARS} 字以内（大文件先写完整可运行的基础骨架，后续再通过 edit 补充细节），严禁再单次输出超过 ${CHUNK_MAX_CHARS} 字！]`,
          freshSession: true,
          onText: (d) => {
            if (!stream) return;
            pendingText += d;
            if (useTools && pendingText.length >= nextHoldLog) {
              log(`  ... 接收精简重试内容中: ${pendingText.length} 字`);
              nextHoldLog += 2000;
            }
          },
        });
        ({ finalCalls, finalText, shells } = parseResult(result));
        await retryShellOrMark();
        await retryActionPromises();
        await retryEmptyReply();
      }

      // 工具调用的 JSON 被上游写到一半截断、尾巴整段被丢弃时，自动换新会话要求重新输出完整调用。
      // 现有 isTruncatedCall 要求「没有 usage 且没有 is_final」，覆盖不到「上游正常收尾但调用没写完」这种
      // （实测 usage=28874、is_final=true 时调用照样被截断）。客户端已经收到过正文就不重试，避免重复回答。
      // 另外，流式提前发过工具名 header 的调用若最终没通过校验（被截断/整段丢弃），也走这条重试，
      // 避免只给客户端留一个空参数调用 + finish_reason=length。
      for (let cTry = 0; cTry < CALL_CONTINUE_RETRIES && useTools && !finalCalls.length && !sentText; cTry++) {
        const tailPrefix = sentText.slice(sentText.lastIndexOf('\n') + 1);
        const quoteEnd = quotedTailEnd(tailPrefix, pendingText);
        const mark = findLeftoverMark(pendingText, quoteEnd);
        const earlyDropped = earlyEmitted.length > 0;
        if (!mark && !earlyDropped) break;
        log(mark
          ? `⚠ 工具调用的 JSON 被上游截断、尾巴整段丢弃（${pendingText.length} 字），自动换新会话要求重新输出完整调用（${cTry + 1}/${CALL_CONTINUE_RETRIES}）`
          : `⚠ 提前发过 header 的工具调用（${earlyEmitted[0]?.name || '?'}）被截断或未通过校验，自动换新会话要求重新输出完整调用（${cTry + 1}/${CALL_CONTINUE_RETRIES}）`);
        if (stream) {
          res.write(`data: ${JSON.stringify(mk({
            reasoning_content: mark
              ? '\n\n[代理提示：模型上一轮的工具调用写到一半被平台截断，整段输出已丢弃，正在自动要求重新输出完整调用…]\n\n'
              : '\n\n[代理提示：工具调用被平台截断未通过校验，正在自动要求重新输出完整调用…]\n\n',
          }))}\n\n`);
        }
        pendingText = '';
        nextHoldLog = 2000;
        holdingPromiseDone = false;
        const base = callOpts.fullContent || content;
        const early0 = earlyEmitted[0];
        const toolHint = early0 ? `请重新调用同一个工具 ${early0.name}，` : '请重新调用工具，';
        result = await chatWithGate({
          ...callOpts,
          content: `${base}\n\n[系统提示：上一轮你的 <toolcall> 工具调用${mark ? ' JSON 写到一半就被平台截断了' : '输出到一半就被平台截断（未通过校验）'}，代理没能解析出任何有效调用，整段输出已丢弃。${toolHint}这次必须输出一个**完整、JSON 闭合**的 <toolcall>{"name":"工具名","arguments":{...}}</toolcall>；如果单次写不完，就先把参数精简到能一次写完，再分多轮用 edit 补细节，严禁再输出半截 JSON。]`,
          freshSession: true,
        });
        ({ finalCalls, finalText, shells } = parseResult(result));
      }

      // 实测：正常收尾时上游最后一条 reply 帧一定带 is_final=true（可能是 content 为空的收尾帧）；
      // 被平台截断时流直接断掉，最后一条 reply 的 is_final=false 且没有收尾帧。
      // 另外，若流式已提前发过 tool_calls header 却最终未成有效调用（如残缺/被丢弃），也不能假装正常 stop。
      const truncated = !result.usage && !result.sawFinal;
      const droppedEarlyAll = earlyEmitted.length > 0 && !finalCalls.length;
      const finishReason = finalCalls.length ? 'tool_calls' : ((truncated || droppedEarlyAll) ? 'length' : 'stop');
      if (truncated && result.text) {
        log(`⚠ 上游未返回 token_stat，也没有 is_final 收尾帧，正文 ${result.text.length} 字可能被截断，按 finish_reason=length 上报`);
      }

      // 平台长任务正常收尾时不给 success token_stat（实测短/中等任务给、长任务不给），
      // 这时按字/token 比例估算，避免客户端拿到全 0 的 usage。
      // 比例按 CJK 字符占比插值：代码/HTML 为主 ≈2.3（实测 8 次真 token_stat 2.08～2.94，均值 2.35），
      // 纯中文散文 6 轮实测均值 1.763（加权 1.769），固定用 2.3 会把纯中文 completion 估低约 25%。
      // prompt 按 fullContent（flattenCompact 后的整段历史）加本轮要发的 system 估算 ——
      // OpenAI 语义下 prompt_tokens 就是模型这一轮看到的全部，session 模式下上游会话里留着的历史也算在内。
      // 估不到的是平台侧自己注入的系统提示：平台 input_count 实测能差 120 倍
      // （同样 80 字左右的输入，触发知识库路由时 4212 token、不触发时 35 token），没有固定基数可补。
      const estimated = !result.usage && result.sawFinal;
      const usage = result.usage || (estimated
        ? (() => {
          const promptText = (callOpts.fullContent || content) + (systemToSend || '');
          const completionText = result.text + result.think;
          const promptTokens = Math.round(promptText.length / estimateCharsPerToken(promptText));
          const completionTokens = Math.round(completionText.length / estimateCharsPerToken(completionText));
          return { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens };
        })()
        : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });

      // 调试：解析出空结果但上游确有内容时，把原文打出来（ADP_DEBUG=1 才启用）
      if (ENV.ADP_DEBUG && useTools && !finalCalls.length && !finalText && result.text) {
        log(`🔍 解析为空，原文 ${result.text.length} 字: ${JSON.stringify(result.text.slice(0, 500))}`);
      }

      log(`resp model=${reqModel} text=${result.text.length}字 think=${result.think.length}字 calls=${finalCalls.length} clean=${finalText.length}字 usage=${usage.total_tokens}${estimated ? '(估算)' : ''} is_final=${result.sawFinal} system=${systemToSend ? 'sent' : 'skip'}`);

      // session 模式跑满 N 轮就主动丢掉会话，下一轮自动灌压缩历史续传（默认关闭）
      if (MODE === 'session' && sessionKey && SESSION_MAX_TURNS > 0) {
        const turns = (sessionTurns.get(sessionKey) || 0) + 1;
        if (turns >= SESSION_MAX_TURNS) {
          sessions.delete(sessionKey);
          sessionTurns.delete(sessionKey);
          log(`↻ 会话 ${sessionKey} 已跑满 ${turns} 轮，主动换新会话（下一轮自动灌压缩历史）`);
        } else {
          sessionTurns.set(sessionKey, turns);
        }
      }

      // 单次工具调用输出过长中途被截断（无 token_stat / usage=0），或整轮最终既无已流正文、无有效正文也无工具调用时，
      // 不能假装正常发空 stop（哪怕平台带回了 token_stat 也要报错），直接清会话并报错以便客户端感知。
      const truncatedToolCall = isTruncatedCall(result, finalCalls);
      const emptyAll = !finalText.trim() && !finalCalls.length && !sentText && !earlyEmitted.length;
      if (emptyAll || truncatedToolCall) {
        if (MODE === 'session' && sessionKey) {
          if (originalSessionId && !sessionResetHappened) {
            // 截断/空回复只是这一轮没答完，原上游会话里的完整上下文还在：
            // 保留它，用户发「继续」时能接着原上下文，不用换新会话重灌压缩历史导致重读文件
            sessions.set(sessionKey, originalSessionId);
            log(`↺ 保留原上游会话 ${sessionKey}（下一轮可接着原上下文继续，不重灌压缩历史）`);
          } else {
            sessions.delete(sessionKey);
            sessionTurns.delete(sessionKey);
          }
        }
        const msg = truncatedToolCall
          ? `上游在工具调用输出到 ${result.text.length} 字时被平台截断（未闭合，无 usage），建议让模型先写骨架再分次 edit 补充`
          : (result.usage || result.sawFinal)
            ? `上游思考 ${result.think.length} 字后未输出任何正文或工具调用（可能误用了平台原生工具调用或提交了空回复），可发「继续」重试`
            : result.think
              ? (result.timedOut
                ? `上游思考 ${result.think.length} 字后超时仍未出正文（无 usage），可发「继续」或精简上下文重试`
                : `上游思考 ${result.think.length} 字后被平台断流，未输出正文（可能是单轮上下文过大或推理耗时超平台上限，可发「继续」或精简上下文重试）`)
              : '上游连接异常中断，未返回任何内容';
        log(`⚠ ${msg}`);
        if (stream) {
          res.write(`data: ${JSON.stringify({ error: { message: msg, type: 'upstream_error' } })}\n\n`);
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        return sendJson(res, 502, { error: { message: msg, type: 'upstream_error' } });
      }

      if (!stream) {
        const mergedText = unwrapTaskDoneJson(finalText);
        return sendJson(res, 200, {
          id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: reqModel,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: finalCalls.length ? (mergedText || null) : mergedText,
              ...(result.think ? { reasoning_content: thinkEscaper(result.think) } : {}),
              ...(finalCalls.length ? { tool_calls: finalCalls } : {}),
            },
            finish_reason: finishReason,
          }],
          usage,
        });
      }

      // 流式收尾：有工具调用时，被扣住的尾巴主要是调用文本，不能原样发出去；
      // 但如果 finalText 比已发正文更长（例如调用前有普通句子被扣住），只补发干净的差额部分。
      // 没解析出调用但尾巴仍有标记痕迹时整段丢弃，避免残缺脚本糊到聊天里。
      // 注意：clean 会把 3+ 换行压成 2 并 trim，直接拿原串比前缀可能对不上，
      // 所以原串对不上时再两边同样归一化后比一次（归一化会吃掉空白，只当兜底）。
      if (finalCalls.length) {
        let restClean = finalText.startsWith(sentText) ? finalText.slice(sentText.length) : '';
        if (!restClean) {
          const sentN = normTail(sentText);
          const finalN = normTail(finalText);
          if (finalN.length > sentN.length && finalN.startsWith(sentN)) restClean = finalN.slice(sentN.length);
        }
        if (restClean) res.write(`data: ${JSON.stringify(mk({ content: unwrapTaskDoneJson(restClean) }))}\n\n`);
      } else {
        // 行内代码的开头反引号可能已经流给客户端了，配对信息只剩在 sentText 里
        const tailPrefix = sentText.slice(sentText.lastIndexOf('\n') + 1);
        const quoteEnd = quotedTailEnd(tailPrefix, pendingText);
        const mark = findLeftoverMark(pendingText, quoteEnd);
        if (mark) {
          log(`⚠ 尾巴里还有标记但没解析出调用，已丢弃（${pendingText.length} 字）`);
          log(`   命中片段（第 ${mark.index} 字处）: ${JSON.stringify(mark.snippet)}`);
        } else {
          // 尾巴是原始扣住文本，不走 finalText，所以退化空壳要在这里再剥一次；
          // 反引号片段原样保留，普通片段只删标签本身 —— 这一段已经判定是「提及」而不是残缺调用，
          // 用 scrubMarkup 会把标记后面跟着的正文一起吃掉
          const scrubbed = scrubTail(pendingText, quoteEnd, sentText);
          const { text: cleanedTail, count } = stripDegenerateShells(scrubbed, tools);
          if (count) log(`⚠ 尾巴里有 ${count} 个退化的工具调用空壳，已剥掉`);
          const tail = rewriteReplyText(unwrapTaskDoneJson(cleanedTail), sentText);
          if (tail) res.write(`data: ${JSON.stringify(mk({ content: tail }))}\n\n`);
        }
      }
      // 收尾补发已校验的 tool_calls：若标准 <toolcall> 已提前发过同名 header / 首个参数前缀，直接补发剩余部分
      for (let i = 0; i < finalCalls.length; i++) {
        let argsStr = finalCalls[i].function.arguments || '{}';
        const early = earlyEmitted[i];
        if (early && early.name === finalCalls[i].function.name) {
          if (early.sentPrefix) {
            try {
              const obj = JSON.parse(argsStr);
              const reordered = { [early.firstKey]: obj[early.firstKey], ...obj };
              const fullStr = JSON.stringify(reordered);
              if (fullStr.startsWith(early.sentPrefix)) {
                argsStr = fullStr.slice(early.sentPrefix.length);
              }
            } catch { /* 保持原 argsStr */ }
          }
          if (argsStr) {
            res.write(`data: ${JSON.stringify(mk({
              tool_calls: [{ index: i, function: { arguments: argsStr } }],
            }))}\n\n`);
          }
        } else {
          res.write(`data: ${JSON.stringify(mk({
            tool_calls: [{ index: i, id: finalCalls[i].id, type: 'function', function: { name: finalCalls[i].function.name, arguments: '' } }],
          }))}\n\n`);
          res.write(`data: ${JSON.stringify(mk({
            tool_calls: [{ index: i, function: { arguments: argsStr } }],
          }))}\n\n`);
        }
      }

      // 若某个提前发过 header / sentPrefix 的调用最终被截断或校验丢弃，补上合法闭合占位避免客户端 JSON.parse 崩溃
      for (let i = finalCalls.length; i < earlyEmitted.length; i++) {
        const dropped = earlyEmitted[i];
        if (!dropped) continue;
        log(`⚠ 第 ${i + 1} 个提前发出 header 的调用（${dropped.name}）未通过校验或被截断，已补全闭合占位`);
        res.write(`data: ${JSON.stringify(mk({
          tool_calls: [{ index: i, function: { arguments: dropped.sentPrefix ? '}' : '{}' } }],
        }))}\n\n`);
      }

      res.write(`data: ${JSON.stringify({ ...mk({}, finishReason), usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    } catch (e) {
      if (e.name === 'AbortError' || ac.signal.aborted) return;
      if (MODE === 'session' && sessionKey) {
        if (originalSessionId && e?.isRateLimit && !sessionResetHappened) {
          // 限流（含 460701 TPM）时上游没处理这一轮，原会话没被污染，保留给下一轮接着用
          sessions.set(sessionKey, originalSessionId);
          log(`↺ 保留原上游会话 ${sessionKey}（限流未消耗会话上下文）`);
        } else {
          sessions.delete(sessionKey);
          sessionTurns.delete(sessionKey);
        }
      }
      log('chat error:', e.message);
      const errObj = e?.isRateLimit
        ? { message: e.message, type: 'rate_limit_error', code: String(e.code || '460011') }
        : { message: e.message, type: 'upstream_error', code: String(e?.upstreamCode || 'upstream_error') };
      if (stream) {
        res.write(`data: ${JSON.stringify({ error: errObj })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      if (e?.isRateLimit) {
        const bodyStr = JSON.stringify({ error: errObj });
        res.writeHead(429, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': Buffer.byteLength(bodyStr),
          'retry-after': '5',
          'access-control-allow-origin': '*',
        });
        return res.end(bodyStr);
      }
      return sendJson(res, 502, { error: errObj });
    } finally {
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    }
  }

  sendJson(res, 404, { error: { message: 'not found', type: 'invalid_request_error', code: 'not_found' } });
});

if (!modelMap.size) {
  console.error('\n没有读到任何模型 AppKey。');
  console.error('解决：用记事本打开 config.txt，在 [models] 下面按「模型名=128位AppKey」填写（单模型写一行，多模型按行往下加）。');
  console.error('密钥在平台的「应用发布 / API 调用」页面，见 README 的「如何获取 AppKey」。\n');
  process.exit(1);
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n端口 ${PORT} 已被占用。`);
    console.error('多半是已经开了一个本程序，或者别的软件占着这个端口。');
    console.error('解决：关掉旧窗口，或者在 config.txt 里换一个 PORT=88xx\n');
  } else {
    console.error(`\n启动失败：${e.code || ''} ${e.message}\n`);
  }
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const modelList = [...modelMap.keys()].join(', ');
  log(`TencentADP2API on http://${HOST}:${PORT}/v1  models=[${modelList}]  default=${defaultModel}  ctx=${MODE}  keys=ok`);
});
