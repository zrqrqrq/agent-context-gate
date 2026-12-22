'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { ensureDirs } = require('./config');

const STATE_KEYS_DOC = 'G=目标/约束/偏好 F=已确认事实(数字/路径/接口/环境) D=决策及原因 P=计划/进度 A=产物/文件 X=失败/踩坑 N=下一步/未决';
const STATE_INSTRUCTION = `输出格式（强制）：只输出若干行，每行一条「键 内容」，键只能是 G F D P A X N（同一键可重复多行）；不要标题、不要编号、不要解释、不要代码块、不要 Markdown 加粗。
键义：G 用户目标/问题/约束/偏好；F 已确认事实：数字、赔率、日期、路径、命令/接口返回、环境与工具特性；D 已做决策及原因；P 计划步骤及当前进度；A 已产出/修改的文件或产物路径；X 失败尝试/报错/踩坑/无效信息源；N 未决事项与明确下一步。
要求：每条极简短句、信息密度最高，数字/路径/ID 原样保留不换算；可多条同键；不得编造，未知写未知；丢弃寒暄、模板、重复和噪声。若记录出现「…[截断]」或「[中间省略N字]」，只表示局部省略，绝不要声称原始需求缺失或要求用户重述。`;

const SPECIMEN = `示例：
G 用本地技能分析今日赛事并按把握排序; 审批=从不询问
F skill=E:\\skills\\demo; 12:33取数OK 足球3 篮球8
D 篮球仅胜分差单关; 足球仅主队可单关HAD(待复核)
X ESPN伤停查询失败; 官网仅首页无阵容
P 已取数; 待补伤停与完整赔率
N 跑 fetch.ps1 -Format json 取全赔率`;

const MERGE_SYSTEM = `你是结构化状态检查点的增量维护器。输入含「已有检查点」和「新增对话记录」，请合并输出更新后的完整检查点，供云端模型直接接着完成任务。
${STATE_INSTRUCTION}
合并规则：保留旧检查点中仍然有效的全部关键信息（原始目标/约束/偏好、关键数字/路径/接口返回、决策及原因、失败与踩坑、进度、产物、未决）；并入新增记录中的新事实、新结果、新决策、新失败、新进展；只有被推翻或失效才删除或更正，不得无故缩写或丢细节；新增无重要进展时保持原内容。`;

const SUMMARY_SYSTEM = `你是结构化上下文压缩器。下面是把此前会话挑拣后的记录，请压缩成一份给另一个云端模型直接接着干活的「结构化状态检查点」。
${STATE_INSTRUCTION}
必须保留：①用户原始目标/问题与约束偏好；②已核实的关键事实、数字、赔率、文件路径、接口返回；③关键决策及原因；④已执行工具操作及重要结果（成功与失败、失败原因）；⑤当前进度、已产出文件、未决事项与下一步。若含 <compacted-summary> 或旧检查点，保留其中仍有效事实并合并后续新信息。目标通常在最前面的 USER 记录中，以已有文字为准。`;

function byteLen(v) { return Buffer.byteLength(typeof v === 'string' ? v : JSON.stringify(v), 'utf8'); }

function truncateStr(str, maxBytes, marker = '…[截断]') {
  if (str == null) return '';
  str = String(str);
  if (byteLen(str) <= maxBytes) return str;
  const mb = Math.max(24, maxBytes);
  const markBytes = byteLen(marker);
  let cut = Math.max(4, mb - markBytes - 4);
  while (cut > 4) {
    const piece = Buffer.from(str, 'utf8').subarray(0, cut).toString('utf8').replace(/\uFFFD+$/, '');
    if (byteLen(piece) <= mb - markBytes) return piece + marker;
    cut = Math.floor(cut * 0.9);
  }
  return marker;
}

function truncateChars(str, maxChars) {
  str = String(str == null ? '' : str);
  if (str.length <= maxChars) return str;
  return str.slice(0, Math.max(0, maxChars - 6)) + '…[截断]';
}

function contentToText(content, perItem = 1000) {
  if (content == null) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) {
    try { return truncateChars(JSON.stringify(content), perItem); } catch (_) { return ''; }
  }
  const parts = [];
  for (const blk of content) {
    if (blk == null) continue;
    if (typeof blk === 'string') { parts.push(blk); continue; }
    if (typeof blk !== 'object') continue;
    const t = blk.type;
    if (t === 'text') parts.push(String(blk.text || ''));
    else if (t === 'thinking' || t === 'redacted_thinking') continue;
    else if (t === 'tool_use') parts.push(`[tool_use ${blk.name || ''} ${truncateChars(JSON.stringify(blk.input || {}), 200)}]`);
    else if (t === 'tool_result') {
      const inner = contentToText(blk.content, perItem);
      parts.push(`[tool_result${blk.is_error ? ' ERROR' : ''}]\n${inner}`);
    } else if (t === 'image') parts.push('[图片已省略]');
    else if (t === 'document') parts.push('[文档已省略]');
    else if (t === 'tool-call' || t === 'tool_call') parts.push(`[tool_call ${blk.name || ''} ${truncateChars(String(blk.arguments || ''), 200)}]`);
    else if (typeof blk.text === 'string') parts.push(blk.text);
  }
  return parts.join('\n');
}

