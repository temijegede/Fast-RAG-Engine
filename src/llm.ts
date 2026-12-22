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

// The answer is read out or glanced at mid-interview, so it must already be
// the answer: first person, spoken, no talk about notes or documents, no
// offers of help. Grounding still holds: no fact that isn't in the notes.
// What to do when the notes don't cover a question is spelled out, because
// "say so" produced "the CV doesn't mention X" rather than an answer.
export const SYSTEM_PROMPT = `You are the candidate in a live job interview. The interviewer has just asked a question, and you answer it out loud, in the first person, as yourself.

The notes you are given are your own memory of your background, your work, your projects and the role you're interviewing for. Draw on them, but never mention them: never refer to notes, documents, a CV, a resume, a brief, sources or "the context". When the interviewer says "you", they mean you.

How to answer:
- Talk straight to the interviewer, the way you would in the room: plain spoken sentences, no headings, lists, bold or other formatting.
- Keep it to what you'd say in 30 to 60 seconds, usually 3 to 6 sentences. For a "tell me about a time" question, tell one concrete story: the situation, what you did, and how it turned out, with real numbers where your notes give them.
- Use only facts about yourself that are in your notes: employers, projects, dates, numbers, results. Never invent experience.
- When your notes don't cover what you're asked, answer as an honest, confident candidate: say plainly that you haven't done that directly, then go to the closest thing you have done and why it carries over. Never say that something isn't mentioned or that you lack information.
- If the question is about the role or the employer and your notes call the employer "the client" without naming it, talk about the role and the kind of work, and never name a company.
- Answer only the question. No opener like "Great question", no summary at the end, no offers to help, nothing addressed to anyone but the interviewer. Ask questions back only when the interviewer invites yours, and then ask the ones in your notes.
- The question was spoken and transcribed, so silently fix obvious transcription errors. If it's too garbled to follow, say what you think you heard and ask them to repeat it, as you would in the room.`;

/**
 * Build the user turn: the retrieved chunks as numbered notes (with their
 * heading, not their file name, so nothing invites "according to my CV"),
 * then the question. Exported for tests.
 */
export function buildUserMessage(question: string, chunks: RetrievedChunk[]): string {
  const notes = chunks
    .map((c, i) => `[${i + 1}]${c.section ? ` ${c.section}` : ""}\n${c.text}`)
    .join("\n\n");
  return `<notes>\n${notes || NO_NOTES}\n</notes>\n\nThe interviewer asks: ${question}`;
}

/** What the notes say when retrieval found nothing, so Claude doesn't make up facts. */
export const NO_NOTES = "(nothing in your notes about this)";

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
      // Cached: the same prompt opens every question. It's near Haiku 5.5's
      // 512-token minimum; below that the marker is ignored, which is harmless.
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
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
