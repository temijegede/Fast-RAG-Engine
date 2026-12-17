# Fast-RAG-Engine — Architecture Spec

**Goal:** Capture audio from speakers or mic → speech is transcribed → the query runs against a RAG index built from your documentation + portfolio → Claude answers from the retrieved context → **end-to-end answer in under 5 seconds.**

**Author:** temijeargz@gmail.com
**Created:** 2026-12-06 · **Updated:** 2026-12-17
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
- ✅ Scaffold in place: Fastify server (`/ask` SSE + `/voice` WebSocket), config, ingestion (`load` + heading-aware `chunk`), Claude streaming call, Biome config, Vitest test (passing).

- ✅ Ingest + retrieve (§9 step 1): local `all-MiniLM-L6-v2` embeddings ([`src/embed.ts`](src/embed.ts)), LanceDB write in [`ingest/index.ts`](ingest/index.ts), cosine top-k search in [`src/rag.ts`](src/rag.ts), `npm run search` CLI.

**Not yet implemented (`TODO` in code)**
- ⏳ Local whisper STT — [`src/stt.ts`](src/stt.ts)

- ✅ Claude streaming on the text path (§9 step 2, code): `/ask` streams sources → answer → timings over SSE ([`src/app.ts`](src/app.ts)), cancels Claude when the browser disconnects, and gives clear errors for a missing index or key. SDK upgraded to v1.

Next: **add `ANTHROPIC_API_KEY` and measure real time-to-first-token** to close step 2, then step 3.

---

## 3. Recommended stack

| Layer | Choice | Why |
|---|---|---|
| Runtime / orchestration | **Node.js 20+ / TypeScript**, async, streaming | You own the loop; first-class SDKs; no workflow-engine overhead |
| HTTP + streaming | **Fastify** — SSE for the answer, WebSocket for audio; also serves the browser client | Fast, minimal, native streaming |
| Client | **Single HTML page** in `public/`, plain HTML + JS, served by the same server | One command, one address (`localhost:3000`); no separate frontend project or build step |
| Audio capture | **`getDisplayMedia({ audio: true })`** in Chrome; mic fallback via `getUserMedia` | Cross-platform speaker capture with a push-to-listen button; no native dependencies |
| Speech-to-text | **whisper.cpp** via `whisper-node` (local) | Free, no API key; batch transcription triggered on button release; ~0.5–1.5 s per utterance |
| Embeddings | **`all-MiniLM-L6-v2`** via `@huggingface/transformers` (local, ONNX) | Free, no API key, ~10–30 ms per query, 384-dim vectors; runs in-process in Node |
| Vector store | **LanceDB** (embedded) or Qdrant (local Docker) | For a personal corpus, an embedded store retrieves in 10–50 ms |
| LLM | **Claude Haiku 5.5** (`claude-haiku-5-5`) | Lowest latency + cheapest Claude; plenty capable for grounded Q&A over your own docs |
| Optional TTS | Deepgram Aura / ElevenLabs Flash | Only if you want a spoken reply too |

**Quality upgrade path:** swap the LLM to `claude-sonnet-5-5`, or `claude-opus-5-5` (optionally with `speed: "fast"`), when answer quality matters more than the last second of latency. For embeddings, upgrade to Voyage AI `voyage-3.5` if retrieval quality needs a boost on a larger or more nuanced corpus. For STT, upgrade to Deepgram streaming for lower latency and real-time partial transcripts.

---

## 4. Latency budget (the 5-second contract)

The clock the user *feels* is **time-to-first-word of the answer**, not time-to-full-answer. Stream, and you win.

| Stage | Target | Notes |
|---|---|---|
| Transcribe after button release | 500–1500 ms | Local whisper.cpp batch; duration depends on utterance length |
| Embed the query | 10–30 ms | Local `all-MiniLM-L6-v2` via ONNX; no network hop |
| Vector retrieval (top-k) | 10–50 ms | Small corpus in a local store |
| LLM time-to-first-token | 300–700 ms | Haiku 5.5, streaming, short grounded prompt |
| LLM stream to a complete short answer | 1–2.5 s | Depends on answer length |
| **Total to first printed/spoken word** | **~1.2–2.5 s** | Inside 5 s |
| **Total to full answer** | **~3–5 s** | Tight but within budget for normal-length answers |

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
   embed each chunk (all-MiniLM-L6-v2, local ONNX)
        │
   upsert into vector store with metadata
        (source, title, section, type)
