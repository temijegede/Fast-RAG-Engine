# Voice RAG Engine — Architecture Spec

**Goal:** Speak naturally → speech transcribed to text → query runs against a RAG index built from your documentation + portfolio → an LLM answers from retrieved context → **end-to-end answer in under 5 seconds.**

**Author:** temijeargz@gmail.com
**Date:** 2026-12-06

---

## 1. TL;DR recommendation

Build a single lightweight **FastAPI** service that owns the hot path (transcribe → retrieve → generate), and **stream everything**. Do *not* put n8n in the request path.

**Recommended default stack:**

| Stage | Choice | Why |
|---|---|---|
| Speech-to-text | **Deepgram streaming** (or Groq `whisper-large-v3-turbo`) | Partial + final transcripts; finalizes ~300–800ms after you stop talking |
| Embeddings | **Voyage AI `voyage-3.5`** (cloud) or **fastembed `bge-small`** (local) | Voyage is Anthropic's recommended embedding family; local fastembed removes a network hop |
| Vector store | **Qdrant** (local Docker) or **LanceDB** (embedded) | For a personal docs/portfolio corpus, an embedded/local store retrieves in 10–50ms |
| LLM | **Claude Haiku 5.5** (`claude-haiku-5-5`) | Lowest latency + cheapest Claude; plenty capable for grounded Q&A over your own docs |
| Orchestration | **FastAPI** (Python), async, streaming (SSE/WebSocket) | You own the loop; no workflow-engine overhead |
| Optional TTS | Deepgram Aura / ElevenLabs Flash | Only if you want a spoken reply too |

**Upgrade path for quality:** swap the LLM to `claude-opus-5-5` (optionally with `speed: "fast"`) when answer quality matters more than the last second of latency.

---

## 2. Should you use n8n?

**Short answer: not for the live question-answering loop.**

n8n is a general workflow-automation tool. It's great for *glue* and *scheduled/triggered* jobs, but it adds per-node overhead, JSON serialization between nodes, and HTTP hops that work against a sub-5-second budget. A tight voice loop wants a single async process holding open streaming connections to STT and the LLM.

**Where n8n *is* genuinely useful here — the ingestion/ops side:**
- Watch a folder / Google Drive / Notion / GitHub repo and **auto-reindex** when docs or portfolio content change.
- Nightly re-embed + rebuild the vector index.
- Send yourself a Slack/email digest of unanswered or low-confidence questions.

So: **custom FastAPI for the real-time path, n8n (optional) for the ingestion and housekeeping pipeline.**

---

## 3. Latency budget (the 5-second contract)

The trick is that the clock the user *feels* is **time-to-first-word of the answer**, not time-to-full-answer. Stream, and you win.

| Stage | Target | Notes |
|---|---|---|
| Finalize transcript after you stop speaking | 300–800 ms | Streaming STT with endpointing; use interim results |
| Embed the query | 30–100 ms | Local fastembed ≈ 10–30 ms; Voyage API ≈ 60–120 ms |
| Vector retrieval (top-k) | 10–50 ms | Small corpus in a local store |
| LLM time-to-first-token | 300–700 ms | Haiku 5.5, streaming, short grounded prompt |
| LLM stream to a complete short answer | 1–2.5 s | Depends on answer length |
| **Total to first spoken/printed word** | **~1–1.8 s** | Comfortably inside 5 s |
| **Total to full answer** | **~2.5–4.5 s** | Still inside 5 s for normal-length answers |

**Budget killers to avoid:**
- Non-streaming LLM calls (you wait for the whole answer before anything appears).
- Re-embedding the whole corpus at query time (embed *only* the query).
- Large `top_k` + stuffing huge context (more tokens = slower TTFT). Keep retrieved context tight.
- Cold starts (keep the service and model clients warm; reuse one HTTP client).

---

## 4. Component detail

### 4.1 Ingestion pipeline (offline, runs when content changes)

