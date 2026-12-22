# Fast-RAG-Engine

Hold a key, ask a question out loud, and get an answer grounded in your own documents,
**with the first words on screen in under 5 seconds.**

Speech is transcribed locally with Whisper, the question is matched against a local
vector index of your documents, and Claude streams an answer that uses only what was
retrieved. Only the final answer step calls an API; transcription, embeddings and search
all run on your machine.

See [`ARCHITECTURE_SPEC.md`](./ARCHITECTURE_SPEC.md) for the full design, the latency
budget and the decisions behind it.

## How it works

```
Chrome tab or mic ──hold to listen──► /voice (WebSocket, 16 kHz audio)
                                        │
                        Whisper base.en (local) ──► transcript
                                        │
                all-MiniLM-L6-v2 (local) + LanceDB ──► top 5 chunks
                                        │
                     Claude Haiku 5.5 (streamed) ──► answer + sources
```

Typed questions take the same path without the transcription step (`/ask`, over SSE).

**Measured** on a 2-core server with an 11-second spoken question:

| Stage | Time |
|---|---|
| Transcribe (Whisper `base.en`) | 1.3 s |
| Embed + search | 0.07 s |
| Claude time to first token | 1.5 s |
| **Release the key → first answer word** | **2.9 s** |
| **Release the key → full answer** | **3.3 s** |

## Stack

| Concern | Choice |
|---|---|
| Runtime | Node.js 20+ / TypeScript (ESM) |
| Server | Fastify: static page, SSE `/ask`, WebSocket `/voice` |
| Speech-to-text | Whisper `base.en`, local, via Transformers.js (ONNX) |
| Embeddings | `all-MiniLM-L6-v2`, local, via Transformers.js |
| Vector store | LanceDB (embedded, on disk) |
| LLM | Claude Haiku 5.5 via `@anthropic-ai/sdk`, streamed, effort `low` |
| Client | One plain HTML/JS page in `public/`, served by the same server |
| Tooling | Biome (lint/format) · Vitest · GitHub Actions CI |

## Quickstart

```bash
npm install
cp .env.example .env        # add ANTHROPIC_API_KEY, or run `ant auth login` instead

# 1. Add your documents (Markdown, text or HTML) to data/docs/ and data/portfolio/
#    (both gitignored), or try it with the committed data/sample/. Then index them:
npm run ingest

# 2. Check retrieval before involving Claude:
npm run search -- "what does this project do?"

# 3. Start the server and open http://localhost:3000 in Chrome:
npm run dev
```

The first run downloads the Whisper and embedding models (about 370 MB in total).
After that, everything except the Claude call works offline.

## Using the page

- **Choose a source:** *Chrome tab* shares a tab's sound (click *Choose tab…*, pick the
  tab and tick "Share tab audio"); *Microphone* uses your mic.
- **Hold to listen:** hold the *Hold to listen* button, or the listen key (default `Space`),
  while the question is spoken, then release. Holds under 0.3 s are ignored as taps, and the limit is 60 s.
- **Rebind the key:** click *Change key* and press a new key. It's saved in the browser.
  The key only works while the page's tab has focus.
- **Type instead:** the text box sends the question over `/ask` with no transcription.

- **The session log:** questions and answers stack, newest at the bottom, and the log
  scrolls with each new answer unless you've scrolled up to read. Each entry folds out its
  sources and timings. A reload keeps the session.
- **Saved sessions:** every answered question is also saved on the server to
  `data/sessions/<session>.md`, which is never indexed. Use it afterwards to see what you were
  asked and to write better notes. **Download** gives the same Markdown, and
  **New session** starts a fresh log.

## Writing documents that retrieve well

Each `##` section is retrieved on its own, so:

- Use one `##` heading per topic, keep each section under about 400 words, and say each thing once.
- Name the subject in the first sentence of every section, not "this project".
- Write it the way you'd say it: first person, full sentences, real numbers.

Re-run `npm run ingest` after every change.

## Prep: researching a brief

To answer questions about a specific organisation, give `prep` a brief (any file,
any name). Claude uses web search to research what the brief mentions, then drafts
first-person notes that link it to your documents. Nothing is indexed until you've
reviewed the notes.

```bash
npm run prep -- path/to/acme.md         # one billed call: drafts data/drafts/acme.notes.md
# read the notes, correct anything wrong, fill every [to confirm: …] marker
npm run prep -- --publish acme          # archives the previous brief, indexes this one
```

- Claims about you may only use facts from your own documents. Anything only you can
  supply becomes a `[to confirm: …]` marker, and `--publish` refuses until they're filled.
