// 工具调用解析（从 adp-proxy.mjs 自动抽取，两边共用）
// 支持：<toolcall>/<tool_call>/<tool-call>/<tool call>、<toolname>+<arguments>、
//       < ||DSML || invoke>、伪代码 pwsh(...)、裸 JSON、围栏块
import crypto from 'node:crypto';

function sanitizeArg(v) {
  let s = String(v ?? '');
  // 从第一个可疑标记处截断
  let cut = s.length;
  const pats = [
    /<[^>]{0,60}DSML/i,
    /[|｜]\s*DSML/i,
    /<\/?\s*tool[\s_-]?call\b/i,
    /<\/?\s*parameter\b/i,
    /<\/?\s*invoke\b/i,
    /<\/?\s*arguments\b/i,
    /<\/?\s*function_calls\b/i,
  ];
  for (const p of pats) {
    const m = p.exec(s);
    if (m && m.index < cut) cut = m.index;
  }
  s = s.slice(0, cut);
  // 只清已知调用外壳标签，保留代码/HTML/泛型/比较符里的合法 <...>
  return s
    .replace(/<success\b[^>]*>\s*(?:true|false)\s*<\/success>/gi, '')
    .replace(/<\/?\s*(?:tool[\s_-]?call|tool[\s_-]?name|tool|parameter|invoke|arguments|function_calls|task_done|final_response|success)\b[^>]*>/gi, '')
    .trim();
}