```
docs + portfolio (md, pdf, html, code)
        │
   load & clean  ──►  chunk (400–800 tokens, ~15% overlap)
        │
   embed each chunk (Voyage / fastembed)
        │
   upsert into vector store with metadata
        (source, title, section, url, type)
```

- **Chunking:** semantic/structural where possible (split on headings), fall back to fixed-size with overlap. Keep each chunk self-contained.
- **Metadata:** store source + section so answers can cite "from your resume / from project X".
- **Reindex trigger:** file watcher, a git hook, or an n8n flow.

### 4.2 Query pipeline (online, the hot path)

```
mic → streaming STT → final transcript
        │
   embed query
        │
   vector search  (top_k = 4–6)
        │
   build grounded prompt (system + retrieved chunks + question)
        │
   Claude (streaming) → tokens → screen (and optional TTS)
```

### 4.3 Prompt shape (grounding)

- **System:** "You answer only from the provided context. The user is speaking, so expect transcription noise and fix obvious errors. If the context doesn't contain the answer, say so briefly. Be concise and conversational."
- **Context:** the retrieved chunks, each tagged with its source.
- **User:** the transcribed question.
- Enable **prompt caching** on the stable system prompt to shave TTFT on repeat calls.

---

## 5. Claude model choice & config

Use the Anthropic Python SDK (`anthropic`). Current models (as of 2026-11):

| Model | ID | Input $/1M | Output $/1M | Use for |
|---|---|---|---|---|
| Claude Haiku 5.5 | `claude-haiku-5-5` | $0.10 | $0.50 | **Default** — fastest, cheapest, great for grounded Q&A |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | $2.00 | $10.00 | Step up if answers need more nuance |
| Claude Opus 5.5 | `claude-opus-5-5` | $4.00 | $20.00 | Max quality; supports `speed: "fast"` |

**Config for low latency:**
- **Stream** the response (`client.messages.stream(...)` → iterate tokens) — this is the single biggest perceived-latency win.
- Keep `max_tokens` modest for spoken answers (e.g. 512–1024).
- On Haiku 5.5, thinking defaults to adaptive at `medium` effort; for snappy factual lookups you can drop `output_config.effort` to `"low"`.
- Turn on **prompt caching** for the system prompt.
- Authenticate with `ant auth login` (browser sign-in, no key to manage) or `ANTHROPIC_API_KEY`.

> Note: model IDs are complete as-is — never append a date suffix.

---

## 6. Suggested repo layout

```
InterviewRAGEngine/
├── ARCHITECTURE_SPEC.md        # this file
├── app/
│   ├── main.py                 # FastAPI, WebSocket for mic + SSE for answer stream
│   ├── stt.py                  # streaming STT client
│   ├── rag.py                  # embed + retrieve
│   ├── llm.py                  # Claude streaming call
│   └── config.py
├── ingest/
│   ├── load.py                 # read docs/portfolio
│   ├── chunk.py
│   └── index.py                # embed + upsert
├── data/
│   ├── docs/                   # your documentation
│   └── portfolio/              # your portfolio content
├── docker-compose.yml          # Qdrant (if used)
└── requirements.txt
```

---

## 7. Build order (milestones)

1. **Ingest + retrieve, text only.** Put a few docs in `data/`, build the index, query by typing. Verify retrieval returns the right chunks.
2. **Add Claude, streaming.** Type a question → grounded streamed answer. Measure TTFT.
3. **Add streaming STT.** Replace typed input with the mic. Measure finalize latency.
4. **Measure the full loop** against the 5-second budget; trim `top_k` / context / `max_tokens` as needed.
5. **(Optional) TTS** for a spoken reply.
6. **(Optional) n8n** auto-reindex flow for when your docs/portfolio change.

---

## 8. Alternatives at a glance

- **Fully local / offline:** fastembed (local embeddings) + LanceDB + local STT (`whisper.cpp`) + Claude via API. Removes all network hops except the LLM.
- **Lowest-effort managed:** Pinecone/Weaviate Cloud + Deepgram + Claude. More SaaS, less to run.
- **Groq for STT:** `whisper-large-v3-turbo` on Groq is extremely fast if you prefer batch-per-utterance over true streaming.

