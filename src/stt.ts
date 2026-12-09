import { config } from "./config.js";

/**
 * Streaming speech-to-text.
 *
 * The hot path wants interim (partial) transcripts plus a "final" signal fired
 * ~300–800ms after the user stops speaking (endpointing). This stub defines the
 * shape; wire it to Deepgram's live transcription WebSocket.
 *
 * TODO: use @deepgram/sdk createClient(config.stt.deepgramApiKey)
 *       .listen.live({ model, interim_results: true, endpointing: 300 })
 */

export interface TranscriptEvent {
  text: string;
  isFinal: boolean;
}

export interface SttSession {
  /** Push raw audio (e.g. from the browser mic) into the STT stream. */
  sendAudio(chunk: Buffer): void;
  /** Called with interim + final transcripts. */
  onTranscript(cb: (e: TranscriptEvent) => void): void;
  close(): void;
}

export function openSttSession(): SttSession {
  throw new Error("openSttSession() not implemented yet — wire up Deepgram live.");
}