function scrubMarkup(s) {
  let out = String(s || '');
  const MARKER_CH = /[<>\s/|"'=_\-A-Za-z0-9]/;

  for (let i = 0; i < 8; i++) {
    const m = /DSML|<\s*tool[\s_-]?call\b[^>]*\bname\s*=|<\/?\s*parameter\b|<\/?\s*invoke\b|<\/?\s*arguments\b/i.exec(out);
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

/** 单反引号行内代码的区间。三反引号围栏不算 —— 围栏块是受支持的调用格式。 */
function inlineCodeSpans(text) {
  const src = String(text || '');
  const spans = [];
  const re = /```[\s\S]*?(?:```|$)|`[^`\n]*`?/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[0].startsWith('```')) continue;
    spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

/** 把文本按单反引号行内代码区间切分（三反引号围栏不算） */
function splitByInlineCode(text) {
  const src = String(text || '');
  const spans = inlineCodeSpans(src);
  if (!spans.length) return [{ inline: false, text: src, start: 0 }];
  const segs = [];
  let cursor = 0;
  for (const [s, e] of spans) {
    if (s > cursor) segs.push({ inline: false, text: src.slice(cursor, s), start: cursor });
    segs.push({ inline: true, text: src.slice(s, e), start: s });
    cursor = e;
  }
  if (cursor < src.length) segs.push({ inline: false, text: src.slice(cursor), start: cursor });
  return segs;
}

/** 只对单反引号行内代码之外的文本做变换，行内代码原样保留 */
function mapOutsideInlineCode(text, fn) {
  return splitByInlineCode(text).map((seg) => (seg.inline ? seg.text : fn(seg.text))).join('');
}

/** 把单反引号行内代码替换成等长空格，保持下标与原文一致，用于搜索标记边界 */
function maskInlineCode(text) {
  const src = String(text || '');
  const spans = inlineCodeSpans(src);
  if (!spans.length) return src;
  let out = '';
  let cursor = 0;
  for (const [s, e] of spans) {
    out += src.slice(cursor, s) + ' '.repeat(e - s);
    cursor = e;
  }
  return out + src.slice(cursor);
}

const SUCCESS_WRAPPER_RE = /<parameter\b[^>]*\bname\s*=\s*["']?success["']?[^>]*>\s*(?:true|false)\b(?:\s*<\/parameter\b[^>]*>)?|<success\b[^>]*>\s*(?:true|false)\b(?:\s*<\/success\b[^>]*>)?/gi;

/** 把纯平台 success 外壳替换成等长空格，保留原字符下标给标记扫描器使用 */
function maskPlatformWrapperTags(s) {
  return String(s || '').replace(SUCCESS_WRAPPER_RE, (m) => ' '.repeat(m.length));
}

/** 判定某段文本里是否真的存在残缺工具调用边界，返回应裁切下标，光秃秃的 <toolcall> 提及返回 -1 */
function findBareCutIndex(text) {
  const masked = maskPlatformWrapperTags(maskInlineCode(text));
  let cut = -1;
  const check = (idx) => { if (idx >= 0 && (cut < 0 || idx < cut)) cut = idx; };

  check(masked.search(/<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML|invoke\s+name\s*=|parameter\s+name\s*=|<\/?\s*parameter|<\/?\s*invoke/i));
  check(masked.search(/<\s*tool[\s_-]?call\b[^>]*\bname\s*=/i));

  const openRe = /<\s*tool[\s_-]?call\b[^>]*>/gi;
  let m;
  while ((m = openRe.exec(masked))) {
    const after = masked.slice(m.index + m[0].length);
    if (/^\s*(?:<\s*\/\s*tool[\s_-]?call\b|$)/i.test(after)) continue;
    const look = after.slice(0, 200);
    const hasBody = /^\s*(?:[{<]|"?name"?\s*[:=])/i.test(after)
      || /\{\s*"|<\s*parameter\b|<\s*tool[\s_-]?name\b|<\s*arguments\b|invoke\s+name\s*=/i.test(look);
    if (hasBody) { check(m.index); break; }
  }
  return cut;
}

/** 清理残留外壳标签（保留无属性的裸 <toolcall> 提及，但清掉 </task_done> / </final_response> 及未闭合 success 参数标签） */
function stripPlatformWrapperTags(s) {
  return String(s || '')
    .replace(SUCCESS_WRAPPER_RE, '')
    .replace(/<\/?\s*(?:task_done|final_response)\b[^>]*>/gi, '');
}

function stripResidualToolTags(seg) {
  return stripPlatformWrapperTags(seg)
    .replace(/<\/?tool[\s_-]?call\b[^>]*\bname\s*=[^>]*>/gi, '');
}

/** 按反引号行内代码与三反引号围栏切分文本，清理正文残留标签时跳过所有代码片段 */
function splitAllCodeSpans(text) {
  const src = String(text || '');
  const segs = [];
  const re = /```[\s\S]*?(?:```|$)|`[^`\n]*`?/g;
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    if (m.index > last) segs.push({ code: false, text: src.slice(last, m.index) });
    segs.push({ code: true, text: m[0] });
    last = m.index + m[0].length;
  }
  if (last < src.length) segs.push({ code: false, text: src.slice(last) });
  return segs;
}

/** 清理正文里的残余外壳：</task_done>、未配对闭合 </toolcall>、调用轮多余空壳/整行标签；
 *  合法的协议提及（如「我会输出 <toolcall> 块」或成对「<toolcall> 和 </toolcall>」）保留 */
function stripResidualShellTags(text, hadCalls = false) {
  let segs = splitAllCodeSpans(text).map((seg) => {
    if (seg.code) return seg;
    let s = stripPlatformWrapperTags(seg.text);
    if (hadCalls) {
      s = s
        .replace(/<\s*tool[\s_-]?call\b[^>]*>\s*<\/tool[\s_-]?call\b[^>]*>/gi, '')
        .replace(/^[ \t]*<\/?tool[\s_-]?call\b[^>]*>[ \t]*$/gmi, '');
    }
    return { code: false, text: s };
  });

  let openDepth = 0;
  const tagRe = /<\/?tool[\s_-]?call\b[^>]*>/gi;
  segs = segs.map((seg) => {
    if (seg.code) return seg;
    const s = seg.text.replace(tagRe, (m) => {
      if (m.startsWith('</')) {
        if (openDepth > 0) { openDepth--; return m; }
        return '';
      }
      openDepth++;
      return m;
    });
    return { code: false, text: s };
  });

  const hasNonCodeContent = segs.some((s) => (
    s.code ? s.text.trim() !== '' : s.text.replace(tagRe, '').trim() !== ''
  ));
  if (!hasNonCodeContent) return '';
  return segs.map((s) => s.text).join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 模型在行内代码里引用协议（`<toolcall>{"name":...}</toolcall>`）时只是举例，不该被执行 */
function isInsideInlineCode(text, pos) {
  if (typeof pos !== 'number' || pos < 0) return false;
  return inlineCodeSpans(text).some(([s, e]) => pos >= s && pos < e);
}

function safePrefix(buf) {
  const idx = buf.search(/[<`]/);
  if (idx === -1) return buf;                 // 没有可疑字符，整段可发
  if (idx > 0) return buf.slice(0, idx);      // 发到可疑字符之前
  // 整段以可疑字符开头：扣着；实在不像标记（太长）就放行大部分
  if (buf.length > 800) return buf.slice(0, buf.length - 60);
  return '';
}

function coerceScalarType(val, type) {
  if ((type === 'number' || type === 'integer') && typeof val === 'string') {
    const n = Number(val.trim());
    if (val.trim() !== '' && !Number.isNaN(n)) return type === 'integer' ? Math.trunc(n) : n;
  }
  if (type === 'boolean' && typeof val === 'string') return val.trim().toLowerCase() === 'true';
  return val;
}

function coerceObjectArray(arr, itemSchema, skipSanitize) {
  const itemProps = itemSchema?.properties || {};
  const itemReq = itemSchema?.required || [];
  const strictProps = itemSchema?.additionalProperties === false && Object.keys(itemProps).length > 0;
  const hasPathProp = itemProps.path?.type === 'string';
  const hasLabelProp = itemProps.label?.type === 'string';
  const hasQuestionProp = itemProps.question?.type === 'string';
  const out = [];

  for (let rawEl of arr) {
    if (typeof rawEl === 'string') {
      const t = rawEl.trim();
      if (!t) continue;
      if (t.startsWith('{')) {
        const parsed = parseJsonLoose(t);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rawEl = parsed;
      }
      if (typeof rawEl === 'string') {
        const s = skipSanitize ? t : sanitizeArg(t);
        if (hasPathProp) rawEl = { path: s };
        else if (hasLabelProp) rawEl = { label: s };
        else if (hasQuestionProp) rawEl = { question: s };
        else continue;
      }
    }
    if (!rawEl || typeof rawEl !== 'object' || Array.isArray(rawEl)) continue;

    const src = { ...rawEl };
    const applyAlias = (target, aliases) => {
      if (itemProps[target]?.type !== 'string' || typeof src[target] === 'string') return;
      for (const a of aliases) {
        if (typeof src[a] === 'string') {
          src[target] = src[a];
          delete src[a];
          break;
        }
      }
    };
    applyAlias('path', ['file_path', 'target_file', 'filepath']);
    applyAlias('question', ['prompt', 'title', 'text']);
    applyAlias('label', ['name', 'title', 'text', 'value']);
    applyAlias('description', ['desc']);

    const cleanEl = {};
    for (const [ek, ev] of Object.entries(src)) {
      if (strictProps && !(ek in itemProps)) continue;
      const val = coerceValueBySchema(ev, itemProps[ek], skipSanitize);
      if (val === '' && !itemReq.includes(ek)) continue;
      cleanEl[ek] = val;
    }
    if (itemProps.id?.type === 'string' && itemReq.includes('id') && hasQuestionProp && (cleanEl.id === undefined || String(cleanEl.id).trim() === '') && cleanEl.question) {
      cleanEl.id = `q${out.length + 1}`;
    }
    const ok = itemReq.every((rk) => {
      const rv = cleanEl[rk];
      if (rv === undefined || rv === null) return false;
      if (Array.isArray(rv)) return rv.length > 0;
      return String(rv).trim() !== '';
    });
    if (ok) out.push(cleanEl);
  }
  return out;
}

function coerceValueBySchema(rawVal, schema, skipSanitize) {
  let val = (typeof rawVal === 'string' && !skipSanitize) ? sanitizeArg(rawVal) : rawVal;
  const t = schema?.type;

  // 按 schema 纠正类型：模型经常把数字写成字符串（timeoutMs: "30000"），
  // 客户端会直接报 invalid arguments 拒掉。
  val = coerceScalarType(val, t);

  // 数组参数：模型常写成字符串（"[]"、"Get-ChildItem ..."），或把 object[] 写成字符串数组 / 单对象
  if (t === 'array') {
    if (typeof val === 'string') {
      const s = val.trim();
      let done = false;
      if (s.startsWith('[')) {
        const p = parseJsonLoose(s);
        if (Array.isArray(p)) { val = p; done = true; }
      } else if (s.startsWith('{') && schema?.items?.type === 'object') {
        const p = parseJsonLoose(s);
        if (p && typeof p === 'object' && !Array.isArray(p)) { val = [p]; done = true; }
      }
      if (!done) {
        const itemType = schema?.items?.type;
        const ip = schema?.items?.properties || {};
        if (!itemType || itemType === 'string' || ip.path || ip.label || ip.question) val = s ? [s] : [];
      }
    } else if (val && typeof val === 'object' && !Array.isArray(val) && schema?.items?.type === 'object') {
      val = [val];
    }
    if (Array.isArray(val) && schema?.items?.type === 'object') {
      val = coerceObjectArray(val, schema.items, skipSanitize);
    }
  }

  // 对象参数：模型偶尔把嵌套对象写成 JSON 字符串（"{...}"），自动还原成对象
  if (t === 'object' && typeof val === 'string') {
    const s = val.trim();
    if (s.startsWith('{')) {
      const p = parseJsonLoose(s);
      if (p && typeof p === 'object' && !Array.isArray(p)) val = p;
    }
  }
  return val;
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
    // 兼容 DSML 等格式把完整参数包在 <parameter name="arguments">{...}</parameter> 里
    let unwrappedJson = false;
    for (const wk of ['arguments', 'args', 'params', 'parameters', 'input']) {
      if (wk in args && !(wk in props)) {
        const inner = typeof args[wk] === 'string' ? parseJsonLoose(args[wk]) : args[wk];
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
          delete args[wk];
          args = { ...inner, ...args };
          unwrappedJson = true;
          break;
        }
      }
    }
    // 兼容模型调用 present / ask_user_question 这类单必填 object[] 工具时直接把单个对象字段拍平在顶层
    for (const rk of required) {
      if (rk in args || props[rk]?.type !== 'array' || props[rk]?.items?.type !== 'object') continue;
      const itemProps = props[rk].items?.properties || {};
      if (itemProps.path?.type === 'string' && ('path' in args || 'file_path' in args || 'file' in args)) {
        const single = args.file && typeof args.file === 'object'
          ? args.file
          : { path: args.path ?? args.file_path ?? args.file, ...(args.description !== undefined ? { description: args.description } : {}) };
        const rest = { ...args };
        for (const lk of ['path', 'file_path', 'file', 'description']) {
          if (!(lk in props)) delete rest[lk];
        }
        args = { ...rest, [rk]: [single] };
      } else if (itemProps.question?.type === 'string' && ('question' in args || 'prompt' in args)) {
        const single = {
          ...(args.id !== undefined ? { id: args.id } : {}),
          question: args.question ?? args.prompt,
          ...(args.header !== undefined ? { header: args.header } : {}),
          ...(args.options !== undefined ? { options: args.options } : {}),
          ...(args.multi_select !== undefined ? { multi_select: args.multi_select } : {}),
        };
        const rest = { ...args };
        for (const lk of ['id', 'question', 'prompt', 'header', 'options', 'multi_select']) {
          if (!(lk in props)) delete rest[lk];
        }
        args = { ...rest, [rk]: [single] };
      }
    }

    const skipSanitize = !!(c._trustedJson || unwrappedJson);
    const cleaned = {};
    for (const [k, v] of Object.entries(args)) {
      if (!(k in props) && def.parameters?.additionalProperties === false) continue;
      // 合法 JSON 界定出来的字段（如 write 的正文、edit 的代码片段）允许含 <toolcall>/DSML 示例，不能一刀截断；
      // 仅对正则切分出来、可能粘连外层标记的非 JSON 参数执行 sanitizeArg。
      const val = coerceValueBySchema(v, props[k], skipSanitize);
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
    const { _trustedJson, _pos, _span, ...publicCall } = c;
    out.push({ ...publicCall, function: { ...c.function, arguments: JSON.stringify(cleaned) } });
  }
  return out;
}