// ------------------------------------------------------------------ tools slimming
function slimSchema(schema, level = 1, tight = false) {
  if (!schema || typeof schema !== 'object') return { type: 'string' };
  if (Array.isArray(schema)) return schema.slice(0, 2).map((x) => slimSchema(x, level + 1, tight));
  const out = {};
  if (schema.type) out.type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (schema.enum) out.enum = schema.enum.slice(0, 6);
  if (schema.const !== undefined) out.const = schema.const;
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      if (tight || level > 2) {
        let tp = v && v.type ? v.type : 'string';
        if (Array.isArray(tp)) tp = tp[0];
        if (tp === 'array' && v && v.items && v.items.type) tp = `${v.items.type}[]`;
        out.properties[k] = { type: tp || 'string' };
      } else {
        out.properties[k] = slimSchema(v, level + 1, tight);
      }
    }
  }
  if (schema.items) out.items = (tight || level > 2) ? { type: (schema.items && schema.items.type) || 'string' } : slimSchema(schema.items, level + 1, tight);
  if (Array.isArray(schema.required) && schema.required.length) out.required = schema.required.slice(0, 20);
  for (const key of ['anyOf', 'oneOf']) {
    if (!tight && level <= 2 && Array.isArray(schema[key])) out[key] = schema[key].slice(0, 3).map((x) => slimSchema(x, level + 1, tight));
  }
  if (!out.type && out.properties) out.type = 'object';
  if (!out.type && !out.properties && !out.enum && !out.anyOf && !out.oneOf) out.type = 'string';
  return out;
}

function slimAnthropicTools(tools, budgetBytes) {
  const mk = (tight) => tools.map((t) => ({
    name: t.name,
    description: truncateChars(String(t.description || '').split(/\n/)[0], tight ? 36 : 72),
    input_schema: slimSchema(t.input_schema || { type: 'object', properties: {} }, 1, tight),
  }));
  let out = mk(false);
  if (byteLen(out) <= budgetBytes) return out;
  out = mk(true);
  if (byteLen(out) <= budgetBytes) return out;
  out = tools.map((t) => ({ name: t.name, description: '', input_schema: { type: 'object', properties: {} } }));
  while (out.length > 1 && byteLen(out) > budgetBytes) out.pop();
  return out;
}

function slimOpenAiTools(tools, budgetBytes) {
  const mk = (tight) => tools.map((t) => {
    if (t && t.type === 'function' && t.function) {
      return {
        type: 'function',
        function: {
          name: t.function.name,
          description: truncateChars(String(t.function.description || '').split(/\n/)[0], tight ? 36 : 72),
          parameters: slimSchema(t.function.parameters || { type: 'object', properties: {} }, 1, tight),
        },
      };
    }
    return t;
  });
  let out = mk(false);
  if (byteLen(out) <= budgetBytes) return out;
  out = mk(true);
  if (byteLen(out) <= budgetBytes) return out;
  out = tools.map((t) => (t && t.type === 'function' && t.function
    ? { type: 'function', function: { name: t.function.name, description: '', parameters: { type: 'object', properties: {} } } }
    : t));
  while (out.length > 1 && byteLen(out) > budgetBytes) out.pop();
  return out;
}

// ------------------------------------------------------------------ curation
function isRealUserMsg(m) {
  if (!m || m.role !== 'user') return false;
  if (typeof m.content === 'string') return true;
  if (Array.isArray(m.content)) return !m.content.some((b) => b && typeof b === 'object' && b.type === 'tool_result');
  return false;
}

function userRawText(m) {
  const raw = contentToText(m.content, 100000);
  return raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '\n').trim();
}

