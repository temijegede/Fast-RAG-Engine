/**
 * Local speech-to-text with Whisper.
 *
 * The browser records 16 kHz mono audio while the listen button is held and
 * sends it as raw Float32 samples; on release the whole utterance is
 * transcribed in one batch (no streaming, no voice-activity detection).
 *
 * Whisper runs in-process via Transformers.js (ONNX), the same library as the
 * embeddings: no API key, nothing to compile, and the model stays loaded
 * between questions. Measured: an 11 s clip transcribes in ~1.3 s on 2 cores
 * with whisper-base.en.
 */
import { pipeline } from "@huggingface/transformers";
import { config } from "./config.js";

/** Whisper expects 16 kHz audio; the browser resamples to this before sending. */
export const SAMPLE_RATE = 16_000;

// ---------------------------------------------------------------------------
// Model loading
// ---------------------------------------------------------------------------

const loadRecognizer = () =>
  pipeline("automatic-speech-recognition", config.stt.model, { dtype: "fp32" });

// Cached as a promise so concurrent first calls share a single load.
let recognizer: ReturnType<typeof loadRecognizer> | undefined;

function getRecognizer() {
  recognizer ??= loadRecognizer();
  return recognizer;
}

/**
 * Load the model ahead of time (called at server start), so the first
 * question doesn't pay the multi-second load. The first ever run also
 * downloads the model (~280 MB for base.en) into the local cache.
 */
export async function warmUpStt(): Promise<void> {
  await getRecognizer();
}

// ---------------------------------------------------------------------------
// Audio helpers
// ---------------------------------------------------------------------------

/**
 * Join raw WebSocket chunks into one Float32Array of samples.
 * Copies into a fresh buffer: Node Buffers can start at any byte offset, but a
 * Float32Array view must start on a 4-byte boundary.
 */
export function pcmFromChunks(chunks: Buffer[]): Float32Array {
  const bytes = Buffer.concat(chunks);
  const usable = bytes.length - (bytes.length % 4); // drop a partial trailing sample, if any
  const aligned = new Uint8Array(usable);
  aligned.set(bytes.subarray(0, usable));
  return new Float32Array(aligned.buffer);
}

/**
 * Tidy Whisper's output. On silence or noise Whisper emits annotations such as
 * "[BLANK_AUDIO]" or "(music)"; strip those so "nothing heard" becomes "".
 */
export function cleanTranscript(text: string): string {
  return text
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** Transcribe one utterance of 16 kHz mono samples. Returns "" if nothing was said. */
export async function transcribe(audio: Float32Array): Promise<string> {
  const recognize = await getRecognizer();
  const output = await recognize(audio, {
    // Whisper reads 30 s windows; longer clips must be split into chunks.
    ...(audio.length > 30 * SAMPLE_RATE ? { chunk_length_s: 30, stride_length_s: 5 } : {}),
  });
  const text = Array.isArray(output) ? output.map((o) => o.text).join(" ") : output.text;
  return cleanTranscript(text);
}