/** 容错 JSON 解析：模型写大段代码/HTML 时常在字符串里直接换行或漏转义引号，先原样解析，失败再逐层修复 */
function parseJsonLoose(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* 走容错修复 */ }

  const escapeCtrlInStrings = (str) => {
    let out = '';
    let inStr = false;
    let esc = false;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      if (inStr) {
        if (esc) { out += c; esc = false; continue; }
        if (c === '\\') { out += c; esc = true; continue; }
        if (c === '"') { out += c; inStr = false; continue; }
        if (c === '\n') { out += '\\n'; continue; }
        if (c === '\r') { out += '\\r'; continue; }
        if (c === '\t') { out += '\\t'; continue; }
        const code = c.charCodeAt(0);
        if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, '0')}`; continue; }
        out += c;
      } else {
        if (c === '"') inStr = true;
        out += c;
      }
    }
    return out;
  };

  try { return JSON.parse(escapeCtrlInStrings(s)); } catch { /* 继续尝试修复大字符串里漏转义的引号 */ }

  // 把一段字符串内容里未转义的 " 转义成 \"（保留原本已转义的 \"）
  const escapeUnescapedQuotes = (inner) => {
    let out = '';
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i];
      if (c === '\\') {
        out += c + (inner[i + 1] ?? '');
        i++;
      } else if (c === '"') {
        out += '\\"';
      } else {
        out += c;
      }
    }
    return out;
  };

  // 多字段修复：常见于 edit(file_path, old_string, new_string) 或 write(file_path, content)，
  // 按 {"key":" / ,"key":" 定位每个字符串字段的值区间，逐段修复漏转义引号。
  const tailClose = s.match(/"\s*\}+\s*$/);
  if (tailClose) {
    const fieldRe = /(?:^|\{|,)\s*"([A-Za-z_][A-Za-z0-9_]*)"\s*:\s*"/g;
    const fields = [];
    let m;
    while ((m = fieldRe.exec(s))) {
      const valStart = m.index + m[0].length;
      if (valStart <= tailClose.index) fields.push({ key: m[1], matchStart: m.index, valStart });
    }
    if (fields.length) {
      let rebuilt = '';
      let cursor = 0;
      for (let i = 0; i < fields.length; i++) {
        const f = fields[i];
        let valEnd;
        if (i + 1 < fields.length) {
          // 定位当前字段的闭合引号：紧贴逗号 ',' 之前（兼容中间隔了 "arguments":{ 嵌套壳的情况）
          const beforeNext = s.slice(f.valStart, fields[i + 1].matchStart);
          const sep = beforeNext.match(/^([\s\S]*)"\s*(?:,\s*(?:"[A-Za-z_][A-Za-z0-9_]*"\s*:\s*\{\s*)?)?$/);
          if (!sep) continue;
          valEnd = f.valStart + sep[1].length;
        } else {
          valEnd = tailClose.index;
        }
        if (valEnd < f.valStart) continue;
        rebuilt += s.slice(cursor, f.valStart) + escapeUnescapedQuotes(s.slice(f.valStart, valEnd));
        cursor = valEnd;
      }
      rebuilt += s.slice(cursor);
      try { return JSON.parse(escapeCtrlInStrings(rebuilt)); } catch { /* ignore */ }
    }
  }
  return null;
}

function extractToolcallXml(text, allowed) {
  const calls = [];
  const rmSpans = [];
  const codeSpans = inlineCodeSpans(text);
  const inInline = (pos) => codeSpans.some(([s, e]) => pos >= s && pos < e);
  const openRe = /<tool[\s_-]?call\b([^>]*)>/gi;
  let m;
  while ((m = openRe.exec(text))) {
    const openStart = m.index;
    if (inInline(openStart)) continue;
    const attrs = m[1] || '';
    const tagEnd = openRe.lastIndex;

    let bodyRaw = '';
    let blockEnd = -1;
    let wsEnd = tagEnd;
    while (wsEnd < text.length && /\s/.test(text[wsEnd])) wsEnd++;
    if (text[wsEnd] === '{') {
      // 优先按 JSON 花括号配平找外层结束边界，避免参数字符串里内嵌 <toolcall> / </toolcall> 时被提前截断
      const braceEnd = matchBrace(text, wsEnd);
      if (braceEnd > 0) {
        const tail = text.slice(braceEnd);
        const closeMatch = /^\s*<\/tool[\s_-]?call\b[^>]*>/i.exec(tail);
        if (closeMatch) {
          bodyRaw = text.slice(wsEnd, braceEnd);
          blockEnd = braceEnd + closeMatch[0].length;
        } else if (/^\s*(?:<tool[\s_-]?call\b|$)/i.test(tail)) {
          bodyRaw = text.slice(wsEnd, braceEnd);
          blockEnd = braceEnd;
        }
      }
    }
    if (blockEnd < 0) {
      const boundRe = /<\/tool[\s_-]?call\b[^>]*>|<tool[\s_-]?call\b/gi;
      boundRe.lastIndex = tagEnd;
      let bm;
      let bodyEnd = text.length;
      blockEnd = text.length;
      while ((bm = boundRe.exec(text))) {
        if (inInline(bm.index)) continue;
        bodyEnd = bm.index;
        blockEnd = bm[0].startsWith('</') ? boundRe.lastIndex : bm.index;
        break;
      }
      bodyRaw = text.slice(tagEnd, bodyEnd);
    }
    openRe.lastIndex = blockEnd;

    let name = /name\s*=\s*"([^"]+)"/i.exec(attrs)?.[1];
    let args = {};
    let trustedJson = false;

    if (!name) {
      // 形态 A：<toolcall><toolname>pwsh</toolname><arguments>{...}</arguments></toolcall>
      const tn = /<tool[\s_-]?name>\s*([^<]+?)\s*<\/tool[\s_-]?name>/i.exec(bodyRaw);
      if (tn) {
        name = tn[1].trim();
        const ag = /<arguments>\s*([\s\S]*?)\s*<\/arguments>/i.exec(bodyRaw);
        if (ag) {
          const parsed = parseJsonLoose(ag[1]) || parseJsonLoose(ag[1].match(/\{[\s\S]*\}/)?.[0]);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { args = parsed; trustedJson = true; }
        }
      }
    }

    // 形态 A2：<tool call><tool name="pwsh">dir</tool></tool call>
    //          或 <tool name="pwsh">...</tool>（名字在属性上）
    if (!name) {
      const na = /<tool[\s_-]?name\s+name\s*=\s*"([^"]+)"/i.exec(bodyRaw)
        || /<tool\s+name\s*=\s*"([^"]+)"/i.exec(bodyRaw);
      if (na) {
        name = na[1].trim();
        const ag = /<arguments>\s*([\s\S]*?)\s*<\/arguments>/i.exec(bodyRaw);
        if (ag) {
          const parsed = parseJsonLoose(ag[1]) || parseJsonLoose(ag[1].match(/\{[\s\S]*\}/)?.[0]);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) { args = parsed; trustedJson = true; }
        }
      }
    }

    if (!name) {
      // 形态 B：<toolcall>{"name":"pwsh","arguments":{...}}</toolcall>
      // 兼容：arguments 为 JSON 字符串；或参数直接拍平在顶层 {"name":"pwsh","command":"..."}
      const jm = bodyRaw.match(/\{[\s\S]*\}/);
      if (jm) {
        const o = parseJsonLoose(jm[0]);
        if (o && typeof o === 'object' && !Array.isArray(o)) {
          name = o.name || o.tool || name;
          let rawArgs = o.arguments ?? o.args ?? o.params ?? o.parameters ?? o.input;
          if (typeof rawArgs === 'string') {
            rawArgs = parseJsonLoose(rawArgs) ?? rawArgs;
          }
          if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
            args = rawArgs;
            trustedJson = true;
          } else {
            const flat = {};
            for (const [k, v] of Object.entries(o)) {
              if (k === 'name' || k === 'tool') continue;
              flat[k] = v;
            }
            if (Object.keys(flat).length) { args = flat; trustedJson = true; }
          }
        }
      }
    }

    // 形态 B2：<tool_call name="pwsh">{"command":"dir"}</tool_call>
    //         name 在属性上，body 是裸参数 JSON（没有 name 字段）
    if (name && !Object.keys(args).length) {
      const jm = bodyRaw.match(/\{[\s\S]*\}/);
      if (jm) {
        const o = parseJsonLoose(jm[0]);
        if (o && typeof o === 'object' && !o.name && !o.tool) { args = o; trustedJson = true; }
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
      _pos: openStart,
      _trustedJson: trustedJson,
    });
    rmSpans.push([openStart, blockEnd]);
  }
  let clean = text;
  for (let i = rmSpans.length - 1; i >= 0; i--) {
    clean = clean.slice(0, rmSpans[i][0]) + clean.slice(rmSpans[i][1]);
  }
  clean = mapOutsideInlineCode(clean, stripResidualToolTags)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { calls, clean };
}

function extractPseudoCalls(text, allowed) {
  const calls = [];
  const codeSpans = inlineCodeSpans(text);
  const re = /([A-Za-z_][A-Za-z0-9_]*)\(([^()]*)\)/g;
  let m;
  while ((m = re.exec(text))) {
    if (codeSpans.some(([s, e]) => m.index >= s && m.index < e)) continue;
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
      _pos: m.index,
    });
  }
  return calls;
}

const WRAP_KEYS = ['arguments', 'args', 'params', 'parameters', 'input'];

function matchBrace(text, start) {
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < text.length; j++) {
    const ch = text[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return j + 1; }
  }
  return -1;
}

/** 裸参数对象若被 {"name":"工具名","arguments":{...}} 外壳包着，返回外壳的起止区间；
 *  否则调用方只剔掉内层，正文里会残留 {"name":"write","arguments":} 这种断壳。 */
function enclosingShell(text, innerStart, innerEnd, toolName, names) {
  let p = innerStart - 1;
  while (p >= 0 && /\s/.test(text[p])) p--;
  if (p < 0 || text[p] !== ':') return null;
  p--;
  while (p >= 0 && /\s/.test(text[p])) p--;
  if (p < 0 || text[p] !== '"') return null;
  const keyEnd = p;
  let q = p - 1;
  while (q >= 0 && /[A-Za-z_]/.test(text[q])) q--;
  if (q < 0 || text[q] !== '"') return null;
  if (!WRAP_KEYS.includes(text.slice(q + 1, keyEnd))) return null;

  let b = q - 1;
  while (b >= 0 && text[b] !== '{') {
    if (text[b] === '}') return null;
    b--;
  }
  if (b < 0) return null;

  const head = text.slice(b + 1, q);
  if (head.includes('{') || head.includes('}')) return null;
  const nameKey = new RegExp(`"(?:name|tool)"\\s*:\\s*"([^"]*)"`);
  const outerName = nameKey.exec(head)?.[1];
  if (outerName === undefined) return null;
  if (outerName !== toolName && !names.has(outerName)) return null;

  const end = matchBrace(text, b);
  return end < 0 ? null : [b, end];
}

