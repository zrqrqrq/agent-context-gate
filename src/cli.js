#!/usr/bin/env node
'use strict';

const fs = require('fs');
const pkg = require('../package.json');
const { loadConfig } = require('./config');

const cmd = process.argv[2] || 'serve';

function usage() {
  console.log(`agent-context-gate v${pkg.version}

Usage:
  agent-context-gate serve                 Start the local HTTP compression proxy
  agent-context-gate mcp                   Start the MCP stdio server
  agent-context-gate compress < req.json   Compress a request JSON from stdin and print result
  agent-context-gate recall <query>        Search local archives
  agent-context-gate health                Show local configuration summary

Config:
  Loaded from ./agent-context-gate.config.json or $ACG_CONFIG.
  Environment overrides: ACG_UPSTREAM, ACG_PORT, ACG_DATA_DIR, ACG_LOCAL_BASE_URL,
  ACG_LOCAL_MODEL, ACG_LOCAL_API_KEY, ACG_HARD_LIMIT_BYTES, ACG_TARGET_LIMIT_BYTES.

Docs: https://github.com/zrqrqrq/agent-context-gate`);
}

(async () => {
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') { usage(); return; }
  if (cmd === '--version' || cmd === '-v') { console.log(pkg.version); return; }
  if (cmd === 'mcp') { require('./mcp'); return; }
  if (cmd === 'serve') { const cfg = loadConfig(); require('./proxy').startProxy(cfg); return; }
  if (cmd === 'health') {
    const cfg = loadConfig();
    const { createCompressor } = require('./compressor');
    const comp = createCompressor(cfg);
    console.log(JSON.stringify(comp.health(), null, 2));
    return;
  }
  if (cmd === 'compress') {
    const cfg = loadConfig();
    const { createCompressor } = require('./compressor');
    const comp = createCompressor(cfg);
    let raw = '';
    try { raw = fs.readFileSync(0, 'utf8'); } catch (_) {}
    let body;
    try { body = JSON.parse(raw); } catch (e) { console.error('stdin must be valid JSON: ' + e.message); process.exit(1); }
    const r = await comp.compressBody(body, {});
    console.log(JSON.stringify({ action: r.action, method: r.method, cacheHit: r.cacheHit, compressMs: r.compressMs, summaryChars: r.summaryChars, archiveFile: r.archiveFile, body: r.body }, null, 2));
    comp.saveCache();
    return;
  }
  if (cmd === 'recall') {
    const cfg = loadConfig();
    const { createCompressor } = require('./compressor');
    const comp = createCompressor(cfg);
    const q = process.argv.slice(3).join(' ');
    console.log(JSON.stringify(comp.recall(q), null, 2));
    return;
  }
  console.error(`Unknown command: ${cmd}`);
  usage();
  process.exit(1);
})();