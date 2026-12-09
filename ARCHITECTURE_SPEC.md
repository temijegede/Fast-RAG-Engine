# Fast-RAG-Engine — Architecture Spec

**Goal:** Speak naturally → speech is transcribed → the query runs against a RAG index built from your documentation + portfolio → Claude answers from the retrieved context → **end-to-end answer in under 5 seconds.**

**Author:** temijeargz@gmail.com
**Created:** 2026-12-06 · **Updated:** 2026-12-09
**Repo:** https://github.com/temijegede/Fast-RAG-Engine (public)

---

## Contents

1. [Overview](#1-overview)
2. [Current status](#2-current-status)
3. [Recommended stack](#3-recommended-stack)
4. [Latency budget (the 5-second contract)](#4-latency-budget-the-5-second-contract)
5. [Architecture](#5-architecture)
6. [Claude model choice & config](#6-claude-model-choice--config)
7. [Repository structure](#7-repository-structure)
8. [Tooling & developer setup](#8-tooling--developer-setup)
9. [Build order (roadmap)](#9-build-order-roadmap)
10. [Should you use n8n?](#10-should-you-use-n8n)
11. [Alternatives at a glance](#11-alternatives-at-a-glance)
12. [Decisions & open questions](#12-decisions--open-questions)

---

## 1. Overview

Build a single lightweight service that owns the hot path (transcribe → retrieve → generate) and **streams everything**. The service holds open streaming connections to speech-to-text and to Claude, so the user hears/sees the first words of an answer in ~1–1.8 s even though the full answer lands a little later.

The one architectural rule: **do not put a workflow engine (n8n) in the request path** — see §10. Keep the real-time loop as one async process; use n8n only for offline ingestion/housekeeping if at all.

---

## 2. Current status

The repository is scaffolded, pushed, and its toolchain verified. Core retrieval/STT logic is stubbed and marked `TODO`.

**Done**
- ✅ Public repo live at `github.com/temijegede/Fast-RAG-Engine` (SHA-1), CI workflow in place.
- ✅ Runtime: **Node.js 20 / TypeScript (ESM)**, installed via nvm.
- ✅ Dependencies installed and locked (`package-lock.json`); `npm audit` → **0 vulnerabilities**.
- ✅ Scaffold in place: Fastify server (`/ask` SSE + `/voice` WebSocket), config, ingestion (`load` + heading-aware `chunk`), Claude streaming call with prompt caching, Biome config, Vitest test (passing).

**Not yet implemented (`TODO` in code)**
- ⏳ `embedQuery` / `retrieve` — [`src/rag.ts`](src/rag.ts)
- ⏳ Deepgram live STT session — [`src/stt.ts`](src/stt.ts)
- ⏳ embed + upsert into the vector index — [`ingest/index.ts`](ingest/index.ts)

Next milestone: **§9, step 1** — ingest + retrieve, text-only.

---

## 3. Recommended stack

| Layer | Choice | Why |
|---|---|---|
| Runtime / orchestration | **Node.js 20+ / TypeScript**, async, streaming | You own the loop; first-class SDKs; no workflow-engine overhead |
| HTTP + streaming | **Fastify** — SSE for the answer, WebSocket for the mic | Fast, minimal, native streaming |
| Speech-to-text | **Deepgram streaming** (or Groq `whisper-large-v3-turbo`) | Partial + final transcripts; finalizes ~300–800 ms after you stop talking |
| Embeddings | **Voyage AI `voyage-3.5`** (cloud) or a local model | Voyage is Anthropic's recommended embedding family; local removes a network hop |
| Vector store | **LanceDB** (embedded) or Qdrant (local Docker) | For a personal corpus, an embedded store retrieves in 10–50 ms |
| LLM | **Claude Haiku 5.5** (`claude-haiku-5-5`) | Lowest latency + cheapest Claude; plenty capable for grounded Q&A over your own docs |
| Optional TTS | Deepgram Aura / ElevenLabs Flash | Only if you want a spoken reply too |

**Quality upgrade path:** swap the LLM to `claude-sonnet-5-5`, or `claude-opus-5-5` (optionally with `speed: "fast"`), when answer quality matters more than the last second of latency.

---

## 4. Latency budget (the 5-second contract)

The clock the user *feels* is **time-to-first-word of the answer**, not time-to-full-answer. Stream, and you win.

| Stage | Target | Notes |
|---|---|---|
| Finalize transcript after you stop speaking | 300–800 ms | Streaming STT with endpointing; use interim results |
| Embed the query | 30–100 ms | Local ≈ 10–30 ms; Voyage API ≈ 60–120 ms |
| Vector retrieval (top-k) | 10–50 ms | Small corpus in a local store |
| LLM time-to-first-token | 300–700 ms | Haiku 5.5, streaming, short grounded prompt |
| LLM stream to a complete short answer | 1–2.5 s | Depends on answer length |
| **Total to first printed/spoken word** | **~1–1.8 s** | Comfortably inside 5 s |
| **Total to full answer** | **~2.5–4.5 s** | Still inside 5 s for normal-length answers |

**Budget killers to avoid**
- Non-streaming LLM calls (you wait for the whole answer before anything appears).
- Re-embedding the whole corpus at query time (embed *only* the query).
- Large `topK` + stuffing huge context (more tokens = slower TTFT). Keep retrieved context tight.
- Cold starts (keep the service and SDK clients warm; reuse one client instance).

---

## 5. Architecture

### 5.1 Ingestion pipeline (offline, runs when content changes)

```
docs + portfolio (md, pdf, html, code)
        │
   load & clean  ──►  chunk (~400–800 tokens, ~15% overlap)
        │
   embed each chunk (Voyage / local)
        │
   upsert into vector store with metadata
        (source, title, section, type)
```

- **Chunking:** structural where possible (split on headings), falling back to fixed-size windows with overlap. Keep each chunk self-contained. *(Implemented in [`ingest/chunk.ts`](ingest/chunk.ts).)*
- **Metadata:** store `source` + `section` so answers can cite "from your resume / from project X".
- **Reindex trigger:** run `npm run ingest` manually, or wire a file watcher / git hook / n8n flow later.

### 5.2 Query pipeline (online, the hot path)

```
mic → streaming STT → final transcript
        │
   embed query
        │
   vector search  (topK = 4–6)
        │
   build grounded prompt (system + retrieved chunks + question)
        │
   Claude (streaming) → tokens → screen (and optional TTS)
```

Exposed by the service as two endpoints ([`src/server.ts`](src/server.ts)):
- `GET /ask?q=...` → Server-Sent Events stream of answer tokens (the testable text path).
- `GET /voice` (WebSocket) → audio in, answer tokens out (the full voice loop).

### 5.3 Prompt shape (grounding)

- **System:** "You answer only from the provided context. The user is speaking, so expect transcription noise and fix obvious errors. If the context doesn't contain the answer, say so briefly. Be concise and conversational."
- **Context:** the retrieved chunks, each tagged with its source.
- **User:** the transcribed question.
- Enable **prompt caching** on the stable system prompt to shave TTFT on repeat calls. *(Implemented in [`src/llm.ts`](src/llm.ts).)*

---

## 6. Claude model choice & config

Uses the Anthropic TypeScript SDK (`@anthropic-ai/sdk`). Current models (as of 2026-11):

| Model | ID | Input $/1M | Output $/1M | Use for |
|---|---|---|---|---|
| Claude Haiku 5.5 | `claude-haiku-5-5` | $0.10 | $0.50 | **Default** — fastest, cheapest, great for grounded Q&A |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | $2.00 | $10.00 | Step up if answers need more nuance |
| Claude Opus 5.5 | `claude-opus-5-5` | $4.00 | $20.00 | Max quality; supports `speed: "fast"` |

**Config for low latency**
- **Stream** the response (`client.messages.stream({...})`, then `for await` the deltas) — the single biggest perceived-latency win.
- Keep `max_tokens` modest for spoken answers (e.g. 512–1024; the scaffold defaults to 768).
- Reuse one `Anthropic` client instance (keeps connections warm; avoids cold starts).
- Turn on **prompt caching** for the system prompt via `cache_control`.
- Authenticate with `ant auth login` (browser sign-in, no key to manage) or `ANTHROPIC_API_KEY`.

> Model IDs are complete as-is — never append a date suffix.

---

## 7. Repository structure

```
Fast-RAG-Engine/
├── ARCHITECTURE_SPEC.md         # this file
├── README.md
├── package.json / package-lock.json
├── tsconfig.json
├── biome.json
├── .env.example                 # documents required env vars (never commit .env)
├── .github/workflows/ci.yml
├── src/                         # hot path
│   ├── server.ts                # Fastify: SSE /ask + WebSocket /voice
│   ├── stt.ts                   # streaming STT client            (TODO)
│   ├── rag.ts                   # embed query + retrieve          (TODO)
│   ├── llm.ts                   # Claude streaming call
│   └── config.ts                # env-driven config
├── ingest/                      # offline pipeline
│   ├── load.ts                  # read docs/portfolio
│   ├── chunk.ts                 # heading-aware chunking
│   └── index.ts                 # embed + upsert                  (TODO)
├── data/
│   ├── sample/                  # committed sample corpus
│   ├── docs/                    # your documentation   (gitignored)
│   └── portfolio/               # your portfolio       (gitignored)
└── tests/
    └── chunk.test.ts            # Vitest
```

---

## 8. Tooling & developer setup

### 8.1 Tooling choices

| Concern | Choice | Notes |
|---|---|---|
| Runtime | **Node.js 20+ / TypeScript** (ESM) | Installed via nvm; `tsx` runs TS directly in dev |
| Package mgmt | **npm** + `package-lock.json` | Default, reproducible installs |
| Secrets | `.env` (gitignored) + committed `.env.example`; `dotenv` | Keys never touch git |
| Lint + format | **Biome** | One fast tool for both (the Node analogue of `ruff`) |
| Tests | **Vitest** | Chunking / retrieval checks; runs `.ts` directly |
| CI | **GitHub Actions** | Lint + typecheck + test on push/PR |
| Secret scanning | `gitleaks` (CI step, optional) | Stops an accidental key commit |

### 8.2 What stays out of git (`.gitignore`)

```
node_modules/
dist/
.env  .env.*  (except .env.example)
data/*                 # everything under data/ ...
!data/sample/          # ... except the committed sample
**/*.lance  .lancedb/  # generated vector index
.cache/  models/       # downloaded embedding/STT models
```

> **Corpus decision (public repo):** everything under `data/` is gitignored **except `data/sample/`**, which holds a few non-sensitive docs so the repo is runnable. The real `data/docs` / `data/portfolio` and the generated index are never committed.

### 8.3 Secrets

Required env vars (documented in `.env.example`, never commit real values):

```
ANTHROPIC_API_KEY=        # or use `ant auth login`
DEEPGRAM_API_KEY=         # if using Deepgram STT
VOYAGE_API_KEY=           # if using Voyage embeddings (omit for a local model)
```

### 8.4 Local setup

```bash
nvm install 20 && nvm use 20     # Node via nvm (no sudo)
npm install                      # install + lock dependencies
cp .env.example .env             # then fill in keys

npm run ingest                   # build the index from data/
npm run dev                      # start the service (tsx watch)
npm test                         # run Vitest
```

### 8.5 CI (`.github/workflows/ci.yml`)

- Triggers on `push` to `main` + any `pull_request`.
- Steps: checkout → `setup-node@v4` (node 20, npm cache) → `npm ci` → `npm run lint` (Biome) → `npx tsc --noEmit` → `npm test` (Vitest).
- Keep it fast; no live STT/LLM calls in CI (mock the clients, or gate integration tests in a separate secret-aware job).

### 8.6 Branch & review hygiene

- Default branch `main`; do real work on feature branches, merge via PR.
- Protect `main`: require the CI check to pass before merge.
- Conventional-ish commit messages so history reads as a build log that mirrors §9.

---

## 9. Build order (roadmap)

| # | Milestone | Status |
|---|---|---|
| 0 | Repo scaffold, toolchain, CI, passing test | ✅ done |
| 1 | **Ingest + retrieve, text only** — index `data/`, query by typing, verify retrieval returns the right chunks | ⏳ next |
| 2 | **Add Claude, streaming** — type a question → grounded streamed answer; measure TTFT | ◻ |
| 3 | **Add streaming STT** — replace typed input with the mic; measure finalize latency | ◻ |
| 4 | **Measure the full loop** against the 5-second budget; trim `topK` / context / `max_tokens` | ◻ |
| 5 | *(Optional)* **TTS** for a spoken reply | ◻ |
| 6 | *(Optional)* **n8n** auto-reindex flow when docs/portfolio change | ◻ |

---

## 10. Should you use n8n?

**Short answer: not for the live question-answering loop.**

n8n is a general workflow-automation tool — great for *glue* and *scheduled/triggered* jobs, but it adds per-node overhead, JSON serialization between nodes, and HTTP hops that work against a sub-5-second budget. A tight voice loop wants a single async process holding open streaming connections to STT and the LLM.

**Where n8n *is* genuinely useful — the ingestion/ops side:**
- Watch a folder / Google Drive / Notion / GitHub repo and **auto-reindex** when content changes.
- Nightly re-embed + rebuild the vector index.
- Send yourself a Slack/email digest of unanswered or low-confidence questions.

So: **custom Fastify service for the real-time path, n8n (optional) for ingestion and housekeeping.**

---

## 11. Alternatives at a glance

- **Fully local / offline:** local embeddings + LanceDB + local STT (`whisper.cpp`) + Claude via API. Removes all network hops except the LLM.
- **Lowest-effort managed:** Pinecone / Weaviate Cloud + Deepgram + Claude. More SaaS, less to run.
- **Groq for STT:** `whisper-large-v3-turbo` on Groq is extremely fast if you prefer batch-per-utterance over true streaming.

---

## 12. Decisions & open questions

**Decided**
- **Runtime:** Node.js / TypeScript (not Python).
- **Repo:** public; personal corpus kept out of git, `data/sample/` committed.
- **Default LLM:** Claude Haiku 5.5, streaming, with prompt caching.

**Still open**
1. **Spoken reply, or text on screen enough?** (TTS adds ~200–500 ms if spoken.)
2. **Local vs. cloud for embeddings/vector store?** (Portfolio privacy vs. setup simplicity.)
3. **Corpus size?** If small (dozens of docs), the embedded LanceDB store is plenty and simplest.
