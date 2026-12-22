/**
 * Prompt-building tests: no Claude call is made.
 */
import { describe, expect, it } from "vitest";
import { NO_NOTES, SYSTEM_PROMPT, buildUserMessage } from "../src/llm.js";

describe("buildUserMessage", () => {
  it("numbers chunks under their heading, without file names", () => {
    const msg = buildUserMessage("What do you write?", [
      { text: "I write TypeScript.", source: "skills.md", section: "Skills", score: 0.8 },
      { text: "I hike.", source: "travel.md", score: 0.1 },
    ]);
    expect(msg).toBe(
      "<notes>\n" +
        "[1] Skills\nI write TypeScript.\n\n" +
        "[2]\nI hike.\n" +
        "</notes>\n\n" +
        "The interviewer asks: What do you write?",
    );
    expect(msg).not.toContain("skills.md");
  });

  it("says so when nothing was retrieved, so Claude doesn't guess", () => {
    expect(buildUserMessage("Anything?", [])).toContain(NO_NOTES);
  });
});

describe("SYSTEM_PROMPT", () => {
  it("answers as the candidate, never about its notes, and never invents", () => {
    expect(SYSTEM_PROMPT).toContain("first person");
    expect(SYSTEM_PROMPT).toContain("never mention them");
    expect(SYSTEM_PROMPT).toContain("Never invent experience");
    expect(SYSTEM_PROMPT).toContain("no offers to help");
  });
});
