---
name: agent-context-gate
description: Keep external API model requests under a hard byte budget by routing them through a local structured-context compression proxy (G/F/D/P/A/X/N checkpoint + local recoverable archive). Use when an agent sends conversations to third-party/closed API models with a 10KB-ish gateway limit, or when context is huge and must be compressed without losing task state.
---

# agent-context-gate

Use this skill whenever a conversation turn will be sent to an **external/closed API model** (not a local model) and the request body is large or the gateway enforces a byte limit (default 10,000 bytes).

## Hard rules

1. External API requests MUST go through `agent-context-gate` at `http://127.0.0.1:18080` (or your configured `ACG_PORT`), never directly to the upstream when the body exceeds `ACG_HARD_LIMIT_BYTES`.
2. Never raise or bypass the hard limit. If compression fails, return/refuse rather than sending an oversized request.
3. Local models do NOT need this proxy; route local providers directly.
4. The proxy does not store API keys; keep the real key in the client. Auth headers pass through.
5. The checkpoint is lossy; exact details live in the local archive. Read the archive path in the checkpoint header (or call MCP `recall_archive`) when exact original text, numbers or tool outputs are needed.
6. Do not claim the original request was lost or ask the user to repeat it just because a summarized history has `…[截断]` markers; use the checkpoint + archive.

## Startup check

Check health first:

```bash
curl -s http://127.0.0.1:18080/__proxy/health
```

If not healthy, start it (from the repo root or after `npm install -g github:zrqrqrq/agent-context-gate`):

```bash
agent-context-gate serve
# or:
node /path/to/agent-context-gate/src/cli.js serve
```

Background start examples:

- Windows PowerShell:
  ```powershell
  Start-Process -FilePath "node" -ArgumentList "E:\path\to\agent-context-gate\src\cli.js","serve" -WindowStyle Hidden
  ```
- macOS/Linux:
  ```bash
  nohup node /path/to/agent-context-gate/src/cli.js serve >/tmp/agent-context-gate.log 2>&1 &
  ```

## Configuration

Set env vars or create `agent-context-gate.config.json` (see repo README):

```bash
export ACG_DATA_DIR="$HOME/.agent-context-gate"
export ACG_LOCAL_BASE_URL="http://127.0.0.1:30002/v1"
export ACG_LOCAL_MODEL="your-local-model"
export ACG_LOCAL_API_KEY=""
export ACG_UPSTREAM="https://your-api-gateway.example.com"
export ACG_HARD_LIMIT_BYTES=10000
```

The local endpoint must be OpenAI-compatible (`POST /chat/completions`). If it is down, the proxy falls back to rule-based clipping and still enforces the byte cap.

## Client routing

Point the external provider's `baseURL` to the proxy:

```yaml
baseURL: http://127.0.0.1:18080
apiKey: <real upstream key>
```

## MCP tools (if the host supports MCP)

Configure `agent-context-gate mcp` as an MCP server. Tools:

- `compress_context({ messages, system?, tools?, model?, max_tokens? })` → compact `stateText` + `compressed_body` + archive path.
- `recall_archive({ query, anchor?, max_matches?, context_lines? })` → exact snippets from local archive.
- `context_health()` → limits, stats, local model config.

## Checkpoint format

```text
G  goal / constraints / preferences
F  confirmed facts (numbers, paths, API returns, env quirks)
D  decisions and reasons
P  plan / progress
A  artifacts / files
X  failures / dead ends / pitfalls
N  next steps / open questions
```

The proxy keeps a persistent checkpoint per session anchor (first real user goal), reuses it when history is unchanged (~1–3 ms), and incrementally merges only new history when appended.

## What NOT to do

- Do not use ternary quantization or low-level code (C/Rust/asm) as context compression; those are model-weight or program-execution concerns, not API text context.
- Do not assume semantic compression is lossless. For exact values, verify against the archive path.
- Do not send archives or state files to third parties or commit `<dataDir>` to git.