/**
 * Unit tests for the prep helpers (ingest/notes.ts). No API calls: Claude's
 * response is represented by hand-built content blocks.
 */
import type { BetaContentBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { describe, expect, it } from "vitest";
import {
  buildPrepMessage,
  collectSources,
  countUnconfirmed,
  extractNotes,
  joinText,
  stemOf,
} from "../ingest/notes.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** A text block, optionally citing web pages. */
function text(value: string, urls: string[] = []): BetaContentBlock {
  return {
    type: "text",
    text: value,
    citations: urls.map((url) => ({
      type: "web_search_result_location",
      url,
      title: `Title of ${url}`,
      cited_text: "…",
      encrypted_index: "x",
    })),
  } as BetaContentBlock;
}

/** A web search call, which sits between text blocks in a real response. */
const searchCall = {
  type: "server_tool_use",
  id: "srv_1",
  name: "web_search",
  input: { query: "acme" },
} as BetaContentBlock;

// ---------------------------------------------------------------------------
// File naming and markers
// ---------------------------------------------------------------------------

describe("stemOf", () => {
  it("drops the folder and extension", () => {
    expect(stemOf("data/drafts/Acme Corp.md")).toBe("Acme Corp");
    expect(stemOf("acme")).toBe("acme");
  });

  it("refuses a notes file", () => {
    expect(() => stemOf("data/drafts/acme.notes.md")).toThrow(/notes file/);
  });
});

describe("countUnconfirmed", () => {
  it("counts every marker", () => {
    expect(countUnconfirmed("a [to confirm: x] b [to confirm: y]")).toBe(2);
    expect(countUnconfirmed("all filled in")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

describe("buildPrepMessage", () => {
  it("tags each context document with its source, then adds the brief", () => {
    const msg = buildPrepMessage("  The brief.  ", [
      { source: "data/portfolio/resume.md", title: "resume.md", text: "My roles.\n" },
    ]);
    expect(msg).toContain('<document source="data/portfolio/resume.md">\nMy roles.\n</document>');
    expect(msg).toContain("<brief>\nThe brief.\n</brief>");
    expect(msg.indexOf("<context_documents>")).toBeLessThan(msg.indexOf("<brief>"));
  });
});

// ---------------------------------------------------------------------------
// Reading the response
// ---------------------------------------------------------------------------

describe("joinText + extractNotes", () => {
  it("rebuilds notes split across citation blocks and search calls", () => {
    const content = [
      text("Let me research this.\n"),
      searchCall,
      text("<notes>\n## About Acme\n\nAcme makes "),
      text("rockets", ["https://acme.example/about"]),
      text(".\n</notes>\nDone."),
    ];
    expect(extractNotes(joinText(content))).toBe("## About Acme\n\nAcme makes rockets.\n");
  });

  it("returns null when the tags are missing", () => {
    expect(extractNotes("no tags here")).toBeNull();
  });
});

describe("collectSources", () => {
  it("lists cited pages once each, in first-cited order", () => {
    const content = [
      text("a", ["https://b.example", "https://a.example"]),
      searchCall,
      text("b", ["https://a.example"]),
    ];
    expect(collectSources(content).map((s) => s.url)).toEqual([
      "https://b.example",
      "https://a.example",
    ]);
  });
});
