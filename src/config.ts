/**
 * Centralized config, read once from the environment (.env via dotenv).
 * Every value has a working default, so only ANTHROPIC_API_KEY is needed.
 */
import "dotenv/config";

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

// .env ships with an empty `ANTHROPIC_API_KEY=` line as a placeholder. An empty
// value would be treated as a (broken) key and would hide an `ant auth login`
// sign-in, so drop it and let the SDK find credentials on its own.
// biome-ignore lint/performance/noDelete: assigning undefined to process.env stores the string "undefined".
if (!process.env.ANTHROPIC_API_KEY) delete process.env.ANTHROPIC_API_KEY;

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

export const config = {
  // 127.0.0.1 = reachable only from this machine. Remote access goes through
  // `tailscale serve`, which adds HTTPS (see ARCHITECTURE_SPEC.md §8.5).
  host: process.env.HOST ?? "127.0.0.1",
  port: Number(process.env.PORT ?? 3000),

  llm: {
    model: process.env.LLM_MODEL ?? "claude-haiku-5-5",
    // Includes Claude's thinking tokens as well as the answer, so keep headroom;
    // answer length is steered by the system prompt, not by this cap.
    maxTokens: Number(process.env.MAX_TOKENS ?? 4096),
    // How much Claude thinks before answering. "low" keeps time-to-first-word
    // short for grounded Q&A; raise it if answers need more reasoning.
    effort: (process.env.LLM_EFFORT ?? "low") as "low" | "medium" | "high" | "xhigh" | "max",
  },

  embeddings: {
    // Local ONNX model run in-process by Transformers.js; changing it requires re-running ingest.
    model: process.env.EMBED_MODEL ?? "Xenova/all-MiniLM-L6-v2",
  },

  stt: {
    // Local Whisper via Transformers.js. base.en balances speed and accuracy on
    // a 2-core server; whisper-tiny.en is faster, whisper-small.en more accurate.
    model: process.env.STT_MODEL ?? "Xenova/whisper-base.en",
    // Longest utterance accepted, so one stuck button can't fill memory.
    maxSeconds: Number(process.env.STT_MAX_SECONDS ?? 60),
    // Shorter holds are treated as accidental taps.
    minSeconds: 0.3,
  },

  retrieval: {
    topK: Number(process.env.TOP_K ?? 5),
    lancedbPath: process.env.LANCEDB_PATH ?? "data/index",
    tableName: "chunks",
  },

  corpus: {
    // Directories the ingestion pipeline reads. data/briefs holds the brief
    // currently in use and its notes, put there by `npm run prep -- --publish`.
    sources: ["data/docs", "data/portfolio", "data/briefs", "data/sample"],
  },

  prep: {
    // Offline, one call per brief, so latency doesn't matter: use a stronger
    // model than the live answer path for better research and evidence matching.
    model: process.env.PREP_MODEL ?? "claude-opus-5-5",
    effort: (process.env.PREP_EFFORT ?? "medium") as "low" | "medium" | "high" | "xhigh" | "max",
    // Covers thinking plus roughly 2,000 words of notes.
    maxTokens: Number(process.env.PREP_MAX_TOKENS ?? 16000),
    // Caps web searches per run (billed per search on top of tokens).
    maxSearches: Number(process.env.PREP_MAX_SEARCHES ?? 8),
    // What Claude reads as "who the author is": the general corpus only,
    // never older briefs or the sample files.
    contextSources: ["data/docs", "data/portfolio"],
    // Not indexed: drafts wait here for review; old briefs move to archive.
    draftsDir: "data/drafts",
    briefsDir: "data/briefs",
    archiveDir: "data/archive",
    // One JSON record per draft (tokens, searches, cost, sources), plus a
    // possible-clients list for an unnamed recruiter client. Never indexed.
    runsDir: "data/prep-runs",
  },

  sessions: {
    // Every answered question, one Markdown file per session (src/sessions.ts).
    // Not a corpus source, so sessions never feed back into answers.
    dir: process.env.SESSIONS_DIR ?? "data/sessions",
  },

  jobs: {
    // The Job Apply Workflow's archive on this machine, read-only. Unset, the
    // Prep page has no applications to list and `--job` is off.
    archiveDir: process.env.JOB_ARCHIVE_DIR ?? "",
    // Tailscale logins allowed to use the Prep page's API (comma-separated).
    // `tailscale serve` adds the Tailscale-User-Login header; unset, any
    // device on the tailnet may use it, like the rest of the app.
    allowedLogins: (process.env.PREP_ALLOWED_LOGINS ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  },
} as const;

export type Config = typeof config;