---

## 9. Open questions to decide before building

1. **Spoken reply needed, or text on screen enough?** (Adds TTS + ~200–500ms if spoken.)
2. **Local vs. cloud for embeddings/vector store?** (Privacy of your portfolio vs. setup simplicity.)
3. **Corpus size?** If it's small (dozens of docs), an embedded store (LanceDB) is plenty and simplest.
4. **Language/runtime?** Spec assumes Python; a TypeScript/Node version is equally viable.

---

## 10. GitHub repo & project tooling

The repo hosts the real-time service (`app/`), the offline ingestion pipeline (`ingest/`), and the dev tooling. Keep the **generated artifacts** (vector index, `.env`, model caches) and optionally the **personal corpus** out of git.

> **Runtime:** this project is built in **Node.js 20+ / TypeScript (ESM)**. The §5/§6 sketches written in Python map 1:1 (FastAPI → Fastify, `anthropic` Python SDK → `@anthropic-ai/sdk`, `app/` → `src/`).

### 10.1 Tooling choices

| Concern | Choice | Why |
|---|---|---|
| Runtime | **Node.js 20+ / TypeScript** (ESM) | First-class SDKs for Claude, Deepgram, LanceDB; streaming is natural |
| Package mgmt | **npm** + `package-lock.json` | Default, reproducible; `tsx` runs TS directly in dev |
| Secrets | `.env` (gitignored) + committed `.env.example`; `dotenv` | Keys never touch git; `.env.example` documents what's required |
| Lint + format | **Biome** | One fast tool for lint + format (the Node analogue of `ruff`) |
| Tests | **Vitest** | Milestone 1–4 checks (chunking, retrieval returns right chunks) |
| CI | **GitHub Actions** | Lint + typecheck + test on push/PR |
| Secret scanning | `gitleaks` (CI step, optional) | Stops an accidental key commit |

### 10.2 What stays out of git (`.gitignore`)

```
node_modules/
dist/
.env  .env.*  (except .env.example)
data/*                 # personal corpus — everything under data/ ...
!data/sample/          # ... except the committed sample
**/*.lance  .lancedb/  # generated vector index
.cache/  models/       # downloaded embedding/STT models
```

> **Corpus decision (chosen): public repo.** Everything under `data/` is gitignored **except `data/sample/`**, which holds a few non-sensitive docs so the repo is runnable. The real `data/docs` / `data/portfolio` and the generated index never get committed.

### 10.3 Secrets

Required env vars (document in `.env.example`, never commit real values):

```
ANTHROPIC_API_KEY=        # or use `ant auth login`
DEEPGRAM_API_KEY=         # if using Deepgram STT
VOYAGE_API_KEY=           # if using Voyage embeddings (omit for a local model)
```

### 10.4 Bootstrap

```bash
git init -b main
npm install                          # install deps from package.json
git add -A && git commit -m "Initial scaffold: spec + project structure"

# authenticates over SSH as the GitHub user; public repo, named Fast-RAG-Engine
gh repo create <user>/Fast-RAG-Engine --public --source=. --remote=origin --push
```

### 10.5 CI (`.github/workflows/ci.yml`, sketch)

- Trigger on `push` + `pull_request`.
- Steps: checkout → `setup-node@v4` (node 20, npm cache) → `npm ci` → `npm run lint` (Biome) → `npx tsc --noEmit` → `npm test` (Vitest).
- Keep it fast; no live STT/LLM calls in CI (mock the clients, or gate integration tests in a separate secret-aware job).

### 10.6 Branch & review hygiene

- Default branch `main`; do real work on feature branches, merge via PR.
- Protect `main`: require the CI check to pass before merge.
- Conventional-ish commit messages so history reads as a build log that mirrors §7 milestones.
