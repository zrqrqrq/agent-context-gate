# agent-context-gate

**面向闭源 API 编程 Agent 的硬上限上下文压缩网关 + MCP 服务器。**

`agent-context-gate` 位于你的 Agent 与外部 LLM API（Anthropic Messages / OpenAI 兼容网关）之间。它把动辄几百 KB 的会话历史——长工具输出、重复系统提醒、几十轮对话——压成一份紧凑的**结构化状态检查点**（`G/F/D/P/A/X/N`），严格控制在字节预算内（默认 **10,000 字节**），同时把完整挑拣历史写入本地档案，供需要精确原文时回查。

它解决的是第三方 API 模型的真实约束：

- 你**碰不到**云端模型的权重、KV Cache 或隐藏状态；
- 请求体只能是**纯文本**，而且网关经常有硬上限（本项目的起点就是 10 KB 硬上限）；
- Agent 本地仍然有 `read`、`grep`、shell 工具，所以档案可以按需读回。

> English docs: [README.md](README.md)

---

## 解决什么问题

编程 Agent 的上下文会迅速膨胀：

- 50+ 条消息、20+ 个工具 schema
- 大段文件读取、grep 结果、日志、网页正文
- 重复的 system reminder、审批提示

直接发给外部 API 会导致：

1. 网关断流 / 413 / 422 / 超时
2. token 成本和延迟暴涨
3. 截断 bug：模型回复"原始需求丢失，请重新描述"

`agent-context-gate` 的做法是**不再发送原始历史**：

1. **瘦身** system prompt 和 tool schema，压进 meta 预算。
2. **保留最小尾部窗口**：只留最近消息，并保持 Anthropic 风格要求的 `assistant(tool_use)` + `user(tool_result)` 成对结构。
3. **挑拣旧历史**：保留首个真实用户目标、已有检查点、最近记录；剥离 `<system-reminder>` 噪声；长工具结果做头尾裁剪。
4. **本地模型压缩**：调用任意 OpenAI 兼容本地模型（Ollama / llama.cpp / vLLM / LM Studio），把挑拣后的历史生成结构化 DSL 状态：
   ```text
   G  目标 / 约束 / 偏好
   F  已确认事实（数字、路径、接口返回、环境/工具特性）
   D  决策及原因
   P  计划 / 进度
   A  产物 / 文件
   X  失败 / 踩坑 / 死路
   N  下一步 / 未决
   ```
5. **持久化检查点**：按"首个真实用户目标"归属会话。后续请求：
   - 没有新增历史 → 直接复用检查点（约 1–3ms）
   - 历史有追加 → 只把新增 delta 交给本地模型做增量合并
6. **本地原文档案**：写入 `<dataDir>/archive/session-<anchor>.md`，检查点头部带绝对路径，云端模型可用本地 `read`/`grep` 回查精确原文、数字、工具输出。
7. **双重限额**：先按目标预算（默认 9,600B）压缩，再强制校验硬上限（10,000B）。本地模型不可用时退化为规则裁剪；极端情况返回 HTTP 413，绝不外发超限请求。

---

## 三种接入方式

### 1. HTTP 代理模式（透明接入，不改客户端代码）

```bash
npm install -g github:zrqrqrq/agent-context-gate
# 或：git clone https://github.com/zrqrqrq/agent-context-gate && cd agent-context-gate
agent-context-gate serve
# 默认监听 http://127.0.0.1:18080
```

然后把 API 客户端的 baseURL 指向代理，真实 API key 继续留在客户端：

```yaml
# 任意 Anthropic Messages 兼容的 Agent / 网关客户端
baseURL: http://127.0.0.1:18080
apiKey: <你的上游 key>   # 代理原样透传鉴权头，不保存 key
```

≤ `hardBytes` 的请求原样透传；超过的请求压缩后转发到 `upstream`（默认 `https://api.anthropic.com`，可用 `ACG_UPSTREAM` 改成你的网关）。

健康检查：

```bash
curl http://127.0.0.1:18080/__proxy/health
```

### 2. MCP stdio 服务器（Claude Desktop / Cursor / Cline 等任何 MCP 宿主）

安装后写入 MCP 配置：

```json
{
  "mcpServers": {
    "agent-context-gate": {
      "command": "agent-context-gate",
      "args": ["mcp"],
      "env": {
        "ACG_LOCAL_BASE_URL": "http://127.0.0.1:30002/v1",
        "ACG_LOCAL_MODEL": "qwen4-35b-a3b",
        "ACG_DATA_DIR": "~/.agent-context-gate"
      }
    }
  }
}
```

不全局安装、直接用 clone 目录：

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

暴露的 MCP 工具：

| 工具 | 作用 |
|---|---|
| `compress_context` | 把 `{messages, system?, tools?, model?, max_tokens?}` 压成预算内的语义请求；返回 `stateText`、`compressed_body`、字节统计、档案路径。 |
| `recall_archive` | 在本地完整历史档案中按关键词检索，返回命中行及上下文。 |
| `context_health` | 返回限额、本地模型地址、会话/缓存数量与运行统计。 |

即使不用 HTTP 代理，也可以在发大请求前调用 `compress_context`，把返回的 `compressed_body` 或 `stateText` 交给任何 API 模型。

