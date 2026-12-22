'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');
const { loadConfig } = require('../src/config');
const { createCompressor, byteLen } = require('../src/compressor');
const { startProxy } = require('../src/proxy');

function startMockServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => handler(req, res, Buffer.concat(chunks)));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port }));
  });
}

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acg-test-'));
  const localCalls = [];
  const localMock = await startMockServer((req, res, buf) => {
    const body = JSON.parse(buf.toString('utf8'));
    const user = body.messages && body.messages[1] ? body.messages[1].content : '';
    localCalls.push(user.length);
    const isMerge = user.includes('【已有检查点】');
    const out = isMerge
      ? 'G 修复登录接口并跑通测试\nF 新增事实: 测试通过 42/42\nD 保持cookie鉴权\nX 旧失败: 超时\nP 已完成\nN 提交PR'
      : 'G 修复登录接口并跑通测试; 约束=不改数据库结构\nF 定位到 auth/session.ts L88; 旧响应超时 504\nD 保持cookie鉴权只改校验逻辑\nX 第一次改错文件，已回滚\nP 已读完代码，等待修复\nA 无\nN 修改 auth/session.ts 并运行 npm test';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: out } }], usage: { prompt_tokens: 100, completion_tokens: 60 } }));
  });

  let upstreamReceived = 0;
  const upstreamMock = await startMockServer((req, res, buf) => {
    upstreamReceived = buf.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, receivedBytes: buf.length, path: req.url }));
  });

  const proxyPort = await freePort();
  const cfg = loadConfig({
    dataDir,
    upstream: `http://127.0.0.1:${upstreamMock.port}`,
    port: 0, // overridden below
    localBaseUrl: `http://127.0.0.1:${localMock.port}/v1`,
    localModel: 'mock-model',
    localApiKey: '',
  });
  cfg.proxy.port = proxyPort;
  cfg.proxy.host = '127.0.0.1';
  cfg.local.reasoningEffort = '';

  const comp = createCompressor(cfg);

  // Build a large conversation: goal + many tool_use/tool_result pairs (~200KB+).
  const messages = [{ role: 'user', content: [{ type: 'text', text: '请修复登录接口并跑通测试，不能改数据库结构。' }] }];
  for (let i = 0; i < 24; i++) {
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'call_' + i, name: 'read', input: { path: 'src/auth/session.ts' } }] });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_' + i, content: `line ${i}: ${'session token validation detail '.repeat(220)}` }],
    });
  }
  const body = {
    model: 'external-model',
    max_tokens: 2048,
    system: 'You are a coding agent. '.repeat(80),
    tools: [
      { name: 'read', description: 'Read a local file from the workspace and return its content. '.repeat(8), input_schema: { type: 'object', properties: { path: { type: 'string', description: 'file path' } }, required: ['path'] } },
      { name: 'pwsh', description: 'Run a PowerShell command. '.repeat(8), input_schema: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] } },
    ],
    messages,
  };
  assert(byteLen(body) > (cfg.limits.hardBytes * 10), 'fixture should be much larger than hard limit');
  const r1 = await comp.compressBody(body, {});
  const out1 = byteLen(r1.body);
  assert(out1 <= cfg.limits.hardBytes, `compressed body ${out1} exceeds hard limit ${cfg.limits.hardBytes}`);
  assert.strictEqual(r1.action, 'compressed');
  const stateText = r1.body.messages[0].content[0].text;
  assert(stateText.includes('会话状态检查点'), 'state header missing');
  assert(/G 修复登录接口/.test(stateText), 'G goal missing');
  assert(/N 修改 auth\/session\.ts/.test(stateText), 'N next step missing');
  assert(fs.existsSync(r1.archiveFile), 'archive file missing');
  assert(fs.statSync(r1.archiveFile).size > 1000, 'archive should contain curated history');
  console.log(`ok compress: ${byteLen(body)}B -> ${out1}B, summaryChars=${r1.summaryChars}, ms=${r1.compressMs}`);

  const rec = comp.recall('session token');
  assert(rec.matches.length > 0, 'recall should find archived content');
  console.log(`ok recall: ${rec.matches.length} matches`);

  // Second call: same history, should reuse/merge memory quickly and stay under limit.
  const r2 = await comp.compressBody(body, {});
  assert(byteLen(r2.body) <= cfg.limits.hardBytes);
  assert(['memory', 'local-merge', 'memory-cache'].includes(r2.method) || r2.cacheHit, `expected reused/merged checkpoint, got ${r2.method}`);
  console.log(`ok memory reuse: method=${r2.method}, ms=${r2.compressMs}, bytes=${byteLen(r2.body)}`);

  // End-to-end HTTP proxy test: oversized request must arrive upstream under hard limit.
  const proxy = startProxy(cfg);
  await new Promise((res) => setTimeout(res, 300));
  const payload = JSON.stringify(body);
  const resp = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: '/v1/messages', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } }, (r) => {
      const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(c).toString() }));
    });
    req.on('error', reject); req.end(payload);
  });
  assert.strictEqual(resp.status, 200, 'proxy should return 200');
  assert(upstreamReceived > 0 && upstreamReceived <= cfg.limits.hardBytes, `upstream received ${upstreamReceived}B, expected <= ${cfg.limits.hardBytes}`);
  console.log(`ok proxy e2e: upstream received ${upstreamReceived}B`);

  // MCP stdio handshake + tools/list + health
  const mcp = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'mcp.js')], {
    env: {
      ...process.env,
      ACG_DATA_DIR: dataDir,
      ACG_LOCAL_BASE_URL: `http://127.0.0.1:${localMock.port}/v1`,
      ACG_LOCAL_MODEL: 'mock-model',
      ACG_LOCAL_REASONING_EFFORT: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const mcpResponses = [];
  let mcpBuf = '';
  mcp.stdout.on('data', (d) => {
    mcpBuf += d.toString();
    let idx;
    while ((idx = mcpBuf.indexOf('\n')) >= 0) {
      const line = mcpBuf.slice(0, idx); mcpBuf = mcpBuf.slice(idx + 1);
      if (line.trim()) mcpResponses.push(JSON.parse(line));
    }
  });
  const waitFor = (id) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      const hit = mcpResponses.find((m) => m.id === id);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > 5000) return reject(new Error('mcp timeout id=' + id));
      setTimeout(tick, 50);
    };
    tick();
  });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } }) + '\n');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'context_health', arguments: {} } }) + '\n');
  const init = await waitFor(1);
  assert(init.result && init.result.serverInfo.name === 'agent-context-gate');
  const list = await waitFor(2);
  const names = list.result.tools.map((t) => t.name);
  assert(names.includes('compress_context') && names.includes('recall_archive') && names.includes('context_health'));
  const health = await waitFor(3);
  assert(health.result.content[0].text.includes('"ok": true'));
  mcp.kill();
  console.log('ok mcp stdio: initialize + tools/list + context_health');

  proxy.server.close();
  await new Promise((r) => localMock.srv.close(r));
  await new Promise((r) => upstreamMock.srv.close(r));
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (_) {}
  console.log('ALL SMOKE TESTS PASSED');
}

main().catch((e) => { console.error(e); process.exit(1); });