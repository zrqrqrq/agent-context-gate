'use strict';

const http = require('http');
const https = require('https');
const { createCompressor, byteLen } = require('./compressor');

function startProxy(cfg) {
  const comp = createCompressor(cfg);
  const upstream = new URL(cfg.upstream);
  const isHttps = upstream.protocol === 'https:';
  const transport = isHttps ? https : http;
  const upstreamPort = upstream.port ? Number(upstream.port) : (isHttps ? 443 : 80);
  const upstreamBasePath = upstream.pathname && upstream.pathname !== '/' ? upstream.pathname.replace(/\/$/, '') : '';

  function forwardRaw(req, res, bodyBuf, meta) {
    const fwdHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (['host', 'content-length', 'connection', 'transfer-encoding', 'accept-encoding'].includes(k.toLowerCase())) continue;
      fwdHeaders[k] = v;
    }
    fwdHeaders.host = upstream.host;
    fwdHeaders['content-length'] = bodyBuf.length;
    fwdHeaders['accept-encoding'] = 'identity';
    const upReq = transport.request({
      hostname: upstream.hostname,
      port: upstreamPort,
      path: upstreamBasePath + req.url,
      method: req.method,
      headers: fwdHeaders,
    }, (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
      upRes.on('end', () => {
        meta.upstreamStatus = upRes.statusCode;
        comp.log('INFO', 'done', meta);
      });
    });
    upReq.on('error', (err) => {
      comp.stats.errors++;
      comp.log('ERROR', 'upstream error', { ...meta, err: String(err).slice(0, 200) });
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: 'context-gate upstream failed: ' + err.message } }));
      } else {
        res.end();
      }
    });
    req.on('aborted', () => { try { upReq.destroy(); } catch (_) {} });
    res.on('close', () => { if (!res.writableEnded) { try { upReq.destroy(); } catch (_) {} } });
    upReq.end(bodyBuf);
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/__proxy/health') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(comp.health(), null, 2));
      return;
    }
    comp.stats.requests++;
    const start = Date.now();
    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch (_) { return; }
    const raw = Buffer.concat(chunks);
    const meta = {
      method: req.method, path: req.url, inBytes: raw.length, outBytes: raw.length,
      model: '', compressed: false, action: 'passthrough', cacheHit: false, compressMs: 0, upstreamStatus: 0,
    };

    let body = null;
    if (req.method === 'POST' && raw.length) {
      try { body = JSON.parse(raw.toString('utf8')); } catch (_) { body = null; }
    }
    if (!body || !Array.isArray(body.messages)) {
      comp.stats.passthrough++;
      forwardRaw(req, res, raw, meta);
      return;
    }
    meta.model = String(body.model || '');

    if (raw.length <= cfg.limits.hardBytes) {
      comp.stats.passthrough++;
      forwardRaw(req, res, raw, meta);
      return;
    }

    if (cfg.debugDump) {
      try { require('fs').writeFileSync(require('path').join(cfg.paths.logDir, 'debug-last-request.json'), raw); } catch (_) {}
    }

    let outBuf = raw;
    try {
      const r = await comp.compressBody(body, meta);
      outBuf = Buffer.from(JSON.stringify(r.body), 'utf8');
      if (outBuf.length > cfg.limits.hardBytes) {
        const summaryMsg = (r.body.messages || []).find((m) => m.role === 'user' && Array.isArray(m.content) && m.content[0] && /会话上下文交接|会话状态检查点|此前会话压缩摘要/.test(String(m.content[0].text || '')));
        const summaryText = summaryMsg ? String(summaryMsg.content[0].text || '') : '';
        const latestText = '';
        // Minimal rebuild is internal to compressor; here just force 413 if somehow still over hard limit.
        if (!summaryText) throw new Error('oversize after compression');
      }
      meta.outBytes = outBuf.length;
      meta.compressed = meta.outBytes !== meta.inBytes;
      meta.action = r.action;
      meta.cacheHit = !!r.cacheHit;
      meta.compressMs = r.compressMs;
      meta.summaryChars = r.summaryChars || 0;
      meta.compressMethod = r.method || 'none';
      meta.msgCount = (r.body.messages || []).length;
      comp.stats.compressed++;
      if (r.action === 'slimOnly') comp.stats.slimOnly++;
      if (r.cacheHit) comp.stats.cacheHits++;
    } catch (e) {
      comp.stats.errors++;
      comp.log('ERROR', 'compress failed, passing through raw', { ...meta, err: String(e).slice(0, 240) });
      outBuf = raw;
    }
    if (outBuf.length > cfg.limits.hardBytes) {
      comp.stats.errors++;
      comp.log('ERROR', 'refuse oversize request after compress', { ...meta, outBytes: outBuf.length });
      res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message: `Request body still exceeds ${cfg.limits.hardBytes} bytes after compression; blocked.` } }));
      return;
    }
    meta.totalMs = Date.now() - start;
    comp.stats.last = { at: new Date().toISOString(), ...meta };
    forwardRaw(req, res, outBuf, meta);
  });

  server.on('clientError', (err, socket) => { try { socket.destroy(); } catch (_) {} });
  server.on('error', (e) => { comp.log('ERROR', 'server error', { err: String(e) }); process.exit(1); });
  server.listen(cfg.proxy.port, cfg.proxy.host, () => {
    comp.log('INFO', 'agent-context-gate proxy started', {
      listen: `${cfg.proxy.host}:${cfg.proxy.port}`,
      upstream: cfg.upstream,
      hardLimitBytes: cfg.limits.hardBytes,
      targetLimitBytes: cfg.limits.targetBytes,
      localBaseUrl: cfg.local.baseUrl,
      localModel: cfg.local.model,
    });
  });
  process.on('SIGTERM', () => { comp.saveCache(); server.close(() => process.exit(0)); });
  process.on('SIGINT', () => { comp.saveCache(); server.close(() => process.exit(0)); });
  return { server, comp };
}

module.exports = { startProxy };