/**
 * 真实腾讯 ADP 上游冒烟测试（零依赖）：
 * - 默认在独立端口 18850 临时拉起仓库内的 tencent-adp-2api.mjs（由其自行读取同目录 config.txt），不占用 8848。
 * - 若设置了环境变量 PROXY_URL（如 http://127.0.0.1:8848/v1），则直接对已运行实例发起测试。
 * - 可选参数：--model <名称> 指定模型；--burst 追加 5/10 路并发门禁测试（消耗更多上游额度）。
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const modelIdx = args.indexOf('--model');
const requestedModel = modelIdx >= 0 ? args[modelIdx + 1] : '';
const runBurst = args.includes('--burst');

const externalUrl = (process.env.PROXY_URL || '').replace(/\/+$/, '');
const proxyPort = Number(process.env.TEST_PORT || 18850);
const baseRoot = externalUrl ? externalUrl.replace(/\/v1$/, '') : `http://127.0.0.1:${proxyPort}`;
const apiBase = `${baseRoot}/v1`;
const authHeaders = process.env.PROXY_KEY ? { authorization: `Bearer ${process.env.PROXY_KEY}` } : {};

let child = null;
let childLogs = '';

if (!externalUrl) {
  child = spawn(process.execPath, [path.join(repoDir, 'tencent-adp-2api.mjs')], {
    cwd: repoDir,
    env: { ...process.env, PORT: String(proxyPort), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { childLogs += d.toString(); });
  child.stderr.on('data', (d) => { childLogs += d.toString(); });

  const deadline = Date.now() + 8000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseRoot}/healthz`);
      if (r.ok) { ready = true; break; }
    } catch { /* 等待启动 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready) {
    if (child) child.kill();
    throw new Error(`代理启动超时（端口 ${proxyPort}）：${childLogs}`);
  }
}

async function chatCompletion(payload, timeoutMs = 120000) {
  const r = await fetch(`${apiBase}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...authHeaders },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!payload.stream) {
    return { status: r.status, body: await r.json() };
  }
  const raw = await r.text();
  let content = '';
  let reasoning = '';
  let finish = null;
  let error = null;
  const toolCalls = new Map();
  for (const frame of raw.split('\n\n')) {
    const line = frame.split('\n').find((l) => l.startsWith('data:'));
    if (!line) continue;
    const data = line.slice(5).trim();
    if (data === '[DONE]') continue;
    const j = JSON.parse(data);
    if (j.error) error = j.error;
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
  return { status: r.status, content, reasoning, finish, error, toolCalls: [...toolCalls.values()] };
}

/** 统计思考文本里位于代码块/行内代码之外的未转义 `$` 数量 */
function countUnescapedThinkDollars(text) {
  const noAgentNotes = String(text || '').replace(/\[代理提示[^\]]*\]/g, '');
  const codeRe = /```[\s\S]*?(?:```|$)|`[^`\n]*`?/g;
  let last = 0;
  let plain = '';
  let m;
  while ((m = codeRe.exec(noAgentNotes))) {
    plain += noAgentNotes.slice(last, m.index);
    last = m.index + m[0].length;
  }
  plain += noAgentNotes.slice(last);
  let unescaped = 0;
  for (let i = 0; i < plain.length; i++) {
    if (plain[i] === '$' && (i === 0 || plain[i - 1] !== '\\')) unescaped++;
  }
  return unescaped;
}

try {
  // 1. /healthz + /v1/models
  const health = await (await fetch(`${baseRoot}/healthz`)).json();
  assert.equal(health.ok, true, '/healthz must return ok:true');
  const modelsRes = await (await fetch(`${apiBase}/models`, { headers: authHeaders })).json();
  const modelIds = (modelsRes.data || []).map((m) => m.id);
  assert.ok(modelIds.length > 0, 'At least one model must be configured');
  const model = requestedModel || (modelIds.includes('deepseek-flash') ? 'deepseek-flash' : modelIds[0]);
  console.log(`[1/4] health ok, models=[${modelIds.join(', ')}], using=${model}`);

  // 2. 基础非流式问答
  const rBasic = await chatCompletion({
    model,
    stream: false,
    messages: [{ role: 'user', content: '只回复 OK 两个字母。' }],
  });
  assert.equal(rBasic.status, 200, `Basic non-stream failed: ${JSON.stringify(rBasic.body)}`);
  const basicChoice = rBasic.body.choices?.[0];
  assert.equal(basicChoice?.finish_reason, 'stop');
  assert.ok(String(basicChoice?.message?.content || '').trim().length > 0, 'Basic reply must be non-empty');
  assert.ok((rBasic.body.usage?.total_tokens || 0) > 0, 'usage.total_tokens should be > 0');
  console.log(`[2/4] basic non-stream ok: reply=${JSON.stringify(basicChoice.message.content.trim())} tokens=${rBasic.body.usage.total_tokens}`);

  // 3. 流式工具调用 + 思考 `$` 转义校验
  const tools = [
    {
      type: 'function',
      function: {
        name: 'pwsh',
        description: 'Run a PowerShell command',
        parameters: {
          type: 'object',
          properties: {
            command: { type: 'string' },
            description: { type: 'string' },
          },
          required: ['command'],
        },
      },
    },
  ];
  const rTool = await chatCompletion({
    model,
    stream: true,
    tools,
    messages: [
      {
        role: 'user',
        content: '请先在思考里写出你打算执行的 PowerShell 草稿（包含 $env:USERNAME、$x=1、$y=2），然后调用 pwsh 工具执行：$x=1; $y=2; Write-Output ($x+$y+"/"+$env:USERNAME)',
      },
    ],
  });
  assert.equal(rTool.status, 200);
  assert.equal(rTool.error, null, `Stream tool call error: ${JSON.stringify(rTool.error)}`);
  assert.equal(rTool.finish, 'tool_calls', `Expected tool_calls, got ${rTool.finish}, content=${JSON.stringify(rTool.content)}`);
  assert.ok(rTool.toolCalls.length >= 1, 'Expected at least 1 tool call');
  const pwshCall = rTool.toolCalls.find((c) => c.name === 'pwsh');
  assert.ok(pwshCall, `Expected pwsh call, got: ${JSON.stringify(rTool.toolCalls)}`);
  const pwshArgs = JSON.parse(pwshCall.arguments);
  assert.ok(pwshArgs.command && pwshArgs.command.includes('$'), `pwsh command must preserve raw $, got: ${pwshArgs.command}`);
  assert.ok(!/"name"\s*:|"arguments"\s*:/.test(rTool.content), `Content must not leak partial header: ${rTool.content}`);
  assert.equal(countUnescapedThinkDollars(rTool.reasoning), 0, `Reasoning must escape non-code $: ${rTool.reasoning.slice(0, 400)}`);
  console.log(`[3/4] stream tool call + reasoning $ escape ok (reasoning=${rTool.reasoning.length}字)`);

  // 4. 工具结果续传 + 无 file:/// 可点文件链接
  const rCont = await chatCompletion({
    model,
    stream: true,
    tools,
    messages: [
      { role: 'user', content: `Current working directory: "${repoDir.replace(/\\/g, '\\\\')}".\n查看 README.md 概要并给我一个文件链接；拿到工具输出后不要再调工具，直接用两句话总结并附上 README.md 的文件链接。` },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_live_1', type: 'function', function: { name: 'pwsh', arguments: '{"command":"Get-Content README.md -TotalCount 5"}' } }] },
      { role: 'tool', tool_call_id: 'call_live_1', name: 'pwsh', content: '# TencentADP2API\n把腾讯 ADP（教育版）应用反代成 OpenAI 兼容接口。零依赖单文件，支持流式、thinking 与文本级工具调用。\n（以上已包含全部需要的信息，无需继续读取。）' },
    ],
  });
  assert.equal(rCont.status, 200);
  assert.equal(rCont.error, null);
  assert.equal(rCont.finish, 'stop');
  assert.ok(rCont.content.trim().length > 0, 'Continuation reply must be non-empty');
  assert.ok(!/\]\(file:\/\/\//i.test(rCont.content), `Must not emit file:/// in markdown links: ${rCont.content}`);
  assert.ok(!/<parameter\b[^>]*name=["']?success/i.test(rCont.content), `Must not leak <parameter name="success">: ${rCont.content}`);
  console.log(`[4/4] tool continuation + clean file links ok (${rCont.content.length}字)`);

  // 5. 可选：并发门禁压测（5 / 10 并发）
  if (runBurst) {
    for (const n of [5, 10]) {
      await new Promise((r) => setTimeout(r, 3000));
      const t0 = Date.now();
      const rs = await Promise.all(Array.from({ length: n }, (_, i) => chatCompletion({
        model,
        stream: false,
        user: `live-burst-${Date.now()}-${i}`,
        messages: [{ role: 'user', content: '回复 OK' }],
      }, 180000)));
      const okCount = rs.filter((x) => x.status === 200 && x.body?.choices?.[0]?.finish_reason === 'stop').length;
      console.log(`[burst ${n}] ${okCount}/${n} ok in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      assert.equal(okCount, n, `Burst ${n} had failures`);
    }
  }

  console.log('All live smoke checks passed!');
} finally {
  if (child) child.kill();
}
