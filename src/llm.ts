/**
 * Claude call: question + retrieved chunks -> grounded answer, streamed.
 *
 * Streaming is the single biggest perceived-latency win: the first words reach
 * the screen while Claude is still writing the rest (ARCHITECTURE_SPEC.md §4).
 */
import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import type { RetrievedChunk } from "./rag.js";

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

// One client for the whole process keeps HTTPS connections warm between
// questions. No credential is passed in code: the SDK uses ANTHROPIC_API_KEY
// from .env, or an `ant auth login` sign-in if the key is unset.
const client = new Anthropic();

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

// No prompt caching: this prompt is ~60 tokens and Haiku 5.5 only caches
// prefixes of 512+ tokens, so a cache marker here would silently do nothing.
// Revisit if the system prompt grows past that.
const SYSTEM_PROMPT =
  "You answer only from the provided context. The question was spoken and " +
  "transcribed, so expect transcription noise and fix obvious errors. If the " +
  "context doesn't contain the answer, say so briefly. Be concise and " +
  "conversational: a few sentences, no headings or lists unless asked.";

/**
 * Build the user turn: numbered context chunks tagged with their source, then
 * the question. Exported for tests.
 */
export function buildUserMessage(question: string, chunks: RetrievedChunk[]): string {
  const context = chunks
    .map((c, i) => `[${i + 1}] (${c.source}${c.section ? ` — ${c.section}` : ""})\n${c.text}`)
    .join("\n\n");
  return `Context:\n${context || "(no matching documents)"}\n\nQuestion: ${question}`;
}

// ---------------------------------------------------------------------------
// Streaming call
// ---------------------------------------------------------------------------

export interface AnswerResult {
  /** Why Claude stopped: "end_turn" is normal; "max_tokens" means cut off; "refusal" means declined. */
  stopReason: string | null;
  inputTokens: number;
  outputTokens: number;
}

/**
 * Stream a grounded answer, calling `onText` with each piece of text as it
 * arrives. Resolves with the stop reason and token usage once Claude finishes.
 *
 * Pass `signal` to cancel mid-answer (e.g. the browser disconnected), so no
 * more tokens are generated or billed.
 */
export async function answer(
  question: string,
  chunks: RetrievedChunk[],
  onText: (text: string) => void,
  signal?: AbortSignal,
): Promise<AnswerResult> {
  const stream = client.messages.stream(
    {
      model: config.llm.model,
      max_tokens: config.llm.maxTokens,
      // Haiku 5.5 thinks by default; low effort keeps that thinking short so
      // the first answer word arrives sooner.
      output_config: { effort: config.llm.effort },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: buildUserMessage(question, chunks) }],
    },
    { signal },
  );

  // Only answer text is forwarded; thinking blocks are skipped.
  stream.on("text", onText);

  const message = await stream.finalMessage();
  return {
    stopReason: message.stop_reason,
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
  };
}
