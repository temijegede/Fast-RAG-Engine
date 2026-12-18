/**
 * Pure helpers for `npm run prep`: the prompt, reading Claude's output, and
 * the checks run before publishing. No I/O and no API calls, so all of it is
 * unit-tested (tests/notes.test.ts).
 *
 * Vocabulary:
 *   brief  – any document you drop in (pasted text about an organisation,
 *            opportunity or project). Its file name is up to you.
 *   notes  – first-person notes Claude drafts from the brief, your corpus and
 *            web research, for you to review before they're indexed.
 */
import { basename, extname } from "node:path";
import type { BetaContentBlock } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import type { LoadedDoc } from "./load.js";

// ---------------------------------------------------------------------------
// Markers and file naming
// ---------------------------------------------------------------------------

/**
 * Claude writes this marker wherever a claim about the author needs their
 * input (a motivation, an action they're taking) that the corpus doesn't
 * support. Publishing refuses while any remain, so nothing invented about
 * you reaches the index unread.
 */
export const CONFIRM_MARKER = "[to confirm:";

/** Suffix of the generated notes file: brief `acme.md` -> notes `acme.notes.md`. */
export const NOTES_SUFFIX = ".notes.md";

/**
 * File-name stem shared by a brief and its notes: "data/x/Acme Corp.md" -> "Acme Corp".
 * Throws if the name is itself a notes file, which would produce "x.notes.notes.md".
 */
export function stemOf(path: string): string {
  const name = basename(path);
  if (name.endsWith(NOTES_SUFFIX)) {
    throw new Error(`"${name}" is a notes file; pass the brief it was generated from.`);
  }
  return basename(name, extname(name));
}

/** How many `[to confirm: …]` markers are still in the notes. */
export function countUnconfirmed(notes: string): number {
  return notes.split(CONFIRM_MARKER).length - 1;
}

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

// The section list and writing rules mirror data/README.md, so the notes
// retrieve as well as hand-written corpus files: one topic per heading, the
// organisation named in every heading and first sentence, plain paragraphs.
export const SYSTEM_PROMPT = `You draft first-person notes for the author of the context documents you are given, about a brief they have provided. The brief describes an organisation and what it is looking for. The notes are indexed into a retrieval system that answers spoken questions in the author's voice, so they must read the way the author would say them aloud.

Research first: use web search to learn about the organisation in the brief, such as what it does, its scale and customers, its ownership or regulation, its stated values, and anything notable from the last year. Prefer the organisation's own site and reputable news sources.

Then write these sections, each as a "## " heading followed by one or two plain paragraphs, using the organisation's name where shown as <Org>:
## About <Org>
## Why <Org> interests me
## How my experience matches what <Org> needs
## Gaps against what <Org> needs and how I'm closing them
## My questions for <Org>

Rules:
- Write in the first person, as the author, in full sentences. No bullet points, tables, bold text or other Markdown beyond the "## " headings.
- Name the organisation in the first sentence of every section; each section is retrieved on its own.
- Keep each section under about 400 words and say each thing once.
- In the matching section, take each requirement in the brief in turn and name the specific project, role or result from the context documents that evidences it. Use only facts, numbers and dates that appear in the context documents; never invent experience.
- Facts about the organisation must come from the brief or your research.
- Whenever a sentence needs something only the author can supply, such as a personal reason or a step they are taking to close a gap, and the context documents don't state it, write ${CONFIRM_MARKER} what the author should fill in] in its place instead of guessing.
- Output the finished notes only, wrapped in <notes> and </notes>. Put any commentary outside those tags.`;

/**
 * Build the user turn: every context document in its own tagged block, then
 * the brief. Exported for tests.
 */
export function buildPrepMessage(brief: string, context: LoadedDoc[]): string {
  const docs = context
    .map((d) => `<document source="${d.source}">\n${d.text.trim()}\n</document>`)
    .join("\n\n");
  return `<context_documents>\n${docs}\n</context_documents>\n\n<brief>\n${brief.trim()}\n</brief>\n\nDraft the notes for this brief.`;
}

// ---------------------------------------------------------------------------
// Reading the response
// ---------------------------------------------------------------------------

/**
 * Join every text block of the response. With web search on, Claude's answer
 * arrives as many text blocks (each citation splits one), interleaved with
 * search calls and results, so concatenation restores the full text.
 */
export function joinText(content: BetaContentBlock[]): string {
  return content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("");
}

/** The text between <notes> and </notes>, trimmed, or null if the tags are missing. */
export function extractNotes(text: string): string | null {
  const match = text.match(/<notes>([\s\S]*?)<\/notes>/);
  return match ? `${match[1].trim()}\n` : null;
}

/** Web pages Claude cited, de-duplicated by URL, in first-cited order. */
export function collectSources(content: BetaContentBlock[]): { title: string; url: string }[] {
  const seen = new Map<string, string>();
  for (const block of content) {
    if (block.type !== "text") continue;
    for (const c of block.citations ?? []) {
      if (c.type === "web_search_result_location" && !seen.has(c.url)) {
        seen.set(c.url, c.title ?? c.url);
      }
    }
  }
  return [...seen].map(([url, title]) => ({ title, url }));
}
