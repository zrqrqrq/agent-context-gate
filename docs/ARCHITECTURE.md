# Architecture & design

## Request flow

```text
client request
  │
  ├─ body bytes <= hardBytes? ──yes──▶ forward raw (auth passthrough)
  │
  no
  ▼
slim system prompt + tool schemas
  │
  ▼
choose minimal tail window
  (assistant tool_use + user tool_result kept paired)
  │
  ├─ prefix empty ──▶ clip tail only
  │
  ▼
persistent checkpoint lookup (session anchor = first real user goal)
  ├─ no new prefix history ──▶ reuse checkpoint (1–3 ms)
  ├─ prefix appended ──▶ curate delta ──▶ local model merge into old checkpoint
  └─ no/invalid checkpoint ──▶ curate full prefix ──▶ local model summarize
  │
  ▼
build structured state header:
  【会话状态检查点】
  键义: G=... F=... D=... P=... A=... X=... N=...
  精确原文/历史细节可读取本地档案: <dataDir>/archive/session-<anchor>.md
  <G/F/D/P/A/X/N lines>
  │
  ▼
prepend state checkpoint user message + minimal tail messages
  │
  ▼
byte-budget enforcement: targetBytes → hardBytes → minimal rebuild → 413
```

## Budgets

| Layer | Default | Behavior |
|---|---|---|
| `hardBytes` | 10,000 | Absolute cap on serialized request body. Never exceeded on the wire. |
| `targetBytes` | 9,600 | Compression target, leaving headroom for serialization differences. |
| `toolBudgetBytes` | 3,600 | Slim tool descriptions and JSON schemas. |
| `systemBudgetBytes` | 1,400 | Truncate system prompt. |
| `metaBudgetBytes` | 2,600 | Combined non-message overhead target. |
| `maxStateChars` | 1,100 | Structured checkpoint target (UTF-8 Chinese is ~3 bytes/char). |
| `maxCuratedChars` | 18,000 | Bytes of curated history sent to local summarizer. |

## Session anchor

The anchor is a hash of the first real user message (excluding approval changes, system reminders, checkpoints). It intentionally ignores later messages, so appending turns hits the same persistent checkpoint and only the delta is merged.

## Checkpoint schema

```text
G  goal / constraints / preferences
F  confirmed facts (numbers, paths, API returns, env quirks)
D  decisions and reasons
P  plan / progress
A  artifacts / files
X  failures / dead ends / pitfalls
N  next steps / open questions
```

`normalizeState()` strips markdown fences/bullets and maps lines to valid keys. `fitState()` trims the longest non-G/N line first, preserving the original goal and next steps when a local model overshoots the target length.

## Local archive

On full summarization, up to `archiveFullChars` (60 KB) of curated history is written to `archive/session-<anchor>.md`. On incremental merge, up to `archiveDeltaChars` (18 KB) is appended. This makes the compression **recoverable**: the checkpoint is a navigation state, and exact wording/numbers/tool outputs can be fetched via local `read`/`grep` or MCP `recall_archive`.

## Failure handling

- Local model error/timeout: fall back to rule-trimmed text/state; still enforce byte cap.
- Cache: summary and merge are content-hashed; repeated turn steps within a session are fast.
- Hard trim: if all else fails, rebuild with only a minimal header, summary text and latest text.
- Still over hard cap: return HTTP 413 instead of forwarding.

## Non-goals

- No cloud model weight/KV access (closed APIs do not expose it).
- No soft prompt / latent-vector compression without model cooperation.
- No ternary quantization (that compresses model weights, not text).
- No attempt to be losslessly reconstructible in the API request itself; lossless recovery lives in the local archive.