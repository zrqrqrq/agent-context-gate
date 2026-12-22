'use strict';

const fs = require('fs');
const path = require('path');

function toInt(v, def) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}

function loadConfig(overrides = {}) {
  const cwd = process.cwd();
  const configPath = overrides.configPath || process.env.ACG_CONFIG || path.join(cwd, 'agent-context-gate.config.json');
  let file = {};
  try {
    if (fs.existsSync(configPath)) file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (_) { file = {}; }

  const dataDir = path.resolve(overrides.dataDir || process.env.ACG_DATA_DIR || file.dataDir || path.join(cwd, '.agent-context-gate'));
  const local = file.local || {};
  const limits = file.limits || {};
  const state = file.state || {};
  const proxy = file.proxy || {};

  const cfg = {
    version: 'v6.1',
    dataDir,
    upstream: overrides.upstream || process.env.ACG_UPSTREAM || file.upstream || 'https://api.anthropic.com',
    proxy: {
      host: overrides.host || process.env.ACG_HOST || proxy.host || '127.0.0.1',
      port: toInt(overrides.port || process.env.ACG_PORT || proxy.port, 18080),
    },
    limits: {
      hardBytes: toInt(process.env.ACG_HARD_LIMIT_BYTES || limits.hardBytes, 10000),
      targetBytes: toInt(process.env.ACG_TARGET_LIMIT_BYTES || limits.targetBytes, 9600),
      toolBudgetBytes: toInt(process.env.ACG_TOOL_BUDGET_BYTES || limits.toolBudgetBytes, 3600),
      systemBudgetBytes: toInt(process.env.ACG_SYSTEM_BUDGET_BYTES || limits.systemBudgetBytes, 1400),
      metaBudgetBytes: toInt(process.env.ACG_META_BUDGET_BYTES || limits.metaBudgetBytes, 2600),
    },
    local: {
      baseUrl: overrides.localBaseUrl || process.env.ACG_LOCAL_BASE_URL || local.baseUrl || 'http://127.0.0.1:11434/v1',
      model: overrides.localModel || process.env.ACG_LOCAL_MODEL || local.model || 'qwen2.5:14b',
      apiKey: overrides.localApiKey !== undefined ? overrides.localApiKey : (process.env.ACG_LOCAL_API_KEY || local.apiKey || ''),
      timeoutMs: toInt(process.env.ACG_LOCAL_TIMEOUT_MS || local.timeoutMs, 240000),
      reasoningEffort: process.env.ACG_LOCAL_REASONING_EFFORT !== undefined ? process.env.ACG_LOCAL_REASONING_EFFORT : (local.reasoningEffort || 'low'),
      temperature: local.temperature !== undefined ? Number(local.temperature) : 0.2,
    },
    state: {
      maxCuratedChars: toInt(process.env.ACG_MAX_CURATED_CHARS || state.maxCuratedChars, 18000),
      maxStateChars: toInt(process.env.ACG_MAX_STATE_CHARS || state.maxStateChars, 1100),
      archiveFullChars: toInt(process.env.ACG_ARCHIVE_FULL_CHARS || state.archiveFullChars, 60000),
      archiveDeltaChars: toInt(process.env.ACG_ARCHIVE_DELTA_CHARS || state.archiveDeltaChars, 18000),
      maxSessions: toInt(state.maxSessions, 40),
      cacheMaxEntries: toInt(state.cacheMaxEntries, 80),
    },
    debugDump: process.env.ACG_DEBUG_DUMP === '1',
  };
  // keep hard >= target
  if (cfg.limits.targetBytes > cfg.limits.hardBytes) cfg.limits.targetBytes = cfg.limits.hardBytes;
  cfg.paths = {
    logDir: path.join(dataDir, 'logs'),
    logFile: path.join(dataDir, 'logs', 'proxy.log'),
    cacheFile: path.join(dataDir, 'state', 'cache.json'),
    memoryFile: path.join(dataDir, 'state', 'memory.json'),
    archiveDir: path.join(dataDir, 'archive'),
  };
  return cfg;
}

function ensureDirs(cfg) {
  for (const d of [cfg.dataDir, cfg.paths.logDir, path.dirname(cfg.paths.cacheFile), path.dirname(cfg.paths.memoryFile), cfg.paths.archiveDir]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) {}
  }
}

module.exports = { loadConfig, ensureDirs };