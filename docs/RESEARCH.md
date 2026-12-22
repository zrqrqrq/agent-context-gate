# Where this sits in context-compression research

`agent-context-gate` does not claim to be a state-of-the-art research compressor. It is a production-focused implementation for closed text-only APIs. This note maps the landscape.

## Families of context compression

| Family | Examples | Ratio / claims | Access requirements |
|---|---|---|---|
| Hard / natural-language compaction | summaries, structured checkpoints, tool-result pruning, Hermes ContextCompressor, Anthropic server-side compaction | Moderate; depends on summary size | Works with any text API; training-free |
| Token pruning | LLMLingua / LongLLMLingua / LLMLingua-2 | ~2–5x task-agnostic, up to ~20x with coarse-to-fine; LLMLingua-2 3–6x faster | Needs a small local classifier LM; extractive (drops tokens) |
| Soft prompt / latent compression | GIST, ICAE, AutoCompressor, 500xCompressor, ComprExIT, LatentPress | 4x–500x; often retains ~70–80% of full capability | Needs model internals, fine-tuned encoder/adapter, or continuous embeddings; not usable via text-only closed API |
| KV-cache compression | H2O, SnapKV, KV quantization | Memory/latency savings | Model serving-layer only |
| Context offloading / external memory | Manus filesystem-as-context, MemGPT/Letta, hybrid retrieval (SimpleMem), ACON-style agent policies | Not a pure compression ratio; allows recovery | Agent needs local tools or retrieval runtime |

## Why structured checkpoint + local archive

- Closed API accepts only discrete text tokens. Continuous soft tokens/KV cannot be injected.
- A structured DSL (`G/F/D/P/A/X/N`) keeps the facts needed to continue, while avoiding narrative filler.
- Persistent checkpoint + delta merge prevents repeated re-summarization drift and latency.
- Full local archive + archive path in the prompt makes the compression recoverable on demand: the checkpoint navigates; the archive holds exact evidence.
- This is aligned with 2025–2026 production agent patterns (structured summaries, filesystem offloading, incremental compaction), rather than novel research.

## References

- Prompt Compression for Large Language Models: A Survey (NAACL 2025) — https://aclanthology.org/anthology-files/anthology-files/anthology-files/pdf/naacl/2025.naacl-long.368.pdf
- LLMLingua series — https://www.microsoft.com/en-us/research/project/llmlingua/
- LLMLingua-2 (ACL Findings 2024) — https://aclanthology.org/2024.findings-acl.57.pdf
- 500xCompressor (ACL 2025) — https://aclanthology.org/2025.acl-long.1219/
- ComprExIT — https://arxiv.org/html/2602.03784v4
- LatentPress — https://arxiv.org/html/2609.01507v2
- Context Compression for Long-Horizon AI Agents — https://www.preprints.org/manuscript/202607.0924

## Not used on purpose

- **Ternary quantization**: compresses model weights (e.g., -1/0/+1), not request text.
- **Low-level code (C/Rust/asm)**: tokenizer still reads it as text; lower-level syntax spends tokens on machine mechanics rather than human task state.
- **gzip/base64**: tokenizer fragments undecodable bytes; model cannot reliably reconstruct.