#!/usr/bin/env node
'use strict';

const readline = require('readline');
const { loadConfig } = require('./config');
const { createCompressor, byteLen } = require('./compressor');

const cfg = loadConfig();
const comp = createCompressor(cfg);
const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'agent-context-gate', version: '1.0.0' };

const TOOLS = [
  {
    name: 'compress_context',
    description: 'Compress a long conversation history into a compact structured state checkpoint (G/F/D/P/A/X/N) under a byte budget, before sending it to a closed external API model. Saves full curated history to a local archive and reuses/merges a persistent per-session checkpoint on later calls.',
    inputSchema: {
      type: 'object',
      properties: {
        messages: {
          type: 'array',
          description: 'Conversation messages in Anthropic-like shape ({role, content:[{type:"text"|"tool_use"|"tool_result",...}]}) or simple {role, content:string}.',
        },
        system: { type: 'string', description: 'Optional system prompt to slim and include in the compressed request.' },
        tools: { type: 'array', description: 'Optional tool definitions to slim and include in the compressed request.' },
        model: { type: 'string', description: 'Optional model name preserved in the compressed request.' },
        max_tokens: { type: 'integer', description: 'Optional max_tokens preserved in the compressed request.' },
      },
      required: ['messages'],
    },
  },
  {
    name: 'recall_archive',
    description: 'Search local full-history archives saved by compress_context and return matching lines with surrounding context. Use this when exact original wording, numbers, paths or tool outputs are needed.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Space-separated keywords; all must appear on the matching line (case-insensitive).' },
        anchor: { type: 'string', description: 'Optional session anchor prefix to restrict to one archive file.' },
        max_matches: { type: 'integer', description: 'Maximum matches to return (default 10, max 50).' },
        context_lines: { type: 'integer', description: 'Context lines before/after each match (default 2, max 10).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'context_health',
    description: 'Report agent-context-gate configuration, limits, local summarizer endpoint, session/cache counts and runtime stats.',
    inputSchema: { type: 'object', properties: {} },
  },
];

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text: String(text) }], ...(isError ? { isError: true } : {}) };
}

async function callTool(name, args) {
  args = args && typeof args === 'object' ? args : {};
  if (name === 'context_health') {
    return toolResult(JSON.stringify(comp.health(), null, 2));
  }
  if (name === 'recall_archive') {
    const r = comp.recall(args.query, {
      anchor: args.anchor,
      maxMatches: args.max_matches,
      contextLines: args.context_lines,
    });
    return toolResult(JSON.stringify(r, null, 2));
  }
  if (name === 'compress_context') {
    if (!Array.isArray(args.messages)) return toolResult('messages must be an array', true);
    const body = {
      model: args.model || 'external-model',
      messages: args.messages,
      ...(args.system !== undefined ? { system: args.system } : {}),
      ...(args.tools !== undefined ? { tools: args.tools } : {}),
      ...(args.max_tokens !== undefined ? { max_tokens: args.max_tokens } : {}),
    };
    const r = await comp.compressBody(body, {});
    const firstUser = (r.body.messages || []).find((m) => m.role === 'user' && Array.isArray(m.content) && m.content[0] && m.content[0].type === 'text');
    const stateText = firstUser ? String(firstUser.content[0].text || '') : '';
    const payload = {
      action: r.action,
      method: r.method,
      cacheHit: !!r.cacheHit,
      compressMs: r.compressMs,
      summaryChars: r.summaryChars || 0,
      inputBytes: byteLen(body),
      outputBytes: byteLen(r.body),
      archiveFile: r.archiveFile || '',
      stateText,
      compressed_body: r.body,
    };
    return toolResult(JSON.stringify(payload, null, 2));
  }
  return toolResult(`Unknown tool: ${name}`, true);
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  // Notifications have no id; never respond to them.
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }
  if (method === 'ping') {
    if (id !== undefined) send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }
  if (method === 'tools/call') {
    try {
      const result = await callTool(params && params.name, params && params.arguments);
      send({ jsonrpc: '2.0', id, result });
    } catch (e) {
      send({ jsonrpc: '2.0', id, result: toolResult('Tool error: ' + (e && e.message ? e.message : String(e)), true) });
    }
    return;
  }
  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try { msg = JSON.parse(s); } catch (_) {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  Promise.resolve(handleMessage(msg)).catch((e) => {
    if (msg && msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e && e.message ? e.message : e) } });
  });
});
rl.on('close', () => { try { comp.saveCache(); } catch (_) {} process.exit(0); });
process.on('SIGTERM', () => { try { comp.saveCache(); } catch (_) {} process.exit(0); });
process.on('SIGINT', () => { try { comp.saveCache(); } catch (_) {} process.exit(0); });