#!/usr/bin/env node
/**
 * ADP → OpenAI 兼容代理（Copy 版：官方 API 体验）
 * ---------------------------------------------------------------
 * 目标：对客户端就像官方 OpenAI 接口——包括工具调用。
 *
 *   - system 提示词透传（走 ADP 的 system_role 字段）
 *   - 工具调用按官方风格流式返回：先给 name，再逐片给 arguments，最后 finish_reason=tool_calls
 *   - 正文边生成边推（遇到可能的标记先扣住，确认不是再补发）
 *   - 真实 usage
 *
 * 上下文模式（COPY_MODE）：
 *   stateless  每次新会话，客户端重发完整历史（默认，等价官方语义）
 *   session    复用服务端会话，只发最后一条
 *
 * 环境变量：ADP_APPKEY（必填）、PORT（8792）、ADP_MODEL（Copy）、PROXY_KEY、COPY_MODE
 */

import http from 'node:http';
import crypto from 'node:crypto';
import {
  extractCalls, filterUsableCalls, scrubMarkup, safePrefix,
} from './parsers.mjs';

const ENV = process.env;
const APPKEY = ENV.ADP_APPKEY || '';
const SSE_URL = ENV.ADP_SSE_URL || 'https://wss.lke.cloud.tencent.com/v1/qbot/chat/sse';
const PORT = Number(ENV.PORT || 8791);
const HOST = ENV.HOST || '127.0.0.1';
const PROXY_KEY = ENV.PROXY_KEY || '';
const MODEL_NAME = ENV.ADP_MODEL || 'deepseek-flash';
const THROTTLE = Number(ENV.ADP_THROTTLE || 5);
const MODE = (ENV.COPY_MODE || 'stateless').toLowerCase();

const sessions = new Map();
// session 模式下 system 只发一次的记录（省 token）
const systemSent = new Set();
const log = (...a) => console.log(new Date().toISOString(), ...a);

function sseSplitter() {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    const out = [];
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const ev = frame.split('\n').find((l) => l.startsWith('event:'))?.slice(6).trim() || 'message';
      const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('');
      if (data) out.push({ event: ev, data });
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
    if (!txt) continue;
    if (role === 'tool') parts.push(`[工具结果 ${m?.name || ''}]\n${txt}`);
    else if (role === 'assistant') parts.push(`[助手]\n${txt}`);
    else if (role === 'system') parts.push(`[系统]\n${txt}`);
    else parts.push(`[用户]\n${txt}`);
  }
  return parts.join('\n\n');
}

/** 工具清单（只在有 tools 时追加，不覆盖客户端自己的 system） */
function buildToolBlock(tools) {
  if (!tools?.length) return '';
  const defs = tools.map((t) => {
    const fn = t.function || t;
    const props = Object.keys(fn.parameters?.properties || {});
    const req = fn.parameters?.required || [];
    const ps = props.map((k) => (req.includes(k) ? k : k + '(可选)')).join('、');
    return `- ${fn.name}：${String(fn.description || '').slice(0, 80)}${ps ? `（参数：${ps}）` : ''}`;
  }).join('\n');
  return `\n\n可用工具（本机执行，调用后客户端会真的跑，结果会回传给你）：\n${defs}\n`
    + '\n需要调用工具时，严格用下面这一种格式，不要加别的包装、不要用代码块：\n'
    + '<toolcall>\n{"name": "工具名", "arguments": {"参数名": "参数值"}}\n</toolcall>\n'
    + '\n一次要调用多个工具就写多个 <toolcall> 块。普通对话直接回答，不要写 <toolcall>。';
}