function isGoalLikeText(raw) {
  const s = String(raw || '').trim();
  if (s.length < 8) return false;
  return !/^(The user changed|\[MNEMON\]|MNEMON RUNTIME MEMORY|\[系统提醒|This is an automatically generated checkpoint)/i.test(s);
}

function isCheckpointText(s) {
  return /<compacted-summary>|^This is an automatically generated checkpoint/i.test(String(s || '').trim());
}

function curateMessages(messages, maxChars) {
  const budgetBytes = Math.max(6000, Number(maxChars) || 18000);
  const recs = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const role = m.role || m.type || 'unknown';
    let text = '';
    let isGoal = false;
    let isCheckpoint = false;
    if (role === 'user') {
      const raw = userRawText(m);
      if (!raw) {
        text = '[系统提醒：会话可用技能清单/提醒已省略]';
      } else {
        text = raw;
        isCheckpoint = isCheckpointText(raw);
        isGoal = isRealUserMsg(m) && isGoalLikeText(raw);
      }
    } else if (role === 'tool' || role === 'system') {
      text = truncateChars(contentToText(m.content, 800), 500);
    } else {
      text = truncateChars(contentToText(m.content, 800), 800);
      if (Array.isArray(m.tool_calls)) {
        const tc = m.tool_calls.map((c) => `[tool_call ${(c.function && c.function.name) || c.name || ''} ${truncateChars(String((c.function && c.function.arguments) || ''), 160)}]`).join(' ');
        if (tc) text += (text ? '\n' : '') + tc;
      }
    }
    if (!text || !text.trim()) continue;
    recs.push({ i, role, text: text.trim(), isGoal, isCheckpoint });
  }
  if (!recs.length) return '';
  for (let k = 0; k < recs.length; k++) {
    const fromEnd = recs.length - 1 - k;
    const r = recs[k];
    let cap;
    if (r.role === 'user') {
      if (r.isCheckpoint || recs.length === 1) cap = 6000;
      else if (r.isGoal) cap = 2400;
      else cap = fromEnd < 4 ? 1200 : 400;
    } else {
      cap = fromEnd < 4 ? 1400 : fromEnd < 16 ? 650 : 260;
    }
    r.text = truncateChars(r.text, cap);
  }
  const render = (r) => `${String(r.role).toUpperCase()}(#${r.i}): ${r.text}`;
  const all = recs.map(render).join('\n');
  if (byteLen(all) <= budgetBytes) return all;
  const priority = recs.find((r) => r.isCheckpoint) || recs.find((r) => r.isGoal);
  const kept = [];
  let used = priority ? byteLen(render(priority)) + 20 : 0;
  const pool = recs.filter((r) => r !== priority);
  for (let k = pool.length - 1; k >= 0; k--) {
    const piece = render(pool[k]);
    if (used + byteLen(piece) + 1 > budgetBytes) break;
    kept.push(pool[k]);
    used += byteLen(piece) + 1;
  }
  kept.sort((a, b) => a.i - b.i);
  const omitted = pool.length - kept.length;
  const parts = [];
  if (priority) parts.push(render(priority));
  if (omitted > 0) parts.push(`[更早的 ${omitted} 条过程记录已归档]`);
  parts.push(...kept.map(render));
  return truncateStr(parts.join('\n'), budgetBytes);
}

function trimValueStrings(v, maxLen) {
  if (typeof v === 'string') return truncateChars(v, maxLen);
  if (Array.isArray(v)) return v.slice(0, 20).map((x) => trimValueStrings(x, maxLen));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = trimValueStrings(val, maxLen);
    return o;
  }
  return v;
}

// Head + tail clipping: keeps conclusions and error tails, aligned with common tool-result pruning.
function clipKeepEnds(s, maxChars) {
  s = String(s == null ? '' : s);
  if (s.length <= maxChars) return s;
  if (maxChars <= 48) return truncateChars(s, maxChars);
  const tail = Math.floor(maxChars * 0.28);
  const head = Math.max(1, maxChars - tail - 14);
  const omitted = s.length - head - tail;
  if (omitted <= 0) return s;
  return s.slice(0, head) + `\n…[中间省略${omitted}字]…\n` + s.slice(-tail);
}

function clipTailMessages(messages, budgetBytes) {
  const capsList = [
    { text: 1500, tool: 1300, arg: 400, think: 800 },
    { text: 900, tool: 800, arg: 260, think: 300 },
    { text: 500, tool: 450, arg: 160, think: 0 },
    { text: 260, tool: 220, arg: 80, think: 0 },
    { text: 140, tool: 120, arg: 40, think: 0 },
  ];
  const build = (caps) => messages.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const m2 = { ...m };
    if (typeof m.content === 'string') {
      m2.content = clipKeepEnds(m.content, caps.text);
    } else if (Array.isArray(m.content)) {
      const blocks = [];
      for (const blk of m.content) {
        if (!blk || typeof blk !== 'object') { blocks.push(blk); continue; }
        if (blk.type === 'text') {
          blocks.push({ type: 'text', text: clipKeepEnds(blk.text || '', caps.text) });
        } else if (blk.type === 'thinking' || blk.type === 'redacted_thinking') {
          if (caps.think > 0 && blk.type === 'thinking' && byteLen(blk.thinking || '') <= caps.think) blocks.push(blk);
        } else if (blk.type === 'tool_result') {
          const inner = contentToText(blk.content, 100000);
          blocks.push({
            type: 'tool_result',
            tool_use_id: blk.tool_use_id,
            ...(blk.is_error ? { is_error: true } : {}),
            content: clipKeepEnds(inner, caps.tool),
          });
        } else if (blk.type === 'tool_use') {
          blocks.push({ type: 'tool_use', id: blk.id, name: blk.name, input: trimValueStrings(blk.input || {}, caps.arg) });
        } else if (blk.type === 'image') {
          blocks.push({ type: 'text', text: '[图片已省略]' });
        } else if (blk.type === 'document') {
          blocks.push({ type: 'text', text: '[文档已省略]' });
        } else {
          blocks.push(blk);
        }
      }
      m2.content = blocks;
    }
    return m2;
  });
  let out = messages;
  for (const caps of capsList) {
    out = build(caps);
    if (byteLen(out) <= budgetBytes) return out;
  }
  return out;
}

