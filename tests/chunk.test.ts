import { describe, expect, it } from "vitest";
import { chunkDoc } from "../ingest/chunk.js";

describe("chunkDoc", () => {
  it("splits a document on Markdown headings and keeps the section label", () => {
    const doc = {
      source: "data/sample/about-me.md",
      title: "about-me.md",
      text: "# Intro\nHello there.\n\n## Projects\nFast-RAG-Engine is a voice RAG engine.",
    };

    const chunks = chunkDoc(doc);

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.map((c) => c.section)).toContain("Projects");
    expect(chunks.every((c) => c.source === doc.source)).toBe(true);
  });
});
