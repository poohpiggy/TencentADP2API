#!/usr/bin/env node
/**
 * TencentADP2API — 腾讯 ADP → OpenAI 兼容代理
 * ---------------------------------------------------------------
 * 零依赖、单进程、Node.js 18+，主要面向 DSH（文本级工具调用桥接）。
 *
 *   - system 提示词透传（system_role）
 *   - 工具调用文本解析与 Schema 类型纠正（见 parsers.mjs）
 *   - 并发门禁 + 平滑发车 + 460011 退避重试 + 思考假死自动恢复
 *   - 上下文模式（COPY_MODE）：session（服务端记忆）/ stateless（全量历史）
 *
 * 自动读取同目录 config.txt / config.ini / config.cfg / .env（系统环境变量优先）
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  extractCalls, filterUsableCalls, scrubMarkup,
} from './parsers.mjs';

// 自动读取同目录配置文件（按优先级取第一个存在的；不覆盖已有的系统环境变量）
for (const cfgName of ['config.txt', 'config.ini', 'config.cfg', '.env']) {
  const cfgUrl = new URL(cfgName, import.meta.url);
  if (!fs.existsSync(cfgUrl)) continue;
  try {
    const raw = fs.readFileSync(cfgUrl, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith(';') || t.startsWith('[')) continue;
      const eq = t.indexOf('=');
      if (eq <= 0) continue;
      const k = t.slice(0, eq).trim();
      let v = t.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (k && !(k in process.env)) process.env[k] = v;
    }
  } catch { /* 读取失败时忽略 */ }
  break;
}

const ENV = process.env;
const APPKEY = ENV.ADP_APPKEY || '';
const SSE_URL = ENV.ADP_SSE_URL || 'https://wss.lke.cloud.tencent.com/v1/qbot/chat/sse';
const PORT = Number(ENV.PORT || 8848);
const HOST = ENV.HOST || '127.0.0.1';
const PROXY_KEY = ENV.PROXY_KEY || '';
const MODEL_NAME = ENV.ADP_MODEL || 'deepseek-flash';
const THROTTLE = Number(ENV.ADP_THROTTLE || 5);
const MODE = (ENV.COPY_MODE || 'stateless').toLowerCase();

const MAX_SESSIONS = Number(ENV.ADP_MAX_SESSIONS || 500);
const MAX_CONCURRENT = Number(ENV.ADP_MAX_CONCURRENT ?? 3);
const MIN_INTERVAL_MS = Number(ENV.ADP_MIN_INTERVAL_MS ?? 350);
const MAX_RETRIES = Number(ENV.ADP_MAX_RETRIES ?? 4);
const RETRY_BASE_MS = Number(ENV.ADP_RETRY_BASE_MS ?? 2500);
// 单轮正文/单次工具参数的建议字数下限（上限按 4/3 算，默认即 6000～8000）
const CHUNK_CHARS = Number(ENV.ADP_CHUNK_CHARS ?? 6000);
const CHUNK_MAX_CHARS = Math.round(CHUNK_CHARS * 4 / 3);
// 假死救场时带上的「思考草稿」长度
const DRAFT_CHARS = Number(ENV.ADP_DRAFT_CHARS ?? 2500);
// 救场重试用尽后，再发一轮「把结论直接写成正文」的总结轮（默认关闭）
const SUMMARY_RETRIES = Number(ENV.ADP_SUMMARY_RETRIES ?? 0);
// session 模式跑满 N 轮后主动丢掉会话，下一轮自动灌压缩历史续传（0 = 关闭）
const SESSION_MAX_TURNS = Number(ENV.ADP_SESSION_MAX_TURNS ?? 0);
// 正文被截断或达到单轮字数上限时，自动再要一轮「继续输出剩余部分」（默认关闭）
const AUTO_CONTINUE = Number(ENV.ADP_AUTO_CONTINUE ?? 0);
const MAX_CONTINUES = Number(ENV.ADP_MAX_CONTINUES ?? 1);
// 主动分段：要求模型每段正文不超过 N 字、没写完就在结尾打 <未完>，代理看到标记自动续下一段（0 = 关闭）
const SEGMENT_CHARS = Number(ENV.ADP_SEGMENT_CHARS ?? 0);
const MAX_SEGMENTS = Number(ENV.ADP_MAX_SEGMENTS ?? 4);
const SEG_MARK = '<未完>';
const stripSegMark = (s) => String(s || '').split(SEG_MARK).join('');

const sessions = new Map();
const sessionTurns = new Map();
const log = (...a) => console.log(new Date().toISOString(), ...a);

// 上游全局门禁：限制在途并发 + 平滑发车间隔 + 遇 460011 全局冷却，
// 防止多个请求同时重试互相踩踏，把上游速率窗口/惩罚期越刷越死。
let inFlight = 0;
let lastLaunchAt = 0;
let cooldownUntil = 0;
let rateLimitStreak = 0;
const waiters = [];
let pumpTimer = null;

