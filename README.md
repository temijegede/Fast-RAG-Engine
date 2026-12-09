# Fast-RAG-Engine

Speak naturally → speech is transcribed → the query runs against a RAG index built
from your documentation + portfolio → Claude answers from the retrieved context —
**end-to-end in under 5 seconds.**

See [`ARCHITECTURE_SPEC.md`](./ARCHITECTURE_SPEC.md) for the full design and latency budget.

## Stack

| Concern | Choice |
|---|---|
| Runtime | Node.js 20+ / TypeScript (ESM) |
| HTTP + streaming | Fastify (SSE for answers, WebSocket for mic) |
| LLM | Claude Haiku 5.5 via `@anthropic-ai/sdk` (streaming) |
| Embeddings | Voyage AI (cloud) or a local model |
| Vector store | LanceDB (embedded) |
| Speech-to-text | Deepgram (streaming) |
| Lint/format | Biome · Tests: Vitest |

## Quickstart

```bash
npm install
cp .env.example .env     # fill in keys (or `ant auth login` for Claude)

# 1. Put documents in data/docs or data/portfolio (gitignored),
#    or use the committed data/sample. Then build the index:
npm run ingest

# 2. Run the service:
npm run dev

# 3. Ask a question (text path):
curl -N "http://localhost:3000/ask?q=What%20is%20Fast-RAG-Engine%3F"
```

## Project layout

```
src/        hot path: server (SSE + WS), stt, rag (embed + retrieve), llm, config
ingest/     offline: load -> chunk -> embed -> upsert into the vector index
data/        docs/ + portfolio/ (gitignored) · sample/ (committed)
tests/       unit tests (no live STT/LLM secrets required)
```

## Build order

Follows `ARCHITECTURE_SPEC.md` §7: ingest + retrieve (text) → streamed Claude →
streaming STT → measure the full loop against the 5s budget → optional TTS.

## Status

Scaffold. Stubs that still need implementing are marked `TODO` — chiefly
`embedQuery`/`retrieve` (`src/rag.ts`), the Deepgram live session (`src/stt.ts`),
and embed+upsert in `ingest/index.ts`.