```

- **Chunking:** structural where possible (split on headings), falling back to fixed-size windows with overlap. Keep each chunk self-contained. *(Implemented in [`ingest/chunk.ts`](ingest/chunk.ts).)*
- **Metadata:** store `source` + `section` so answers can cite "from your resume / from project X".
- **Reindex trigger:** run `npm run ingest` manually, or wire a file watcher / git hook / n8n flow later.

### 5.2 Query pipeline (online, the hot path)

```
[hold-to-listen] → capture audio (speaker via getDisplayMedia / mic via getUserMedia)
        │
   [release] → send complete audio → whisper.cpp batch transcription → transcript
        │
   embed query
        │
   vector search  (topK = 4–6)
        │
   build grounded prompt (system + retrieved chunks + question)
        │
   Claude (streaming) → tokens → screen (and optional TTS)
```

#### Audio capture modes

The browser client supports two capture sources, toggled in the UI:

| Mode | API | Use case |
|---|---|---|
| **Speaker** (default) | `getDisplayMedia({ audio: true })` | Capture audio from a browser tab (e.g. a video call); isolates remote speaker — your own mic is not mixed in |
| **Mic** (fallback) | `getUserMedia({ audio: true })` | Speak your own question directly |

A **hold-to-listen** button controls capture: hold to record, release to submit. On release the complete audio is sent to the server, which runs it through whisper.cpp as a single batch. The button is the utterance boundary — no VAD or silence detection needed. The toggle and button live in the browser client; the server and STT pipeline are source-agnostic — they receive audio over the same WebSocket regardless of capture mode.

> **Browser requirement:** `getDisplayMedia` with audio is supported in Chrome/Chromium (desktop). Firefox and Safari have limited or no support for system audio capture. Target Chrome as the primary client.

Exposed by the service ([`src/server.ts`](src/server.ts)):
- `GET /` → the browser client page (see §5.3).
- `GET /ask?q=...` → Server-Sent Events stream of answer tokens (the testable text path).
- `GET /voice` (WebSocket) → audio in, answer tokens out (the full voice loop).

### 5.3 Browser client

The app runs locally: `npm run dev` starts the server, and you open `http://localhost:3000` in Chrome. The same Fastify server that runs the hot path also serves the client page, so there's one process and one address.

```
Chrome (localhost:3000)                     Node server (Fastify)
┌──────────────────────────────┐            ┌──────────────────────────────┐
│ [Speaker | Mic] toggle       │            │ GET /       → public/        │
│ [ Hold to listen ] button    │──audio────►│ WS  /voice  → whisper → RAG  │
│ text box (typed question)    │──query────►│ GET /ask    → RAG → Claude   │
│ answer area (streams in)     │◄─tokens────│                              │
└──────────────────────────────┘            └──────────────────────────────┘
```

- **One page, no framework:** plain HTML + JavaScript in `public/index.html`, no bundler or build step.
- **Controls:**
  - Speaker/Mic toggle (§5.2).
  - Hold-to-listen button (§5.2).
  - Text box for typed questions, which uses `/ask` and doubles as a fallback when audio isn't needed.
- **Output:** the transcript of what was heard, then the answer streaming in word by word.
- **Built in roadmap step 3.** Steps 1–2 are tested from the command line (`npm run search`, `curl -N localhost:3000/ask?q=...`).

### 5.4 Prompt shape (grounding)