function extractBareJsonArgs(text, tools) {
  const defs = (tools || []).map((t) => t.function || t).filter((f) => f?.name);
  const names = new Set(defs.map((f) => f.name));
  const codeSpans = inlineCodeSpans(text);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    if (codeSpans.some(([s, e]) => i >= s && i < e)) continue;
    let depth = 0, inStr = false, esc = false, j = i;
    for (; j < text.length; j++) {
      const c = text[j];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) break; }
    }
    if (depth !== 0) continue;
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
      let spanStart = i, spanEnd = j + 1;
      for (let lv = 0; lv < 3; lv++) {
        const ext = enclosingShell(text, spanStart, spanEnd, f.name, names);
        if (!ext) break;
        [spanStart, spanEnd] = ext;
      }
      out.push({
        id: 'call_' + crypto.randomBytes(8).toString('hex'),
        type: 'function',
        function: { name: f.name, arguments: JSON.stringify(obj) },
        _span: [spanStart, spanEnd],
        _pos: spanStart,
        _trustedJson: true,
      });
      i = spanEnd - 1;
      break;
    }
  }
  return out;
}


/** 找出文本里所有最外层配平的 {...} 区间（跳过字符串里的花括号） */
function findJsonSpans(text) {
  const spans = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{') continue;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = j + 1; break; } }
    }
    if (end < 0) break;
    spans.push([i, end]);
    i = end - 1;
  }
  return spans;
}

