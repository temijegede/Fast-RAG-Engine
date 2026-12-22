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

The full voice loop works end to end: hold-to-listen in Chrome → local Whisper → local retrieval → streamed Claude answer.

**Done**
- ✅ Public repo live at `github.com/temijegede/Fast-RAG-Engine` (SHA-1), CI workflow in place.
- ✅ Runtime: **Node.js 20 / TypeScript (ESM)**, installed via nvm.
- ✅ Dependencies installed and locked (`package-lock.json`); `npm audit` → **0 vulnerabilities**.
- ✅ Scaffold in place: Fastify server (`/ask` SSE + `/voice` WebSocket), config, ingestion (`load` + heading-aware `chunk`), Claude streaming call, Biome config, Vitest test (passing).

- ✅ Ingest + retrieve (§9 step 1): local `all-MiniLM-L6-v2` embeddings ([`src/embed.ts`](src/embed.ts)), LanceDB write in [`ingest/build.ts`](ingest/build.ts), cosine top-k search in [`src/rag.ts`](src/rag.ts), `npm run search` CLI.

- ✅ Claude streaming on the text path (§9 step 2): `/ask` streams sources → answer → timings over SSE ([`src/app.ts`](src/app.ts)), cancels Claude when the browser disconnects, and gives clear errors for a missing index or key. SDK upgraded to v1.
- ✅ Prep (§5.5): `npm run prep` drafts first-person notes for any brief with Claude + web search, for review before indexing; `--publish` swaps it in as the one live brief and rebuilds the index ([`ingest/prep.ts`](ingest/prep.ts)).
- ✅ Prep page (§5.6): job applications from `JOB_ARCHIVE_DIR` → draft, edit, publish and make live from `/prep.html`; recruiter roles with an unnamed employer never get one named in the notes.
- ✅ Session log: questions and answers stack in a scrolling log that survives a reload; every answered question is saved to `data/sessions/<id>.md`, and **Download** gives the same Markdown.
- ✅ Browser client + local STT (§9 step 3): single page in [`public/`](public/) with tab/mic capture and a hold-to-listen button (mouse, touch, or a rebindable key); `/voice` WebSocket; Whisper `base.en` via Transformers.js ([`src/stt.ts`](src/stt.ts)); `/ask` and `/voice` share one hot path ([`src/pipeline.ts`](src/pipeline.ts)).

**Measured** (11 s spoken question, server limited to 2 CPU cores, sample corpus):

| Stage | Time |
|---|---|
| Transcribe (Whisper `base.en`) | 1,301 ms |
| Embed + search | 74 ms |
| Claude time-to-first-token | 1,502 ms |
| **Button release → first answer word** | **2,877 ms** |
| **Button release → full answer** | **3,331 ms** |

**Still to verify by hand:** the page in Chrome (tab sharing, key binding), and `/voice` through `tailscale serve`.

Next: **§9 step 4**: Claude's time-to-first-token (1.5 s) is the largest stage and above the 300–700 ms estimate; try lower thinking effort or thinking off.

---

## 3. Recommended stack