- **System:** "You answer only from the provided context. The user is speaking, so expect transcription noise and fix obvious errors. If the context doesn't contain the answer, say so briefly. Be concise and conversational."
- **Context:** the retrieved chunks, each tagged with its source.
- **User:** the transcribed question.
- If nothing is retrieved, the context says "(no matching documents)" so Claude says it doesn't know instead of guessing. *(Implemented in [`src/llm.ts`](src/llm.ts).)*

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
- **Effort `low`** (`output_config.effort`, `LLM_EFFORT` in `.env`). Haiku 5.5 thinks before answering by default; low effort keeps that short so the first word arrives sooner. Raise it if answers need more reasoning.
- **`max_tokens` 4096.** Thinking tokens count toward this cap, so a tight cap (the old 768) risks cutting answers off. Answer length is steered by the system prompt instead.
- Reuse one `Anthropic` client instance (keeps connections warm; avoids cold starts).
- **No prompt caching for now.** Haiku 5.5 only caches prompts of 512+ tokens and the system prompt is ~60, so a cache marker would do nothing. Revisit if the system prompt grows.
- Authenticate with `ANTHROPIC_API_KEY` in `.env`, or `ant auth login` (browser sign-in) with the key left blank. SDK: `@anthropic-ai/sdk` v1 (API version `2026-10-21`).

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
├── public/
│   └── index.html               # browser client (step 3)
├── src/                         # hot path
│   ├── server.ts                # entry point: starts the app on 127.0.0.1
│   ├── app.ts                   # Fastify routes: client page + SSE /ask + WebSocket /voice
│   ├── stt.ts                   # local whisper STT               (TODO)
│   ├── embed.ts                 # local embedding model (shared with ingest)
│   ├── rag.ts                   # embed query + retrieve
│   ├── llm.ts                   # Claude streaming call
│   ├── search-cli.ts            # `npm run search -- "question"`
│   └── config.ts                # env-driven config
├── ingest/                      # offline pipeline
│   ├── load.ts                  # read docs/portfolio
│   ├── chunk.ts                 # heading-aware chunking
│   └── index.ts                 # embed + write LanceDB table
├── data/
│   ├── sample/                  # committed sample corpus
│   ├── docs/                    # your documentation   (gitignored)
│   └── portfolio/               # your portfolio       (gitignored)
└── tests/
    ├── chunk.test.ts            # Vitest
    ├── rag.test.ts              # embed + retrieve ranking
    ├── llm.test.ts              # prompt building
    └── app.test.ts              # /ask SSE stream with faked search + Claude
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
DEEPGRAM_API_KEY=         # only if upgrading to Deepgram streaming STT (not needed for default local whisper)
VOYAGE_API_KEY=           # only if upgrading to Voyage embeddings (not needed for default local model)
```

### 8.4 Local setup

```bash
nvm install 20 && nvm use 20     # Node via nvm (no sudo)
npm install                      # install + lock dependencies
cp .env.example .env             # then fill in keys

npm run ingest                   # build the index from data/ (first run downloads the ~90 MB embedding model)
npm run search -- "question"     # check which chunks a query retrieves
npm run dev                      # start the service (tsx watch)
curl -N "localhost:3000/ask?q=..." # stream an answer in the terminal
npm test                         # run Vitest
```

### 8.5 Running on the server (Tailscale HTTPS)

The app runs on a separate Ubuntu server on a Tailscale network and is opened from Chrome on another device. Chrome only allows speaker/mic capture on HTTPS pages or `localhost`, so plain `http://<server-ip>:3000` would break the hold-to-listen button. `tailscale serve` provides HTTPS with a real certificate, reachable only from devices on the tailnet.

```
Chrome (any tailnet device)                  Ubuntu server
https://<machine>.<tailnet>.ts.net  ──HTTPS──►  tailscale serve ──http──►  app on 127.0.0.1:3000
```

**One-time setup**
1. In the Tailscale admin console, enable **MagicDNS** and **HTTPS certificates**.
2. On the server: `tailscale serve --bg 3000`. Tailscale terminates HTTPS and forwards to the app.
3. Open `https://<machine>.<tailnet>.ts.net` in Chrome.

