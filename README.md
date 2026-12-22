# agent-context-gate

**A hard-capped context compression gate + MCP server for closed-API coding agents.**

`agent-context-gate` sits between your agent and an external LLM API (Anthropic Messages / OpenAI-compatible gateways). It turns huge conversation histories — long tool outputs, repeated reminders, dozens of turns — into a compact **structured state checkpoint** (`G/F/D/P/A/X/N`) inside a strict byte budget (default **10,000 bytes**), while saving the full curated history to a local archive for exact recall.

It is designed for the real constraints of third-party API models:

- You **cannot** touch the cloud model's weights, KV cache, or hidden states.
- The request body is **text only** and often has a hard gateway limit (10 KB in our original use case).
- The agent still has **local tools** (`read`, `grep`, shell), so the archive can be recovered on demand.

> 中文说明见 [README.zh-CN.md](README.zh-CN.md)

---

## What problem does it solve?

Coding agents accumulate massive contexts:

- 50+ messages and 20+ tool schemas
- large file reads, grep results, logs, browser text
- repeated system reminders and approval notices

When sending to an external API, this causes:

1. Gateway disconnects / 413 / 422 / timeouts
2. High token cost and latency
3. Truncation bugs where the model says "I lost the original request, please repeat it"

`agent-context-gate` solves this by **not sending raw history**:

1. **Slim** system prompt and tool schemas to fit a meta budget.
2. **Keep a small tail window** of the latest messages, preserving `assistant(tool_use)` + `user(tool_result)` pairing required by Anthropic-style APIs.
3. **Curate** old history: keep the first real user goal, checkpoints, and recent records; strip `<system-reminder>` noise; clip long tool results head+tail.
4. **Summarize** curated history into a structured DSL state with a local OpenAI-compatible model (e.g., Ollama, llama.cpp, vLLM, LM Studio):
   ```text
   G  goal / constraints / preferences
   F  confirmed facts (numbers, paths, API returns, env quirks)
   D  decisions and why
   P  plan / progress
   A  artifacts / files
   X  failures / dead ends / pitfalls
   N  next steps / open questions
   ```
5. **Persist a per-session checkpoint** keyed by the first real user goal. Later requests:
   - no new history → reuse checkpoint (~1–3 ms)
   - appended history → merge only the delta into the existing checkpoint
6. **Write a full local archive** (`<dataDir>/archive/session-<anchor>.md`) and put its absolute path in the checkpoint header. The model can `read`/`grep` it for exact original wording, numbers or tool outputs.
7. **Enforce the limit twice**: target budget first (default 9,600 B), then hard cap (default 10,000 B). If the local summarizer is down, it falls back to rule-based trimming; if nothing fits, it returns HTTP 413 rather than sending an oversized request.

---

## Three ways to use it

### 1. HTTP proxy mode (transparent, zero client changes)

Start the local proxy:

```bash
npm install -g github:zrqrqrq/agent-context-gate
# or: git clone https://github.com/zrqrqrq/agent-context-gate && cd agent-context-gate
agent-context-gate serve
# listens on http://127.0.0.1:18080 by default
```

Then point your API client's base URL to the proxy and keep your real API key in the client:

```yaml
# Example: any Anthropic-Messages-compatible agent/gateway
baseURL: http://127.0.0.1:18080
apiKey: <your upstream key>   # proxy forwards auth headers untouched
```

Requests ≤ `hardBytes` pass through untouched. Larger requests are compressed and forwarded to `upstream` (default `https://api.anthropic.com`; set `ACG_UPSTREAM` to your gateway). The proxy never stores or needs your upstream API key.

Health endpoint:

```bash
curl http://127.0.0.1:18080/__proxy/health
```

### 2. MCP stdio server (for Claude Desktop / Cursor / Cline / any MCP host)

Install, then configure your MCP host:

```json
{
  "mcpServers": {
    "agent-context-gate": {
      "command": "agent-context-gate",
      "args": ["mcp"],
      "env": {
        "ACG_LOCAL_BASE_URL": "http://127.0.0.1:30002/v1",
        "ACG_LOCAL_MODEL": "qwen4-35b-a3b",
        "ACG_DATA_DIR": "/home/you/.agent-context-gate"
      }
    }
  }
}
```

If you clone the repo without global install, use:

```json
{
  "mcpServers": {
    "agent-context-gate": {
      "command": "node",
      "args": ["/absolute/path/to/agent-context-gate/src/mcp.js"],
      "env": {
        "ACG_LOCAL_BASE_URL": "http://127.0.0.1:30002/v1",
        "ACG_LOCAL_MODEL": "qwen4-35b-a3b"
      }
    }
  }
}
```

MCP tools exposed:

| Tool | Purpose |
|---|---|
| `compress_context` | Compress `{messages, system?, tools?, model?, max_tokens?}` into a budget-capped semantic request; returns `stateText`, `compressed_body`, byte stats, archive path. |
| `recall_archive` | Keyword search across local full-history archives; returns matching lines with context. |
| `context_health` | Show limits, local model endpoint, session/cache counts and stats. |

`compress_context` is useful even without the HTTP proxy: call it before sending a large conversation to any API model, then send the returned `compressed_body` (or just use `stateText` as a handoff summary).

### 3. Skill integration

The repo includes a ready-to-copy agent skill:

```text
skills/agent-context-gate/SKILL.md
```

Copy that folder into your agent's skills directory (or point your skill loader at it). It instructs an agent to:

