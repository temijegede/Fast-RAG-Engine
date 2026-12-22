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
 * Added to SYSTEM_PROMPT for a brief built from a job application the author
 * has already sent (ingest/job-brief.ts). Interviewers question the CV they
 * were sent, so the notes lead with that CV's evidence and prepare honest
 * answers about tools it claims through related experience.
 */
export const JOB_SYSTEM_ADDENDUM = `This brief is a job application the author has already sent. Besides the advert, it holds the CV the author sent for this role (under "The CV I sent") and any tools that CV lists on the strength of closely related experience (under "Tools my CV lists through related experience"). Interviewers question the CV they were sent, so:
- In the matching section, lead with the evidence that CV puts forward.
- After the gaps section, add a section headed "## What I'd say about my CV for <Org>". For each tool listed under "Tools my CV lists through related experience", say plainly what related experience it rests on, using only the context documents and the CV, and add ${CONFIRM_MARKER} how much hands-on use I've had] for each one. If there are none, use the section for the two or three CV claims an interviewer is most likely to probe, and what backs each one.
- Treat "Why it scored as a fit" as a starting point from an automated scorer, not as fact about the author.`;

/**
 * Added after JOB_SYSTEM_ADDENDUM when a recruiter hasn't named the employer.
 * The notes are spoken in interviews, so a guessed employer must never reach
 * them; guesses go in a separate <candidates> block that is never indexed.
 */
export function undisclosedClientAddendum(role: string): string {
  return `The recruiter has not named the employer (the client). Never name, guess or hint at a specific employer anywhere inside <notes>: the notes are answered aloud in interviews, and naming the wrong company would be a serious mistake. Call it "the client", and the job "the ${role} role". Use these headings instead of the ones above:
## About the client behind the ${role} role
## Why the ${role} role interests me
## How my experience matches the ${role} role
## Gaps against the ${role} role and how I'm closing them
## What I'd say about my CV for the ${role} role
## My questions about the ${role} role and the client
Name the ${role} role, rather than an organisation, in the first sentence of every section. In "About the client", use only what the recruiter's message says about the client, plus what your research shows about that sector and that kind of company, as general context. In the questions section, include questions to ask the recruiter about the client.
After </notes>, inside <candidates> and </candidates>, list the companies that fit every clue in the recruiter's message, each with the clues it matches and a source. This list is for the author only and is never indexed. If nothing fits well, say so there.`;
}

/** The <candidates> block (possible clients for an undisclosed role), or null. */
export function extractCandidates(text: string): string | null {
  const match = text.match(/<candidates>([\s\S]*?)<\/candidates>/);
  return match ? `${match[1].trim()}\n` : null;
}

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