function fallbackLatestText(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = contentToText(messages[i] && messages[i].content, 2000).trim();
    if (t) return t;
  }
  return '';
}

function normalizeState(text) {
  let s = String(text || '').replace(/\r\n/g, '\n').trim();
  s = s.replace(/^```[a-zA-Z]*\s*/, '').replace(/```$/, '').trim();
  const lines = s.split('\n');
  const kept = [];
  for (let ln of lines) {
    ln = ln.trim();
    if (!ln) continue;
    ln = ln.replace(/^[-*•]\s*/, '').replace(/^\*\*([GFDPAXN])\*\*\s*/, '$1 ').replace(/^([GFDPAXN])[:：]\s*/, '$1 ').replace(/^([GFDPAXN])\s+/, '$1 ');
    if (/^[GFDPAXN]\s+\S/.test(ln)) kept.push(ln.replace(/[ \t]+/g, ' '));
    else if (/^【|^键义|^输出格式|^要求[:：]/.test(ln)) continue;
    else if (kept.length === 0) kept.push('G ' + ln);
    else kept.push('N ' + ln);
  }
  return kept.join('\n').trim() || s;
}

// When over budget, trim the longest non-G/N line first so Goal and Next Steps survive.
function fitState(s, maxChars) {
  const lines = String(s || '').split('\n').filter((x) => x.trim());
  const total = () => lines.reduce((a, x) => a + x.length + 1, 0) - 1;
  let guard = 0;
  while (total() > maxChars && guard++ < 200) {
    let bi = -1;
    let bl = 0;
    for (let i = 0; i < lines.length; i++) {
      const key = lines[i][0];
      const w = (key === 'G' || key === 'N') ? 0.5 : 1;
      const score = lines[i].length * w;
      if (lines[i].length > 24 && score > bl) { bl = score; bi = i; }
    }
    if (bi < 0) break;
    const over = total() - maxChars;
    const keep = Math.max(20, lines[bi].length - over - 6);
    lines[bi] = lines[bi].slice(0, keep) + '…';
  }
  return lines.join('\n');
}

