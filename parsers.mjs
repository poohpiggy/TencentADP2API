// 工具调用解析（从 adp-proxy.mjs 自动抽取，两边共用）
// 支持：<toolcall>/<tool_call>/<tool-call>、<toolname>+<arguments>、
//       < ||DSML || invoke>、伪代码 pwsh(...)、裸 JSON、围栏块
import crypto from 'node:crypto';

function sanitizeArg(v) {
  let s = String(v ?? '');
  // 从第一个可疑标记处截断
  let cut = s.length;
  const pats = [/<[^>]{0,60}DSML/i, /[|｜]\s*DSML/i, /<\/?\s*tool[-_]?call/i, /<\/?\s*parameter/i];
  for (const p of pats) {
    const m = p.exec(s);
    if (m && m.index < cut) cut = m.index;
  }
  s = s.slice(0, cut);
  return s.replace(/<[^>]*>/g, '').trim();
}

function scrubMarkup(s) {
  let out = String(s || '');
  const MARKER_CH = /[<>\s/|"'=_\-A-Za-z0-9]/;

  for (let i = 0; i < 8; i++) {
    const m = /DSML|<\/?\s*tool[-_]?call|<\/?\s*parameter\b|<\/?\s*invoke\b|<\/?\s*arguments\b/i.exec(out);
    if (!m) break;

    // 找到这个标记的起点（往回退到最近的 '<'）
    const lt = out.lastIndexOf('<', m.index);
    const start = lt >= 0 && m.index - lt < 40 ? lt : m.index;

    // 往后吃掉"标记字符"，直到遇到正文（中文、标点等）
    let e = start;
    while (e < out.length && MARKER_CH.test(out[e])) e++;
    // 回退到最后一个 | 或 >，保证不把后面的正文带进来
    while (e > start && out[e - 1] !== '|' && out[e - 1] !== '>') e--;
    if (e <= start) {
      // 整行都是标记字符，删到行尾
      const nl = out.indexOf('\n', start);
      e = nl >= 0 ? nl : out.length;
    }
    out = (out.slice(0, start) + out.slice(e)).replace(/^[ \t]+/gm, '').trim();
  }
  return out;
}

function safePrefix(buf) {
  const idx = buf.search(/[<`]/);
  if (idx === -1) return buf;                 // 没有可疑字符，整段可发
  if (idx > 0) return buf.slice(0, idx);      // 发到可疑字符之前
  // 整段以可疑字符开头：扣着；实在不像标记（太长）就放行大部分
  if (buf.length > 800) return buf.slice(0, buf.length - 60);
  return '';
}

function filterUsableCalls(calls, tools) {
  const defs = (tools || []).map((t) => t.function || t).filter((f) => f?.name);
  const byName = new Map(defs.map((f) => [f.name, f]));
  const out = [];
  for (const c of calls || []) {
    const def = byName.get(c?.function?.name);
    if (!def) continue;
    const required = def.parameters?.required || [];
    let args;
    try { args = JSON.parse(c.function.arguments || '{}'); } catch { continue; }

    // 再洗一遍每个参数，防止标记混进命令里被执行
    const props = def.parameters?.properties || {};
    const cleaned = {};
    for (const [k, v] of Object.entries(args)) {
      let val = typeof v === 'string' ? sanitizeArg(v) : v;
      const t = props[k]?.type;

      // 按 schema 纠正类型：模型经常把数字写成字符串（timeoutMs: "30000"），
      // 客户端会直接报 invalid arguments 拒掉。
      if ((t === 'number' || t === 'integer') && typeof val === 'string') {
        const n = Number(val.trim());
        if (val.trim() !== '' && !Number.isNaN(n)) val = t === 'integer' ? Math.trunc(n) : n;
      }
      if (t === 'boolean' && typeof val === 'string') val = val.trim().toLowerCase() === 'true';

      // 数组参数：模型常写成字符串（"[]"、"Get-ChildItem ..."），
      // Codex 这类客户端会报 "invalid type: string, expected a sequence" 直接拒掉。
      if (t === 'array' && typeof val === 'string') {
        const s = val.trim();
        let done = false;
        if (s.startsWith('[')) {
          try { const p = JSON.parse(s); if (Array.isArray(p)) { val = p; done = true; } } catch { /* 不是合法 JSON */ }
        }
        if (!done) {
          const itemType = props[k]?.items?.type;
          if (!itemType || itemType === 'string') val = s ? [s] : [];
        }
      }

      // 可选参数如果是空串，直接去掉，别让客户端拿空值去校验
      if (val === '' && !required.includes(k)) continue;
      cleaned[k] = val;
    }

    const ok = required.every((k) => {
      const v = cleaned[k];
      if (v === undefined || v === null) return false;
      if (Array.isArray(v)) return v.length > 0;
      return String(v).trim() !== '';
    });
    if (!ok) continue;
    out.push({ ...c, function: { ...c.function, arguments: JSON.stringify(cleaned) } });
  }
  return out;
}

function extractToolcallXml(text, allowed) {
  const calls = [];
  let clean = text;
  const re = /<tool[-_]?call\b([^>]*)>([\s\S]*?)(?=<\/tool[-_]?call>|<tool[-_]?call\b|$)/gi;
  let m;
  while ((m = re.exec(text))) {
    const attrs = m[1] || '';
    const bodyRaw = m[2] || '';
    let name = /name\s*=\s*"([^"]+)"/i.exec(attrs)?.[1];
    let args = {};

    if (!name) {
      // 形态 A：<toolcall><toolname>pwsh</toolname><arguments>{...}</arguments></toolcall>
      const tn = /<toolname>\s*([^<]+?)\s*<\/toolname>/i.exec(bodyRaw);
      if (tn) {
        name = tn[1].trim();
        const ag = /<arguments>\s*([\s\S]*?)\s*<\/arguments>/i.exec(bodyRaw);
        if (ag) {
          try { args = JSON.parse(ag[1]); }
          catch {
            const jm2 = ag[1].match(/\{[\s\S]*\}/);
            if (jm2) { try { args = JSON.parse(jm2[0]); } catch { /* ignore */ } }
          }
        }
      }
    }

    if (!name) {
      // 形态 B：<toolcall>{"name":"pwsh","arguments":{...}}</toolcall>
      const jm = bodyRaw.match(/\{[\s\S]*\}/);
      if (jm) {
        try {
          const o = JSON.parse(jm[0]);
          name = o.name || o.tool;
          args = o.arguments || o.args || o.params || o.parameters || o.input || {};
        } catch { /* 不是 JSON */ }
      }
    }
    // 形态 C：<toolcall name="pwsh"><parameter name="command">dir</parameter></toolcall>
    if (!Object.keys(args).length) {
      const pr = /<parameter\s+name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)(?=<\/parameter>|<parameter\b|$)/gi;
      let p;
      while ((p = pr.exec(bodyRaw))) {
        const v = p[2].replace(/<\/?parameter\b[^>]*>/gi, '').trim();
        if (v) args[p[1].trim()] = v;
      }
    }

    if (!name || !allowed.has(name)) continue;
    calls.push({
      id: 'call_' + crypto.randomBytes(8).toString('hex'),
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
    clean = clean.replace(m[0], '');
  }
  clean = clean.replace(/<\/?tool[-_]?call\b[^>]*>/gi, '').replace(/\n{3,}/g, '\n\n').trim();
  return { calls, clean };
}

function extractPseudoCalls(text, allowed) {
  const calls = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*)\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(text))) {
    const name = m[1];
    if (!allowed.has(name)) continue;
    const args = {};
    const argRe = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^,]+))/g;
    let a;
    while ((a = argRe.exec(m[2]))) {
      const v = (a[2] ?? a[3] ?? a[4] ?? '').trim();
      if (v) args[a[1]] = v;
    }
    if (!Object.keys(args).length) continue;
    calls.push({
      id: 'call_' + crypto.randomBytes(8).toString('hex'),
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    });
  }
  return calls;
}

function extractBareJsonArgs(text, tools) {
  const defs = (tools || []).map((t) => t.function || t).filter((f) => f?.name);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false, j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) break; }
    }
    if (depth !== 0) break;
    let obj;
    try { obj = JSON.parse(text.slice(i, j + 1)); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;

    const keys = Object.keys(obj);
    if (!keys.length) continue;

    for (const f of defs) {
      const props = f.parameters?.properties || {};
      const required = f.parameters?.required || [];
      if (!required.length) continue;
      if (!required.every((k) => keys.includes(k))) continue;
      if (!keys.every((k) => k in props)) continue;   // 有陌生键就不认，避免误判
      out.push({
        id: 'call_' + crypto.randomBytes(8).toString('hex'),
        type: 'function',
        function: { name: f.name, arguments: JSON.stringify(obj) },
      });
      break;
    }
  }
  return out;
}

function extractCalls(text, tools) {
  const allowed = new Set((tools || []).map((t) => (t.function || t)?.name).filter(Boolean));
  const calls = [];

  // 1) <toolcall> 形态（标准模式原生）
  if (/<tool[-_]?call/i.test(text)) {
    const r = extractToolcallXml(text, allowed);
    if (r.calls.length) return r;
  }

  // 1.5) 模型自创的伪代码写法： pwsh(command="dir C:\\")
  {
    const pseudo = extractPseudoCalls(text, allowed);
    if (pseudo.length) {
      const idx = text.search(/<\/?\s*tool\s*call\s*>/i);
      let rest = text.replace(/<\/?\s*tool\s*call\s*>/gi, '');
      const cut = rest.search(/<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML|<\/?\s*tool[-_]?call|invoke\s+name\s*=|parameter\s+name\s*=/i);
      if (cut >= 0) rest = rest.slice(0, cut);
      return { calls: pseudo, clean: scrubMarkup(rest).trim() };
    }
  }

  // 1.6) 只有参数的裸 JSON：{"command":"dir C:\\"}
  {
    const bare = extractBareJsonArgs(text, tools);
    if (bare.length) {
      let rest = text.replace(/\{[\s\S]*?\}/, '').replace(/<\/?\s*arguments\s*>/gi, '');
      return { calls: bare, clean: scrubMarkup(rest).trim() };
    }
  }

  // 2) DSML（尖括号后可能有空格）
  const MARK = /<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML\s*(?:[|｜]\s*){1,2}[^>]*>/gi;
  const invokeRe = /invoke\s+name\s*=\s*"([^"]+)"/gi;
  const marks = [];
  let m;
  while ((m = invokeRe.exec(text))) marks.push({ name: m[1].trim(), start: m.index, end: invokeRe.lastIndex });

  for (let i = 0; i < marks.length; i++) {
    if (!allowed.has(marks[i].name)) continue;
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].start : text.length;
    const body = text.slice(marks[i].end, bodyEnd);
    const args = {};
    const paramRe = /parameter\s+name\s*=\s*"([^"]+)"[^>]*>([\s\S]*?)(?=<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML|parameter\s+name\s*=|$)/gi;
    let p;
    while ((p = paramRe.exec(body))) {
      const v = p[2].replace(MARK, '').trim();
      if (v) args[p[1].trim()] = v;
    }
    calls.push({
      id: 'call_' + crypto.randomBytes(8).toString('hex'),
      type: 'function',
      function: { name: marks[i].name, arguments: JSON.stringify(args) },
    });
  }

  // 围栏块兜底
  if (!calls.length) {
    const FENCE = /```([A-Za-z0-9_-]+)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```/g;
    let f;
    let acc = text;
    while ((f = FENCE.exec(text))) {
      if (!allowed.has(f[1])) continue;
      let args;
      try { args = JSON.parse(f[2]); } catch { args = { command: f[2].trim() }; }
      calls.push({ id: 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function', function: { name: f[1], arguments: JSON.stringify(args) } });
      acc = acc.replace(f[0], '');   // 围栏本身也要从正文里删掉，否则会既执行又显示代码块
    }
    if (calls.length) {
      return { calls, clean: acc.replace(/<\/?system>[\s\S]*?<\/system>/gi, '').trim() };
    }
  }

  // 裁切点：不只有 DSML 外壳，模型有时只输出 invoke/parameter 裸标签，
  // 那些也必须从正文里切掉，否则整段会糊到聊天里。
  const CUT_RE = /<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML|<\/?tool[-_]?call|invoke\s+name\s*=|parameter\s+name\s*=|<\/?\s*parameter|<\/?\s*invoke/i;
  let clean = text;
  const first = text.search(CUT_RE);
  if (first >= 0) {
    clean = text.slice(0, first).trim();
  }
  clean = clean.replace(MARK, '').replace(/<\/?tool[-_]?call\b[^>]*>/gi, '').trim();
  return { calls, clean: scrubMarkup(clean) };
}

export {
  sanitizeArg,
  scrubMarkup,
  safePrefix,
  filterUsableCalls,
  extractToolcallXml,
  extractPseudoCalls,
  extractBareJsonArgs,
  extractCalls,
};