- Only one brief is live at a time; earlier ones move to `data/archive/`.
- `prep` uses Opus 5.5 by default (`PREP_MODEL`). It's an offline step, so latency
  doesn't matter there. Each draft prints its tokens, searches and estimated cost.
- `npm run prep -- --activate <name>` makes an earlier, already-reviewed brief live
  again, without a new draft.

### Job applications and the Prep page

If you also run a job application pipeline that keeps one folder per application
(`application.json`, `job-description.md`, `cv.md`), point `JOB_ARCHIVE_DIR` at its
archive. Then:

- **`/prep.html`** lists the applications. Pick one and tap **Draft notes**, read and
  edit the notes (the **Next [to confirm]** button jumps between markers), then
  **Publish**. **Make live again** brings back notes you published earlier. It works
  from a phone through `tailscale serve`.
- `npm run prep -- --job <job key>` does the same draft from the command line.
- The brief is built from the folder each time: the role, the fit notes, the advert,
  and **the CV as sent**, so the notes lead with what that CV claimed.
- **Recruiter roles with an unnamed employer:** the notes never name or guess the
  employer. They're built around the role, the sector and the recruiter's clues.
  Companies that might fit go in a separate list (`data/prep-runs/<name>.candidates.md`)
  that's shown on the page and never indexed. Once the employer is named in the
  archive, the page says so and you can re-draft.
- The archive is only read, never written. Set `PREP_ALLOWED_LOGINS` to limit the
  page's API to your Tailscale login(s).

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | Start the server with auto-reload |
| `npm run build` / `npm start` | Compile to `dist/` and run the compiled server |
| `npm run ingest` | Rebuild the vector index from `data/` |
| `npm run search -- "…"` | Show the top chunks for a question (no Claude call) |
| `npm run prep -- <file>` | Draft notes for a brief; add `--publish <name>` to index them |
| `npm run prep -- --job <key>` | Draft notes for a job application (`JOB_ARCHIVE_DIR`) |
| `npm run prep -- --activate <name>` | Make an earlier brief live again |
| `npm run lint` / `npm run format` | Biome check / format |
| `npm test` | Unit tests (no API key or network needed) |

## Configuration

Every setting has a default in [`src/config.ts`](src/config.ts), so only Claude
credentials are required. [`.env.example`](.env.example) lists them all; the common ones are:

| Variable | Default | Notes |
|---|---|---|
| `ANTHROPIC_API_KEY` | – | Or sign in with `ant auth login` and leave it empty |
| `HOST` / `PORT` | `127.0.0.1` / `3000` | Keep it on localhost; see Deployment |
| `LLM_MODEL` / `LLM_EFFORT` | `claude-haiku-5-5` / `low` | The live answer model |
| `STT_MODEL` | `Xenova/whisper-base.en` | `whisper-tiny.en` is faster, `whisper-small.en` more accurate |
| `TOP_K` | `5` | Chunks sent to Claude per question |
| `PREP_MODEL` | `claude-opus-5-5` | Model for `npm run prep` and the Prep page |
| `JOB_ARCHIVE_DIR` | – | A job application archive to prep from (read-only); unset turns the Prep page's list off |
| `PREP_ALLOWED_LOGINS` | – | Comma-separated Tailscale logins allowed to use the Prep page's API |
| `SESSIONS_DIR` | `data/sessions` | Where each session's questions and answers are saved (never indexed) |

## Deployment

The server binds to `127.0.0.1` only. To use it from other devices, run it on a
machine in your Tailscale network and publish it with HTTPS:

```bash
npm ci && npm run build && npm run ingest
npm start                       # or as a systemd service
tailscale serve --bg 3000       # https://<machine>.<tailnet>.ts.net
```

HTTPS is required because browsers only allow tab and microphone capture on secure
origins. Use `tailscale serve` (private to your tailnet), not `funnel`. A 2-core / 8 GB
server is enough. Details are in `ARCHITECTURE_SPEC.md` §8.5.

## Project layout

```
public/     browser pages: capture, hold-to-listen, key binding, rendering; prep.html
src/        hot path: server, routes, stt, embed, rag, llm, pipeline, config
ingest/     offline: load -> chunk -> embed -> LanceDB; prep (brief -> reviewed notes)
data/       sample/ (committed) · docs/ portfolio/ briefs/ drafts/ archive/ prep-runs/ sessions/ (gitignored)
tests/      unit tests (models and Claude faked where needed)
```

## Status and roadmap

Working end to end: voice and text questions, local transcription and retrieval,
streamed grounded answers, brief prep, and the Prep page for job applications. Next on the roadmap is cutting Claude's
time to first token (the largest stage). Optional spoken replies (TTS) come after that.
The full roadmap is in `ARCHITECTURE_SPEC.md` §9.
