/**
 * Route tests for /, /ask and /voice. Retrieval, Claude and Whisper are
 * replaced with fakes, so these run in CI with no API key, no model download
 * and no index.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Fakes for the two slow, external steps
// ---------------------------------------------------------------------------
const fakeChunks = [
  { text: "I write TypeScript.", source: "skills.md", section: "Skills", score: 0.8 },
];

vi.mock("../src/rag.js", async (importOriginal) => ({
  // Keep the real IndexNotBuiltError class so instanceof checks still work.
  ...(await importOriginal<typeof import("../src/rag.js")>()),
  search: vi.fn(async () => fakeChunks),
}));

vi.mock("../src/llm.js", () => ({
  // Pretend Claude streams "Hello" then " world", then finishes normally.
  answer: vi.fn(async (_q: string, _chunks: unknown, onText: (t: string) => void) => {
    onText("Hello");
    onText(" world");
    return { stopReason: "end_turn", inputTokens: 100, outputTokens: 2 };
  }),
}));

vi.mock("../src/stt.js", async (importOriginal) => ({
  // Keep the real audio helpers; only the Whisper call is faked.
  ...(await importOriginal<typeof import("../src/stt.js")>()),
  transcribe: vi.fn(async () => "what do you write"),
}));

const { buildApp } = await import("../src/app.js");
import type { SessionTurn } from "../src/sessions.js";
const { search, IndexNotBuiltError } = await import("../src/rag.js");
const { answer } = await import("../src/llm.js");
const { transcribe } = await import("../src/stt.js");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Split an SSE body into { event, data } records. */
function parseSse(body: string) {
  return body
    .trim()
    .split("\n\n")
    .map((record) => {
      const event = /^event: (.*)$/m.exec(record)?.[1] ?? "message";
      const data = JSON.parse(/^data: (.*)$/m.exec(record)?.[1] ?? "null");
      return { event, data };
    });
}

let app: Awaited<ReturnType<typeof buildApp>>;

/** What the routes asked the session log to save, instead of writing data/sessions/. */
const recorded: Array<{ session: string | undefined; turn: SessionTurn }> = [];

beforeAll(async () => {
  process.env.NODE_ENV = "test"; // quiet the request logger
  app = await buildApp({
    sessions: {
      record: async (session, turn) => {
        recorded.push({ session, turn });
      },
    },
  });
});

afterAll(() => app.close());

