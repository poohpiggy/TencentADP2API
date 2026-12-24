import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adp2api-reg-'));
fs.mkdirSync(scratchDir, { recursive: true });
fs.copyFileSync(path.join(repoDir, 'tencent-adp-2api.mjs'), path.join(scratchDir, 'tencent-adp-2api.mjs'));
fs.copyFileSync(path.join(repoDir, 'parsers.mjs'), path.join(scratchDir, 'parsers.mjs'));

// 1) 正则与前缀拦截单测（从源文件提取同名常量表达式确保测到真实实现）
const src = fs.readFileSync(path.join(repoDir, 'tencent-adp-2api.mjs'), 'utf8');
const blockMatch = src.match(/const PROMISE_RETRIES =[\s\S]*?const isActionPromiseOnly =[\s\S]*?\n\};/);
assert.ok(blockMatch, 'found promise regex block');
const ENV = {};
const fn = new Function('ENV', `${blockMatch[0]}\nreturn { PROMISE_RETRIES, PROMISE_HEAD_CH, PROMISE_PREFIX_RE, PROMISE_START_RE, isActionPromiseOnly };`);
const { PROMISE_RETRIES, PROMISE_HEAD_CH, PROMISE_PREFIX_RE, PROMISE_START_RE, isActionPromiseOnly } = fn(ENV);

assert.equal(PROMISE_RETRIES, 2, 'default PROMISE_RETRIES should be 2');

const positives = [
  '正在确认工作目录与本机环境（Node / 无头浏览器是否可用于后续自检），随后开始编写体素场景文件。',
  '正在把内容写入 hello.txt，请稍候。',
  '我将先确认工作目录与环境。',
  '我会先查看当前目录，然后再创建文件。',
  '我正在查看工作目录与环境配置。',
  '好的，那我先检查一下当前目录。',
  '收到，我先确认一下工作目录。',
  '请稍候，我正在检查工作目录。',
  '稍等，我马上查看项目文件。',
  '下面我将先查看文件结构，再开始编写。',
  '下一步我来运行测试验证效果。',
  '正在为您使用工具检查环境。',
  '正在通过命令行确认 Node 环境。',
  '正在调用工作目录工具确认路径。',
  '我先为你设计并搭建体素场景。',
  '正在规划体素场景结构并确认环境，请稍候。',
  '让我先查看一下当前工作目录。',
  '首先确认一下项目目录和文件结构。',
  '好，现在就开始编写 HTML 文件。',
  '没问题，我这就去读取配置文件并检查问题。',
  '我现在需要先把旧代码读取出来排查一下。',
];
for (const s of positives) {
  assert.equal(isActionPromiseOnly(s), true, `Expected promise match: ${s}`);
  // 模拟逐字流式到达，验证前 40 字内不泄露
  for (let len = 1; len <= Math.min(40, s.length); len++) {
    const sub = s.slice(0, len);
    const held = len <= 8
      ? PROMISE_HEAD_CH.test(sub)
      : (PROMISE_START_RE.test(sub) || (len <= 40 && PROMISE_PREFIX_RE.test(sub)));
    assert.equal(held, true, `Expected streaming prefix held at len=${len}: ${sub}`);
  }
}

const negatives = [
  '正在运行的是 Vite 开发服务器。',
  '正在使用的是 Node.js 22。',
  '正在查看的是 README.md 文件。',
  '我已经将体素场景写入 index.html，包含光照与交互控制。',
  '我已完成创建，文件位于 E:/Projects/voxel.html。',
  '好的，请问你想把这个文件保存在哪个目录？',
  '好的，关于体素艺术的原理，主要是通过三维网格渲染。',
  '你可以先运行 npm test 查看测试结果。',
  '可以查看 docs/tool-calling.md 了解细节。',
  '我先简要介绍一下这个项目的目录结构。',
  '我先回答你的第一个问题。',
  '我确认过了，这是正常现象。',
  '我正在把这个问题讲清楚，你可以查看文档。',
  '好用的查看工具推荐如下。',
  '收到后请及时确认文件状态。',
  '明确一下需求范围再继续。',
  '好的，现在来看看截图：\n![截图](file:///C:/a/shot.png)',
];
for (const s of negatives) {
  assert.equal(isActionPromiseOnly(s), false, `Expected NOT promise: ${s}`);
}

// ReDoS 压测
const t0 = Date.now();
const evil = '我正在为您把' + 'abcdefghij'.repeat(20) + '！！！';
isActionPromiseOnly(evil);
PROMISE_PREFIX_RE.test(evil);
assert.ok(Date.now() - t0 < 50, 'regex should evaluate in <50ms');
console.log('Unit tests passed:', positives.length, 'positives,', negatives.length, 'negatives');

// 2) 端到端 Mock 上游 + 独立端口代理测试
let upstreamHandler = null;
const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const plan = upstreamHandler(body);
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (plan.rawFrames) {
      for (const f of plan.rawFrames) res.write(f);
      return res.end();
    }
    // 首条回显帧
    res.write(`event: reply\ndata: ${JSON.stringify({ payload: { content: body.content, is_final: true } })}\n\n`);
    if (plan.think) {
      res.write(`event: thought\ndata: ${JSON.stringify({ payload: { content: plan.think } })}\n\n`);
    }
    for (const chunk of plan.chunks) {
      res.write(`event: reply\ndata: ${JSON.stringify({ payload: { content: chunk, is_final: false } })}\n\n`);
    }
    if (plan.isFinal !== false) {
      res.write(`event: reply\ndata: ${JSON.stringify({ payload: { content: '', is_final: true } })}\n\n`);
    }
    if (plan.usage !== false) {
      res.write(`event: token_stat\ndata: ${JSON.stringify({
        payload: {
          status_summary: 'success',
          token_count: 5705,
          procedures: [{ input_count: 5500, output_count: 205 }],
        },
      })}\n\n`);
    }
    res.end();
  });
});

await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upstreamPort = upstream.address().port;

