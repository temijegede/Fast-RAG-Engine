/**
 * Audio helper tests. No Whisper model is loaded.
 */
import { describe, expect, it } from "vitest";
import { cleanTranscript, pcmFromChunks } from "../src/stt.js";

describe("pcmFromChunks", () => {
  it("reassembles samples split at any byte boundary", () => {
    const samples = new Float32Array([0.5, -0.25, 1, -1]);
    const bytes = Buffer.from(samples.buffer);
    // Split mid-sample, as network framing might.
    const out = pcmFromChunks([bytes.subarray(0, 3), bytes.subarray(3, 9), bytes.subarray(9)]);
    expect(Array.from(out)).toEqual([0.5, -0.25, 1, -1]);
  });

  it("drops a partial trailing sample instead of throwing", () => {
    const bytes = Buffer.from(new Float32Array([0.5, 0.25]).buffer);
    expect(Array.from(pcmFromChunks([bytes.subarray(0, 6)]))).toEqual([0.5]);
  });

  it("returns no samples for no audio", () => {
    expect(pcmFromChunks([]).length).toBe(0);
  });
});

describe("cleanTranscript", () => {
  it("strips Whisper's annotations for silence and noise", () => {
    expect(cleanTranscript(" [BLANK_AUDIO] ")).toBe("");
    expect(cleanTranscript("(music) What projects have you built? [laughs]")).toBe(
      "What projects have you built?",
    );
  });

  it("collapses whitespace", () => {
    expect(cleanTranscript("  Tell   me\nabout yourself ")).toBe("Tell me about yourself");
  });
});