beforeEach(() => {
  vi.clearAllMocks();
  recorded.length = 0;
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("GET /ask", () => {
  it("rejects a missing question", async () => {
    const res = await app.inject({ url: "/ask" });
    expect(res.statusCode).toBe(400);
  });

  it("streams sources, answer text, then done with timings", async () => {
    const res = await app.inject({ url: "/ask?q=what%20do%20you%20write" });
    expect(res.headers["content-type"]).toBe("text/event-stream");

    const events = parseSse(res.body);
    expect(events.map((e) => e.event)).toEqual(["sources", "message", "message", "done"]);
    expect(events[0].data).toEqual([{ source: "skills.md", section: "Skills", score: 0.8 }]);
    expect(events[1].data.delta + events[2].data.delta).toBe("Hello world");

    const done = events[3].data;
    expect(done.stopReason).toBe("end_turn");
    expect(done.timings.ttftMs).toBeGreaterThanOrEqual(done.timings.searchMs);
    expect(done.timings.totalMs).toBeGreaterThanOrEqual(done.timings.ttftMs);

    // The question and retrieved chunks are what reach Claude.
    expect(answer).toHaveBeenCalledWith(
      "what do you write",
      fakeChunks,
      expect.any(Function),
      expect.any(AbortSignal),
    );
  });

  it("hands the answered question to the session log, with its session ID", async () => {
    await app.inject({ url: "/ask?q=what%20do%20you%20write&session=2026-12-22-140512-k3f9" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0].session).toBe("2026-12-22-140512-k3f9");
    expect(recorded[0].turn).toMatchObject({
      question: "what do you write",
      answer: "Hello world",
      via: "typed",
      interrupted: false,
      sources: [{ source: "skills.md", section: "Skills", score: 0.8 }],
    });
  });

  it("sends a clear error when the index hasn't been built", async () => {
    vi.mocked(search).mockRejectedValueOnce(new IndexNotBuiltError());

    const events = parseSse((await app.inject({ url: "/ask?q=hi" })).body);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("error");
    expect(events[0].data.message).toMatch(/npm run ingest/);
    expect(answer).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// /voice: the hold-to-listen WebSocket
// ---------------------------------------------------------------------------

type VoiceMessage = { type: string } & Record<string, unknown>;

/**
 * Open /voice and play one held-button utterance of silence lasting `seconds`,
 * as the browser would: start, audio chunks, stop. Collects replies until done/error.
 */
async function askByVoice(seconds: number, session?: string): Promise<VoiceMessage[]> {
  const ws = await app.injectWS("/voice");
  const messages: VoiceMessage[] = [];
  const finished = new Promise<void>((resolve) => {
    ws.on("message", (data: Buffer) => {
      const msg = JSON.parse(data.toString()) as VoiceMessage;
      messages.push(msg);
      if (msg.type === "done" || msg.type === "error") resolve();
    });
  });

  const samples = new Float32Array(Math.round(seconds * 16_000));
  const bytes = Buffer.from(samples.buffer);
  ws.send(JSON.stringify({ type: "start" }));
  // Two chunks, split mid-sample, to check the server reassembles them correctly.
  ws.send(bytes.subarray(0, 1001));
  ws.send(bytes.subarray(1001));
  ws.send(JSON.stringify({ type: "stop", session }));

  await finished;
  ws.terminate();
  return messages;
}

describe("WS /voice", () => {
  it("transcribes the held audio, then streams sources, answer and timings", async () => {
    const messages = await askByVoice(1);

    expect(messages.map((m) => m.type)).toEqual([
      "transcript",
      "sources",
      "delta",
      "delta",
      "done",
    ]);
    expect(messages[0].text).toBe("what do you write");
    expect(`${messages[2].text}${messages[3].text}`).toBe("Hello world");

    // Whisper got the whole second of audio, reassembled from both chunks.
    const audio = vi.mocked(transcribe).mock.calls[0][0];
    expect(audio).toBeInstanceOf(Float32Array);
    expect(audio.length).toBe(16_000);

    const timings = messages[4].timings as Record<string, number>;
    expect(timings.audioMs).toBe(1000);
    expect(timings.totalMs).toBeGreaterThanOrEqual(timings.transcribeMs);

    // The transcript, not the audio, is what reaches search and Claude.
    expect(search).toHaveBeenCalledWith("what do you write");
  });

  it("hands a spoken question and its answer to the session log", async () => {
    await askByVoice(1, "2026-12-22-140512-k3f9");
    await vi.waitFor(() => expect(recorded).toHaveLength(1));
    expect(recorded[0]).toMatchObject({
      session: "2026-12-22-140512-k3f9",
      turn: { question: "what do you write", answer: "Hello world", via: "spoken" },
    });
  });

  it("rejects an accidental tap without transcribing", async () => {
    const messages = await askByVoice(0.1);
    expect(messages).toEqual([{ type: "error", message: expect.stringMatching(/Too short/) }]);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("says so when no speech was heard, instead of asking Claude", async () => {
    vi.mocked(transcribe).mockResolvedValueOnce("");
    const messages = await askByVoice(1);
    expect(messages).toEqual([{ type: "error", message: expect.stringMatching(/Didn't catch/) }]);
    expect(answer).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// GET /: the browser client
// ---------------------------------------------------------------------------

describe("GET /", () => {
  it("serves the client page and its scripts", async () => {
    const page = await app.inject({ url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.headers["content-type"]).toMatch(/text\/html/);
    expect(page.body).toContain('id="listen"');

    for (const url of ["/app.js", "/recorder-worklet.js"]) {
      expect((await app.inject({ url })).statusCode).toBe(200);
    }
  });
});
