/**
 * Prep: turn any brief into reviewed, first-person notes in the index.
 *
 *   npm run prep -- <path/to/brief.md>      draft notes (one billed Claude call)
 *   npm run prep -- --publish <name>        move the reviewed pair into the index
 *
 * Step 1 copies the brief to data/drafts/ and asks Claude (with web search) to
 * research what the brief mentions and write notes linking it to your corpus,
 * saved as data/drafts/<name>.notes.md. Nothing is indexed yet: you read and
 * edit the notes first, filling every "[to confirm: …]" marker.
 *
 * Step 2 moves whatever is in data/briefs/ to data/archive/<timestamp>/, moves
 * the brief and its notes into data/briefs/, and rebuilds the index, so only
 * one brief is ever live and older ones stop showing up in answers.
 *
 * Add --force to either step to overwrite existing notes / publish despite
 * unconfirmed markers.
 */
import { copyFile, mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaMessage,
  BetaMessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { config } from "../src/config.js";
import { buildIndex } from "./build.js";
import { loadDir } from "./load.js";
import {
  CONFIRM_MARKER,
  NOTES_SUFFIX,
  SYSTEM_PROMPT,
  buildPrepMessage,
  collectSources,
  countUnconfirmed,
  extractNotes,
  joinText,
  stemOf,
} from "./notes.js";

const { draftsDir, briefsDir, archiveDir } = config.prep;

// Search pauses: a long server-side search turn can stop with "pause_turn"
// and must be re-sent to continue. Cap the loop so a stuck turn can't bill forever.
const MAX_CONTINUATIONS = 5;

// ---------------------------------------------------------------------------
// Small file helpers
// ---------------------------------------------------------------------------

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** The brief saved in data/drafts/ for this name (any extension, not the notes file). */
async function findDraftBrief(name: string): Promise<string | null> {
  const entries = await readdir(draftsDir).catch(() => [] as string[]);
  const match = entries.find(
    (e) => !e.endsWith(NOTES_SUFFIX) && e.slice(0, -extname(e).length || undefined) === name,
  );
  return match ? join(draftsDir, match) : null;
}

// ---------------------------------------------------------------------------
// Step 1: draft notes
// ---------------------------------------------------------------------------

async function draft(briefPath: string, force: boolean): Promise<void> {
  // -------------------------------------------------------------------------
  // Checks first, so a mistake never costs a billed call
  // -------------------------------------------------------------------------
  const name = stemOf(briefPath);
  const brief = await readFile(briefPath, "utf8");
  if (!brief.trim()) throw new Error(`${briefPath} is empty.`);

  const notesPath = join(draftsDir, `${name}${NOTES_SUFFIX}`);
  if ((await exists(notesPath)) && !force) {
    throw new Error(
      `${notesPath} already exists and may hold your edits. Re-run with --force to replace it.`,
    );
  }

  // A brief left in an indexed folder would be indexed twice once published.
  const indexed = config.corpus.sources.find(
    (dir) => !relative(resolve(dir), resolve(briefPath)).startsWith(".."),
  );
  if (indexed) {
    console.warn(
      `Note: ${briefPath} is inside ${indexed}, which is indexed. Consider removing it.`,
    );
  }

  // Keep a copy of the brief next to its notes, so publishing moves the pair.
  await mkdir(draftsDir, { recursive: true });
  const draftBrief = join(draftsDir, `${name}${extname(briefPath) || ".md"}`);
  if (resolve(draftBrief) !== resolve(briefPath)) await copyFile(briefPath, draftBrief);

  // -------------------------------------------------------------------------
  // Context: who the author is
  // -------------------------------------------------------------------------
  const context = (await Promise.all(config.prep.contextSources.map(loadDir))).flat();
  if (context.length === 0) {
    throw new Error(`No documents in ${config.prep.contextSources.join(", ")} to draft from.`);
  }
  console.log(
    `Drafting notes for "${name}" from ${context.length} document(s) with ${config.prep.model}…`,
  );

  // -------------------------------------------------------------------------
  // Claude call (with web search), continuing through search pauses
  // -------------------------------------------------------------------------
  const client = new Anthropic();
  const messages: BetaMessageParam[] = [
    { role: "user", content: buildPrepMessage(brief, context) },
  ];
  const usage = { input: 0, output: 0, searches: 0 };
  let message: BetaMessage | undefined;

  for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
    // Streaming keeps a long, search-heavy request from hitting HTTP timeouts.
    const stream = client.beta.messages.stream({
      model: config.prep.model,
      max_tokens: config.prep.maxTokens,
      output_config: { effort: config.prep.effort },
      system: SYSTEM_PROMPT,
      messages,
      tools: [
        { type: "web_search_20260318", name: "web_search", max_uses: config.prep.maxSearches },
      ],
      // If a safety classifier declines, the API retries on a suitable
      // fallback model inside the same call instead of failing the run.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });

    // Show each search as it happens, so a long run visibly makes progress.
    stream.on("contentBlock", (block) => {
      if (block.type === "server_tool_use" && block.name === "web_search") {
        console.log(`  searching: ${(block.input as { query?: string }).query ?? ""}`);
      }
    });

    message = await stream.finalMessage();
    usage.input += message.usage.input_tokens;
    usage.output += message.usage.output_tokens;
    usage.searches += message.usage.server_tool_use?.web_search_requests ?? 0;

    if (message.stop_reason !== "pause_turn") break;
    // Send the paused turn back unchanged; the server picks up where it stopped.
    messages.push({ role: "assistant", content: message.content });
  }

  if (!message) throw new Error("No response from Claude.");
  console.log(
    `Used ${usage.input} input + ${usage.output} output tokens and ${usage.searches} web search(es).`,
  );

  // -------------------------------------------------------------------------
  // Read and save the notes
  // -------------------------------------------------------------------------
  if (message.stop_reason === "refusal") {
    throw new Error(
      `Claude declined to draft notes for this brief (${message.stop_details?.category ?? "no category"}).`,
    );
  }
  if (message.stop_reason === "pause_turn") {
    throw new Error(`Research didn't finish after ${MAX_CONTINUATIONS} continuations; try again.`);
  }
  if (message.stop_reason === "max_tokens") {
    throw new Error("The notes were cut off. Raise PREP_MAX_TOKENS and try again.");
  }

  const notes = extractNotes(joinText(message.content));
  if (!notes) throw new Error("Claude's reply had no <notes> block; nothing was saved.");
  await writeFile(notesPath, notes);

  const sources = collectSources(message.content);
  if (sources.length > 0) {
    console.log("\nSources cited:");
    for (const s of sources) console.log(`  ${s.title} — ${s.url}`);
  }

  const todo = countUnconfirmed(notes);
  console.log(`\nWrote ${notesPath}`);
  console.log(
    todo > 0
      ? `Fill the ${todo} "${CONFIRM_MARKER} …]" marker(s), check every claim, then run:`
      : "Check every claim, then run:",
  );
  console.log(`  npm run prep -- --publish "${name}"`);
}

// ---------------------------------------------------------------------------
// Step 2: publish the reviewed pair
// ---------------------------------------------------------------------------

async function publish(name: string, force: boolean): Promise<void> {
  // -------------------------------------------------------------------------
  // The pair must exist and be fully reviewed
  // -------------------------------------------------------------------------
  const notesPath = join(draftsDir, `${name}${NOTES_SUFFIX}`);
  const briefPath = await findDraftBrief(name);
  if (!(await exists(notesPath)) || !briefPath) {
    throw new Error(`No drafts for "${name}" in ${draftsDir}. Run: npm run prep -- <brief>`);
  }

  const notes = await readFile(notesPath, "utf8");
  const todo = countUnconfirmed(notes);
  if (todo > 0 && !force) {
    const lines = notes
      .split("\n")
      .map((line, i) => ({ line, n: i + 1 }))
      .filter(({ line }) => line.includes(CONFIRM_MARKER));
    for (const { n } of lines) console.error(`  ${notesPath}:${n}`);
    throw new Error(`${todo} "${CONFIRM_MARKER} …]" marker(s) left to fill (or use --force).`);
  }

  // -------------------------------------------------------------------------
  // Archive the previous brief, so only one is ever live
  // -------------------------------------------------------------------------
  await mkdir(briefsDir, { recursive: true });
  const live = await readdir(briefsDir);
  if (live.length > 0) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const dest = join(archiveDir, stamp);
    await mkdir(dest, { recursive: true });
    for (const entry of live) await rename(join(briefsDir, entry), join(dest, entry));
    console.log(`Archived ${live.length} file(s) from ${briefsDir} to ${dest}`);
  }

  // -------------------------------------------------------------------------
  // Move the pair in and rebuild the index
  // -------------------------------------------------------------------------
  for (const path of [briefPath, notesPath]) {
    await rename(path, join(briefsDir, relative(draftsDir, path)));
  }
  console.log(`Published "${name}" to ${briefsDir}. Rebuilding the index…`);
  await buildIndex();
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage:
  npm run prep -- <path/to/brief.md> [--force]   draft notes for review
  npm run prep -- --publish <name> [--force]     index the reviewed brief and notes`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      publish: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  if (values.help || positionals.length !== 1) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }

  // Accept "acme", "acme.md" or a drafts path for --publish.
  if (values.publish) await publish(stemOf(positionals[0]), values.force);
  else await draft(positionals[0], values.force);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