1. Check whether the local proxy is running (`GET /__proxy/health`)
2. Start `agent-context-gate serve` if needed
3. Route external API requests through `http://127.0.0.1:18080`
4. Use MCP `compress_context` / `recall_archive` when the host supports MCP
5. Keep the hard limit rule: external API requests must never exceed 10 KB

---

## Configuration

Config resolution order: environment variables > `agent-context-gate.config.json` (or `$ACG_CONFIG`) > defaults.

Example config:

```json
{
  "dataDir": "./.agent-context-gate",
  "upstream": "https://api.anthropic.com",
  "proxy": { "host": "127.0.0.1", "port": 18080 },
  "limits": {
    "hardBytes": 10000,
    "targetBytes": 9600,
    "toolBudgetBytes": 3600,
    "systemBudgetBytes": 1400,
    "metaBudgetBytes": 2600
  },
  "local": {
    "baseUrl": "http://127.0.0.1:30002/v1",
    "model": "qwen4-35b-a3b",
    "apiKey": "",
    "timeoutMs": 240000,
    "reasoningEffort": "low",
    "temperature": 0.2
  },
  "state": {
    "maxCuratedChars": 18000,
    "maxStateChars": 1100,
    "archiveFullChars": 60000,
    "archiveDeltaChars": 18000,
    "maxSessions": 40,
    "cacheMaxEntries": 80
  }
}
```

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `ACG_CONFIG` | `./agent-context-gate.config.json` | Config file path |
| `ACG_DATA_DIR` | `./.agent-context-gate` | State, cache, logs, archive directory |
| `ACG_UPSTREAM` | `https://api.anthropic.com` | Real API base URL the proxy forwards to |
| `ACG_HOST` / `ACG_PORT` | `127.0.0.1` / `18080` | Proxy listen address |
| `ACG_HARD_LIMIT_BYTES` | `10000` | Absolute max request body bytes |
| `ACG_TARGET_LIMIT_BYTES` | `9600` | Compression target bytes |
| `ACG_LOCAL_BASE_URL` | `http://127.0.0.1:11434/v1` | OpenAI-compatible local summarizer base URL (include `/v1`) |
| `ACG_LOCAL_MODEL` | `qwen2.5:14b` | Local model name |
| `ACG_LOCAL_API_KEY` | empty | Optional local API key |
| `ACG_LOCAL_TIMEOUT_MS` | `240000` | Local model request timeout |
| `ACG_LOCAL_REASONING_EFFORT` | `low` | Optional `reasoning_effort` field (set `""` to omit; e.g. llama.cpp accepts `low/high/xhigh`) |
| `ACG_MAX_STATE_CHARS` | `1100` | Target length of structured state checkpoint |
| `ACG_DEBUG_DUMP` | `0` | Set `1` to dump last oversized request for debugging (contains user data; be careful) |

---

## What files does it write?

| Path | Contents |
|---|---|
| `<dataDir>/state/memory.json` | Persistent per-session checkpoints `{ver, summary, coveredHash, ts, updates, archive}` |
| `<dataDir>/state/cache.json` | Summary / merge cache |
| `<dataDir>/archive/session-<anchor>.md` | Full curated history archive for exact recall |
| `<dataDir>/logs/proxy.log` | Structured runtime log |

Everything stays **local**. No telemetry, no cloud calls except your configured `upstream` and local summarizer.

---

## Guarantees and constraints

**Guarantees**

- **Hard request cap**: oversized requests are never forwarded above `hardBytes`; final fallback is HTTP 413.
- **Tool protocol safety**: tail window keeps `assistant(tool_use)` + `user(tool_result)` pairs together.
- **Recoverable compression**: full curated history is archived locally; checkpoint header includes archive path and key legend.
- **Graceful degradation**: local summarizer unavailable → rule-based clipping still enforces the byte cap.
- **Auth pass-through**: proxy forwards the client's existing authorization headers; it does not store upstream API keys.
- **Loopback by default**: listens on `127.0.0.1`.

**Constraints / non-goals**

- This is **not** a lossless compressor. The sent checkpoint is a lossy semantic state; exact details require reading the local archive (via `read`/`grep` or MCP `recall_archive`).
- It does **not** implement soft-prompt / latent-vector compression (GIST, ICAE, 500xCompressor, ComprExIT, LatentPress). Those require access to the cloud model's embeddings/weights and are incompatible with closed text-only APIs.
- It does **not** use ternary quantization. Ternary quantization compresses model **weights**, not conversation text.
- Semantic quality depends on the local summarizer. Any OpenAI-compatible chat completions model works; a stronger local model gives better state extraction.
- Primary target shape is Anthropic Messages-style content blocks (`text`, `tool_use`, `tool_result`). OpenAI-compatible `tools` schemas are slimmed too, and plain `{role, content:string}` messages work, but other provider-specific message shapes may need adaptation.
- Archives and state can contain sensitive conversation data. Protect `<dataDir>` accordingly; `.gitignore` excludes `.agent-context-gate/`.
- The checkpoint header mentions the local archive path so the model can recall details. If you do not want local paths exposed to the API model, strip the archive line in `src/compressor.js`.

---

## Test

```bash
npm test
```

The smoke test spins up a mock local summarizer and mock upstream server, then verifies:

- Large request compression under the hard byte limit
- Structured `G/F/D/P/A/X/N` state contains goal and next step
- Archive creation + keyword recall
- Checkpoint reuse on repeat request
- HTTP proxy end-to-end forwarding under the hard limit
- MCP stdio handshake, `tools/list`, and `tools/call`

---

## License

MIT © 2026 zrqrqrq