### 3. Skill 接入

仓库自带可直接复制的 Agent Skill：

```text
skills/agent-context-gate/SKILL.md
```

把该目录复制到你的 Agent skills 目录（或让 skill loader 指向它）。它会指导 Agent：

1. 检查本地代理是否存活（`GET /__proxy/health`）
2. 未启动则运行 `agent-context-gate serve`
3. 把外部 API 请求路由到 `http://127.0.0.1:18080`
4. 宿主支持 MCP 时优先使用 `compress_context` / `recall_archive`
5. 遵守硬规则：外部 API 请求体绝不超过 10 KB

---

## 配置

优先级：环境变量 > `agent-context-gate.config.json`（或 `$ACG_CONFIG`）> 默认值。

配置示例：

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

环境变量：

| 变量 | 默认值 | 含义 |
|---|---|---|
| `ACG_CONFIG` | `./agent-context-gate.config.json` | 配置文件路径 |
| `ACG_DATA_DIR` | `./.agent-context-gate` | 状态、缓存、日志、档案目录 |
| `ACG_UPSTREAM` | `https://api.anthropic.com` | 代理转发的真实 API 地址 |
| `ACG_HOST` / `ACG_PORT` | `127.0.0.1` / `18080` | 代理监听地址 |
| `ACG_HARD_LIMIT_BYTES` | `10000` | 请求体绝对硬上限（字节） |
| `ACG_TARGET_LIMIT_BYTES` | `9600` | 压缩目标（字节） |
| `ACG_LOCAL_BASE_URL` | `http://127.0.0.1:11434/v1` | OpenAI 兼容本地模型地址（含 `/v1`） |
| `ACG_LOCAL_MODEL` | `qwen2.5:14b` | 本地模型名 |
| `ACG_LOCAL_API_KEY` | 空 | 本地模型可选密钥 |
| `ACG_LOCAL_TIMEOUT_MS` | `240000` | 本地模型超时 |
| `ACG_LOCAL_REASONING_EFFORT` | `low` | 可选 `reasoning_effort`（设 `""` 不发送；llama.cpp 接受 `low/high/xhigh`） |
| `ACG_MAX_STATE_CHARS` | `1100` | 结构化检查点目标字数 |
| `ACG_DEBUG_DUMP` | `0` | 设 `1` 把最后一次超限请求 dump 到日志目录（含用户数据，谨慎使用） |

---

## 写入哪些文件

| 路径 | 内容 |
|---|---|
| `<dataDir>/state/memory.json` | 持久会话检查点 `{ver, summary, coveredHash, ts, updates, archive}` |
| `<dataDir>/state/cache.json` | 摘要/合并缓存 |
| `<dataDir>/archive/session-<anchor>.md` | 完整挑拣历史档案，供精确回查 |
| `<dataDir>/logs/proxy.log` | 结构化运行日志 |

所有数据都在本地；除你配置的 `upstream` 和本地模型外，不做任何外发，无遥测。

---

## 保证与约束

**保证**

- **请求硬上限**：压缩后仍超过 `hardBytes` 的请求绝不外发，最终返回 HTTP 413。
- **工具协议安全**：尾部窗口保持 `assistant(tool_use)` + `user(tool_result)` 成对。
- **可恢复压缩**：完整挑拣历史落盘本地档案；检查点头部带键义说明与档案路径。
- **优雅降级**：本地模型不可用时退回规则裁剪，仍保证不超限。
- **鉴权透传**：代理只透传客户端原有鉴权头，不保存上游 key。
- **默认只监听回环地址**：`127.0.0.1`。

**约束 / 非目标**

- **不是无损压缩**：发给模型的是有损语义状态；精确细节需要读本地档案（`read`/`grep` 或 MCP `recall_archive`）。
- **不实现软提示/潜在向量压缩**（GIST、ICAE、500xCompressor、ComprExIT、LatentPress 等）：那些需要访问云端模型的 embedding/权重/内部接口，闭源纯文本 API 做不到。
- **不使用三值量化**：三值量化压缩的是模型**权重**，不是对话文本。
- **语义质量取决于本地模型**：任意 OpenAI 兼容 chat completions 模型都可用；本地模型越强，状态抽取越准。
- **主要面向 Anthropic Messages 风格 content blocks**（`text`、`tool_use`、`tool_result`）；OpenAI 风格 tools 也会瘦身，简单 `{role, content:string}` 消息可用，但其他厂商特有消息形态可能需要适配。
- **档案与状态可能含敏感会话数据**：请妥善保护 `<dataDir>`；`.gitignore` 已排除 `.agent-context-gate/`。
- 检查点头部会向 API 模型暴露本地档案绝对路径；如果不希望暴露本地路径，可在 `src/compressor.js` 中删掉档案路径行。

---

## 测试

```bash
npm test
```

冒烟测试会启动 mock 本地模型与 mock 上游，验证：

- 大请求压缩后 ≤ 硬上限
- 结构化 `G/F/D/P/A/X/N` 状态含目标与下一步
- 档案创建与关键词召回
- 重复请求复用检查点
- HTTP 代理端到端转发且上游收到 ≤ 上限
- MCP stdio 握手、`tools/list`、`tools/call`

---

## License

MIT © 2026 zrqrqrq