| Layer | Choice | Why |
|---|---|---|
| Runtime / orchestration | **Node.js 20+ / TypeScript**, async, streaming | You own the loop; first-class SDKs; no workflow-engine overhead |
| HTTP + streaming | **Fastify** — SSE for the answer, WebSocket for audio; also serves the browser client | Fast, minimal, native streaming |
| Client | **Single HTML page** in `public/`, plain HTML + JS, served by the same server | One command, one address (`localhost:3000`); no separate frontend project or build step |
| Audio capture | **`getDisplayMedia`** (a Chrome tab's audio) or **`getUserMedia`** (mic), recorded by an AudioWorklet at 16 kHz | Captures a call running in a Chrome tab; no native dependencies |
| Speech-to-text | **Whisper `base.en`** via `@huggingface/transformers` (local, ONNX) | Free, no API key, nothing to compile; same library as embeddings; model stays loaded; ~1.3 s for an 11 s question on 2 cores |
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
| Transcribe after button release | 500–1500 ms | Local Whisper batch; measured 1.3 s for an 11 s question on 2 cores |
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
   audio streams to the server while held → [release] → Whisper batch transcription → transcript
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
| **Chrome tab** (default) | `getDisplayMedia` | Capture a call running in a Chrome tab; only the tab's audio, so your own mic is not mixed in |
| **Mic** (fallback) | `getUserMedia` | Speak your own question directly |

- **Calls run in a Chrome tab.** Tab audio capture works on every desktop OS; whole-system or desktop-app audio is out of scope.
- **Share once per session.** Chrome's share picker runs when you choose the source, not on every question; the button only controls recording. Tick "Also share tab audio" in the picker; the page warns if no audio was shared, and a level meter shows audio is arriving.
- **Chrome requires video with tab audio,** so video is requested and ignored.

A **hold-to-listen** control sets the utterance boundary: hold to record, release to submit, with no VAD or silence detection. While held, audio streams to the server in ~128 ms batches; on release the page keeps recording for 150 ms (so the last word isn't clipped), sends the final partial batch, then `stop`. The server transcribes the whole utterance in one batch. Holds under 0.3 s are treated as accidental taps; recording stops on its own after 60 s.

> **Browser requirement:** target desktop Chrome. Tab-audio capture in other browsers is limited or missing.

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
│ session log (stacks, scrolls)│◄─tokens────│ → data/sessions/<id>.md      │
└──────────────────────────────┘            └──────────────────────────────┘
```

- **One page, no framework:** plain HTML + JavaScript, no bundler or build step.
  - [`public/index.html`](public/index.html): layout and styles.
  - [`public/app.js`](public/app.js): capture, hold logic, server connection, rendering.
  - [`public/recorder-worklet.js`](public/recorder-worklet.js): collects 16 kHz mono samples on the audio thread.
- **Controls:**
  - Chrome tab / Mic choice, a "Choose tab…" button, and an input level meter (§5.2).
  - Hold-to-listen, by **mouse/touch** (hold the button) **or keyboard** (hold the listen key).
  - Text box for typed questions, which uses `/ask`.
- **Listen key:** default `Space`, rebindable with "Change key" (press any key; `Esc` cancels) and saved in the browser (`localStorage`). Ignored while typing in the text box.
- **Key needs focus:** a web page only receives keys while its tab is focused, so the key doesn't work while the call's tab is focused. Keep the app in its own window beside the call. A global shortcut would need a Chrome extension (possible later work).
- **Output: the session log.**
  - Each question and its answer stack in order, newest at the bottom. Each entry shows the transcript or typed question, the answer streaming in, and a line with how it was asked and its timings (transcription, first word, total). The sources it used fold out under that line.
  - The log follows new text while you're at the bottom; scroll up to read and it stays put. A question asked while an answer is streaming marks that answer "(interrupted)", as does closing or reloading the page mid-answer.
  - The session (ID, start time, turns) is kept in `localStorage`, so a reload brings it back. **Download** saves it as Markdown. **New session** starts a fresh log, and the old one stays saved on the server.
  - **Server copy** ([`src/sessions.ts`](src/sessions.ts)): the page sends its session ID (`/ask?session=`, or `session` in the `/voice` "stop" message). Each answered question, including the part of an interrupted one that was said, is appended to `data/sessions/<id>.md` (`SESSIONS_DIR`): a header with the date and the live notes, then a `## <question>` section with the answer and a meta line. IDs must match `YYYY-MM-DD-HHMMSS-xxxx`, so one can't become a path. `data/sessions/` isn't a corpus source, so a session never feeds back into answers. A write error is logged and never affects the answer.
- **New question cancels the old one:** pressing again, or asking by text, cancels an answer still streaming.
- **Reconnects** to the server automatically if the connection drops.

**`/voice` protocol** (one WebSocket per page):

| Direction | Message | Meaning |
|---|---|---|
| browser → server | `{ type: "start" }` | button pressed: new utterance; cancels any answer in progress |
| browser → server | binary | Float32 samples, 16 kHz mono, while held |
| browser → server | `{ type: "stop" }` / `{ type: "cancel" }` | released: answer it / discard it |
| server → browser | `transcript`, `sources`, `delta` (many), `done` | the answer, as for `/ask`; `done` adds `audioMs` and `transcribeMs` to the timings |
| server → browser | `error` | e.g. too short, no speech heard, missing index or key |

### 5.4 Prompt shape (grounding)

- **System:** Claude is the candidate in a live interview and answers the question aloud, in the first person. The retrieved chunks are "your own notes": it draws on them but never mentions notes, documents, a CV or "the context". The answer runs 30–60 seconds spoken, plain sentences with no formatting, and a "tell me about a time" question gets one concrete story. It states only facts that are in the notes. When the notes don't cover a question, it says plainly that it hasn't done that directly and bridges to the closest experience. It never says "that isn't mentioned". It never names an employer the notes call "the client". There's no opener, summary or offer of help. Obvious transcription errors are fixed silently.
- **User:** `<notes>` with the numbered chunks under their headings (no file names, so nothing invites "according to my CV"), then "The interviewer asks: …".
- If nothing is retrieved, the notes say "(nothing in your notes about this)", so the answer bridges honestly instead of inventing facts.
- The system prompt is marked for caching; it's near Haiku 5.5's 512-token minimum, and below it the marker is ignored. *(Implemented in [`src/llm.ts`](src/llm.ts).)*

### 5.5 Prep: briefs → notes (offline, one billed call per brief)

Answers that depend on a specific organisation (what it does, why it interests you, how your experience matches what it needs) can't come from the general corpus, and searching the web live would break the 5-second budget. So that research happens once, ahead of time:

```
npm run prep -- path/to/<name>.md                  (any file name)
   ├─ copy brief → data/drafts/<name>.md
   ├─ Claude (PREP_MODEL, default Opus 5.5) + web_search
   │     reads: brief + data/docs + data/portfolio
   └─ write  data/drafts/<name>.notes.md            ← you review and edit

npm run prep -- --publish <name>
   ├─ refuse while any "[to confirm: …]" marker remains
   ├─ data/briefs/*  → data/archive/<timestamp>/    (one live brief at a time)
   ├─ drafts pair    → data/briefs/
   └─ rebuild the index
```

- **Not indexed until reviewed:** `data/drafts/` and `data/archive/` aren't corpus sources; `data/briefs/` is.
- **Grounding:** claims about the author may only use facts from the corpus. Where a sentence needs something only the author knows (a motivation, a step they're taking), Claude writes `[to confirm: …]` instead of guessing, and publishing refuses until every marker is filled.
- **Output shape:** the notes follow the corpus writing rules (one `##` topic per section, organisation named in each heading and first sentence, plain first-person paragraphs), so they retrieve like hand-written files.
- **API details:** streamed (`messages.stream` + `finalMessage`), `pause_turn` re-sent up to 5 times, `max_uses` caps searches (`PREP_MAX_SEARCHES`, default 8), server-side refusal fallback (`fallbacks: "default"`), and refusal / `max_tokens` stops are reported, never saved as notes. Cited sources, token/search usage and an estimated cost are printed at the end and saved to `data/prep-runs/<name>.json`.
- **One implementation:** the steps live in [`ingest/prep-core.ts`](ingest/prep-core.ts); the CLI ([`ingest/prep.ts`](ingest/prep.ts)) and the Prep page (§5.6) both call it. `--activate <name>` swaps the newest archived copy of a brief back in, without a new draft.
- **Index freshness:** search opens LanceDB with `readConsistencyInterval: 5`, so a rebuild by another process (`npm run ingest`, a CLI publish) is picked up within 5 s; a publish from the Prep page also drops the cached table at once.

### 5.6 Prep for job applications: the Prep page

A job application pipeline that keeps one folder per approved application (`application.json`, `job-description.md`, `cv.md`) can feed prep directly. `JOB_ARCHIVE_DIR` points at its archive; this app only reads it.

```
Job Apply archive (read-only)          this app                                  data/
<year>/<folder>/application.json ──►  ingest/jobs.ts  buildJobBrief  ──►  prep-core draft ──► drafts/job-<key12>.notes.md
                job-description.md                     jobSystemAddendum                       prep-runs/job-<key12>.json
                cv.md                                                                          prep-runs/job-<key12>.candidates.md
                                       public/prep.html ⇄ /api/prep/* (src/prep-routes.ts) ──► publish / activate ──► briefs/
```

- **The brief** is built fresh from the folder for every draft: role facts, the scorer's fit notes, what a recruiter said, the advert, the CV as sent, and the tools that CV lists through related experience. Headings in the advert and CV are nested two levels down so the brief keeps one `##` per part.
- **Extra system rules for job briefs** (`JOB_SYSTEM_ADDENDUM`): lead the matching with the CV as sent, add "What I'd say about my CV for <Org>" with an honest basis and a `[to confirm: …]` for each related-experience tool, and treat the fit notes as an automated scorer's view.
- **Unnamed employer** (a recruiter role whose `recruiter.client_disclosed` is false): `undisclosedClientAddendum` replaces the headings with role-based ones and forbids naming, guessing or hinting at an employer inside `<notes>`, since the notes are answered aloud. Companies that fit the recruiter's clues go in a `<candidates>` block, saved to `prep-runs/<name>.candidates.md`, shown on the page and never indexed. When the archive later records a client (`client_named_at`), the brief says so above the older message, and the page shows "Client named: re-draft".
- **The page** (`/prep.html`, works on a phone through `tailscale serve`): list → one application → Draft notes (confirm; background job, polled every 3 s, each search shown) → edit in a textarea ("Next [to confirm]" jumps between markers) → Save → Publish (refused with markers left unless confirmed) → Make live again for earlier notes.
- **API:** `GET /api/prep`, `GET /api/prep/:key`, `POST /api/prep/:key/draft {force?}` (202), `PUT /api/prep/:key/notes {notes}`, `POST /api/prep/:key/publish {force?}`, `POST /api/prep/:key/activate`. One draft at a time; publish and activate one at a time.
- **Guards:** `PREP_ALLOWED_LOGINS` (when set) checks `tailscale serve`'s `Tailscale-User-Login` header on `/api/prep/*`; every change must be `application/json`, so another site's link or form can't start a billed draft; keys are 40 hex characters and folders come from the archive listing, never from the request.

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
├── public/                      # browser client, served at /
│   ├── index.html               # layout + styles
│   ├── app.js                   # capture, hold-to-listen, key binding, rendering
│   └── recorder-worklet.js      # 16 kHz sample capture on the audio thread
├── src/                         # hot path
│   ├── server.ts                # entry point: starts the app on 127.0.0.1
│   ├── app.ts                   # Fastify routes: client page + SSE /ask + WebSocket /voice
│   ├── stt.ts                   # local Whisper transcription
│   ├── pipeline.ts              # shared hot path: search -> Claude, timings, errors
│   ├── embed.ts                 # local embedding model (shared with ingest)
│   ├── rag.ts                   # embed query + retrieve
│   ├── llm.ts                   # Claude streaming call
│   ├── search-cli.ts            # `npm run search -- "question"`
│   └── config.ts                # env-driven config
├── ingest/                      # offline pipeline
│   ├── load.ts                  # read docs/portfolio
│   ├── chunk.ts                 # heading-aware chunking
│   ├── build.ts                 # embed + write LanceDB table (buildIndex)
│   ├── index.ts                 # `npm run ingest`
│   ├── notes.ts                 # prep prompt + response parsing (pure)
│   └── prep.ts                  # `npm run prep`: draft notes / publish a brief
├── data/
│   ├── sample/                  # committed sample corpus
│   ├── docs/                    # your documentation   (gitignored)
│   ├── portfolio/               # your portfolio       (gitignored)
│   ├── briefs/                  # the live brief + notes (gitignored, indexed)
│   ├── drafts/                  # prep output awaiting review (gitignored, not indexed)
│   └── archive/                 # earlier briefs       (gitignored, not indexed)
└── tests/
    ├── chunk.test.ts            # Vitest
    ├── rag.test.ts              # embed + retrieve ranking
    ├── llm.test.ts              # prompt building
    ├── notes.test.ts            # prep prompt + response parsing
    ├── stt.test.ts              # audio reassembly + transcript cleanup
    └── app.test.ts              # /, /ask and /voice with faked Whisper, search + Claude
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
- **Still to confirm by hand:** the `/voice` WebSocket passes through `tailscale serve`. The page connects with `wss://` automatically when opened over HTTPS.

**Sizing:** a 2-core / 8 GB server is enough. With the process limited to 2 cores, Whisper `base.en` transcribed an 11 s question in 1.3 s, and the whole loop (release → full answer) took 3.3 s. Models on disk: Whisper `base.en` 280 MB, MiniLM 87 MB. Both are cached inside `node_modules/`, so a fresh `npm ci` downloads them again on the next start.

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
| 3 | **Add the browser client + local STT** — single page in `public/` served at `/`; Whisper via Transformers.js; hold-to-listen by button or rebindable key; tab / mic capture; measure transcription latency | ✅ done (manual Chrome + Tailscale check pending) |
| 4 | **Measure the full loop** against the 5-second budget; trim `topK` / context / `max_tokens` | ◻ |
| 5 | *(Optional)* **TTS** for a spoken reply | ◻ |
| 6 | *(Optional)* **n8n** auto-reindex flow when docs/portfolio change | ◻ |
| 7 | **Prep** — `npm run prep` drafts notes for a brief (Claude + web search), reviewed, then published into the index (§5.5) | ✅ done |
| 8 | **Prep page for job applications** — `/prep.html` and `--job`: briefs built from a job application archive, unnamed-employer rules, draft / edit / publish / make live from a phone (§5.6) | ✅ done (first real draft pending) |
| 9 | **Session log** — questions and answers stack and scroll; kept across reloads; saved to `data/sessions/` and downloadable as Markdown (§3) | ✅ done |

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

- **Fully local / offline:** local embeddings + LanceDB + local Whisper + Claude via API. This is already the default: only the LLM requires network.
- **whisper.cpp:** the C++ Whisper port is an option if Transformers.js transcription proves too slow. It needs compiling (`cmake`) and is best run as its own server so the model stays loaded. The `whisper-node` wrapper was not used: unmaintained since 2023.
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
- **Audio capture:** browser-based via `getDisplayMedia` (a Chrome tab's audio) / `getUserMedia` (mic) with hold-to-listen. Calls are assumed to run in a Chrome tab, so desktop/system audio capture is out of scope.
- **Client:** a single HTML page served by the same Fastify server; no separate frontend project. Hold-to-listen by button or a rebindable key (default `Space`).
- **Embeddings:** local `all-MiniLM-L6-v2` via `@huggingface/transformers` (ONNX). Free, no API key, ~80 MB model cached on first run. Voyage API available as a quality upgrade path.
- **STT:** local Whisper `base.en` via Transformers.js (chosen over whisper.cpp at step 3: same library as embeddings, no compiling, measured fast enough). Batch transcription on button release; no VAD, no streaming, no API key. Deepgram streaming available as a latency upgrade path.

- **Organisation-specific answers:** researched once per brief by `npm run prep` (Opus 5.5 + web search, reviewed before indexing), never searched live during a question.

**Still open**
1. **Spoken reply, or text on screen enough?** (TTS adds ~200–500 ms if spoken.)
2. **Corpus size?** If small (dozens of docs), the embedded LanceDB store is plenty and simplest.