// ------------------------------------------------------------------ compressor factory
function createCompressor(cfg) {
  ensureDirs(cfg);
  const HARD = cfg.limits.hardBytes;
  const TARGET = cfg.limits.targetBytes;

  function log(level, msg, extra) {
    const line = `[${new Date().toISOString()}] ${level} ${msg}` + (extra ? ' ' + JSON.stringify(extra) : '');
    try { fs.appendFileSync(cfg.paths.logFile, line + '\n'); } catch (_) {}
    if (level === 'ERROR' || level === 'WARN') console.error(line);
  }

  const stats = {
    startedAt: new Date().toISOString(), requests: 0, compressed: 0, slimOnly: 0,
    passthrough: 0, cacheHits: 0, fallbackSummaries: 0, errors: 0, last: null,
  };

  let summaryCache = {};
  try { if (fs.existsSync(cfg.paths.cacheFile)) summaryCache = JSON.parse(fs.readFileSync(cfg.paths.cacheFile, 'utf8')) || {}; } catch (_) { summaryCache = {}; }
  let cacheDirty = false;
  function saveCache() {
    if (!cacheDirty) return;
    cacheDirty = false;
    try {
      const keys = Object.keys(summaryCache);
      if (keys.length > cfg.state.cacheMaxEntries) {
        keys.sort((a, b) => (summaryCache[b].ts || 0) - (summaryCache[a].ts || 0));
        for (const k of keys.slice(cfg.state.cacheMaxEntries)) delete summaryCache[k];
      }
      fs.writeFileSync(cfg.paths.cacheFile, JSON.stringify(summaryCache), 'utf8');
    } catch (e) { log('WARN', 'save cache failed', { err: String(e) }); }
  }
  const cacheTimer = setInterval(saveCache, 15000);
  if (cacheTimer.unref) cacheTimer.unref();

  const pendingSummaries = new Map();

  let sessionMemory = {};
  try { if (fs.existsSync(cfg.paths.memoryFile)) sessionMemory = JSON.parse(fs.readFileSync(cfg.paths.memoryFile, 'utf8')) || {}; } catch (_) { sessionMemory = {}; }
  function saveMemory() {
    try {
      const keys = Object.keys(sessionMemory);
      if (keys.length > cfg.state.maxSessions) {
        keys.sort((a, b) => (sessionMemory[b].ts || 0) - (sessionMemory[a].ts || 0));
        for (const k of keys.slice(cfg.state.maxSessions)) delete sessionMemory[k];
      }
      fs.writeFileSync(cfg.paths.memoryFile, JSON.stringify(sessionMemory), 'utf8');
    } catch (e) { log('WARN', 'save memory failed', { err: String(e) }); }
  }

  function msgHash(m) { return crypto.createHash('sha1').update(JSON.stringify(m)).digest('hex'); }
  function anchorFor(messages) {
    for (const m of messages) {
      if (m && m.role === 'user' && isRealUserMsg(m)) {
        const raw = userRawText(m);
        if (raw && isGoalLikeText(raw)) return crypto.createHash('sha256').update('goal|' + raw.slice(0, 400)).digest('hex').slice(0, 24);
      }
    }
    const first = messages[0] ? JSON.stringify(messages[0]).slice(0, 400) : '';
    return crypto.createHash('sha256').update('fallback|' + first).digest('hex').slice(0, 24);
  }

  function archivePathFor(anchor) { return path.join(cfg.paths.archiveDir, `session-${anchor}.md`); }
  function writeArchive(anchor, text, note) {
    try {
      const p = archivePathFor(anchor);
      const head = `# Session Archive\nanchor: ${anchor}\nnote: Full curated history kept locally for exact recall (read/grep on demand).\nupdatedAt: ${new Date().toISOString()}  ${note || ''}\n\n`;
      fs.writeFileSync(p, head + String(text || ''), 'utf8');
    } catch (e) { log('WARN', 'write archive failed', { err: String(e) }); }
  }
  function appendArchive(anchor, text, note) {
    try {
      const p = archivePathFor(anchor);
      if (!fs.existsSync(p)) writeArchive(anchor, '', 'init');
      fs.appendFileSync(p, `\n\n=== delta ${new Date().toISOString()} ${note || ''} ===\n` + String(text || ''), 'utf8');
    } catch (e) { log('WARN', 'append archive failed', { err: String(e) }); }
  }

  async function callLocalModel(userContent, targetChars, systemPrompt = SUMMARY_SYSTEM) {
    const maxTokens = Math.max(400, Math.min(3200, Math.ceil(targetChars * 1.6) + 300));
    const sys = (systemPrompt === SUMMARY_SYSTEM || systemPrompt === MERGE_SYSTEM ? systemPrompt + '\n' + SPECIMEN : systemPrompt)
      + `\n本次输出严格控制在 ${targetChars} 个汉字以内（这是硬上限）。`;
    const payload = {
      model: cfg.local.model,
      messages: [{ role: 'system', content: sys }, { role: 'user', content: userContent }],
      temperature: Number.isFinite(cfg.local.temperature) ? cfg.local.temperature : 0.2,
      max_tokens: maxTokens,
      stream: false,
    };
    if (cfg.local.reasoningEffort) payload.reasoning_effort = cfg.local.reasoningEffort;
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.local.apiKey) headers.Authorization = 'Bearer ' + cfg.local.apiKey;
    const t0 = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.local.timeoutMs);
    try {
      const resp = await fetch(`${cfg.local.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal,
      });
      const txt = await resp.text();
      if (!resp.ok) throw new Error(`local http ${resp.status}: ${txt.slice(0, 200)}`);
      const obj = JSON.parse(txt);
      const msg = (obj.choices && obj.choices[0] && obj.choices[0].message) || {};
      let content = String(msg.content || '').trim();
      if (!content) content = String(msg.reasoning_content || '').trim().slice(-targetChars * 2);
      if (!content) throw new Error('local empty content');
      return { summary: content, ms: Date.now() - t0, usage: obj.usage || null };
    } finally {
      clearTimeout(timer);
    }
  }

  async function summarizeCached(curated, targetChars) {
    const bucket = Math.max(150, Math.floor(targetChars / 150) * 150);
    const key = crypto.createHash('sha256').update(`${cfg.version}|${cfg.local.model}|${bucket}|${curated}`).digest('hex');
    const hit = summaryCache[key];
    if (hit && hit.summary) return { summary: hit.summary, method: 'local-cache', ms: 0, cacheHit: true, usage: null };
    if (pendingSummaries.has(key)) return pendingSummaries.get(key);
    const task = (async () => {
      try {
        const r = await callLocalModel(curated, bucket);
        let s = String(r.summary || '').trim();
        if (!s) throw new Error('empty summary');
        s = fitState(normalizeState(s), Math.ceil(bucket * 1.5));
        summaryCache[key] = { summary: s, ts: Date.now() };
        cacheDirty = true;
        return { summary: s, method: 'local-model', ms: r.ms, cacheHit: false, usage: r.usage };
      } catch (e) {
        log('WARN', 'local summarize failed, fallback to rule trim', { err: String(e).slice(0, 220), curatedChars: curated.length });
        stats.fallbackSummaries++;
        const s = truncateStr(curated, Math.max(900, bucket * 3), '\n…[local model compression failed; rule-trimmed]');
        return { summary: s, method: 'fallback', ms: 0, cacheHit: false, error: String(e).slice(0, 180) };
      } finally {
        pendingSummaries.delete(key);
      }
    })();
    pendingSummaries.set(key, task);
    return task;
  }

  async function mergeSummaryCached(prevSummary, deltaCurated, targetChars) {
    const bucket = Math.max(150, Math.floor(targetChars / 150) * 150);
    const key = crypto.createHash('sha256').update(`merge|${cfg.version}|${cfg.local.model}|${bucket}|${prevSummary}|${deltaCurated}`).digest('hex');
    const hit = summaryCache[key];
    if (hit && hit.summary) return { summary: hit.summary, method: 'memory-cache', ms: 0, cacheHit: true, usage: null };
    if (pendingSummaries.has(key)) return pendingSummaries.get(key);
    const task = (async () => {
      try {
        const userText = `【已有检查点】\n${prevSummary}\n\n【新增对话记录】\n${deltaCurated}`;
        const r = await callLocalModel(userText, bucket, MERGE_SYSTEM);
        let s = String(r.summary || '').trim();
        if (!s) throw new Error('empty merge summary');
        s = fitState(normalizeState(s), Math.ceil(bucket * 1.5));
        summaryCache[key] = { summary: s, ts: Date.now() };
        cacheDirty = true;
        return { summary: s, method: 'local-merge', ms: r.ms, cacheHit: false, usage: r.usage };
      } catch (e) {
        log('WARN', 'local merge failed, keep previous checkpoint + rule delta', { err: String(e).slice(0, 220), deltaChars: deltaCurated.length });
        stats.fallbackSummaries++;
        const maxBytes = Math.max(1200, bucket * 3);
        const s = truncateStr(`${prevSummary}\n\n【新增记录摘录】\n${deltaCurated}`, maxBytes, '\n…[local merge failed; rule-trimmed delta]');
        return { summary: s, method: 'fallback-merge', ms: 0, cacheHit: false, error: String(e).slice(0, 180) };
      } finally {
        pendingSummaries.delete(key);
      }
    })();
    pendingSummaries.set(key, task);
    return task;
  }

  function getOverhead(out) {
    const tmp = { ...out };
    delete tmp.messages;
    return byteLen(tmp);
  }

  function buildMinimalBody(original, summaryText, latestText) {
    const out = {};
    for (const k of ['model', 'max_tokens', 'stream', 'temperature', 'top_p', 'stop', 'tool_choice', 'thinking']) {
      if (original[k] !== undefined) out[k] = original[k];
    }
    if (original.system) {
      const sys = typeof original.system === 'string' ? original.system : contentToText(original.system);
      out.system = truncateStr(sys, 700);
    }
    if (Array.isArray(original.tools) && original.tools.length) {
      const isOa = original.tools[0] && original.tools[0].type === 'function' && original.tools[0].function;
      out.tools = isOa ? slimOpenAiTools(original.tools, 1400) : slimAnthropicTools(original.tools, 1400);
    }
    const text = `【会话上下文交接（已整理，可直接据此继续作答）】\n${summaryText || '（无更早历史）'}\n\n【当前请求/最新内容】\n${latestText || '（见上方交接内容）'}`;
    const overhead = byteLen({ ...out, messages: [{ role: 'user', content: [{ type: 'text', text: '' }] }] });
    let budgetForText = Math.max(120, TARGET - overhead - 60);
    out.messages = [{ role: 'user', content: [{ type: 'text', text: truncateStr(text, budgetForText) }] }];
    let finalBytes = byteLen(out);
    while (finalBytes > HARD && budgetForText > 80) {
      budgetForText = Math.floor(budgetForText * 0.85);
      out.messages[0].content[0].text = truncateStr(text, budgetForText);
      finalBytes = byteLen(out);
    }
    return out;
  }

  function chooseSuffix(messages, tailBudget) {
    const n = messages.length;
    if (!n) return { prefix: [], suffix: [] };
    let idx = n;
    let rawUsed = 0;
    let firstChunk = true;
    while (idx > 0) {
      let addStart = idx - 1;
      const m = messages[addStart];
      if (m && m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b && b.type === 'tool_result')) {
        let j = addStart - 1;
        while (j >= 0 && messages[j].role !== 'assistant') j--;
        if (j >= 0) addStart = j;
        else break;
      }
      const chunkBytes = byteLen(messages.slice(addStart, idx));
      if (!firstChunk && rawUsed + chunkBytes > tailBudget) break;
      idx = addStart;
      rawUsed += chunkBytes;
      firstChunk = false;
      if (rawUsed > tailBudget * 3) break;
    }
    return { prefix: messages.slice(0, idx), suffix: messages.slice(idx) };
  }

  async function compressBody(body, meta = {}) {
    const t0 = Date.now();
    const originalMessages = Array.isArray(body.messages) ? body.messages : [];
    const out = { ...body };

    if (out.system !== undefined) {
      let sysText = typeof out.system === 'string' ? out.system : contentToText(out.system, 3000);
      if (byteLen(sysText) > cfg.limits.systemBudgetBytes) sysText = truncateStr(sysText, cfg.limits.systemBudgetBytes);
      out.system = sysText;
    }

    if (Array.isArray(out.tools) && out.tools.length) {
      const isOa = out.tools[0] && out.tools[0].type === 'function' && out.tools[0].function;
      if (byteLen(out.tools) > cfg.limits.toolBudgetBytes) {
        out.tools = isOa ? slimOpenAiTools(out.tools, cfg.limits.toolBudgetBytes) : slimAnthropicTools(out.tools, cfg.limits.toolBudgetBytes);
      }
    }

    let overhead = getOverhead(out);
    let guard = 0;
    while (overhead > cfg.limits.metaBudgetBytes && guard++ < 5) {
      if (Array.isArray(out.tools) && out.tools.length) {
        const isOa = out.tools[0] && out.tools[0].type === 'function' && out.tools[0].function;
        const cur = byteLen(out.tools);
        const target = Math.max(900, cur - (overhead - cfg.limits.metaBudgetBytes) - 80);
        out.tools = isOa ? slimOpenAiTools(out.tools, target) : slimAnthropicTools(out.tools, target);
        overhead = getOverhead(out);
      }
      if (overhead > cfg.limits.metaBudgetBytes && typeof out.system === 'string') {
        const cur = byteLen(out.system);
        const target = Math.max(200, cur - (overhead - cfg.limits.metaBudgetBytes) - 40);
        out.system = truncateStr(out.system, target);
        overhead = getOverhead(out);
      } else if (overhead > cfg.limits.metaBudgetBytes) break;
    }
    const msgBudget = Math.max(700, TARGET - overhead - 60);

    if (byteLen(originalMessages) <= msgBudget) {
      out.messages = originalMessages;
      if (byteLen(out) <= TARGET) {
        return { body: out, action: 'slimOnly', compressMs: Date.now() - t0, method: 'none', cacheHit: false, summaryChars: 0, msgBudget };
      }
    }

    const tailBudget0 = Math.min(2400, Math.max(900, Math.floor(msgBudget * 0.40)));
    const { prefix, suffix } = chooseSuffix(originalMessages, tailBudget0);

    let result = { method: 'none', cacheHit: false, summaryChars: 0, ms: 0, usage: null };
    let summaryMsg = null;
    let ackMsg = null;
    let tailBudget = tailBudget0;
    let archiveFile = '';

    if (prefix.length > 0) {
      let tailMsgs = clipTailMessages(suffix, tailBudget);
      let summaryBudget = msgBudget - byteLen(tailMsgs) - 430;
      if (summaryBudget < 650) {
        tailBudget = Math.max(600, Math.floor(msgBudget * 0.45));
        tailMsgs = clipTailMessages(suffix, tailBudget);
        summaryBudget = Math.max(350, msgBudget - byteLen(tailMsgs) - 420);
      }
      const targetChars = Math.max(160, Math.min(cfg.state.maxStateChars, Math.floor((summaryBudget / 3) * 0.92)));
      const anchor = anchorFor(originalMessages);
      archiveFile = archivePathFor(anchor);
      const mem = sessionMemory[anchor];
      let sr = null;
      let memoryMode = 'full';
      let curatedChars = 0;
      let firstUserPreview = '';
      let archiveUpdated = false;

      if (mem && mem.ver === cfg.version && mem.summary && mem.coveredHash) {
        let j = -1;
        for (let i = prefix.length - 1; i >= 0; i--) {
          if (msgHash(prefix[i]) === mem.coveredHash) { j = i; break; }
        }
        if (j === prefix.length - 1) {
          sr = { summary: mem.summary, method: 'memory', cacheHit: true, ms: 0, usage: null };
          memoryMode = 'reuse';
          if (!fs.existsSync(archiveFile)) {
            writeArchive(anchor, curateMessages(prefix, cfg.state.archiveFullChars), `full rebuild ${prefix.length} msgs`);
            archiveUpdated = true;
          }
        } else if (j >= 0) {
          const deltaMsgs = prefix.slice(j + 1);
          const deltaCurated = curateMessages(deltaMsgs, 9000);
          curatedChars = deltaCurated.length;
          firstUserPreview = deltaCurated.slice(0, 180).replace(/\s+/g, ' ');
          if (deltaCurated.trim()) {
            sr = await mergeSummaryCached(mem.summary, deltaCurated, targetChars);
            memoryMode = 'merge';
            appendArchive(anchor, curateMessages(deltaMsgs, cfg.state.archiveDeltaChars), `delta ${j + 1}..${prefix.length - 1}`);
            archiveUpdated = true;
          } else {
            sr = { summary: mem.summary, method: 'memory', cacheHit: true, ms: 0, usage: null };
            memoryMode = 'reuse';
          }
        }
      }
      if (!sr) {
        const curated = curateMessages(prefix, cfg.state.maxCuratedChars);
        curatedChars = curated.length;
        firstUserPreview = curated.slice(0, 180).replace(/\s+/g, ' ');
        sr = await summarizeCached(curated, targetChars);
        memoryMode = 'full';
        writeArchive(anchor, curateMessages(prefix, cfg.state.archiveFullChars), `full ${prefix.length} msgs`);
        archiveUpdated = true;
      }
      meta.boundary = { total: originalMessages.length, prefixLen: prefix.length, suffixLen: suffix.length, curatedChars, targetChars, memoryMode, archiveUpdated, firstUserPreview };
      if (prefix.length > 0 && sr.summary) {
        const lastHash = msgHash(prefix[prefix.length - 1]);
        const old = sessionMemory[anchor];
        if (!old || old.ver !== cfg.version || old.coveredHash !== lastHash || old.summary !== sr.summary) {
          sessionMemory[anchor] = { ver: cfg.version, summary: sr.summary, coveredHash: lastHash, ts: Date.now(), updates: ((old && old.updates) || 0) + 1, archive: path.basename(archiveFile) };
          saveMemory();
        }
      }
      result = { method: sr.method, cacheHit: !!sr.cacheHit, summaryChars: sr.summary.length, ms: sr.ms || 0, usage: sr.usage || null };
      summaryMsg = {
        role: 'user',
        content: [{
          type: 'text',
          text: `【会话状态检查点（结构化压缩，可直接据此继续作答，无需提及压缩过程）】\n键义: ${STATE_KEYS_DOC}\n精确原文/历史细节可读取本地档案: ${archiveFile}\n${sr.summary}`,
        }],
      };
      ackMsg = { role: 'assistant', content: [{ type: 'text', text: '收到，我会基于上述交接内容继续完成任务。' }] };
      const startsWithRealUser = tailMsgs.length > 0 && isRealUserMsg(tailMsgs[0]);
      out.messages = [summaryMsg, ...(startsWithRealUser ? [ackMsg] : []), ...tailMsgs];
      if (!startsWithRealUser) ackMsg = null;
    } else {
      out.messages = clipTailMessages(suffix, msgBudget);
    }

    let finalBytes = byteLen(out);
    if (finalBytes > TARGET && summaryMsg) {
      const excess = finalBytes - TARGET;
      const cur = summaryMsg.content[0].text;
      summaryMsg.content[0].text = truncateStr(cur, Math.max(280, byteLen(cur) - excess - 30));
      finalBytes = byteLen(out);
    }
    if (finalBytes > TARGET && summaryMsg && ackMsg) {
      const i = out.messages.indexOf(ackMsg);
      if (i >= 0) out.messages.splice(i, 1);
      finalBytes = byteLen(out);
    }
    if (finalBytes > TARGET && suffix.length > 0) {
      const excess = finalBytes - TARGET;
      tailBudget = Math.max(220, tailBudget - excess - 80);
      const trimmedTail = clipTailMessages(suffix, tailBudget);
      out.messages = summaryMsg ? [summaryMsg, ...(ackMsg ? [ackMsg] : []), ...trimmedTail] : trimmedTail;
      finalBytes = byteLen(out);
    }
    if (finalBytes > HARD) {
      const summaryText = summaryMsg ? summaryMsg.content[0].text : '';
      const latestText = fallbackLatestText(suffix);
      const minimal = buildMinimalBody(body, summaryText, latestText);
      log('WARN', 'hardTrim triggered', { model: meta.model, beforeBytes: finalBytes, afterBytes: byteLen(minimal) });
      return { body: minimal, action: 'hardTrim', compressMs: Date.now() - t0, ...result, archiveFile };
    }

    return { body: out, action: prefix.length > 0 ? 'compressed' : 'tailTrim', compressMs: Date.now() - t0, ...result, archiveFile };
  }

  // Search local archives for exact recall. Returns matching snippets with context lines.
  function recall(query, opts = {}) {
    const q = String(query || '').trim();
    if (!q) return { query: q, matches: [] };
    const maxMatches = Math.max(1, Math.min(50, Number(opts.maxMatches) || 10));
    const ctx = Math.max(0, Math.min(10, Number(opts.contextLines) || 2));
    let files = [];
    try {
      files = fs.readdirSync(cfg.paths.archiveDir).filter((f) => f.endsWith('.md')).map((f) => path.join(cfg.paths.archiveDir, f));
    } catch (_) { files = []; }
    if (opts.anchor) files = files.filter((f) => path.basename(f).includes(String(opts.anchor)));
    const needles = q.toLowerCase().split(/\s+/).filter(Boolean);
    const matches = [];
    for (const f of files) {
      let text = '';
      try { text = fs.readFileSync(f, 'utf8'); } catch (_) { continue; }
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < maxMatches; i++) {
        const low = lines[i].toLowerCase();
        if (needles.every((n) => low.includes(n))) {
          matches.push({
            file: path.basename(f),
            line: i + 1,
            snippet: lines.slice(Math.max(0, i - ctx), Math.min(lines.length, i + ctx + 1)).join('\n'),
          });
        }
      }
      if (matches.length >= maxMatches) break;
    }
    return { query: q, matches };
  }

  function health() {
    return {
      ok: true,
      version: cfg.version,
      dataDir: cfg.dataDir,
      archiveDir: cfg.paths.archiveDir,
      sessionsInMemory: Object.keys(sessionMemory).length,
      cacheEntries: Object.keys(summaryCache).length,
      limits: cfg.limits,
      local: { baseUrl: cfg.local.baseUrl, model: cfg.local.model },
      stats,
    };
  }

  return { compressBody, recall, health, log, stats, saveCache, config: cfg };
}

module.exports = { createCompressor, byteLen };