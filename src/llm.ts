import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import type { RetrievedChunk } from "./rag.js";

// Reuse one client (keeps connections warm; avoids per-request cold starts).
const client = new Anthropic({ apiKey: config.llm.apiKey });

const SYSTEM_PROMPT =
  "You answer only from the provided context. The user is speaking, so expect " +
  "transcription noise and fix obvious errors. If the context doesn't contain the " +
  "answer, say so briefly. Be concise and conversational.";

function buildContext(chunks: RetrievedChunk[]): string {
  return chunks
    .map((c, i) => `[${i + 1}] (${c.source}${c.section ? ` — ${c.section}` : ""})\n${c.text}`)
    .join("\n\n");
}

/**
 * Stream a grounded answer. Yields text deltas as they arrive — streaming is the
 * single biggest perceived-latency win (see ARCHITECTURE_SPEC.md §3).
 */
export async function* answerStream(
  question: string,
  chunks: RetrievedChunk[],
): AsyncGenerator<string> {
  const stream = client.messages.stream({
    model: config.llm.model,
    max_tokens: config.llm.maxTokens,
    system: [
      // Prompt-cache the stable system prompt to shave TTFT on repeat calls.
      { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
    ],
    messages: [
      {
        role: "user",
        content: `Context:\n${buildContext(chunks)}\n\nQuestion: ${question}`,
      },
    ],
  });

  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      yield event.delta.text;
    }
  }
}