function pumpQueue() {
  pumpTimer = null;
  while (waiters.length) {
    if (waiters[0].aborted) { waiters.shift(); continue; }
    if (MAX_CONCURRENT > 0 && inFlight >= MAX_CONCURRENT) return;

    const now = Date.now();
    const delay = Math.max(cooldownUntil - now, lastLaunchAt + MIN_INTERVAL_MS - now);
    if (delay > 0) {
      pumpTimer = setTimeout(pumpQueue, delay);
      return;
    }

    const w = waiters.shift();
    inFlight++;
    lastLaunchAt = now;
    w.resolve();
  }
}

function schedulePump() {
  if (!pumpTimer) pumpQueue();
}

function acquireSlot(signal) {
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
      schedulePump();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    waiters.push(entry);
    schedulePump();
  });
}

function releaseSlot() {
  if (inFlight > 0) inFlight--;
  schedulePump();
}

function triggerRateLimitCooldown() {
  rateLimitStreak++;
  const exp = Math.min(rateLimitStreak - 1, 3);
  const jitter = Math.floor(Math.random() * 600);
  const backoff = Math.min(20000, RETRY_BASE_MS * (2 ** exp)) + jitter;
  cooldownUntil = Math.max(cooldownUntil, Date.now() + backoff);
  return backoff;
}

const isRateLimitText = (code, msg) => String(code) === '460011' || /460011|并发|频率|rate\s*limit/i.test(String(msg || ''));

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

/** 紧凑版历史拍平：用于重启后新会话续传与救场重试，保留首句任务和最近几轮，较早的工具输出自动截断防膨胀 */
function flattenCompact(msgs, maxChars = 24000) {
  const list = Array.isArray(msgs) ? msgs : [];
  const keepRecent = 6;
  const parts = [];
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
    }
    if (role === 'assistant') {
      const tc = Array.isArray(m?.tool_calls) && m.tool_calls.length
        ? m.tool_calls.map((c) => {
            const fn = c?.function || {};
            let rawArgs = fn.arguments || '{}';
            if (!isRecent && rawArgs.length > 400) rawArgs = rawArgs.slice(0, 400) + `...（已省略 ${rawArgs.length - 400} 字）`;
            let args = rawArgs;
            try { args = JSON.parse(rawArgs); } catch { /* 保持原串 */ }
            return `<toolcall>\n${JSON.stringify({ name: fn.name || '', arguments: args })}\n</toolcall>`;
          }).join('\n')
        : '';
      const combined = [txt, tc].filter(Boolean).join('\n');
      if (combined) parts.push(`[助手]\n${combined}`);
      continue;
    }
    if (!txt) continue;
    if (role === 'tool') {
      if (!isRecent && txt.length > 600) txt = txt.slice(0, 600) + `\n...（已省略 ${txt.length - 600} 字）`;
      parts.push(`[工具结果 ${m?.name || m?.tool_call_id || ''}]\n${txt}`);
    } else if (role === 'system') {
      parts.push(`[系统]\n${txt}`);
    } else {
      parts.push(`[用户]\n${txt}`);
    }
  }
  const joined = parts.join('\n\n');
  if (joined.length <= maxChars) return joined;
  const head = parts[0] || '';
  const tailBudget = Math.max(4000, maxChars - head.length - 60);
  return `${head}\n\n...（更早历史已压缩）...\n\n${joined.slice(-tailBudget)}`;
}

/** 与 extractCalls() 里 clean 的收尾处理保持一致（压掉 3+ 换行再 trim），用于比较
 *  「已发正文」和「解析后的干净正文」；否则已发正文末尾的空白被 trim 掉会让前缀对不上 */
const normTail = (s) => String(s || '').replace(/\n{3,}/g, '\n\n').trim();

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

/** 工具清单（只在有 tools 时追加，不覆盖客户端自己的 system） */
function buildToolBlock(tools) {
  if (!tools?.length) return '';
  const defs = tools.map((t) => {
    const fn = t.function || t;
    const propsObj = fn.parameters?.properties || {};
    const props = Object.keys(propsObj);
    const req = fn.parameters?.required || [];
    const ps = props.map((k) => `${k}${req.includes(k) ? '' : '?'}${fmtParamType(propsObj[k])}`).join('、');
    return `- ${fn.name}：${String(fn.description || '').slice(0, 80)}${ps ? `（参数：${ps}）` : ''}`;
  }).join('\n');
  return `\n\n可用工具（本机执行，调用后客户端会真的跑，结果会回传给你）：\n${defs}\n`
    + '\n需要调用工具时，严格用下面这一种格式，不要加别的包装、不要用代码块：\n'
    + '<toolcall>\n{"name": "工具名", "arguments": {"参数名": "参数值"}}\n</toolcall>\n'
    + '\n一次要调用多个工具就写多个 <toolcall> 块。普通对话直接回答，不要写 <toolcall>。'
    + '\n注意：当前接口仅支持纯文本，不支持直接查看图片，请勿调用读取图片类工具。'
    + '\n注意：平台对单次请求有思考时长限制，单轮思考过长会直接断流失败：'
    + '\n- 严禁在思考（thinking）中草拟完整代码、SVG、HTML、坐标细节或长文本；思考只列 3～5 行简短提纲（控制在几百字内），具体内容直接在正文或 <toolcall> 参数里边写边输出。'
    + `\n- 遇到复杂任务（如多文档分析、编写大文件）请拆成多轮小步推进：单次 write 内容尽量控制在 ${CHUNK_CHARS}～${CHUNK_MAX_CHARS} 字以内（更长易被平台中途截断），大文件请先 write 写入基础骨架，再分次 edit 补充细节，不要在单轮里一次性硬算到底。`;
}