**Rules**
- **The app listens on `127.0.0.1` only** (`HOST` in `.env`, default `127.0.0.1`), so `tailscale serve` is the only way in from other devices.
- **Use `serve`, never `funnel`.** `tailscale funnel` would publish the app to the public internet.
- **Machine and tailnet names become public.** Certificates are recorded in public Certificate Transparency logs, so the `.ts.net` name can be looked up even though the app stays private. Rename the machine first if its name reveals anything sensitive.
- **To confirm in step 3:** the `/voice` WebSocket passes through `tailscale serve`.

**Sizing:** a 2-core / 8 GB server is enough. RAM use is well under 2 GB; the constraint is Whisper speed on 2 cores, so default to the `base.en` model and measure in step 3 before moving to a bigger server.

### 8.6 CI (`.github/workflows/ci.yml`)

- Triggers on `push` to `main` + any `pull_request`.
- Steps: checkout → `setup-node@v4` (node 20, npm cache) → `npm ci` → `npm run lint` (Biome) → `npx tsc --noEmit` → `npm test` (Vitest).
- Keep it fast; no live STT/LLM calls in CI (mock the clients, or gate integration tests in a separate secret-aware job).

### 8.7 Branch & review hygiene

- Default branch `main`; do real work on feature branches, merge via PR.
- Protect `main`: require the CI check to pass before merge.
- Conventional-ish commit messages so history reads as a build log that mirrors §9.

---

## 9. Build order (roadmap)

| # | Milestone | Status |
|---|---|---|
| 0 | Repo scaffold, toolchain, CI, passing test | ✅ done |
| 1 | **Ingest + retrieve, text only** — index `data/`, query by typing, verify retrieval returns the right chunks | ✅ done |
| 2 | **Add Claude, streaming** — type a question → grounded streamed answer; measure TTFT | ⏳ code done; TTFT measurement needs the API key |
| 3 | **Add the browser client + local STT** — single page in `public/` served at `localhost:3000`; whisper.cpp via `whisper-node`, hold-to-listen button, `getDisplayMedia` / `getUserMedia`; measure transcription latency | ◻ |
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

- **Fully local / offline:** local embeddings (default) + LanceDB + local whisper.cpp (default) + Claude via API. Already local for embeddings, vector store, and STT; only the LLM requires network.
- **Lowest-effort managed:** Pinecone / Weaviate Cloud + Deepgram + Claude. More SaaS, less to run.
- **Deepgram streaming STT:** upgrade path for lower latency (~300–800 ms) and real-time partial transcripts; requires API key.
- **Groq for STT:** `whisper-large-v3-turbo` on Groq is extremely fast if you prefer a cloud batch alternative to local whisper.

---

## 12. Decisions & open questions

**Decided**
- **Runtime:** Node.js / TypeScript (not Python).
- **Repo:** public; personal corpus kept out of git, `data/sample/` committed.
- **Default LLM:** Claude Haiku 5.5, streaming, effort `low`. No prompt caching while the system prompt is under Haiku's 512-token minimum.
- **Hosting:** separate Ubuntu server (2 cores / 8 GB) on Tailscale; HTTPS via `tailscale serve`; app bound to `127.0.0.1`.
- **Audio capture:** browser-based via `getDisplayMedia` (speaker) / `getUserMedia` (mic) with push-to-listen. Chrome is the primary client. No native/desktop audio loopback dependencies.
- **Client:** a single HTML page served by the same Fastify server at `localhost:3000`; no separate frontend project. Built in step 3.
- **Embeddings:** local `all-MiniLM-L6-v2` via `@huggingface/transformers` (ONNX). Free, no API key, ~80 MB model cached on first run. Voyage API available as a quality upgrade path.
- **STT:** local whisper.cpp via `whisper-node`. Batch transcription triggered on hold-to-listen button release — no VAD, no streaming, no API key. Deepgram streaming available as a latency upgrade path.

**Still open**
1. **Spoken reply, or text on screen enough?** (TTS adds ~200–500 ms if spoken.)
2. **Corpus size?** If small (dozens of docs), the embedded LanceDB store is plenty and simplest.