/** 退化的工具调用空壳：name 命中工具表，但有效参数里一个声明过的参数名都没有。
 *  典型形态 {"name":"edit","arguments":{"name":"edit","arguments":{}}} —— 参数里又套了一层壳。 */
function isDegenerateShell(obj, byName) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const name = obj.name ?? obj.tool;
  if (typeof name !== 'string' || !byName.has(name)) return false;
  const props = byName.get(name).parameters?.properties || {};

  let inner = obj;
  for (const wk of WRAP_KEYS) {
    if (!(wk in obj)) continue;
    const v = obj[wk];
    if (typeof v === 'string') {
      try { inner = JSON.parse(v); } catch { return false; }
    } else {
      inner = v;
    }
    break;
  }
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return false;
  return !Object.keys(inner).some((k) => k in props);
}

/** 把退化空壳从正文里剥掉（跳过单反引号行内代码），返回 { text, count } */
function stripDegenerateShells(text, tools) {
  const src = String(text || '');
  const byName = new Map((tools || []).map((t) => t.function || t).filter((f) => f?.name).map((f) => [f.name, f]));
  if (!byName.size) return { text: src, count: 0 };

  const codeSpans = inlineCodeSpans(src);
  let out = '';
  let count = 0;
  let cursor = 0;
  for (const [s, e] of findJsonSpans(src)) {
    if (s < cursor) continue;
    if (codeSpans.some(([cs, ce]) => s >= cs && s < ce)) continue;
    let obj;
    try { obj = JSON.parse(src.slice(s, e)); } catch { continue; }
    if (!isDegenerateShell(obj, byName)) continue;
    out += src.slice(cursor, s);
    cursor = e;
    count++;
  }
  let result = count ? out + src.slice(cursor) : src;

  // 模型有时在正文里留下写了一半的调用抬头 {"name": "pwsh", "arguments":，后面直接接人话（真调用已经另写完整），
  // 没有参数值的抬头不可能是有效调用，直接剥掉
  const danglingRe = /\{\s*"(?:name|tool)"\s*:\s*"([^"]+)"\s*,\s*"(?:arguments|args|params|parameters|input)"\s*:(?!\s*(?:[{\["]|true\b|false\b|null\b|-?\d))/g;
  const inlineSpans = inlineCodeSpans(result);
  let dangling = 0;
  const stripped = result.replace(danglingRe, (m, nm, offset) => {
    if (!byName.has(nm)) return m;
    if (inlineSpans.some(([cs, ce]) => offset >= cs && offset < ce)) return m;
    dangling++;
    return '';
  });
  if (dangling) { result = stripped; count += dangling; }

  if (!count) return { text: src, count: 0 };
  return { text: result.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), count };
}

