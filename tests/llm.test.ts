/**
 * Prompt-building tests: no Claude call is made.
 */
import { describe, expect, it } from "vitest";
import { buildUserMessage } from "../src/llm.js";

describe("buildUserMessage", () => {
  it("numbers chunks and tags each with its source and section", () => {
    const msg = buildUserMessage("What do you write?", [
      { text: "I write TypeScript.", source: "skills.md", section: "Skills", score: 0.8 },
      { text: "I hike.", source: "travel.md", score: 0.1 },
    ]);
    expect(msg).toBe(
      "Context:\n" +
        "[1] (skills.md — Skills)\nI write TypeScript.\n\n" +
        "[2] (travel.md)\nI hike.\n\n" +
        "Question: What do you write?",
    );
  });

  it("says so when nothing was retrieved, so Claude doesn't guess", () => {
    expect(buildUserMessage("Anything?", [])).toContain("(no matching documents)");
  });
});
