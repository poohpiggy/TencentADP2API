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

const sessions = new Map();
// session 模式下 system 只发一次的记录（省 token）
const systemSent = new Set();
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
    if (role === 'tool') parts.push(`[工具结果 ${m?.name || m?.tool_call_id || ''}]\n${txt}`);
    else if (role === 'system') parts.push(`[系统]\n${txt}`);
    else parts.push(`[用户]\n${txt}`);
  }
  return parts.join('\n\n');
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
    + '\n- 遇到复杂任务（如多文档分析、编写大文件）请拆成多轮小步推进，先完成一步或输出阶段进展，不要在单轮里一次性硬算到底。';
}

async function chat({ content, systemRole, signal, onText, onThink, sessionKey, freshSession = false }) {
  let sessionId = crypto.randomBytes(16).toString('hex');
  if (MODE === 'session' && sessionKey) {
    sessionId = (!freshSession && sessions.get(sessionKey)) || sessionId;
    // 有上限的 LRU：Map 保留插入顺序，超了删最早那条，
    // 否则长时间运行 sessions / systemSent 只增不减。
    sessions.delete(sessionKey);
    sessions.set(sessionKey, sessionId);
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value;
      sessions.delete(oldest);
      systemSent.delete(oldest);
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
  let lastActivityAt = Date.now();
  const reader = r.body.getReader();
  const activeIdleMs = () => (think && !text ? Math.min(IDLE_MS, THINK_HANG_MS) : IDLE_MS);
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
        if (typeof c !== 'string' || !c) continue;
        lastActivityAt = Date.now();
        rateLimitStreak = 0;
        think += c;
        onThink?.(c);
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
  try {
    for (;;) {
      const { value, done } = await readChunk();
      if (done) break;
      handleFrames(split(dec.decode(value, { stream: true })));
      const limit = activeIdleMs();
      if (Date.now() - lastActivityAt >= limit) throw makeIdleErr(limit);
    }
    // 冲掉解码器与 SSE 缓冲区里最后一帧（防尾部缺少 \n\n 时丢 usage/正文）
    handleFrames(split(dec.decode(), true));
  } catch (e) {
    if (e && e.code === 'IDLE') {
      idleTimedOut = true;
      log(`⚠ 上游 ${e.limit || IDLE_MS}ms 无有效内容输出，按超时收尾（正文 ${text.length} 字 / 思考 ${think.length} 字）`);
      try { await reader.cancel(); } catch { /* ignore */ }
    } else {
      throw e;
    }
  }

  return { text, think, usage, idleTimedOut };
}

/** 带全局门禁与首字前 460011 自动退避重试的 chat 包装 */
async function chatWithGate(opts) {
  const THINK_RETRIES = Number(ENV.ADP_THINK_RETRIES ?? 1);
  let emittedAny = false;
  let thinkRetries = 0;
  let curContent = opts.content;
  let freshSession = false;
  const wrapped = {
    ...opts,
    onText: (d, full) => { emittedAny = true; opts.onText?.(d, full); },
    onThink: (d) => { emittedAny = true; opts.onThink?.(d); },
  };

  for (let attempt = 0; ; attempt++) {
    await acquireSlot(opts.signal);
    try {
      const res = await chat({ ...wrapped, content: curContent, freshSession });
      // 上游偶发 0 字秒断（既无正文、无思考也无 usage），在未向客户端输出任何内容前自动重试一次
      if (!res.text && !res.think && !res.usage && !emittedAny && attempt < 1) {
        log('⚠ 上游返回空流（0 字无 usage），自动重试一次');
        continue;
      }
      // 思考过长导致平台断流或假死未吐正文时，附带思考尾部结论与精简提示自动救场重试
      if (!res.text && res.think && !res.usage && thinkRetries < THINK_RETRIES) {
        thinkRetries++;
        const reason = res.idleTimedOut ? '假死' : '断流';
        log(`⚠ 上游思考 ${res.think.length} 字后${reason}未出正文，自动救场重试（${thinkRetries}/${THINK_RETRIES}）`);
        opts.onThink?.(`\n\n[代理提示：上游思考过长${reason}未出正文，正在自动精简重试…]\n\n`);
        const base = opts.fullContent || opts.content;
        const tail = res.think.slice(-2500).trim();
        curContent = `${base}\n\n[你刚才已完成的思考草稿末尾]\n${tail}\n\n[系统提示：上一轮因思考过长被平台${reason}，未输出正文。请直接基于以上草稿，思考不超过 200 字（严禁在思考中再写完整代码），立刻输出最终正文或 <toolcall> 工具调用！]`;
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

const pick = (id, delta, finish = null) => ({
  id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: MODEL_NAME,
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

  if (url.pathname === '/v1/models') {
    return sendJson(res, 200, {
      object: 'list',
      data: [{ id: MODEL_NAME, object: 'model', created: 0, owned_by: 'tencent-adp', name: MODEL_NAME }],
    });
  }

  if ((url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions') && req.method === 'POST') {
    if (PROXY_KEY) {
      const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (t !== PROXY_KEY) return sendJson(res, 401, { error: { message: 'invalid api key' } });
    }
    if (!APPKEY) return sendJson(res, 500, { error: { message: '未配置 ADP_APPKEY' } });

    let body;
    try { body = await readBody(req); } catch { return sendJson(res, 400, { error: { message: 'bad json' } }); }

    const msgs = Array.isArray(body.messages) ? body.messages : [];
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const useTools = tools.length > 0 && String(body.tool_choice || 'auto') !== 'none';

    const clientSystem = msgs.filter((m) => m?.role === 'system').map(textOfMsg).filter(Boolean).join('\n\n');
    const systemRole = (clientSystem + (useTools ? buildToolBlock(tools) : '')).trim();

    const nonSystem = msgs.filter((m) => m?.role !== 'system');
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

      if (tailTools.length) {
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

      const firstUser = nonSystem.find((m) => m?.role === 'user');
      // 会话键：用「本次对话的第一句真人提问」而不是 body.user。
      // DSH 在不同对话里传的 user 可能是同一个值，只按 user 取键会让
      // 新对话续到旧对话的上下文上（实测串过）。
      const firstRealUser = realUser[0] || '';
      const seed = `${body.user || ''}|${firstRealUser || textOfMsg(firstUser) || 'default'}`;
      sessionKey = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);
    }

    // 实测：平台不会把 system_role 存进会话，漏发一轮模型就恢复默认人格。
    // 所以每轮都必须发，这里不做"只发一次"的优化。
    const systemToSend = systemRole;

    // 调试用：把客户端发来的 system 原文落盘，方便导入到别处
    if (ENV.COPY_DUMP_SYSTEM === '1' && systemRole) {
      try {
        const fs = await import('node:fs');
        fs.writeFileSync('system-prompt.txt', systemRole, 'utf8');
        log(`system prompt 已写入 system-prompt.txt（${systemRole.length} 字）`);
      } catch { /* 忽略 */ }
    }

    if (!content) return sendJson(res, 400, { error: { message: '没有可发送的内容' } });

    const stream = body.stream === true;
    const id = 'chatcmpl-' + crypto.randomBytes(10).toString('hex');
    const ac = new AbortController();
    req.on('close', () => ac.abort());

    // 流式状态
    let pendingText = '';     // 可能是标记开头的尾巴
    let sentText = '';        // 已经发给客户端的正文
    let nextHoldLog = 2000;   // 长工具调用参数进度日志阈值
    const allowedToolNames = new Set(tools.map((t) => (t.function || t)?.name).filter(Boolean));
    const earlyEmitted = [];  // 标准 <toolcall> 提前发出的 header: { id, name }

    // 只针对明确的标准 <toolcall>{"name":"合法工具名" 提前发 header，
    // 让 DSH 前台在写大文件/长命令的第 1 秒就能显示工具调用状态，同时零误判风险。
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
          earlyEmitted[idx] = { id: callId, name };
          res.write(`data: ${JSON.stringify(pick(id, {
            tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: '' } }],
          }))}\n\n`);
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
      res.write(`data: ${JSON.stringify({
        id, object: 'chat.completion.chunk',
        created: Math.floor(Date.now() / 1000), model: MODEL_NAME,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      })}\n\n`);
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
      const result = await chatWithGate({
        content,
        fullContent: flatten(nonSystem),
        systemRole: systemToSend,
        sessionKey,
        signal: ac.signal,
        onText: (d, full) => {
          if (!stream) return;
          pendingText += d;
          let safe;
          while ((safe = takeSafe(pendingText))) {
            res.write(`data: ${JSON.stringify(pick(id, { content: safe }))}\n\n`);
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
          if (stream) res.write(`data: ${JSON.stringify(pick(id, { reasoning_content: d }))}\n\n`);
        },
      });

      const usage = result.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      if (systemToSend) systemSent.add(sessionKey);
      const parsed = useTools ? extractCalls(result.text, tools) : { calls: [], clean: result.text };
      let finalCalls = useTools ? filterUsableCalls(parsed.calls, tools) : [];
      // 兜底：标准解析没出东西，但正文里明明有 DSML 参数，就宽松抓一遍
      if (useTools && !finalCalls.length && /DSML/i.test(result.text)) {
        const loose = looseDsmlCalls(result.text, tools);
        if (loose.length) {
          log(`⚠ 标准解析失败，兜底抓到 ${loose.length} 个调用`);
          finalCalls = filterUsableCalls(loose, tools);
        }
      }
      const finalText = useTools ? parsed.clean : result.text;

      // 调试：解析出空结果但上游确有内容时，把原文打出来（ADP_DEBUG=1 才启用）
      if (ENV.ADP_DEBUG && useTools && !finalCalls.length && !finalText && result.text) {
        log(`🔍 解析为空，原文 ${result.text.length} 字: ${JSON.stringify(result.text.slice(0, 500))}`);
      }

      log(`resp text=${result.text.length}字 think=${result.think.length}字 calls=${finalCalls.length} clean=${finalText.length}字 usage=${usage.total_tokens} system=${systemToSend ? 'sent' : 'skip'}`);

      // 上游思考耗时过长被平台掐断时，往往只吐了 think、正文为 0 且没有 token_stat；
      // 不能悄悄发空 stop 让客户端以为正常结束，直接按上游断流报错以便客户端重试或提示用户。
      if (!result.text && !finalCalls.length && !result.usage) {
        const msg = result.think
          ? `上游思考 ${result.think.length} 字后被平台断流，未输出正文（可能是单轮上下文过大或推理耗时超平台上限，可发「继续」或精简上下文重试）`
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
        return sendJson(res, 200, {
          id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: MODEL_NAME,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: finalCalls.length ? (finalText || null) : finalText,
              ...(result.think ? { reasoning_content: result.think } : {}),
              ...(finalCalls.length ? { tool_calls: finalCalls } : {}),
            },
            finish_reason: finalCalls.length ? 'tool_calls' : 'stop',
          }],
          usage,
        });
      }

      // 流式收尾：有工具调用时，被扣住的尾巴主要是调用文本，不能原样发出去；
      // 但如果 finalText 比已发正文更长（例如调用前有普通句子被扣住），只补发干净的差额部分。
      // 没解析出调用但尾巴仍有标记痕迹时整段丢弃，避免残缺脚本糊到聊天里。
      if (finalCalls.length) {
        if (finalText && finalText.length > sentText.length && finalText.startsWith(sentText)) {
          const restClean = finalText.slice(sentText.length);
          if (restClean) res.write(`data: ${JSON.stringify(pick(id, { content: restClean }))}\n\n`);
        }
      } else {
        const hasMark = /DSML|tool[\s_-]?call|invoke\s+name|parameter\s+name|<\s*(?:[|｜]\s*){2}/i.test(pendingText);
        if (hasMark) {
          log(`⚠ 尾巴里还有标记但没解析出调用，已丢弃（${pendingText.length} 字）: ${JSON.stringify(pendingText.slice(0, 200))}`);
        } else {
          const tail = scrubMarkup(pendingText);
          if (tail) res.write(`data: ${JSON.stringify(pick(id, { content: tail }))}\n\n`);
        }
      }
      // 收尾补发已校验的 tool_calls：若标准 <toolcall> 已提前发过同名 header，直接复用其 id 补发参数
      for (let i = 0; i < finalCalls.length; i++) {
        const argsStr = finalCalls[i].function.arguments || '{}';
        const early = earlyEmitted[i];
        if (early && early.name === finalCalls[i].function.name) {
          res.write(`data: ${JSON.stringify(pick(id, {
            tool_calls: [{ index: i, function: { arguments: argsStr } }],
          }))}\n\n`);
        } else {
          res.write(`data: ${JSON.stringify(pick(id, {
            tool_calls: [{ index: i, id: finalCalls[i].id, type: 'function', function: { name: finalCalls[i].function.name, arguments: '' } }],
          }))}\n\n`);
          res.write(`data: ${JSON.stringify(pick(id, {
            tool_calls: [{ index: i, function: { arguments: argsStr } }],
          }))}\n\n`);
        }
      }

      res.write(`data: ${JSON.stringify({ ...pick(id, {}, finalCalls.length ? 'tool_calls' : 'stop'), usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    } catch (e) {
      if (e.name === 'AbortError') return;
      log('chat error:', e.message);
      const errObj = e?.isRateLimit
        ? { message: e.message, type: 'rate_limit_error', code: String(e.code || '460011') }
        : { message: e.message, type: 'upstream_error' };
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
    }
  }

  sendJson(res, 404, { error: { message: 'not found' } });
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
