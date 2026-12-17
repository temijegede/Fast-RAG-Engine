/**
 * /ask route tests. Retrieval and Claude are replaced with fakes, so these run
 * in CI with no API key, no model download and no index.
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

const { buildApp } = await import("../src/app.js");
const { search, IndexNotBuiltError } = await import("../src/rag.js");
const { answer } = await import("../src/llm.js");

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

beforeAll(async () => {
  process.env.NODE_ENV = "test"; // quiet the request logger
  app = await buildApp();
});

afterAll(() => app.close());

beforeEach(() => vi.clearAllMocks());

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

  it("sends a clear error when the index hasn't been built", async () => {
    vi.mocked(search).mockRejectedValueOnce(new IndexNotBuiltError());

    const events = parseSse((await app.inject({ url: "/ask?q=hi" })).body);
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("error");
    expect(events[0].data.message).toMatch(/npm run ingest/);
    expect(answer).not.toHaveBeenCalled();
  });
});
