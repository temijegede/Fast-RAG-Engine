/**
 * The shared hot path: question text -> retrieved chunks -> streamed answer.
 *
 * Used by both /ask (typed questions, SSE) and /voice (spoken questions,
 * WebSocket). Each route only decides how to deliver the events.
 */
import { performance } from "node:perf_hooks";
import Anthropic from "@anthropic-ai/sdk";
import { answer } from "./llm.js";
import { IndexNotBuiltError, type RetrievedChunk, search } from "./rag.js";

/** Milliseconds since `start`, rounded for readable logs. */
export const since = (start: number) => Math.round(performance.now() - start);

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Where to send each piece of the answer as it is produced. */
export interface QuestionHandlers {
  /** The chunks retrieved for this question (sent before any answer text). */
  onSources(sources: Array<Pick<RetrievedChunk, "source" | "section" | "score">>): void;
  /** A piece of answer text, as Claude writes it. */
  onText(text: string): void;
}

export interface QuestionResult {
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
  timings: {
    /** Embed + vector search. */
    searchMs: number;
    /** Claude alone: request sent -> first answer word. */
    llmTtftMs: number | null;
    /** What the user feels: `start` -> first answer word. */
    ttftMs: number | null;
    /** `start` -> last answer word. */
    totalMs: number;
  };
}

// ---------------------------------------------------------------------------
// Hot path
// ---------------------------------------------------------------------------

/**
 * Answer one question, streaming through `handlers`.
 *
 * @param start  when the user's wait began (request arrival, or button
 *               release for voice), so ttft/total measure the felt delay.
 * @param signal aborts Claude mid-answer when the user goes away or asks again.
 */
export async function runQuestion(
  question: string,
  handlers: QuestionHandlers,
  signal: AbortSignal,
  start: number = performance.now(),
): Promise<QuestionResult> {
  // 1. Retrieve: embed the question and find the closest chunks.
  const searchStart = performance.now();
  const chunks = await search(question);
  const searchMs = since(searchStart);
  handlers.onSources(chunks.map(({ source, section, score }) => ({ source, section, score })));

  // 2. Generate: stream Claude's answer, timing the first word.
  const llmStart = performance.now();
  let llmTtftMs: number | null = null;
  let ttftMs: number | null = null;
  const result = await answer(
    question,
    chunks,
    (text) => {
      if (ttftMs === null) {
        ttftMs = since(start);
        llmTtftMs = since(llmStart);
      }
      handlers.onText(text);
    },
    signal,
  );

  return { ...result, timings: { searchMs, llmTtftMs, ttftMs, totalMs: since(start) } };
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Turn an error into a message the user can act on. */
export function describeError(err: unknown): string {
  if (err instanceof IndexNotBuiltError) return err.message;
  if (err instanceof Anthropic.CredentialsError) {
    return "No Claude credentials: set ANTHROPIC_API_KEY in .env (or run `ant auth login`).";
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return "Claude rejected the credentials: check ANTHROPIC_API_KEY in .env.";
  }
  if (err instanceof Anthropic.RateLimitError) return "Claude rate limit hit: try again shortly.";
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status}: ${err.message}`;
  return String(err);
}