const proxyPort = 18849;
const proxy = spawn(process.execPath, [path.join(scratchDir, 'tencent-adp-2api.mjs')], {
  cwd: scratchDir,
  env: {
    ...process.env,
    PORT: String(proxyPort),
    HOST: '127.0.0.1',
    ADP_MODELS: 'minimax-m4-highspeed=dummy_key_123456',
    ADP_MODEL: 'minimax-m4-highspeed',
    COPY_MODE: 'session',
    ADP_RETRY_BASE_MS: '10',
    ADP_SSE_URL: `http://127.0.0.1:${upstreamPort}/sse`,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let proxyLogs = '';
proxy.stdout.on('data', (d) => (proxyLogs += d.toString()));
proxy.stderr.on('data', (d) => (proxyLogs += d.toString()));

await new Promise((resolve, reject) => {
  const deadline = Date.now() + 5000;
  const poll = async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${proxyPort}/healthz`);
      if (r.ok) return resolve();
    } catch {}
    if (Date.now() > deadline) return reject(new Error('proxy start timeout: ' + proxyLogs));
    setTimeout(poll, 50);
  };
  poll();
});

const tools = [
  { type: 'function', function: { name: 'working_directory', description: 'Get cwd', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'write', description: 'Write file', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } } },
];

async function callProxyRaw({ stream = true, messages, useTools = true, customTools = null }) {
  const r = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'minimax-m4-highspeed', stream, ...(useTools ? { tools: customTools || tools } : {}), messages }),
  });
  if (!stream) return { status: r.status, body: await r.json() };
  const txt = await r.text();
  let content = '';
  let reasoning = '';
  let finish = null;
  let error = null;
  let usage = null;
  const toolCalls = new Map();
  for (const frame of txt.split('\n\n')) {
    const line = frame.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') continue;
    const j = JSON.parse(payload);
    if (j.error) error = j.error;
    if (j.usage) usage = j.usage;
    const ch = j.choices?.[0];
    if (!ch) continue;
    if (ch.finish_reason) finish = ch.finish_reason;
    if (ch.delta?.content) content += ch.delta.content;
    if (ch.delta?.reasoning_content) reasoning += ch.delta.reasoning_content;
    for (const tc of ch.delta?.tool_calls || []) {
      const cur = toolCalls.get(tc.index) || { name: '', arguments: '' };
      if (tc.function?.name) cur.name += tc.function.name;
      if (tc.function?.arguments) cur.arguments += tc.function.arguments;
      toolCalls.set(tc.index, cur);
    }
  }
  return { status: r.status, content, reasoning, finish, error, usage, toolCalls: [...toolCalls.values()] };
}

async function callProxy({ stream = true, prompt = '设计体素场景' }) {
  const res = await callProxyRaw({
    stream,
    messages: [
      { role: 'system', content: 'You are a helpful coding assistant.' },
      { role: 'user', content: prompt },
    ],
  });
  return stream ? res : res.body;
}

try {
  // Scenario 1: Double action promise (stream=true), recovers on Retry 2
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) return { think: 'thinking1', chunks: ['我将先确认工作目录与环境，随后开始编写体素场景文件。'] };
      if (reqs.length === 2) return { think: 'thinking2', chunks: ['正在确认工作目录与本机环境（Node / 无头浏览器是否可用于后续自检），随后开始编写体素场景文件。'] };
      return { think: 'thinking3', chunks: ['<toolcall>\n{"name":"working_directory","arguments":{}}\n</toolcall>'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景1' });
    assert.equal(reqs.length, 3, 'Should run initial + 2 retries');
    assert.equal(new Set(reqs.map((r) => r.session_id)).size, 3, 'Each retry must use a fresh session_id');
    assert.ok(reqs[1].system_role.includes('【紧急纠偏】'), 'Retry 1 must reinforce system_role');
    assert.ok(reqs[2].content.includes('第 2 次纠偏'), 'Retry 2 must note 2nd correction');
    assert.ok(reqs[2].content.includes('working_directory'), 'Retry must list available tools');
    assert.equal(res.content, '', 'Intermediate promises must NOT leak to client');
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, 'working_directory');
  }

  // Scenario 2: Non-streaming double promise, recovers on Retry 2
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length <= 2) return { chunks: ['正在确认工作目录与本机环境，请稍候。'] };
      return { chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"a.html","content":"<html/>"}}</toolcall>'] };
    };
    const res = await callProxy({ stream: false, prompt: '帮我做一个体素场景2' });
    assert.equal(reqs.length, 3);
    assert.equal(res.choices[0].finish_reason, 'tool_calls');
    assert.equal(res.choices[0].message.tool_calls[0].function.name, 'write');
  }

  // Scenario 3: Exhaust all retries -> still flushes final text cleanly
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      return { chunks: ['正在确认工作目录与本机环境，请稍候。'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景3' });
    assert.equal(reqs.length, 3, 'initial + 2 retries');
    assert.equal(res.finish, 'stop');
    assert.equal(res.content, '正在确认工作目录与本机环境，请稍候。');
  }

  // Scenario 4: Normal Q&A negative cases (0 retries)
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      return { chunks: ['正在运行的是 Vite 开发服务器。'] };
    };
    const res = await callProxy({ stream: true, prompt: '现在运行的是什么服务？' });
    assert.equal(reqs.length, 1);
    assert.equal(res.finish, 'stop');
    assert.equal(res.content, '正在运行的是 Vite 开发服务器。');
  }

  // Scenario 5: Promise followed by <toolcall> in same turn (0 retries)
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      return { chunks: ['我先确认工作目录。\n\n', '<toolcall>{"name":"working_directory","arguments":{}}</toolcall>'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景5' });
    assert.equal(reqs.length, 1);
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.content, '我先确认工作目录。');
    assert.equal(res.toolCalls[0].name, 'working_directory');
  }

  // Scenario 6: Promise -> Retry 1 produces degenerate shell -> retryShellOrMark recovers!
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) return { chunks: ['正在确认工作目录与环境。'] };
      if (reqs.length === 2) return { chunks: ['{"name":"write","arguments":{"name":"write","arguments":{}}}'] };
      return { chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"v.html","content":"ok"}}</toolcall>'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景6' });
    assert.equal(reqs.length, 3);
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.toolCalls[0].name, 'write');
  }

  // Scenario 7: Truncated <toolcall> (no earlyEmitted) -> truncated retry outputs promise -> retryActionPromises recovers!
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) {
        return {
          usage: false,
          isFinal: false,
          chunks: ['<toolcall name="write">{"file_path":"big.html","content":"' + 'x'.repeat(600)],
        };
      }
      if (reqs.length === 2) return { chunks: ['正在把内容写入 big.html，请稍候。'] };
      return { chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"big.html","content":"<html></html>"}}</toolcall>'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景7' });
    assert.equal(reqs.length, 3);
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.toolCalls[0].name, 'write');
  }

  // Scenario 8: Truncated <toolcall> WITH earlyEmitted -> truncated retry outputs promise -> CALL_CONTINUE retries once, still promise -> closes early JSON cleanly with length
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) {
        return {
          usage: false,
          isFinal: false,
          chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"big.html","content":"' + 'x'.repeat(600)],
        };
      }
      return { chunks: ['正在把内容写入 big.html，请稍候。'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景8' });
    assert.equal(reqs.length, 3, 'truncated retry + CALL_CONTINUE retry must both run');
    assert.equal(res.finish, 'length');
    assert.doesNotThrow(() => JSON.parse(res.toolCalls[0].arguments));
  }

  // Scenario 9: Character-by-character streaming for double promise + negative Q&A
  {
    const splitChars = (s) => [...s];
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) return { chunks: splitChars('好的，我现在正在为您检查工作目录与环境。') };
      if (reqs.length === 2) return { chunks: splitChars('正在确认工作目录与本机环境（Node / 无头浏览器是否可用于后续自检），随后开始编写体素场景文件。') };
      return { chunks: splitChars('<toolcall>{"name":"working_directory","arguments":{}}</toolcall>') };
    };
    const res = await callProxy({ stream: true, prompt: '帮我做一个体素场景9' });
    assert.equal(reqs.length, 3);
    assert.equal(res.content, '');
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.toolCalls[0].name, 'working_directory');
  }

  {
    const splitChars = (s) => [...s];
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      return { chunks: splitChars('好的，关于体素艺术的原理，主要是通过三维网格渲染。') };
    };
    const res = await callProxy({ stream: true, prompt: '体素艺术是什么原理？' });
    assert.equal(reqs.length, 1);
    assert.equal(res.finish, 'stop');
    assert.equal(res.content, '好的，关于体素艺术的原理，主要是通过三维网格渲染。');
  }

  // Scenario 11: Nested payload.error 460502 returns readable error instead of raw JSON
  {
    upstreamHandler = () => ({
      rawFrames: [
        'event: error\ndata: {"type":"error","payload":{"error":{"code":460502,"message":"抱歉，您这个问题我暂时无法回答，建议您换一个问题试试呢！"},"request_id":"req1"}}\n\n',
      ],
    });
    const res = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '测试460502安全拦截' }],
    });
    assert.ok(res.error, 'should emit error');
    assert.equal(res.error.code, '460502');
    assert.ok(res.error.message.includes('触发腾讯 ADP 平台内容安全审核'));
    assert.ok(!res.error.message.includes('"payload"'), 'must not leak raw JSON');
  }

  // Scenario 12: Nested payload.error 460011 triggers rate-limit retry and recovers
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) {
        return {
          rawFrames: [
            'event: error\ndata: {"type":"error","payload":{"error":{"code":460011,"message":"超出并发数限制"}}}\n\n',
          ],
        };
      }
      return { chunks: ['限流重试成功。'] };
    };
    const res = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '测试嵌套460011重试' }],
    });
    assert.equal(reqs.length, 2);
    assert.equal(res.content, '限流重试成功。');
  }

  // Scenario 13: Turn 2 reuses Turn 1 session_id; new conversation with identical Turn-1 prompt resets session_id & stays isolated
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      return { chunks: ['好的，收到。'] };
    };
    const prompt = '一模一样的开场白测试';
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: prompt }] });
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: prompt },
        { role: 'assistant', content: '好的，收到。' },
        { role: 'user', content: '第二轮继续' },
      ],
    });
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: prompt }] });
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: prompt },
        { role: 'assistant', content: '好的，收到。' },
        { role: 'user', content: '第二轮继续' },
      ],
    });
    assert.equal(reqs.length, 4);
    assert.equal(reqs[0].session_id, reqs[1].session_id, 'Turn 2 must reuse Turn 1 session_id');
    assert.notEqual(reqs[0].session_id, reqs[2].session_id, 'New chat Turn 1 must not reuse prior session_id');
    assert.notEqual(reqs[0].session_id, reqs[3].session_id, 'Same-opening branch Turn 2 must stay isolated from prior chat');
  }

  // Scenario 14: Turn 2 upstream error clears session_id so Turn 3 re-seeds compact history
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 2) {
        return {
          rawFrames: [
            'event: error\ndata: {"type":"error","payload":{"error":{"code":460502,"message":"抱歉"}}}\n\n',
          ],
        };
      }
      return { chunks: ['已恢复。'] };
    };
    const p = '错误后清除旧会话测试';
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: p }] });
    const eRes = await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: p },
        { role: 'assistant', content: '已恢复。' },
        { role: 'user', content: '引发错误' },
      ],
    });
    assert.equal(eRes.status, 502);
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: p },
        { role: 'assistant', content: '已恢复。' },
        { role: 'user', content: '引发错误' },
        { role: 'user', content: '换个安全问法继续' },
      ],
    });
    assert.equal(reqs.length, 3);
    assert.equal(reqs[0].session_id, reqs[1].session_id);
    assert.notEqual(reqs[1].session_id, reqs[2].session_id, 'Error must clear poisoned session_id');
    assert.ok(reqs[2].content.includes(p), 'Recovery turn must re-seed compact history');
  }

  // Scenario 15: Orphan </toolcall> with multiple tool calls (streaming & non-streaming) must be stripped
  {
    for (const st of [true, false]) {
      upstreamHandler = () => ({
        chunks: [
          '</toolcall>\n',
          '<toolcall>{"name":"working_directory","arguments":{}}</toolcall>\n',
          '<toolcall>{"name":"write","arguments":{"file_path":"game_src/build.mjs","content":"console.log(1)"}}</toolcall>\n',
          '</toolcall>',
        ],
      });
      const res = await callProxyRaw({
        stream: st,
        messages: [{ role: 'user', content: `测试孤立闭合标签 stream=${st}` }],
      });
      const content = st ? res.content : (res.body.choices[0].message.content || '');
      const tcs = st ? res.toolCalls : res.body.choices[0].message.tool_calls;
      assert.equal(tcs.length, 2);
      assert.equal(content, '', `Orphan </toolcall> leaked in stream=${st}: ${content}`);
    }
  }

  // Scenario 16: Wrapped outer <toolcall>...</toolcall> around inner calls must not leak outer shell
  {
    upstreamHandler = () => ({
      chunks: [
        '<toolcall>\n',
        '<toolcall>{"name":"working_directory","arguments":{}}</toolcall>\n',
        '<toolcall>{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}</toolcall>\n',
        '</toolcall>',
      ],
    });
    const res = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '测试外层重复<toolcall>包裹' }],
    });
    assert.equal(res.toolCalls.length, 2);
    assert.equal(res.content, '');
  }

  // Scenario 17: Leading/trailing </task_done> stripped cleanly; standalone </task_done> triggers retry
  {
    for (const st of [true, false]) {
      upstreamHandler = () => ({
        chunks: ['<task_done>\n构建成功，已生成单文件 HTML。\n</task_done>'],
      });
      const res = await callProxyRaw({
        stream: st,
        messages: [{ role: 'user', content: `测试task_done外壳 stream=${st}` }],
      });
      const content = st ? res.content : res.body.choices[0].message.content;
      assert.equal(content, '构建成功，已生成单文件 HTML。');
    }

    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) return { chunks: ['</task_done>'] };
      return { chunks: ['构建成功，产物已输出到 dist/index.html。'] };
    };
    const res2 = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '测试纯</task_done>自动重试' }],
    });
    assert.equal(reqs.length, 2);
    assert.equal(res2.finish, 'stop');
    assert.equal(res2.content, '构建成功，产物已输出到 dist/index.html。');
  }

  // Scenario 18: 裸 <toolcall> / </toolcall> 标签一律剥掉，反引号包住的原样保留
  {
    upstreamHandler = () => ({
      chunks: ['我会输出 <toolcall> 和 `</toolcall>` 包裹块，以及 `</task_done>` 示例。'],
    });
    const res = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '解释你怎么调工具' }],
    });
    assert.equal(res.toolCalls.length, 0);
    assert.ok(!res.content.includes('<toolcall>'), `Bare <toolcall> stripped: ${res.content}`);
    assert.ok(res.content.includes('`</toolcall>`'), `Backticked </toolcall> preserved: ${res.content}`);
    assert.ok(res.content.includes('`</task_done>`'), `Backticked </task_done> preserved: ${res.content}`);

    upstreamHandler = () => ({
      chunks: ['我会输出 <toolcall> 块，结尾没有 </toolcall> 闭合。'],
    });
    const res2 = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '解释你怎么调工具2' }],
    });
    assert.equal(res2.toolCalls.length, 0);
    assert.ok(!res2.content.includes('<toolcall>'), `Bare <toolcall> stripped: ${res2.content}`);
    assert.ok(!res2.content.includes('</toolcall>'), `Bare </toolcall> stripped: ${res2.content}`);
    assert.ok(res2.content.includes('我会输出') && res2.content.includes('闭合。'), `Surrounding prose kept: ${res2.content}`);
  }

  // Scenario 19: </final_response> <success>true</success> </task_done> stripped in tool-calls, prose, and standalone retry
  {
    for (const st of [true, false]) {
      upstreamHandler = () => ({
        chunks: [
          '<toolcall>{"name":"working_directory","arguments":{}}</toolcall>\n',
          '</final_response> <success>true</success> </task_done>',
        ],
      });
      const r1 = await callProxyRaw({
        stream: st,
        messages: [{ role: 'user', content: `测试final_response外壳+工具 stream=${st}` }],
      });
      const c1 = st ? r1.content : (r1.body.choices[0].message.content || '');
      const t1 = st ? r1.toolCalls : r1.body.choices[0].message.tool_calls;
      assert.equal(t1.length, 1);
      assert.equal(c1, '');

      upstreamHandler = () => ({
        chunks: ['全部修复已完成，测试通过。\n</final_response> <success>true</success> </task_done>'],
      });
      const r2 = await callProxyRaw({
        stream: st,
        messages: [{ role: 'user', content: `测试final_response外壳+正文 stream=${st}` }],
      });
      const c2 = st ? r2.content : r2.body.choices[0].message.content;
      assert.equal(c2.trim(), '全部修复已完成，测试通过。');
      assert.ok(!/final_response|success|task_done/.test(c2));
    }

    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) return { chunks: ['</final_response> <success>true</success> </task_done>'] };
      return { chunks: ['已核对完毕。'] };
    };
    const r3 = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '测试纯final_response外壳自动重试' }],
    });
    assert.equal(reqs.length, 2);
    assert.equal(r3.content, '已核对完毕。');
  }

  // Scenario 20: Tool-channel hallucination refusal ("工具不存在 / 执行通道不可用") held & rescued
  {
    for (const st of [true, false]) {
      const reqs = [];
      upstreamHandler = (body) => {
        reqs.push(body);
        if (reqs.length === 1) {
          return {
            chunks: [
              '本轮未能落地修复：执行通道不可用\n\n我准备立即定位并修掉这个卡顿，但本轮所有命令与文件读写通道（列目录、读文件、检索代码、写文件）连续报「工具不存在」，因此代码未能修改。',
            ],
          };
        }
        return { chunks: ['<toolcall>{"name":"working_directory","arguments":{}}</toolcall>'] };
      };
      const res = await callProxyRaw({
        stream: st,
        messages: [
          { role: 'user', content: `修复游戏卡顿 stream=${st}` },
          { role: 'assistant', content: '好的' },
          { role: 'user', content: '工具存在，重试' },
        ],
      });
      assert.equal(reqs.length, 2);
      assert.ok(reqs[0].content.includes('[协议提醒：'), 'Turn 2+ must carry protocol anchor');
      assert.ok(reqs[1].system_role.includes('【紧急纠偏】'), 'Refusal retry must reinforce system_role');
      const content = st ? res.content : (res.body.choices[0].message.content || '');
      const tcs = st ? res.toolCalls : res.body.choices[0].message.tool_calls;
      assert.equal(content, '');
      assert.equal(tcs.length, 1);
    }
  }

  // Scenario 21: Upstream 400400 auto-recovers with fresh session_id and compacted fullContent
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 2) {
        return {
          rawFrames: [
            'event: error\ndata: {"type":"error","payload":{"error":{"code":400400,"message":"模型请求失败，请稍后重试或清空历史对话后重试。"}}}\n\n',
          ],
        };
      }
      return { chunks: ['<toolcall>{"name":"working_directory","arguments":{}}</toolcall>'] };
    };
    const p = '400400自动换新会话测试';
    await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: p }],
    });
    assert.ok(!reqs[0].content.includes('[协议提醒：'), 'Turn 1 must stay clean');

    const r2 = await callProxyRaw({
      stream: true,
      messages: [
        { role: 'user', content: p },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'working_directory', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', name: 'working_directory', content: 'E:/tmp' },
      ],
    });
    assert.equal(reqs.length, 3, '400400 must trigger 1 silent fresh-session retry');
    assert.notEqual(reqs[1].session_id, reqs[2].session_id, '400400 retry must use new session_id');
    assert.ok(reqs[2].content.includes(p), '400400 retry must seed compacted fullContent');
    assert.ok(reqs[2].content.includes('[协议提醒：'), '400400 retry must retain protocol anchor');
    assert.equal(r2.error, null);
    assert.equal(r2.finish, 'tool_calls');
    assert.equal(r2.toolCalls.length, 1);
  }

  // Scenario 22: Image-only HTTP hosting (/_img/) while ordinary file links stay untouched (stream & non-stream, tools & no-tools)
  {
    const imgDir = path.join(scratchDir, 'img-assets');
    const spacedDir = path.join(imgDir, 'spaced dir');
    const subDir = path.join(imgDir, 'sub');
    const outsideDir = path.join(scratchDir, 'outside-assets');
    fs.mkdirSync(spacedDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const webpBytes = Buffer.from('524946461a0000005745425056503820', 'hex');
    const pngPath = path.join(imgDir, 'shot-fire.png');
    const spacedWebpPath = path.join(spacedDir, 'photo (1).webp');
    const htmlPath = path.join(imgDir, 'index.html');
    const jsPath = path.join(imgDir, 'app.mjs');
    const txtPath = path.join(imgDir, 'note.txt');
    const svgPath = path.join(imgDir, 'icon.svg');
    const outsideImg = path.join(outsideDir, 'ext.png');
    const outsideHtml = path.join(outsideDir, 'report.html');

    fs.writeFileSync(pngPath, pngBytes);
    fs.writeFileSync(spacedWebpPath, webpBytes);
    fs.writeFileSync(htmlPath, '<!doctype html><h1>ok</h1>');
    fs.writeFileSync(jsPath, 'export const ok = 1;\n');
    fs.writeFileSync(txtPath, 'plain text');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    fs.writeFileSync(outsideImg, pngBytes);
    fs.writeFileSync(outsideHtml, '<h1>External Report</h1>');

    const toFileUrl = (p) => 'file:///' + p.replace(/\\/g, '/').replace(/ /g, '%20');
    const expectedRawPng = pngPath.replace(/\\/g, '\\');

    for (const [st, useTools] of [[true, true], [false, true], [true, false]]) {
      upstreamHandler = () => ({
        chunks: [
          '好的，预览如下！\n1. ![燃烧',
          `油桶](${toFileUrl(pngPath)})\n2. ![带空格`,
          `括号](${spacedWebpPath})\n3. ![相对`,
          '路径](shot-fire.png)\n',
          `4. ![外部图](${toFileUrl(outsideImg)})\n`,
          `5. 普通文件链接不转HTTP：[index.html](${toFileUrl(htmlPath)}) 与 [\`app`,
          `.mjs\`](${toFileUrl(jsPath)}#L1-L2) 与 [外部报告](${toFileUrl(outsideHtml)}) 与 [sub](${toFileUrl(subDir)})\n`,
          `6. 行内代码示例 \`![代码](${toFileUrl(pngPath)})\`\n`,
          '7. 跨chunk未闭合行内 `前',
          `![仍算代码](${toFileUrl(pngPath)})\`\n`,
          `8. 不存在/非图标签：![不存在](missing.png) ![文本](${txtPath}) ![矢量](${svgPath})`,
        ],
      });
      const res = await callProxyRaw({
        stream: st,
        useTools,
        messages: [
          { role: 'system', content: `Current working directory: ${imgDir}` },
          { role: 'user', content: `展示截图与文件 stream=${st} tools=${useTools} ${expectedRawPng}` },
        ],
      });
      const content = st ? res.content : res.body.choices[0].message.content;
      const urls = [...content.matchAll(/http:\/\/127\.0\.0\.1:18849\/_img\/[0-9a-f]{32}\.[a-z]+/g)].map((m) => m[0]);
      assert.equal(urls.length, 4, `Expected 4 /_img/ URLs for stream=${st} tools=${useTools}, got: ${content}`);
      assert.ok(urls[0].endsWith('.png'));
      assert.ok(urls[1].endsWith('.webp'));
      assert.equal(urls[2], urls[0], 'Relative shot-fire.png must share canonical URL');
      assert.ok(urls[3].endsWith('.png'));

      // 普通文件链接绝不改写成 HTTP，并剥掉 file:/// 还原成客户端可点芯片（工作区内用相对路径、工作区外用裸路径）
      assert.ok(!/\/_(?:ws|file)\//.test(content), `Must not host files as /_ws/ or /_file/: ${content}`);
      assert.ok(content.includes('[index.html](index.html)'), `Expected relative index.html link, got: ${content}`);
      assert.ok(content.includes('[`app.mjs`](app.mjs#L1-L2)'), `Expected relative app.mjs#L1-L2 link, got: ${content}`);
      assert.ok(content.includes(`[外部报告](${outsideHtml.replace(/\\/g, '/')})`), `Expected bare outsideHtml path, got: ${content}`);
      assert.ok(content.includes('[sub](sub)'), `Expected relative sub link, got: ${content}`);

      // 代码段、不存在路径、非图片扩展均不被改写
      assert.ok(content.includes(`\`![代码](${toFileUrl(pngPath)})\``));
      assert.ok(content.includes(`\`前![仍算代码](${toFileUrl(pngPath)})\``));
      assert.ok(content.includes('![不存在](missing.png)'));
      assert.ok(content.includes(`![文本](${txtPath})`));
      assert.ok(content.includes(`![矢量](${svgPath})`));

      const rPng = await fetch(urls[0]);
      assert.equal(rPng.status, 200);
      assert.equal(rPng.headers.get('content-type'), 'image/png');
      assert.equal(rPng.headers.get('x-content-type-options'), 'nosniff');
      assert.deepEqual(Buffer.from(await rPng.arrayBuffer()), pngBytes);

      const rWebp = await fetch(urls[1]);
      assert.equal(rWebp.status, 200);
      assert.equal(rWebp.headers.get('content-type'), 'image/webp');
      assert.deepEqual(Buffer.from(await rWebp.arrayBuffer()), webpBytes);
    }

    // 工具调用前图片对齐
    upstreamHandler = () => ({
      chunks: [
        `先展示参考图：![参考](${toFileUrl(outsideImg)})\n`,
        '<toolcall>{"name":"working_directory","arguments":{}}</toolcall>',
      ],
    });
    const rCall = await callProxyRaw({
      stream: true,
      useTools: true,
      messages: [{ role: 'user', content: '先给图再调工具' }],
    });
    assert.equal(rCall.toolCalls.length, 1);
    assert.equal((rCall.content.match(/http:\/\/127\.0\.0\.1:18849\/_img\//g) || []).length, 1, 'Should not duplicate image before tool call');

    // 已撤掉 /_ws/ 与 /_file/，且越权 /_img/ 返回 404
    assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/_img/00000000000000000000000000000000.png`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/_img/../../config.txt`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/_ws/00000000000000000000000000000000/index.html`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${proxyPort}/_file/00000000000000000000000000000000/a.txt`)).status, 404);
  }

  // Scenario 23: Silent empty reply with usage + is_final (e.g. native tool drift) must auto-retry with draft, and error rather than silent empty stop
  {
    for (const st of [true, false]) {
      const reqs = [];
      upstreamHandler = (body) => {
        reqs.push(body);
        if (reqs.length === 1) {
          return {
            think: 'The page has a ReferenceError because BAMBOO_SPOTS is undefined. Let me just do the edit tool.',
            chunks: [],
            usage: true,
            isFinal: true,
          };
        }
        return {
          think: 'Using <toolcall> edit.',
          chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"fix.html","content":"fixed"}}</toolcall>'],
        };
      };
      const res = await callProxyRaw({
        stream: st,
        useTools: true,
        messages: [
          { role: 'user', content: `修 bug stream=${st}` },
          { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'working_directory', arguments: '{}' } }] },
          { role: 'tool', tool_call_id: 'c1', name: 'working_directory', content: 'E:/tmp' },
        ],
      });
      assert.equal(reqs.length, 2, `Should auto-retry empty reply when usage/is_final present (stream=${st})`);
      assert.notEqual(reqs[0].session_id, reqs[1].session_id);
      assert.ok(reqs[1].content.includes('BAMBOO_SPOTS'), 'Retry must attach thinking draft tail');
      assert.ok(reqs[1].system_role.includes('【紧急纠偏】'));
      const tcs = st ? res.toolCalls : res.body.choices[0].message.tool_calls;
      const fin = st ? res.finish : res.body.choices[0].finish_reason;
      assert.equal(fin, 'tool_calls');
      assert.equal(tcs.length, 1);
      assert.equal(tcs[0].name || tcs[0].function?.name, 'write');
    }

    // Retry still empty + usage=true -> must emit error rather than silent finish_reason=stop with empty content
    for (const st of [true, false]) {
      const reqs = [];
      upstreamHandler = (body) => {
        reqs.push(body);
        return { think: 'still thinking...', chunks: [], usage: true, isFinal: true };
      };
      const res = await callProxyRaw({
        stream: st,
        useTools: true,
        messages: [{ role: 'user', content: `持续空正文测试 stream=${st}` }],
      });
      assert.equal(reqs.length, 2);
      if (st) {
        assert.ok(res.error && res.error.message.includes('未输出任何正文或工具调用'));
        assert.notEqual(res.finish, 'stop');
      } else {
        assert.equal(res.status, 502);
        assert.ok(res.body.error.message.includes('未输出任何正文或工具调用'));
      }
    }

    // Long-think disconnect without usage or is_final -> must NOT burn an extra empty-retry when ADP_THINK_RETRIES=0
    {
      const reqs = [];
      upstreamHandler = (body) => {
        reqs.push(body);
        return { think: 'long thinking dropped...', chunks: [], usage: false, isFinal: false };
      };
      const res = await callProxyRaw({
        stream: true,
        useTools: true,
        messages: [{ role: 'user', content: '长思考断流不触发empty重试' }],
      });
      assert.equal(reqs.length, 1);
      assert.ok(res.error && res.error.message.includes('被平台断流'));
    }
  }

  // Scenario 24: `present` deliverable tool prompt injection & array<object> schema coercion (DSH file cards)
  {
    const presentTool = {
      type: 'function',
      function: {
        name: 'present',
        description: 'Declare existing files as final deliverables for the user. Hosts may show presented files only after your turn ends, so call it once the files are final. Use it when the user needs a separate file, especially Office documents, spreadsheets, and slide decks.',
        parameters: {
          type: 'object',
          properties: {
            files: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string' },
                  description: { type: 'string' },
                },
                required: ['path'],
              },
            },
          },
          required: ['files'],
        },
      },
    };
    const toolsWithPresent = [...tools, presentTool];

    const cases = [
      {
        label: 'standard',
        reply: '<toolcall>{"name":"present","arguments":{"files":[{"path":"dragon-garden.html","description":"3D场景"},{"path":"整理报告.md","description":"报告"}]}}</toolcall>',
        expected: [{ path: 'dragon-garden.html', description: '3D场景' }, { path: '整理报告.md', description: '报告' }],
      },
      {
        label: 'stringified-json-alias-strict',
        reply: '<toolcall>{"name":"present","arguments":{"files":"[{\\"file_path\\":\\"待确认清单.csv\\",\\"desc\\":\\"待确认\\",\\"extra\\":123}]"}}</toolcall>',
        expected: [{ path: '待确认清单.csv', description: '待确认' }],
      },
      {
        label: 'string-array',
        reply: '<toolcall>{"name":"present","arguments":{"files":["a.html","b.csv"]}}</toolcall>',
        expected: [{ path: 'a.html' }, { path: 'b.csv' }],
      },
      {
        label: 'flat-top-level-path',
        reply: '<toolcall>{"name":"present","arguments":{"path":"dragon-garden.html","description":"网页交付"}}</toolcall>',
        expected: [{ path: 'dragon-garden.html', description: '网页交付' }],
      },
      {
        label: 'single-object-not-array',
        reply: '<toolcall>{"name":"present","arguments":{"files":{"path":"report.md","description":"文档"}}}</toolcall>',
        expected: [{ path: 'report.md', description: '文档' }],
      },
    ];

    for (const tc of cases) {
      let seenSys = '';
      upstreamHandler = (body) => {
        seenSys = body.system_role;
        return { chunks: [tc.reply] };
      };
      const res = await callProxyRaw({
        stream: true,
        customTools: toolsWithPresent,
        messages: [{ role: 'user', content: `交付测试 ${tc.label}` }],
      });
      assert.ok(seenSys.includes('调用本机 `present` 工具交付成可一键打开的文件卡片'), 'Must inject present guidance');
      assert.ok(seenSys.includes('especially Office documents'), 'Must preserve >80 chars description for present');
      assert.ok(seenSys.includes('files:object[]{path,description?}'), 'Must render nested item schema');
      assert.equal(res.finish, 'tool_calls', `case=${tc.label}`);
      assert.equal(res.toolCalls.length, 1, `case=${tc.label}`);
      assert.equal(res.toolCalls[0].name, 'present', `case=${tc.label}`);
      assert.deepEqual(JSON.parse(res.toolCalls[0].arguments), { files: tc.expected }, `case=${tc.label}`);
    }
  }

  // 25. unclosed <parameter name="success">true stripping/retry + DSH ask_user_question guidance & nested coercion
  {
    const tcReply = '<toolcall>{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}</toolcall><parameter name="success">true';
    for (const isStream of [true, false]) {
      upstreamHandler = () => ({ chunks: isStream ? ['<toolcall>{"name":"write",', '"arguments":{"file_path":"a.txt","content":"hi"}}</toolcall>', '<parameter name="success">', 'true'] : [tcReply] });
      const res = await callProxyRaw({ stream: isStream, useTools: true, messages: [{ role: 'user', content: 'unclosed success tag with toolcall' }] });
      const finish = isStream ? res.finish : res.body.choices[0].finish_reason;
      const tcs = isStream ? res.toolCalls : res.body.choices[0].message.tool_calls.map((t) => t.function);
      const txt = isStream ? res.content : (res.body.choices[0].message.content || '');
      assert.equal(finish, 'tool_calls', `unclosed success+tc stream=${isStream}`);
      assert.equal(tcs.length, 1, `unclosed success+tc stream=${isStream}`);
      assert.equal(tcs[0].name, 'write', `unclosed success+tc stream=${isStream}`);
      assert.equal(txt.trim(), '', `unclosed success must not leak stream=${isStream}, got: ${JSON.stringify(txt)}`);
    }

    for (const isStream of [true, false]) {
      upstreamHandler = () => ({ chunks: isStream ? ['已完成整理', '<parameter name="success">true', '，请查看结果。'] : ['已完成整理<parameter name="success">true，请查看结果。'] });
      const res = await callProxyRaw({ stream: isStream, useTools: true, messages: [{ role: 'user', content: 'unclosed success prose' }] });
      const finish = isStream ? res.finish : res.body.choices[0].finish_reason;
      const txt = isStream ? res.content : (res.body.choices[0].message.content || '');
      assert.equal(finish, 'stop', `unclosed success prose stream=${isStream}`);
      assert.ok(!txt.includes('<parameter'), `must strip unclosed parameter tag stream=${isStream}: ${txt}`);
      assert.ok(txt.includes('已完成整理') && txt.includes('请查看结果'), `must preserve surrounding prose stream=${isStream}: ${txt}`);
    }

    let retryCount = 0;
    upstreamHandler = () => {
      retryCount++;
      if (retryCount === 1) return { chunks: ['<parameter name="success">true'] };
      return { chunks: ['已重新生成完整回答。'] };
    };
    const retryRes = await callProxyRaw({ stream: true, useTools: true, messages: [{ role: 'user', content: 'standalone unclosed success tag' }] });
    assert.equal(retryCount, 2, 'standalone unclosed <parameter name="success">true must trigger retryShellOrMark');
    assert.equal(retryRes.finish, 'stop');
    assert.ok(retryRes.content.includes('已重新生成完整回答'), `got: ${retryRes.content}`);

    const askUserTool = {
      type: 'function',
      function: {
        name: 'ask_user_question',
        description: 'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding. An answer item with empty selected and no custom means the user skipped that question: continue without it, do not ask it again, and do not treat the skip as permission.',
        parameters: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  question: { type: 'string' },
                  header: { type: 'string' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        label: { type: 'string' },
                        description: { type: 'string' },
                      },
                      required: ['label'],
                    },
                  },
                  multi_select: { type: 'boolean' },
                },
                required: ['id', 'question'],
              },
            },
          },
          required: ['questions'],
        },
      },
    };
    const toolsWithAskUser = [...tools, askUserTool];
    const askCases = [
      {
        label: 'standard',
        reply: '<toolcall>{"name":"ask_user_question","arguments":{"questions":[{"id":"q1","question":"请选择部署环境？","header":"环境","options":[{"label":"测试环境","description":"Sandbox"},{"label":"生产环境","description":"Prod"}],"multi_select":false}]}}</toolcall>',
        expected: [{ id: 'q1', question: '请选择部署环境？', header: '环境', options: [{ label: '测试环境', description: 'Sandbox' }, { label: '生产环境', description: 'Prod' }], multi_select: false }],
      },
      {
        label: 'nested-string-options-auto-id',
        reply: '<toolcall>{"name":"ask_user_question","arguments":{"questions":[{"prompt":"需要哪些功能？","options":["导出PDF","发送邮件"],"multi_select":"true"}]}}</toolcall>',
        expected: [{ id: 'q1', question: '需要哪些功能？', options: [{ label: '导出PDF' }, { label: '发送邮件' }], multi_select: true }],
      },
      {
        label: 'flat-top-level-question',
        reply: '<toolcall>{"name":"ask_user_question","arguments":{"question":"是否覆盖原文件？","options":["覆盖","保留原文件"]}}</toolcall>',
        expected: [{ id: 'q1', question: '是否覆盖原文件？', options: [{ label: '覆盖' }, { label: '保留原文件' }] }],
      },
      {
        label: 'stringified-json-questions',
        reply: '<toolcall>{"name":"ask_user_question","arguments":{"questions":"[{\\"id\\":\\"confirm\\",\\"question\\":\\"继续吗？\\",\\"options\\":[{\\"name\\":\\"继续\\"}]}]"}}</toolcall>',
        expected: [{ id: 'confirm', question: '继续吗？', options: [{ label: '继续' }] }],
      },
    ];

    for (const tc of askCases) {
      let seenSys = '';
      upstreamHandler = (body) => {
        seenSys = body.system_role;
        return { chunks: [tc.reply] };
      };
      const res = await callProxyRaw({
        stream: true,
        customTools: toolsWithAskUser,
        messages: [{ role: 'user', content: `提问测试 ${tc.label}` }],
      });
      assert.ok(seenSys.includes('向用户提问是允许的正常操作'), 'Must state asking the user is allowed');
      assert.ok(seenSys.includes('不要为了提问而提问'), 'Must warn against asking just for the sake of asking');
      assert.ok(!seenSys.includes('平台函数 `ask_user`'), 'Must not name the platform ask_user function');
      assert.ok(seenSys.includes('{"name":"ask_user_question"'), 'Must inject ask_user_question example');
      assert.ok(seenSys.includes('do not treat the skip as permission'), 'Must preserve >80 chars description for ask_user_question');
      assert.ok(seenSys.includes('questions:object[]{'), 'Must render nested questions schema');
      assert.equal(res.finish, 'tool_calls', `ask=${tc.label}`);
      assert.equal(res.toolCalls.length, 1, `ask=${tc.label}`);
      assert.equal(res.toolCalls[0].name, 'ask_user_question', `ask=${tc.label}`);
      assert.deepEqual(JSON.parse(res.toolCalls[0].arguments), { questions: tc.expected }, `ask=${tc.label}`);
    }
  }

  // Scenario 26: buildToolBlock forbids file:/// links & rewriteFileLinks handles bare cwd paths, subdirs, code spans, and plain [note] brackets
  {
    const subFile = path.join(scratchDir, 'cwd-test', 'nested', 'page.html');
    const nestedDir = path.dirname(subFile);
    const cwdRoot = path.dirname(nestedDir);
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(subFile, '<h1>nested</h1>');

    let seenSys = '';
    upstreamHandler = (body) => {
      seenSys = body.system_role;
      return {
        chunks: [
          '[提示] ',
          `查看 [嵌套页](file:///${nestedDir.replace(/\\/g, '/')}/page.html#L3-L8) 与 `,
          `[裸绝对页](${subFile.replace(/\\/g, '/')}) 和 `,
          `[\`保持代码\`](file:///${cwdRoot.replace(/\\/g, '/')}/keep-only-if-wrapped) 与 \`[示例](file:///E:/skip.md)\`。\n`,
          '```\n[fenced](file:///E:/skip.md)\n```\n',
          '外链 [百度](https://baidu.com) 与 POSIX [unix](file:///tmp/demo.txt)',
        ],
      };
    };
    const r = await callProxyRaw({
      stream: true,
      useTools: true,
      messages: [
        { role: 'user', content: `Current working directory: "${cwdRoot.replace(/\\/g, '\\\\')}".\nWrote ${subFile}` },
      ],
    });
    assert.ok(seenSys.includes('[index.html](index.html)'), 'Prompt must guide relative markdown file links');
    assert.ok(seenSys.includes('严禁加 `file:///` 前缀'), 'Prompt must forbid file:/// prefix on file links');
    assert.ok(r.content.includes('[提示] 查看 [嵌套页](nested/page.html#L3-L8)'), `Nested file:// must relativize to cwd root, got: ${r.content}`);
    assert.ok(r.content.includes('[裸绝对页](nested/page.html)'), `Bare abs path inside cwd must relativize, got: ${r.content}`);
    assert.ok(r.content.includes('`[示例](file:///E:/skip.md)`'), `Inline code link must stay intact, got: ${r.content}`);
    assert.ok(r.content.includes('```\n[fenced](file:///E:/skip.md)\n```'), `Fenced code link must stay intact, got: ${r.content}`);
    assert.ok(r.content.includes('外链 [百度](https://baidu.com)'), `External URL must stay intact, got: ${r.content}`);
    assert.ok(r.content.includes('POSIX [unix](/tmp/demo.txt)'), `POSIX file:/// must keep leading slash, got: ${r.content}`);
  }

  // Scenario 27: thinking `$` must be escaped (outside code) so DSH does not render KaTeX italics; dangling `{"name":"pwsh","arguments":` header must not leak
  {
    const thinkText = "先设 $env:MU='abc' 再读 $u=1；代码 `$keep=2` 与围栏：\n```\n$fenced=3\n```\n已转义 \\$ok 保持。";
    for (const st of [true, false]) {
      upstreamHandler = () => ({ think: thinkText, chunks: ['好的，完成。'] });
      const res = await callProxyRaw({ stream: st, useTools: true, messages: [{ role: 'user', content: `think math escape stream=${st}` }] });
      const reasoning = st ? res.reasoning : res.body.choices[0].message.reasoning_content;
      assert.ok(reasoning.includes("\\$env:MU='abc'"), `Plain $ must be escaped, got: ${reasoning}`);
      assert.ok(reasoning.includes('\\$u=1'), `Plain $ must be escaped, got: ${reasoning}`);
      assert.ok(reasoning.includes('`$keep=2`'), `Inline code $ must stay, got: ${reasoning}`);
      assert.ok(reasoning.includes('```\n$fenced=3\n```'), `Fenced code $ must stay, got: ${reasoning}`);
      assert.ok(reasoning.includes('\\$ok') && !reasoning.includes('\\\\$ok'), `Already escaped must not double, got: ${reasoning}`);
    }

    const danglingReply = '<toolcall>{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}</toolcall>{"name": "write", "arguments":\n\n正在核查并重试，返回后会立刻告诉你。';
    for (const st of [true, false]) {
      upstreamHandler = () => ({ chunks: st ? ['<toolcall>{"name":"write","arguments":{"file_path":"a.txt","content":"hi"}}</toolcall>', '{"name": "write", "arguments":\n\n', '正在核查并重试，返回后会立刻告诉你。'] : [danglingReply] });
      const res = await callProxyRaw({ stream: st, useTools: true, messages: [{ role: 'user', content: `dangling header stream=${st}` }] });
      const txt = st ? res.content : (res.body.choices[0].message.content || '');
      const fin = st ? res.finish : res.body.choices[0].finish_reason;
      assert.equal(fin, 'tool_calls', `dangling header stream=${st}`);
      assert.ok(!/"name"\s*:|"arguments"\s*:/.test(txt), `Dangling header must not leak, got: ${JSON.stringify(txt)}`);
      assert.ok(txt.includes('正在核查并重试'), `Prose after header must be preserved, got: ${JSON.stringify(txt)}`);
    }

    // 没有真调用时尾巴里的残缺抬头同样要剥掉
    upstreamHandler = () => ({ chunks: ['{"name": "write", "arguments":\n\n只剩人话。'] });
    const r0 = await callProxyRaw({ stream: true, useTools: true, messages: [{ role: 'user', content: 'dangling header no call' }] });
    assert.ok(!/"name"\s*:|"arguments"\s*:/.test(r0.content), `No-call dangling header must not leak, got: ${JSON.stringify(r0.content)}`);
    assert.ok(r0.content.includes('只剩人话'), `got: ${JSON.stringify(r0.content)}`);
  }

  // Scenario 29: DSH 注入的噪声用户消息（审批策略变更通知 / 环境元信息 / <ctx> 包壳）不得带偏会话种子与历史前缀
  {
    const run = async (prompt, noise) => {
      const reqs = [];
      upstreamHandler = (body) => {
        reqs.push(body);
        return { chunks: ['好的。'] };
      };
      await callProxyRaw({ stream: false, messages: [{ role: 'user', content: prompt }] });
      await callProxyRaw({
        stream: false,
        messages: [
          ...noise,
          { role: 'user', content: prompt },
          { role: 'assistant', content: 'A1' },
          { role: 'user', content: '第二轮' },
        ],
      });
      assert.equal(reqs.length, 2);
      assert.equal(reqs[1].session_id, reqs[0].session_id, `Injected noise must not change the conversation seed: ${JSON.stringify(noise)}`);
    };
    await run('审批通知种子测试开场白', [
      { role: 'user', content: 'The user changed the approval policy from "default" to "acceptEdits".' },
    ]);
    await run('ctx 包壳通知测试开场白', [
      { role: 'user', content: '<ctx>Current working directory: E:\\demo</ctx>\nThe user changed the approval policy from "default" to "acceptEdits".' },
    ]);
    await run('通知粘在首句后面测试开场白', [
      { role: 'user', content: 'The user changed the approval policy from "default" to "acceptEdits".\n\n通知粘在首句后面测试开场白' },
    ]);
    await run('环境元信息测试开场白', [
      { role: 'user', content: 'Time sampled while preparing turn: 2026-12-12T03:00:00Z' },
    ]);
  }

  // Scenario 30: 中间层逐轮改写工具结果正文 / tool_call 参数时，结构指纹必须续接同一会话
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '结构指纹开场白';
    const tc = (args) => ({ id: 'c1', type: 'function', function: { name: 'working_directory', arguments: args } });
    const mark = proxyLogs.length;
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: p }] });
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: p },
        { role: 'assistant', content: null, tool_calls: [tc('{}')] },
        { role: 'tool', tool_call_id: 'c1', name: 'working_directory', content: 'E:/tmp 原始输出' },
      ],
    });
    // 同一段对话，但工具结果正文被压缩、调用参数被重排
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: p },
        { role: 'assistant', content: null, tool_calls: [tc('{ }')] },
        { role: 'tool', tool_call_id: 'c1', name: 'working_directory', content: 'E:/tmp 压缩后的输出' },
        { role: 'assistant', content: 'A2' },
        { role: 'user', content: '第三轮' },
      ],
    });
    assert.equal(reqs.length, 3);
    assert.equal(reqs[1].session_id, reqs[0].session_id, '工具循环第 2 轮必须续接');
    assert.equal(reqs[2].session_id, reqs[0].session_id, '工具结果正文/参数被改写后仍必须续接同一会话');
    const logs = proxyLogs.slice(mark);
    assert.ok(logs.includes('按结构指纹续接'), `必须记录结构指纹续接，实际日志：${logs}`);
    assert.ok(!logs.includes('找不到可续接的会话分支'), `不该换新会话，实际日志：${logs}`);
  }

  // Scenario 31: 断流恢复重试（末尾追加 1 条合成指令）必须沿用同一会话，且之后的真实轮次仍要接上
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '恢复重试开场白';
    const base = [
      { role: 'user', content: p },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: '第二轮' },
    ];
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: p }] });
    await callProxyRaw({ stream: false, messages: base });
    await callProxyRaw({
      stream: false,
      messages: [...base, {
        role: 'user',
        content: [{ type: 'text', text: 'The previous response was interrupted before its final answer. Complete the original task using the conversation above.' }],
      }],
    });
    await callProxyRaw({ stream: false, messages: [...base, { role: 'assistant', content: 'A2' }, { role: 'user', content: '第三轮' }] });
    assert.equal(reqs.length, 4);
    assert.equal(reqs[1].session_id, reqs[0].session_id, '真实第 2 轮必须续接');
    assert.equal(reqs[2].session_id, reqs[0].session_id, '断流恢复重试必须沿用同一会话');
    assert.equal(reqs[3].session_id, reqs[0].session_id, '恢复重试之后的真实轮次仍必须接上同一会话');
  }

  // Scenario 32: 续写重试（末尾追加 assistant 残稿 + 合成指令）同样不得吃掉会话
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '续写重试开场白';
    const base = [
      { role: 'user', content: p },
      { role: 'assistant', content: 'A1' },
      { role: 'user', content: '第二轮' },
    ];
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: p }] });
    await callProxyRaw({ stream: false, messages: base });
    await callProxyRaw({
      stream: false,
      messages: [...base,
        { role: 'assistant', content: '被截断的答案' },
        {
          role: 'user',
          content: [{ type: 'text', text: 'You reached the output token limit and your answer was cut off mid-way. Continue exactly where the previous message stopped.' }],
        },
      ],
    });
    await callProxyRaw({ stream: false, messages: [...base, { role: 'assistant', content: 'A2' }, { role: 'user', content: '第三轮' }] });
    assert.equal(reqs.length, 4);
    assert.equal(reqs[2].session_id, reqs[0].session_id, '续写重试必须沿用同一会话');
    assert.equal(reqs[3].session_id, reqs[0].session_id, '续写重试之后的真实轮次仍必须接上同一会话');
  }

  // Scenario 33: 放松指纹后仍不能把另一条分支误判成同一段对话
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '分支隔离结构指纹开场白';
    const tc = { id: 'c1', type: 'function', function: { name: 'working_directory', arguments: '{}' } };
    const tool = { role: 'tool', tool_call_id: 'c1', name: 'working_directory', content: 'E:/tmp' };
    const head = [
      { role: 'user', content: p },
      { role: 'assistant', content: null, tool_calls: [tc] },
      tool,
    ];
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: p }] });
    // 分支 A
    await callProxyRaw({ stream: false, messages: [...head, { role: 'assistant', content: 'A2' }, { role: 'user', content: 'A 第三轮' }] });
    // 分支 B：开头与工具调用完全相同，只有工具结果之后的回答不同
    await callProxyRaw({ stream: false, messages: [...head, { role: 'assistant', content: 'B2' }, { role: 'user', content: 'B 第三轮' }] });
    // 各自再走一轮，必须各接各的
    await callProxyRaw({ stream: false, messages: [...head, { role: 'assistant', content: 'A2' }, { role: 'user', content: 'A 第三轮' }, { role: 'assistant', content: 'A3' }, { role: 'user', content: 'A 第四轮' }] });
    await callProxyRaw({ stream: false, messages: [...head, { role: 'assistant', content: 'B2' }, { role: 'user', content: 'B 第三轮' }, { role: 'assistant', content: 'B3' }, { role: 'user', content: 'B 第四轮' }] });
    assert.equal(reqs.length, 5);
    assert.equal(reqs[1].session_id, reqs[0].session_id, '分支 A 第 2 轮必须续接');
    assert.notEqual(reqs[2].session_id, reqs[0].session_id, '分支 B 不得接上分支 A 的会话');
    assert.equal(reqs[3].session_id, reqs[0].session_id, '分支 A 后续轮次必须续接自己的会话');
    assert.equal(reqs[4].session_id, reqs[2].session_id, '分支 B 后续轮次必须续接自己的会话');
  }

  // Scenario 34: 注入噪声消息（未闭合的 <system-reminder>）逐轮变化或出现/消失时，骨架指纹必须续接同一会话
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '骨架指纹开场白';
    const noiseA = '<system-reminder>\nCurrent DSH file policy: ask.';
    const noiseB = '<system-reminder>\nCurrent DSH file policy: danger-full-access.';
    const mark = proxyLogs.length;
    await callProxyRaw({ stream: false, messages: [{ role: 'user', content: p }] });
    await callProxyRaw({
      stream: false,
      messages: [{ role: 'user', content: p }, { role: 'user', content: noiseA }, { role: 'assistant', content: 'A1' }, { role: 'user', content: '第二轮' }],
    });
    // 噪声内容变了
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: p }, { role: 'user', content: noiseB }, { role: 'assistant', content: 'A1' },
        { role: 'user', content: '第二轮' }, { role: 'assistant', content: 'A2' }, { role: 'user', content: '第三轮' },
      ],
    });
    // 噪声整条消失了
    await callProxyRaw({
      stream: false,
      messages: [
        { role: 'user', content: p }, { role: 'assistant', content: 'A1' },
        { role: 'user', content: '第二轮' }, { role: 'assistant', content: 'A2' },
        { role: 'user', content: '第三轮' }, { role: 'assistant', content: 'A3' }, { role: 'user', content: '第四轮' },
      ],
    });
    assert.equal(reqs.length, 4);
    assert.equal(reqs[1].session_id, reqs[0].session_id, '第 2 轮必须续接');
    assert.equal(reqs[2].session_id, reqs[0].session_id, '注入噪声内容变了仍必须续接同一会话');
    assert.equal(reqs[3].session_id, reqs[0].session_id, '注入噪声整条消失仍必须续接同一会话');
    const logs = proxyLogs.slice(mark);
    assert.ok(logs.includes('按骨架指纹续接'), `必须记录骨架指纹续接，实际日志：${logs}`);
  }

  // Scenario 35: 请求体分块落在多字节字符中间时不得解出乱码 —— 否则同一段历史每轮坏在不同位置，前缀指纹永远对不上
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '分块解码开场白';
    const tailMark = '结尾标记「引号」与 emoji 🚀';
    const filler = '中文字符填充'.repeat(8000); // 约 150KB，够服务端按块投递
    const assistantText = `${filler}${tailMark}`;
    const sendChunked = (messages, nth) => new Promise((resolve, reject) => {
      const buf = Buffer.from(JSON.stringify({ model: 'minimax-m4-highspeed', stream: false, messages }), 'utf8');
      // 找一个 3 字节中文字符的首字节，把切点放在它中间（nth 用来让两次请求的切点不同）
      let cut = -1;
      let seen = 0;
      for (let i = 0; i < buf.length - 2; i += 1) {
        if (buf[i] === 0xE4 && (buf[i + 1] & 0xC0) === 0x80) {
          seen += 1;
          if (seen >= nth) { cut = i + 1; break; }
        }
      }
      if (cut < 0) cut = buf.length - 3;
      const r = http.request({
        host: '127.0.0.1', port: proxyPort, path: '/v1/chat/completions', method: 'POST',
        headers: { 'content-type': 'application/json' },
      }, (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resolve(out));
      });
      r.on('error', reject);
      r.write(buf.subarray(0, cut));
      setTimeout(() => { r.write(buf.subarray(cut)); r.end(); }, 40);
    });
    await sendChunked([
      { role: 'user', content: p },
      { role: 'assistant', content: assistantText },
      { role: 'user', content: '第二轮' },
    ], 1);
    await sendChunked([
      { role: 'user', content: p },
      { role: 'assistant', content: assistantText },
      { role: 'user', content: '第二轮' },
      { role: 'assistant', content: 'A2' },
      { role: 'user', content: '第三轮' },
    ], 500);
    assert.equal(reqs.length, 2);
    assert.ok(!reqs[0].content.includes('\uFFFD'), `分块解码不得产生替换字符：${JSON.stringify(reqs[0].content.slice(-120))}`);
    assert.ok(reqs[0].content.includes('结尾标记'), `压缩历史必须保留结尾标记：${JSON.stringify(reqs[0].content.slice(-160))}`);
    assert.equal(reqs[1].session_id, reqs[0].session_id, '分块切点不同也必须续接同一会话');
  }

  // Scenario 36: 客户端上下文压缩把历史拦腰重写（首句换成摘要）后，必须按尾部指纹续接原会话，不得重灌
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const p = '尾部指纹开场白';
    const history = [{ role: 'user', content: p }];
    await callProxyRaw({ stream: false, messages: [...history] });
    for (let i = 1; i <= 6; i += 1) {
      history.push({ role: 'assistant', content: `A${i}` }, { role: 'user', content: `第${i}轮` });
      await callProxyRaw({ stream: false, messages: [...history] });
    }
    const firstSession = reqs[0].session_id;
    assert.ok(reqs.every((r) => r.session_id === firstSession), '养对话阶段必须一直续接同一会话');

    // 压缩请求：历史截断到前面一段 + 合成指令，尾部与旧会话对不上，必须换新会话
    await callProxyRaw({
      stream: false,
      messages: [...history.slice(0, 11), { role: 'user', content: 'You are performing a CONTEXT CHECKPOINT. Summarize the conversation above.' }],
    });
    assert.notEqual(reqs[reqs.length - 1].session_id, firstSession, '压缩请求的尾部对不上，必须换新会话重灌');

    // 压缩后：首句换成摘要、原尾部原样保留、末尾再追加一条新消息
    const compacted = [
      { role: 'user', content: 'This is an automatically generated checkpoint condensing an earlier part of the conversation.' },
      ...history.slice(3),
      { role: 'user', content: '压缩后继续' },
    ];
    const mark = proxyLogs.length;
    await callProxyRaw({ stream: false, messages: compacted });
    assert.equal(reqs[reqs.length - 1].session_id, firstSession, '压缩后必须按尾部指纹续接原会话');
    const logs = proxyLogs.slice(mark);
    assert.ok(logs.includes('按尾部指纹续接'), `必须记录尾部指纹续接，实际日志：${logs}`);
    assert.ok(!logs.includes('尾部兜底未命中'), `不该落到重灌，实际日志：${logs}`);
    assert.ok(!logs.includes('已自动续传紧凑上下文'), `不该重灌压缩历史，实际日志：${logs}`);

    // 压缩后的后续轮次走新种子下的槽位，仍要接上同一个会话
    await callProxyRaw({
      stream: false,
      messages: [...compacted, { role: 'assistant', content: 'A7' }, { role: 'user', content: '第7轮' }],
    });
    assert.equal(reqs[reqs.length - 1].session_id, firstSession, '压缩后的后续轮次仍必须接上同一会话');

    // 另一段对话只共享很短一段尾巴时不得误接
    await callProxyRaw({
      stream: false,
      messages: [{ role: 'user', content: '另一段对话' }, ...history.slice(-3), { role: 'user', content: '短尾巴' }],
    });
    assert.notEqual(reqs[reqs.length - 1].session_id, firstSession, '只共享短尾巴的另一段对话不得误接');
  }

  // Scenario 37: 460701 ErrCorpResourceLimitTPM 必须按限流退避重试并恢复（更长冷却）
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) {
        return {
          rawFrames: [
            'event: error\ndata: {"type":"error","payload":{"error":{"code":460701,"message":"ErrCorpResourceLimitTPM 达到并发上限"}}}\n\n',
          ],
        };
      }
      return { chunks: ['TPM 限流重试成功。'] };
    };
    const res = await callProxyRaw({
      stream: true,
      messages: [{ role: 'user', content: '测试460701 TPM限流重试' }],
    });
    assert.equal(reqs.length, 2);
    assert.equal(res.content, 'TPM 限流重试成功。');
    assert.ok(proxyLogs.includes('TPM 配额') && proxyLogs.includes('460701'), '日志应标明 460701 TPM 限流');
  }

  // Scenario 38: task_done 原始 JSON 不在末尾（带短尾巴）也要解包；反引号/围栏里的示例原样保留
  {
    const shell = JSON.stringify({ success: true, final_response: '解包后的正文' });
    upstreamHandler = () => ({ chunks: [`前缀说明\n${shell}\n尾巴说明`] });
    const r1 = await callProxyRaw({
      stream: false,
      useTools: false,
      messages: [{ role: 'user', content: '测试task_done带尾巴解包' }],
    });
    assert.equal(r1.body.choices[0].message.content, '前缀说明\n解包后的正文\n尾巴说明');

    const inlineEx = '示例：`' + shell + '`\n这样写。';
    upstreamHandler = () => ({ chunks: [inlineEx] });
    const r2 = await callProxyRaw({
      stream: false,
      useTools: false,
      messages: [{ role: 'user', content: '测试行内代码示例不解包' }],
    });
    assert.equal(r2.body.choices[0].message.content, inlineEx);

    const fenceEx = '```json\n' + shell + '\n```\n尾巴。';
    upstreamHandler = () => ({ chunks: [fenceEx] });
    const r3 = await callProxyRaw({
      stream: false,
      useTools: false,
      messages: [{ role: 'user', content: '测试围栏代码示例不解包' }],
    });
    assert.equal(r3.body.choices[0].message.content, fenceEx);
  }

  // Scenario 39: 提前发过 header 的调用被截断后又只回空头预告 -> CALL_CONTINUE 再重试一次，拿到完整调用
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (reqs.length === 1) {
        return {
          usage: false,
          isFinal: false,
          chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"rec.html","content":"' + 'x'.repeat(600)],
        };
      }
      if (reqs.length === 2) return { chunks: ['正在把内容写入 rec.html，请稍候。'] };
      return { chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"rec.html","content":"<html>ok</html>"}}</toolcall>'] };
    };
    const res = await callProxy({ stream: true, prompt: '帮我恢复被截断的工具调用39' });
    assert.equal(reqs.length, 3);
    assert.equal(res.finish, 'tool_calls');
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].name, 'write');
    const args = JSON.parse(res.toolCalls[0].arguments);
    assert.equal(args.file_path, 'rec.html');
    assert.equal(args.content, '<html>ok</html>');
  }

  // Scenario 40: 截断报错后保留原上游会话，下一轮「继续」接着原会话，不重灌压缩历史
  {
    const reqs = [];
    upstreamHandler = (body) => {
      reqs.push(body);
      if (body.content.includes('做个大文件')) {
        return {
          usage: false,
          isFinal: false,
          chunks: ['<toolcall>{"name":"write","arguments":{"file_path":"big.html","content":"' + 'y'.repeat(700)],
        };
      }
      if (body.content.includes('继续')) return { chunks: ['好的继续。'] };
      if (body.content.includes('第一轮正常回答')) return { chunks: ['好的继续。'] };
      return { chunks: ['第一轮正常回答。'] };
    };
    const p = '会话保留测试开场';
    const first = await callProxyRaw({
      stream: false,
      useTools: true,
      messages: [{ role: 'user', content: p }],
    });
    assert.equal(first.status, 200);
    const s0 = reqs[0].session_id;

    const base = [
      { role: 'user', content: p },
      { role: 'assistant', content: '第一轮正常回答。' },
      { role: 'user', content: '做个大文件' },
    ];
    const bad = await callProxyRaw({ stream: false, useTools: true, messages: base });
    assert.equal(bad.status, 502);
    assert.ok(bad.body.error.message.includes('截断'), `应报截断错误: ${JSON.stringify(bad.body)}`);
    const beforeContinue = reqs.length;
    assert.ok(beforeContinue >= 2);

    const cont = await callProxyRaw({
      stream: false,
      useTools: true,
      messages: [...base, { role: 'user', content: '继续' }],
    });
    assert.equal(cont.status, 200);
    const lastReq = reqs[reqs.length - 1];
    assert.equal(lastReq.session_id, s0, '「继续」必须接着原上游会话');
    assert.ok(!lastReq.content.includes('第一轮正常回答'), '不该重灌压缩历史');
  }

  // Scenario 41: 紧凑历史在预算内必须保留较早的完整工具结果（不再预先砍成 600 字）
  {
    const reqs = [];
    upstreamHandler = (body) => { reqs.push(body); return { chunks: ['好的。'] }; };
    const bigTool = '工具内容开头' + 'A'.repeat(2000) + '工具内容结尾';
    const callMsg = (id, file) => ({
      role: 'assistant', content: null,
      tool_calls: [{ id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ file_path: file, content: 'B'.repeat(500) }) } }],
    });
    const messages = [
      { role: 'user', content: '紧凑历史保留测试' },
      callMsg('c1', 'a.txt'),
      { role: 'tool', tool_call_id: 'c1', name: 'write', content: bigTool },
      callMsg('c2', 'b.txt'),
      { role: 'tool', tool_call_id: 'c2', name: 'write', content: '第二条结果' },
      callMsg('c3', 'c.txt'),
      { role: 'tool', tool_call_id: 'c3', name: 'write', content: '第三条结果' },
      callMsg('c4', 'd.txt'),
      { role: 'tool', tool_call_id: 'c4', name: 'write', content: '第四条结果' },
      { role: 'user', content: '现在继续' },
    ];
    await callProxyRaw({ stream: false, useTools: true, messages });
    assert.ok(reqs[0].content.includes('工具内容结尾'), '预算内的较早工具结果必须完整保留');
    assert.ok(!reqs[0].content.includes('已省略'), '没超预算不该出现省略标记');
  }

  // Scenario 42: usage 估算按 CJK 占比插值（纯中文 ≈1.76 字/token，纯英文/代码 ≈2.3）
  {
    const zh = '中文测试内容'.repeat(30); // 180 个汉字
    upstreamHandler = () => ({ chunks: [zh], usage: false, isFinal: true });
    const rZh = await callProxyRaw({
      stream: false,
      useTools: false,
      messages: [{ role: 'user', content: '中文估算测试' }],
    });
    assert.equal(rZh.body.choices[0].message.content, zh);
    const ctZh = rZh.body.usage.completion_tokens;
    assert.ok(Math.abs(ctZh - Math.round(180 / 1.76)) <= 2, `纯中文 completion 估算应接近 102，实际 ${ctZh}`);

    const ascii = 'abcdefghij'.repeat(23); // 230 个 ASCII 字符
    upstreamHandler = () => ({ chunks: [ascii], usage: false, isFinal: true });
    const rEn = await callProxyRaw({
      stream: false,
      useTools: false,
      messages: [{ role: 'user', content: 'ascii estimate test' }],
    });
    assert.equal(rEn.body.choices[0].message.content, ascii);
    const ctEn = rEn.body.usage.completion_tokens;
    assert.ok(Math.abs(ctEn - Math.round(230 / 2.3)) <= 2, `纯英文 completion 估算应接近 100，实际 ${ctEn}`);
  }

  // Scenario 43: /healthz 返回会话数、分支数与按模型聚合的门禁诊断，不泄漏 AppKey
  {
    const h = await (await fetch(`http://127.0.0.1:${proxyPort}/healthz`)).json();
    assert.equal(h.ok, true);
    assert.ok(Number.isInteger(h.sessions) && h.sessions >= 0, 'healthz 应返回 sessions');
    assert.ok(Number.isInteger(h.branches) && h.branches >= 0, 'healthz 应返回 branches');
    assert.ok(Array.isArray(h.gates) && h.gates.length >= 1, 'healthz 应返回 gates');
    const g = h.gates.find((x) => Array.isArray(x.models) && x.models.includes('minimax-m4-highspeed'));
    assert.ok(g, 'gates 应按模型名列出门禁');
    assert.ok(Number.isInteger(g.inFlight) && g.inFlight >= 0, 'gate 应返回 inFlight');
    assert.ok(Number.isInteger(g.queued) && g.queued >= 0, 'gate 应返回 queued');
    assert.ok(Number.isInteger(g.cooldownMs) && g.cooldownMs >= 0, 'gate 应返回 cooldownMs');
    assert.ok(Number.isInteger(g.rateLimitStreak) && g.rateLimitStreak >= 0, 'gate 应返回 rateLimitStreak');
    assert.ok(g.limitKind === null || g.limitKind === 'rate' || g.limitKind === 'tpm', 'limitKind 只能是 null/rate/tpm');
    const raw = JSON.stringify(h);
    assert.ok(!raw.includes('dummy_key_123456'), 'healthz 不得泄漏 AppKey');
    assert.ok(!/appkey/i.test(raw), 'healthz 不应包含 appKey 字段');
  }

  console.log('All E2E scenarios passed!');
} finally {
  const exited = proxy.exitCode !== null ? Promise.resolve() : new Promise((r) => proxy.once('exit', r));
  proxy.kill();
  upstream.close();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 1500))]);
  try { fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch { /* Windows 偶发文件句柄延迟释放 */ }
}