async function chat({ content, systemRole, signal, onText, onThink, sessionKey, freshSession = false }) {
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
    bot_app_key: APPKEY,
    visitor_biz_id: 'copy',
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

  // 上游偶尔会"假死"：不再吐有效正文/思考，但不断连（甚至继续发心跳空帧）。
  // 只在收到真实 reply/thought 时刷新 lastActivityAt，避免心跳空帧把空闲超时骗过去；
  // 思考已结束但迟迟不吐正文时，用更短的 THINK_HANG_MS 及时止损，不必干等 90 秒。
  const IDLE_MS = Number(ENV.ADP_IDLE_MS || 90000);
  const THINK_HANG_MS = Number(ENV.ADP_THINK_HANG_MS || 25000);
  // 上游假死前会反复推「思考已完成」的空帧（status=success 且 debugging 为空）。
  // 连续看到 2 帧就把等待上限缩到 THINK_DONE_MS，不必再干等 THINK_HANG_MS。
  const THINK_DONE_MS = Number(ENV.ADP_THINK_DONE_MS || 8000);
  const MAX_THINK_CHARS = Number(ENV.ADP_MAX_THINK_CHARS ?? 12000);
  let lastActivityAt = Date.now();
  let thinkDoneHits = 0;
  let thinkDone = false;
  const reader = r.body.getReader();
  const activeIdleMs = () => {
    if (thinkDone && !text) return THINK_DONE_MS;
    return think && !text ? Math.min(IDLE_MS, THINK_HANG_MS) : IDLE_MS;
  };
  const makeIdleErr = (limit) => {
    const err = new Error('upstream idle timeout');
    err.code = 'IDLE';
    err.limit = limit;
    return err;
  };
  const readChunk = () => {
    const limit = activeIdleMs();
    const remain = limit - (Date.now() - lastActivityAt);
    if (remain <= 0) return Promise.reject(makeIdleErr(limit));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(makeIdleErr(limit)), remain);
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

      if (event === 'error') {
        const errCode = j?.error?.code ?? j?.payload?.code ?? '';
        const errMsg = j?.error?.message || j?.payload?.message || JSON.stringify(j).slice(0, 200);
        const err = new Error(errCode ? `${errCode} ${errMsg}` : errMsg);
        if (isRateLimitText(errCode, errMsg)) {
          err.isRateLimit = true;
          err.code = errCode || '460011';
        }
        throw err;
      }

      if (event === 'reply') {
        const c = j?.payload?.content;
        if (typeof c !== 'string' || !c) continue;
        if (!echoed) { echoed = true; if (c === content) continue; }
        lastActivityAt = Date.now();
        rateLimitStreak = 0;
        text += c;
        onText?.(c, text);
        continue;
      }

      if (event === 'thought' || event === 'thinking' || event === 'reasoning') {
        const procs = j?.payload?.procedures;
        const c = Array.isArray(procs) && procs.length
          ? procs.map((p) => p?.debugging?.content || '').join('')
          : (j?.payload?.content ?? j?.payload?.text ?? '');
        if (typeof c !== 'string' || !c) {
          // 空帧 + status=success = 上游宣告「思考已完成」却不出正文；
          // 只看一帧可能是正常收尾后正文还在路上，连续 2 帧才按假死前兆处理
          const p0 = Array.isArray(procs) && procs[0] ? procs[0] : null;
          if (p0?.status === 'success' && !thinkDone && ++thinkDoneHits >= 2) {
            thinkDone = true;
            lastActivityAt = Date.now();
            log(`⚠ 上游连续推送「${p0.title || '思考已完成'}」空帧，${THINK_DONE_MS}ms 内无正文将按假死收尾`);
          }
          continue;
        }
        lastActivityAt = Date.now();
        rateLimitStreak = 0;
        think += c;
        onThink?.(c);
        if (MAX_THINK_CHARS > 0 && !text && think.length >= MAX_THINK_CHARS) {
          const err = new Error('max think chars reached');
          err.code = 'THINK_CAP';
          throw err;
        }
        continue;
      }

      if (event === 'token_stat' && j?.payload?.status_summary === 'success') {
        const p = j.payload;
        const proc = Array.isArray(p.procedures) ? p.procedures[0] : null;
        if (proc) {
          usage = {
            prompt_tokens: proc.input_count || 0,
            completion_tokens: proc.output_count || 0,
            total_tokens: p.token_count || (proc.input_count || 0) + (proc.output_count || 0),
          };
        }
      }
    }
  };

  let idleTimedOut = false;
  let thinkCapped = false;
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
      const limit = activeIdleMs();
      if (Date.now() - lastActivityAt >= limit) throw makeIdleErr(limit);
    }
    // 冲掉解码器与 SSE 缓冲区里最后一帧（防尾部缺少 \n\n 时丢 usage/正文）
    handleFrames(split(dec.decode(), true));
  } catch (e) {
    if (signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (e && (e.code === 'IDLE' || e.code === 'THINK_CAP')) {
      if (e.code === 'THINK_CAP') {
        thinkCapped = true;
        log(`⚠ 思考达到上限 ${MAX_THINK_CHARS} 字，主动刹车收尾（思考 ${think.length} 字）`);
      } else {
        idleTimedOut = true;
        log(`⚠ 上游 ${e.limit || IDLE_MS}ms 无有效内容输出，按超时收尾（正文 ${text.length} 字 / 思考 ${think.length} 字）`);
      }
      try { await reader.cancel(); } catch { /* ignore */ }
    } else {
      throw e;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }

  return { text, think, usage, idleTimedOut, thinkCapped };
}

/** 带全局门禁与首字前 460011 自动退避重试的 chat 包装 */
async function chatWithGate(opts) {
  const THINK_RETRIES = Number(ENV.ADP_THINK_RETRIES ?? 1);
  let emittedAny = false;
  let thinkRetries = 0;
  let summaryRetries = 0;
  let curContent = opts.content;
  // 调用方（空 DSML / 截断重试）要新会话时直接带上：上游会话里已经留着失败的那一轮，
  // 再灌一遍全量历史只会让上下文翻倍
  let freshSession = !!opts.freshSession;
  const wrapped = {
    ...opts,
    onText: (d, full) => { emittedAny = true; opts.onText?.(d, full); },
    onThink: (d) => { emittedAny = true; opts.onThink?.(d); },
  };

  for (let attempt = 0; ; attempt++) {
    await acquireSlot(opts.signal);
    try {
      // 救场重试同样保留思考上限：实测关掉上限后第二轮思考会一路烧到 3 万多字再假死，
      // 白等两分多钟还是 0 正文；留着上限能在 1.2 万字就止损
      const res = await chat({ ...wrapped, content: curContent, freshSession });
      // 上游偶发 0 字秒断（既无正文、无思考也无 usage），在未向客户端输出任何内容前自动重试一次
      if (!res.text && !res.think && !res.usage && !emittedAny && attempt < 1) {
        log('⚠ 上游返回空流（0 字无 usage），自动重试一次');
        continue;
      }
      // 思考过长导致平台断流或假死未吐正文时，附带思考尾部结论与精简提示自动救场重试
      if (!res.text && res.think && !res.usage && thinkRetries < THINK_RETRIES) {
        thinkRetries++;
        const reason = res.thinkCapped ? '超长主动刹车' : (res.idleTimedOut ? '假死' : '断流');
        log(`⚠ 上游思考 ${res.think.length} 字后${reason}未出正文，自动救场重试（${thinkRetries}/${THINK_RETRIES}）`);
        opts.onThink?.(`\n\n[代理提示：上游思考过长${reason}未出正文，正在自动精简重试…]\n\n`);
        const base = opts.fullContent || opts.content;
        const tail = res.think.slice(-DRAFT_CHARS).trim();
        curContent = `${base}\n\n[你刚才已完成的思考草稿末尾]\n${tail}\n\n[系统提示：上一轮因思考过长被平台${reason}，未输出正文。请直接基于以上草稿，思考不超过 200 字（严禁在思考中再写完整代码），立刻输出最终正文或 <toolcall> 工具调用！]`;
        freshSession = true;
        continue;
      }
      // 救场重试用尽仍是 0 正文：换新会话把思考草稿直接逼成正文（默认关闭，ADP_SUMMARY_RETRIES）
      if (!res.text && res.think && !res.usage && summaryRetries < SUMMARY_RETRIES) {
        summaryRetries++;
        log(`⚠ 救场重试后仍无正文，转入总结轮（${summaryRetries}/${SUMMARY_RETRIES}）`);
        opts.onThink?.('\n\n[代理提示：上游仍未输出正文，正在新会话里把结论直接写成正文…]\n\n');
        const base = opts.fullContent || opts.content;
        const tail = res.think.slice(-DRAFT_CHARS).trim();
        curContent = `${base}\n\n[上一轮你的思考草稿（节选）]\n${tail}\n\n[系统提示：上一轮你只在思考里写了内容，没有输出任何正文。现在禁止再思考，立刻把最终结果作为正文输出；内容较长时先输出完整可运行的基础骨架，其余部分留到后续轮次补充。]`;
        freshSession = true;
        continue;
      }
      rateLimitStreak = 0;
      return res;
    } catch (e) {
      if (e?.isRateLimit && !emittedAny && attempt < MAX_RETRIES) {
        const backoff = triggerRateLimitCooldown();
        log(`⚠ 上游限流 (${e.code || '460011'})，全局冷却 ${backoff}ms 后第 ${attempt + 1}/${MAX_RETRIES} 次重试`);
        continue;
      }
      throw e;
    } finally {
      releaseSlot();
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
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); } });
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
    return sendJson(res, 200, {
      ok: true, mode: 'adp', model: MODEL_NAME, ctx: MODE,
      key: APPKEY ? 'present' : 'missing',
      inFlight, queued: waiters.filter((w) => !w.aborted).length,
    });
  }

  if (url.pathname === '/v1/models' || url.pathname === '/models') {
    return sendJson(res, 200, {
      object: 'list',
      data: [{ id: MODEL_NAME, object: 'model', created: 0, owned_by: 'tencent-adp', name: MODEL_NAME }],
    });
  }

  if (url.pathname.startsWith('/v1/models/') && req.method === 'GET') {
    const mid = decodeURIComponent(url.pathname.slice('/v1/models/'.length)).trim() || MODEL_NAME;
    return sendJson(res, 200, { id: mid, object: 'model', created: 0, owned_by: 'tencent-adp', name: mid });
  }

  if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && req.method === 'POST') {
    if (PROXY_KEY) {
      const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (t !== PROXY_KEY) {
        return sendJson(res, 401, { error: { message: 'invalid api key', type: 'authentication_error', code: 'invalid_api_key' } });
      }
    }
    if (!APPKEY) return sendJson(res, 500, { error: { message: '未配置 ADP_APPKEY', type: 'server_error', code: 'missing_appkey' } });

    let body;
    try { body = await readBody(req); } catch {
      return sendJson(res, 400, { error: { message: 'bad json', type: 'invalid_request_error', code: 'invalid_json' } });
    }

    const reqModel = (typeof body.model === 'string' && body.model.trim()) ? body.model.trim() : MODEL_NAME;
    const msgs = Array.isArray(body.messages) ? body.messages : [];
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
    const systemRole = (clientSystem + (useTools ? buildToolBlock(tools) : '') + extraDirectives
      + (SEGMENT_CHARS > 0
        ? `\n\n【分段输出要求】\n- 本次内容较长，请分段输出：每段正文不超过 ${SEGMENT_CHARS} 字，写完这一段就结束本轮，不要一次写完整篇。\n- 严禁在思考里草拟完整代码或完整内容，思考只列 3～5 行提纲。\n- 如果这一段之后还有内容没写完，在正文最后单独另起一行输出 ${SEG_MARK}；全部写完则不要输出这个标记。`
        : '')).trim();

    const nonSystem = msgs.filter((m) => !isSysRole(m?.role));
    let content = flatten(nonSystem);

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

      // 关键：末尾可能跟着**多条**工具结果（模型一次并行调了好几个工具）。
      // 只发最后一条的话，前面的结果就丢了，模型会以为"没回传"然后重跑。
      const tailTools = [];
      for (let i = nonSystem.length - 1; i >= 0; i--) {
        if (nonSystem[i]?.role === 'tool') tailTools.unshift(nonSystem[i]);
        else break;
      }

      const firstUser = nonSystem.find((m) => m?.role === 'user');
      // 会话键：用「本次对话的第一句真人提问」而不是 body.user。
      // DSH 在不同对话里传的 user 可能是同一个值，只按 user 取键会让
      // 新对话续到旧对话的上下文上（实测串过）。
      const firstRealUser = realUser[0] || '';
      const seed = `${body.user || ''}|${firstRealUser || textOfMsg(firstUser) || 'default'}`;
      sessionKey = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);

      const hasPriorTurns = nonSystem.some((m) => m?.role === 'assistant' || m?.role === 'tool');
      if (!sessions.has(sessionKey) && hasPriorTurns) {
        // 代理重启或会话被淘汰后，新 sessionId 在上游没有记忆：首轮自动灌入紧凑历史续接上下文
        const seeded = flattenCompact(nonSystem);
        if (seeded) {
          content = seeded;
          log(`↻ 会话 ${sessionKey} 尚未建立但存在历史，已自动续传紧凑上下文（${content.length} 字）`);
        }
      } else if (tailTools.length) {
        const blocks = tailTools.map((m, i) => {
          const nm = m.name || m.tool_call_id || `#${i + 1}`;
          return `[工具结果 ${i + 1}] 工具：${nm}\n${textOfMsg(m)}`;
        }).join('\n\n');
        content = (lastReal ? `[用户的任务]\n${lastReal}\n\n` : '')
          + `[工具执行结果]\n${blocks}\n\n`
          + '以上是全部工具输出。请据此继续完成上面的任务；'
          + '这是工具输出，不是用户说的话，不要在回复里复述它。';
      } else if (lastReal) {
        content = lastReal;
      }
    }

    // 实测：平台不会把 system_role 存进会话，漏发一轮模型就恢复默认人格。
    // 所以每轮都必须发，这里不做"只发一次"的优化。
    const systemToSend = systemRole;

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
      while ((m = re.exec(fullText))) {
        const name = m[1];
        if (!allowedToolNames.has(name)) continue;
        if (!earlyEmitted[idx]) {
          const callId = 'call_' + crypto.randomBytes(8).toString('hex');
          earlyEmitted[idx] = { id: callId, name, sentPrefix: '', firstKey: '' };
          res.write(`data: ${JSON.stringify(mk({
            tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: '' } }],
          }))}\n\n`);
        }
        const entry = earlyEmitted[idx];
        if (!entry.sentPrefix) {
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

    // 工具模式下 { 也可能是一段裸 JSON 调用，一并检查
    const hold = useTools ? /[<`{]/ : /</;
    const isLikelyTagPrefix = (s) => {
      // 去掉开头 '<' 和紧跟空白，判断是否可能是调用标签或 DSML
      const rest = s.slice(1).replace(/^\s*/, '');
      if (!rest) return true;
      if (/^[|｜]/.test(rest)) return true;
      const w = rest.replace(/^\/\s*/, '').toLowerCase();
      if (!w) return true;
      const stems = ['tool', 'dsml', 'invoke', 'parameter', 'arguments', 'function_calls'];
      return stems.some((k) => k.startsWith(w) || w.startsWith(k));
    };
    const takeSafe = (buf) => {
      const idx = buf.search(hold);
      if (idx === -1) return buf;
      if (idx > 0) return buf.slice(0, idx);

      const ch = buf[0];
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
        // 明确像工具/DSML 标签就一直扣到结尾（哪怕参数超 800 字也不泄漏）
        if (isLikelyTagPrefix(buf)) return '';
        // 长度够判断但仍含标记痕迹也扣住，否则放行 '<' 本身继续往后扫描
        if (buf.length < 16) return '';
        if (/DSML|tool[\s_-]?call|invoke\s+name|parameter\s+name|<\s*(?:[|｜]\s*){2}/i.test(buf.slice(0, 80))) return '';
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
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 15000);
    }

    log(`req content=${content.length}字 system=${systemRole.length}字 tools=${tools.length} useTools=${useTools} stream=${stream} ctx=${MODE}`);
    log(`  content 预览: ${JSON.stringify(content.slice(0, 180))}`);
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
        return { finalCalls, finalText: useTools ? parsed.clean : res.text };
      };

      // 分段标记守卫：<未完> 是给代理看的，不能流给客户端；标记可能被拆在两个分片里，
      // 所以末尾若是标记的前缀就先扣住，等下一个分片补全后再判断
      let segHold = '';
      const segPrefixLen = (buf) => {
        for (let n = Math.min(buf.length, SEG_MARK.length - 1); n > 0; n--) {
          if (SEG_MARK.startsWith(buf.slice(-n))) return n;
        }
        return 0;
      };

      const callOpts = {
        content,
        fullContent: flattenCompact(nonSystem),
        systemRole: systemToSend,
        sessionKey,
        signal: ac.signal,
        onText: (d, full) => {
          if (!stream) return;
          pendingText = segHold + pendingText + d;
          segHold = '';
          if (SEGMENT_CHARS > 0) {
            if (pendingText.includes(SEG_MARK)) pendingText = stripSegMark(pendingText);
            const n = segPrefixLen(pendingText);
            if (n) { segHold = pendingText.slice(-n); pendingText = pendingText.slice(0, -n); }
          }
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
          if (stream) res.write(`data: ${JSON.stringify(mk({ reasoning_content: d }))}\n\n`);
        },
      };

      let result = await chatWithGate(callOpts);
      let { finalCalls, finalText } = parseResult(result);

      // 模型偶发吐出空的 DSML/toolcall 外壳（没有任何有效参数），未向客户端发过正文/header 前自动重试一次
      if (useTools && !finalCalls.length && !finalText && !sentText && !earlyEmitted.length && /DSML|tool[\s_-]?call|invoke\s+name/i.test(result.text)) {
        log(`⚠ 模型输出了空/残缺工具调用标记（${result.text.length} 字），自动重试一次`);
        pendingText = '';
        nextHoldLog = 2000;
        const base = callOpts.fullContent || content;
        result = await chatWithGate({
          ...callOpts,
          content: `${base}\n\n[系统提示：上一轮你输出了残缺或空的工具调用标记（如空的 DSML），没有提供任何参数。请严格使用 <toolcall>{"name":"工具名","arguments":{"参数名":"参数值"}}</toolcall> 格式重新输出完整参数，不要留空！]`,
          freshSession: true,
        });
        ({ finalCalls, finalText } = parseResult(result));
      }

      // 工具调用输出过长被上游中途截断（无 usage、未闭合）时，自动要求模型精简为 6000 字内骨架重试一次，
      // 复用已发出的 earlyEmitted header/file_path，让 DSH 无感接续完成任务。
      const isTruncatedCall = (res, calls) => useTools && !calls.length && !res.usage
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
        ({ finalCalls, finalText } = parseResult(result));
      }

      // 自动续写 / 主动分段：共用同一套「上一轮文本 + usage」累计
      let continuedFrom = '';
      let accUsage = null;
      let continueCount = 0;
      const sumUsage = (a, b) => ({
        prompt_tokens: (a?.prompt_tokens || 0) + (b?.prompt_tokens || 0),
        completion_tokens: (a?.completion_tokens || 0) + (b?.completion_tokens || 0),
        total_tokens: (a?.total_tokens || 0) + (b?.total_tokens || 0),
      });

      // 主动分段：模型按要求打了 <未完> 就自动要下一段（默认关闭，ADP_SEGMENT_CHARS）
      let segCount = 0;
      while (SEGMENT_CHARS > 0 && segCount < MAX_SEGMENTS && !finalCalls.length && result.text.includes(SEG_MARK)) {
        segCount++;
        const prev = result;
        log(`↻ 模型标记「未完」，自动续第 ${segCount}/${MAX_SEGMENTS} 段（本段 ${prev.text.length} 字）`);
        if (stream) res.write(`data: ${JSON.stringify(mk({ reasoning_content: `\n\n[代理提示：内容未写完，正在自动续第 ${segCount} 段…]\n\n` }))}\n\n`);
        if (pendingText) log(`  续段前丢弃上一轮未放行的尾巴 ${pendingText.length} 字`);
        pendingText = '';
        segHold = '';
        nextHoldLog = 2000;
        const base = callOpts.fullContent || content;
        let next;
        try {
          next = await chatWithGate({
            ...callOpts,
            content: `${base}\n\n[上一段你已输出的正文末尾]\n${stripSegMark(prev.text).slice(-DRAFT_CHARS)}\n\n[系统提示：上一段你打了 ${SEG_MARK} 标记表示还没写完。现在继续输出下一段，不要重复已输出的内容；如果这是最后一段，就不要输出 ${SEG_MARK} 标记。]`,
            freshSession: true,
          });
        } catch (e) {
          log(`⚠ 续第 ${segCount} 段失败（${e?.message || e}），保留已输出内容收尾`);
          break;
        }
        continuedFrom += stripSegMark(prev.text);
        accUsage = sumUsage(accUsage, prev.usage);
        result = next;
        ({ finalCalls, finalText } = parseResult(result));
      }

      while (
        AUTO_CONTINUE > 0 && continueCount < MAX_CONTINUES && !finalCalls.length && result.text
        && (!result.usage || result.text.length >= CHUNK_MAX_CHARS)
      ) {
        continueCount++;
        const prev = result;
        log(`⚠ 正文 ${prev.text.length} 字${prev.usage ? '达到单轮上限' : '被上游截断'}，自动续写（${continueCount}/${MAX_CONTINUES}）`);
        if (stream) res.write(`data: ${JSON.stringify(mk({ reasoning_content: '\n\n[代理提示：单轮输出达到上限，正在自动续写剩余部分…]\n\n' }))}\n\n`);
        if (pendingText) log(`  续写前丢弃上一轮未放行的尾巴 ${pendingText.length} 字`);
        pendingText = '';
        segHold = '';
        nextHoldLog = 2000;
        const base = callOpts.fullContent || content;
        let next;
        try {
          next = await chatWithGate({
            ...callOpts,
            content: `${base}\n\n[上一轮你已输出的正文末尾]\n${prev.text.slice(-DRAFT_CHARS)}\n\n[系统提示：上一轮输出${prev.usage ? '达到单轮字数上限' : '被平台截断'}。现在不要重复已输出的内容，直接从断点继续输出剩余部分；如果内容已经写完，就直接结束本轮。]`,
            freshSession: true,
          });
        } catch (e) {
          log(`⚠ 自动续写第 ${continueCount} 轮失败（${e?.message || e}），保留已输出内容收尾`);
          break;
        }
        continuedFrom += prev.text;
        accUsage = sumUsage(accUsage, prev.usage);
        result = next;
        ({ finalCalls, finalText } = parseResult(result));
      }

      const usage = result.usage
        ? sumUsage(accUsage, result.usage)
        : (accUsage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
      // 上游没给 success token_stat 就说明这一轮没正常收尾（多半被截断），
      // 按 finish_reason=length 上报，客户端才能区分「答完了」和「被掐了」
      const truncated = !result.usage;
      const finishReason = finalCalls.length ? 'tool_calls' : (truncated ? 'length' : 'stop');
      if (truncated && result.text) {
        log(`⚠ 上游未返回 token_stat，正文 ${result.text.length} 字可能被截断，按 finish_reason=length 上报`);
      }

      // 调试：解析出空结果但上游确有内容时，把原文打出来（ADP_DEBUG=1 才启用）
      if (ENV.ADP_DEBUG && useTools && !finalCalls.length && !finalText && result.text) {
        log(`🔍 解析为空，原文 ${result.text.length} 字: ${JSON.stringify(result.text.slice(0, 500))}`);
      }

      log(`resp text=${continuedFrom.length + result.text.length}字 think=${result.think.length}字 calls=${finalCalls.length} clean=${finalText.length}字 usage=${usage.total_tokens} system=${systemToSend ? 'sent' : 'skip'}${continueCount ? ` 续写=${continueCount}轮` : ''}`);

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

      // 上游思考耗时过长被平台掐断，或单次工具调用输出过长中途被截断（无 token_stat / usage=0）时，
      // 不能悄悄发空 stop 或残缺工具调用，直接按上游断流报错以便客户端重试或提示用户。
      const truncatedToolCall = isTruncatedCall(result, finalCalls);
      if ((!result.text && !finalCalls.length && !result.usage) || truncatedToolCall) {
        const msg = truncatedToolCall
          ? `上游在工具调用输出到 ${result.text.length} 字时被平台截断（未闭合，无 usage），建议让模型先写骨架再分次 edit 补充`
          : result.think
            ? (result.thinkCapped
              ? '代理主动刹车：思考达到 ADP_MAX_THINK_CHARS 上限仍未出正文（控制台若开着「生成模型」的深度思考，长任务会一直这样；关掉它即可稳定出正文）'
              : result.idleTimedOut
                ? `上游思考 ${result.think.length} 字后假死（连续推送「思考已完成」空帧却不出正文），控制台关闭「生成模型」的深度思考可避免`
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
        const mergedText = continuedFrom + stripSegMark(finalText);
        return sendJson(res, 200, {
          id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: reqModel,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: finalCalls.length ? (mergedText || null) : mergedText,
              ...(result.think ? { reasoning_content: result.think } : {}),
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
          const finalN = normTail(stripSegMark(finalText));
          if (finalN.length > sentN.length && finalN.startsWith(sentN)) restClean = finalN.slice(sentN.length);
        }
        if (restClean) res.write(`data: ${JSON.stringify(mk({ content: restClean }))}\n\n`);
      } else {
        const hasMark = /DSML|tool[\s_-]?call|invoke\s+name|parameter\s+name|<\s*(?:[|｜]\s*){2}/i.test(pendingText);
        if (hasMark) {
          log(`⚠ 尾巴里还有标记但没解析出调用，已丢弃（${pendingText.length} 字）: ${JSON.stringify(pendingText.slice(0, 200))}`);
        } else {
          const tail = stripSegMark(scrubMarkup(pendingText));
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

      // 若某个提前发过 sentPrefix 的调用最终被丢弃，补上 '}' 保证 JSON 闭合不报 MALFORMED_RESPONSE
      for (let i = finalCalls.length; i < earlyEmitted.length; i++) {
        if (earlyEmitted[i]?.sentPrefix) {
          res.write(`data: ${JSON.stringify(mk({
            tool_calls: [{ index: i, function: { arguments: '}' } }],
          }))}\n\n`);
        }
      }

      res.write(`data: ${JSON.stringify({ ...mk({}, finishReason), usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    } catch (e) {
      if (e.name === 'AbortError' || ac.signal.aborted) return;
      log('chat error:', e.message);
      const errObj = e?.isRateLimit
        ? { message: e.message, type: 'rate_limit_error', code: String(e.code || '460011') }
        : { message: e.message, type: 'upstream_error', code: 'upstream_error' };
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

if (!APPKEY) {
  console.error('\n没有读到 ADP_APPKEY。');
  console.error('解决：用记事本打开 config.txt，把 ADP_APPKEY= 后面填上你的密钥。');
  console.error('密钥在平台的「应用发布 / API 密钥」页面，见 README 的「如何获取 AppKey」。\n');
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
  log(`TencentADP2API on http://${HOST}:${PORT}/v1  model=${MODEL_NAME}  ctx=${MODE}  key=${APPKEY ? 'ok' : 'MISSING'}`);
});
