/**
 * End-to-end retrieval test: real embedding model + real LanceDB, against a
 * tiny throwaway corpus in a temp folder (never touches data/index).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// ---------------------------------------------------------------------------
// Fixture: three documents on clearly different topics
// ---------------------------------------------------------------------------
const docs = [
  { source: "cooking.md", text: "My favourite recipe is a slow-cooked beef stew with red wine." },
  { source: "skills.md", text: "I write backend services in TypeScript and Node.js." },
  { source: "travel.md", text: "Last summer I went hiking in the Swiss Alps." },
];

let dir: string;
let search: typeof import("../src/rag.js").search;

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------
beforeAll(async () => {
  // Point config at a temp index BEFORE importing modules that read config.
  dir = await mkdtemp(join(tmpdir(), "rag-test-"));
  process.env.LANCEDB_PATH = dir;
  const { embed } = await import("../src/embed.js");
  ({ search } = await import("../src/rag.js"));

  // Build the index the same way ingest does.
  const vectors = await embed(docs.map((d) => d.text));
  const db = await connect(dir);
  await db.createTable(
    "chunks",
    docs.map((d, i) => ({ ...d, section: "", vector: vectors[i] })),
  );
}, 120_000); // generous timeout: first run downloads the model

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe("search", () => {
  it("ranks the semantically closest chunk first", async () => {
    // No keyword overlap with "TypeScript"/"Node.js": this checks meaning, not words.
    const results = await search("what programming languages do you use?");
    expect(results[0].source).toBe("skills.md");
    expect(results[0].section).toBeUndefined();
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("returns at most topK results", async () => {
    const results = await search("food");
    expect(results.length).toBeLessThanOrEqual(3);
    expect(results[0].source).toBe("cooking.md");
  });
});