function extractCallsRaw(text, tools) {
  const allowed = new Set((tools || []).map((t) => (t.function || t)?.name).filter(Boolean));
  const defs = (tools || []).map((t) => t.function || t).filter((f) => f?.name);
  const calls = [];

  // 1) <toolcall> 形态（标准模式原生）
  if (/<tool[\s_-]?call/i.test(text)) {
    const r = extractToolcallXml(text, allowed);
    if (r.calls.length) return r;
  }

  // 1.5) 模型自创的伪代码写法： pwsh(command="dir C:\\")
  {
    const pseudo = extractPseudoCalls(text, allowed);
    if (pseudo.length) {
      let rest = mapOutsideInlineCode(text, stripResidualToolTags);
      const cut = findBareCutIndex(rest);
      if (cut >= 0) rest = rest.slice(0, cut);
      return { calls: pseudo, clean: mapOutsideInlineCode(rest, scrubMarkup).trim() };
    }
  }

  // 1.6) 只有参数的裸 JSON：{"command":"dir C:\\"}
  {
    const bare = extractBareJsonArgs(text, tools);
    if (bare.length) {
      // 按精确起止区间倒序剔除，避免嵌套 JSON 被非贪婪正则删残
      let rest = text;
      for (let k = bare.length - 1; k >= 0; k--) {
        const span = bare[k]._span;
        if (span) rest = rest.slice(0, span[0]) + rest.slice(span[1]);
        delete bare[k]._span;
      }
      rest = mapOutsideInlineCode(rest, (seg) => scrubMarkup(seg.replace(/<\/?\s*arguments\s*>/gi, ''))).trim();
      return { calls: bare, clean: rest };
    }
  }

  // 2) DSML（尖括号后可能有空格）
  const codeSpans = inlineCodeSpans(text);
  const inInline = (pos) => codeSpans.some(([s, e]) => pos >= s && pos < e);
  const MARK = /<+\s*\/?\s*(?:[|｜]\s*){1,2}\s*DSML\s*(?:[|｜]\s*){1,2}[^>]*>/gi;
  const invokeRe = /invoke\s+name\s*=\s*"([^"]+)"/gi;
  const marks = [];
  let m;
  while ((m = invokeRe.exec(text))) {
    if (!inInline(m.index)) marks.push({ name: m[1].trim(), start: m.index, end: invokeRe.lastIndex });
  }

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
      _pos: marks[i].start,
    });
  }

  // 围栏块兜底
  if (!calls.length) {
    // 语言名别名：模型常把 pwsh 写成 powershell / ps / shell / bash
    const ALIAS = {
      powershell: 'pwsh', ps: 'pwsh', ps1: 'pwsh', shell: 'pwsh', sh: 'pwsh',
      cmd: 'pwsh', bat: 'pwsh', console: 'pwsh', posh: 'pwsh',
    };
    const resolveName = (s) => {
      const t = String(s || '').trim().toLowerCase();
      if (allowed.has(t)) return t;
      const a = ALIAS[t];
      if (a && allowed.has(a)) return a;
      return null;
    };

    const FENCE = /```([\s\S]*?)```/g;
    const fenced = [];
    let f;
    let acc = text;
    while ((f = FENCE.exec(text))) {
      const inner = (f[1] || '');
      const nl = inner.indexOf('\n');
      const info = (nl >= 0 ? inner.slice(0, nl) : inner).trim();
      const body = (nl >= 0 ? inner.slice(nl + 1) : '').trim();
      fenced.push({ raw: f[0], info, body, index: f.index });
    }

    // 页面里单独出现的「<任意文字 pwsh>」标签，表示接下来这个块是 pwsh 调用
    const hintName = (() => {
      const TAG = /<([^<>]{1,40})>/g;
      let m;
      while ((m = TAG.exec(text))) {
        if (inInline(m.index)) continue;
        for (const w of (m[1] || '').split(/[^A-Za-z0-9_-]+/)) {
          const n = resolveName(w);
          if (n) return n;
        }
      }
      return null;
    })();

    for (const { raw, info, body, index } of fenced) {
      if (!info && !body) continue;

      let name = null;
      let rest = '';

      // 1) 信息串就是工具名：```pwsh\n dir C:\```
      name = resolveName(info);
      if (name) rest = body;

      // 2) 信息串是「工具名: 命令」：```pwsh: dir C:\```
      if (!name) {
        const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*[:：]\s*([\s\S]*)$/.exec(info);
        if (m) { const n = resolveName(m[1]); if (n) { name = n; rest = ((m[2] || '') + (body ? '\n' + body : '')).trim(); } }
      }

      // 3) 信息串为空，正文首行是「工具名: 命令」
      if (!name && body) {
        const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*[:：]\s*([\s\S]*)$/.exec(body);
        if (m) { const n = resolveName(m[1]); if (n) { name = n; rest = (m[2] || '').trim(); } }
      }

      // 4) 语言名不认识，但前面出现过 <执行 pwsh> 这类提示
      if (!name && hintName) { name = hintName; rest = body; }

      if (!name || !rest) continue;

      let args;
      let trustedJson = false;
      try { args = JSON.parse(rest); trustedJson = !!(args && typeof args === 'object' && !Array.isArray(args)); } catch { args = { command: rest }; }
      if (!args || typeof args !== 'object' || Array.isArray(args)) { args = { command: rest }; trustedJson = false; }

      calls.push({ id: 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function', function: { name, arguments: JSON.stringify(args) }, _pos: index, _trustedJson: trustedJson });
      acc = acc.replace(raw, '');   // 围栏本身也要从正文里删掉，否则会既执行又显示代码块
    }

    // 兜底：<tool>\ncommand: dir\n</tool> —— 参数以「键: 值」写在标签体内
    if (!calls.length) {
      const TAG = /<tool>\s*([\s\S]*?)\s*<\/tool>/gi;
      let t;
      while ((t = TAG.exec(text))) {
        if (inInline(t.index)) continue;
        const inner = (t[1] || '').trim();
        const kv = /^([A-Za-z_][A-Za-z0-9_-]*)\s*[:：]\s*([\s\S]*)$/.exec(inner);
        if (!kv) continue;
        const key = kv[1];
        const val = (kv[2] || '').trim();
        if (!key || !val) continue;

        // 找哪个工具定义了 key 这个参数
        const owner = defs.find((d) => key in (d.parameters?.properties || {}));
        if (!owner) continue;

        calls.push({ id: 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function', function: { name: owner.name, arguments: JSON.stringify({ [key]: val }) }, _pos: t.index });
        acc = acc.replace(t[0], '');
      }
    }

    if (calls.length) {
      acc = mapOutsideInlineCode(acc, (seg) =>
        stripResidualToolTags(seg)
          .replace(/<\/?tool>\s*<\/tool>/gi, '')
          .replace(/<\/?system>[\s\S]*?<\/system>/gi, '')
      ).trim();
      return { calls, clean: acc };
    }
  }

  // 裁切点：不只有 DSML 外壳，模型有时只输出 invoke/parameter 裸标签，
  // 那些也必须从正文里切掉，否则整段会糊到聊天里；但单反引号行内代码或裸 <toolcall> 提及不算。
  let clean = text;
  const first = findBareCutIndex(text);
  if (first >= 0) {
    clean = text.slice(0, first).trim();
  }
  clean = mapOutsideInlineCode(clean, (seg) => scrubMarkup(stripResidualToolTags(seg.replace(MARK, '')))).trim();
  return { calls, clean };
}

function extractCalls(text, tools) {
  const r = extractCallsRaw(text, tools);
  // 行内代码里引用的调用块只是举例，不执行；围栏块照旧（那是受支持的调用格式）
  const spans = inlineCodeSpans(text);
  const calls = r.calls.filter((c) => !spans.some(([s, e]) => c._pos >= s && c._pos < e));
  for (const c of calls) { delete c._pos; delete c._span; }
  const cleaned = stripResidualShellTags(r.clean, calls.length > 0);
  // 空壳可能被 <toolcall> 吃掉（不会漏进正文），所以计数要扫原文
  return { ...r, calls, clean: stripDegenerateShells(cleaned, tools).text, shells: stripDegenerateShells(text, tools).count };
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
  stripDegenerateShells,
  maskPlatformWrapperTags,
  stripPlatformWrapperTags,
  isInsideInlineCode,
  matchBrace,
};