async function chat({ content, systemRole, signal, onText, onThink, sessionKey }) {
  let sessionId = crypto.randomBytes(16).toString('hex');
  if (MODE === 'session' && sessionKey) {
    sessionId = sessions.get(sessionKey) || sessionId;
    sessions.set(sessionKey, sessionId);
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
  if (!r.ok) throw new Error(`上游 HTTP ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);

  const split = sseSplitter();
  const dec = new TextDecoder();
  let text = '';
  let think = '';
  let usage = null;
  let echoed = false;

  // 上游偶尔会"断流但不断连"：一个字节都不再推，也不关闭连接。
  // 不设超时的话客户端会永远转圈，所以这里做空闲超时，超时就把已有内容当成结果返回。
  const IDLE_MS = Number(ENV.ADP_IDLE_MS || 90000);
  const reader = r.body.getReader();
  const readChunk = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error('upstream idle timeout');
      err.code = 'IDLE';
      reject(err);
    }, IDLE_MS);
    reader.read().then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });

  let idleTimedOut = false;
  try {
    for (;;) {
      const { value, done } = await readChunk();
      if (done) break;
      const chunk = value;
      for (const { event, data } of split(dec.decode(chunk, { stream: true }))) {
      let j;
      try { j = JSON.parse(data); } catch { continue; }

      if (event === 'error') throw new Error(j?.error?.message || JSON.stringify(j).slice(0, 200));

      if (event === 'reply') {
        const c = j?.payload?.content;
        if (typeof c !== 'string' || !c) continue;
        if (!echoed) { echoed = true; if (c === content) continue; }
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
    }
  } catch (e) {
    if (e && e.code === 'IDLE') {
      idleTimedOut = true;
      log(`⚠ 上游 ${IDLE_MS}ms 没有新数据，按超时收尾（已收到 ${text.length} 字）`);
      try { await reader.cancel(); } catch { /* ignore */ }
    } else {
      throw e;
    }
  }

  return { text, think, usage, idleTimedOut };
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
    return sendJson(res, 200, { ok: true, mode: 'adp', model: MODEL_NAME, ctx: MODE, key: APPKEY ? 'present' : 'missing' });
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
    const emitted = [];       // 已发出的 tool_call: {id, name, argsLen}

    // 工具模式下 { 也可能是一段裸 JSON 调用，一并扣住
    const hold = useTools ? /[<`{]/ : /[<`]/;
    const takeSafe = (buf) => {
      const idx = buf.search(hold);
      if (idx === -1) return buf;
      if (idx > 0) return buf.slice(0, idx);
      // 以可疑字符开头：先扣着；确认不像标记才放行大部分
      if (buf.length > 800) {
        // 整段里只要出现标记痕迹（含带空格的竖线），就一直扣到结尾
        if (/DSML|tool[\s_-]?call|invoke\s+name|parameter\s+name|<\s*(?:[|｜]\s*){2}/i.test(buf)) return '';
        return buf.slice(0, buf.length - 60);
      }
      return '';
    };

    const emitCalls = (fullText) => {      if (!useTools) return;
      const parsed = extractCalls(fullText, tools);
      const calls = filterUsableCalls(parsed.calls, tools);
      calls.forEach((c, i) => {
        if (emitted[i]) return;   // 只发一次"开始"，参数等结尾统一下发
        emitted[i] = { id: c.id, name: c.function.name, argsLen: 0 };
        res.write(`data: ${JSON.stringify(pick(id, {
          tool_calls: [{ index: i, id: c.id, type: 'function', function: { name: c.function.name, arguments: '' } }],
        }))}\n\n`);
      });
    };

    if (stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(': start\n\n');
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
      const result = await chat({
        content,
        systemRole: systemToSend,
        sessionKey,
        signal: ac.signal,
        onText: (d, full) => {
          if (!stream) return;
          pendingText += d;
          const safe = takeSafe(pendingText);
          if (safe) {
            res.write(`data: ${JSON.stringify(pick(id, { content: safe }))}\n\n`);
            pendingText = pendingText.slice(safe.length);
          }
          emitCalls(full);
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

      log(`resp text=${result.text.length}字 calls=${finalCalls.length} clean=${finalText.length}字 usage=${usage.total_tokens} system=${systemToSend ? 'sent' : 'skip'}`);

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

      // 流式收尾：有工具调用时，被扣住的尾巴就是那段调用文本，绝不能当正文发出去。
      // 另外，即使没解析出调用，只要尾巴里还有标记痕迹，也整段丢弃——
      // 只删标记会留下参数里的脚本内容，那就是用户看到的"一大坨"。
      if (!finalCalls.length) {
        const hasMark = /DSML|tool[\s_-]?call|invoke\s+name|parameter\s+name|<\s*(?:[|｜]\s*){2}/i.test(pendingText);
        if (hasMark) {
          log(`⚠ 尾巴里还有标记但没解析出调用，已丢弃（${pendingText.length} 字）: ${JSON.stringify(pendingText.slice(0, 200))}`);
        } else {
          const tail = scrubMarkup(pendingText);
          if (tail) res.write(`data: ${JSON.stringify(pick(id, { content: tail }))}\n\n`);
        }
      }
      for (let i = 0; i < finalCalls.length; i++) {
        const argsStr = finalCalls[i].function.arguments || '{}';
        const cur = emitted[i];
        if (!cur) {
          res.write(`data: ${JSON.stringify(pick(id, {
            tool_calls: [{ index: i, id: finalCalls[i].id, type: 'function', function: { name: finalCalls[i].function.name, arguments: argsStr } }],
          }))}\n\n`);
          continue;
        }
        if (argsStr.length > cur.argsLen) {
          res.write(`data: ${JSON.stringify(pick(id, {
            tool_calls: [{ index: i, function: { arguments: argsStr.slice(cur.argsLen) } }],
          }))}\n\n`);
          cur.argsLen = argsStr.length;
        }
      }

      res.write(`data: ${JSON.stringify({ ...pick(id, {}, finalCalls.length ? 'tool_calls' : 'stop'), usage })}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    } catch (e) {
      if (e.name === 'AbortError') return;
      log('chat error:', e.message);
      if (stream) {
        res.write(`data: ${JSON.stringify({ error: { message: e.message, type: 'upstream_error' } })}\n\n`);
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      return sendJson(res, 502, { error: { message: e.message, type: 'upstream_error' } });
    }
  }

  sendJson(res, 404, { error: { message: 'not found' } });
});

server.listen(PORT, HOST, () => {
  log(`TencentADP2API on http://${HOST}:${PORT}/v1  model=${MODEL_NAME}  ctx=${MODE}  key=${APPKEY ? 'ok' : 'MISSING'}`);
});
