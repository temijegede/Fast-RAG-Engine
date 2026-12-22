/**
 * Prep, the steps themselves: draft notes for a brief, publish a reviewed
 * pair, or make an earlier pair live again. Used by the CLI (ingest/prep.ts)
 * and by the Prep page (src/prep-routes.ts), so both behave the same.
 *
 * Nothing here prints: progress goes to an optional callback, and failures
 * are thrown as PrepError with a code the caller can act on.
 *
 * Files (all under data/, all gitignored):
 *   drafts/<name>.md, drafts/<name>.notes.md   awaiting review, not indexed
 *   briefs/                                    the one live pair, indexed
 *   archive/<timestamp>/                       earlier pairs, not indexed
 *   prep-runs/<name>.json                      the last draft's usage and sources
 *   prep-runs/<name>.candidates.md             possible clients (unnamed recruiter client)
 */
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaMessage,
  BetaMessageParam,
} from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { config } from "../src/config.js";
import { buildIndex } from "./build.js";
import { loadDir } from "./load.js";
import {
  NOTES_SUFFIX,
  SYSTEM_PROMPT,
  buildPrepMessage,
  collectSources,
  countUnconfirmed,
  extractCandidates,
  extractNotes,
  joinText,
} from "./notes.js";

const { draftsDir, briefsDir, archiveDir, runsDir } = config.prep;

// Search pauses: a long server-side search turn can stop with "pause_turn"
// and must be re-sent to continue. Cap the loop so a stuck turn can't bill forever.
const MAX_CONTINUATIONS = 5;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PrepErrorCode =
  | "notes_exist" // a draft is already there and may hold your edits
  | "unconfirmed" // publish refused: markers left
  | "not_found" // no such draft or archived pair
  | "failed"; // Claude declined, ran out of tokens, or gave no notes

export class PrepError extends Error {
  constructor(
    readonly code: PrepErrorCode,
    message: string,
    /** For "unconfirmed": the 1-based lines that still hold a marker. */
    readonly lines: number[] = [],
  ) {
    super(message);
    this.name = "PrepError";
  }
}

/** What one draft cost and used; saved as prep-runs/<name>.json. */
export interface RunRecord {
  name: string;
  finished_at: string;
  /** The model that answered (a refusal fallback can change it). */
  model: string;
  usage: { input: number; output: number; searches: number };
  /** Estimated from list prices; null for a model not in PRICES. */
  cost_usd: number | null;
  sources: { title: string; url: string }[];
  todo: number;
  /** Anything the caller wants kept with the run, e.g. the job's client state. */
  meta?: Record<string, unknown>;
}

export interface DraftOptions {
  name: string;
  /** The brief's text; saved as drafts/<name><briefExt>. */
  brief: string;
  briefExt?: string;
  /** Appended to SYSTEM_PROMPT, e.g. the job-application rules. */
  systemAddendum?: string;
  /** Replace notes that already exist. */
  force?: boolean;
  /** Called with each web search query as it happens. */
  onSearch?: (query: string) => void;
  meta?: Record<string, unknown>;
  /** For tests. */
  client?: Pick<Anthropic, "beta">;
  now?: () => Date;
}

export interface DraftResult extends RunRecord {
  notesPath: string;
  notes: string;
  candidates: string | null;
}

// ---------------------------------------------------------------------------
// Prices (USD per million tokens; per search)
// ---------------------------------------------------------------------------

/** List prices for the models PREP_MODEL is likely to be, and their fallbacks. */
const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-5": { input: 2, output: 10 },
};
const PER_SEARCH = 10 / 1000;

/** Estimated cost in USD, or null for a model without a listed price. */
export function estimateCost(model: string, usage: RunRecord["usage"]): number | null {
  const p = PRICES[model];
  if (!p) return null;
  const cost =
    (usage.input * p.input + usage.output * p.output) / 1_000_000 + usage.searches * PER_SEARCH;
  return Math.round(cost * 100) / 100;
}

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

/** Entries of `dir` that belong to `name`: its brief (any extension) and its notes. */
async function pairIn(dir: string, name: string): Promise<string[]> {
  const entries = await readdir(dir).catch(() => [] as string[]);
  return entries.filter(
    (e) => e === `${name}${NOTES_SUFFIX}` || e.slice(0, -extname(e).length || undefined) === name,
  );
}

export const notesPathFor = (name: string) => join(draftsDir, `${name}${NOTES_SUFFIX}`);
export const runPathFor = (name: string) => join(runsDir, `${name}.json`);
export const candidatesPathFor = (name: string) => join(runsDir, `${name}.candidates.md`);

/** The last draft's record, or null. */
export async function readRun(name: string): Promise<RunRecord | null> {
  try {
    return JSON.parse(await readFile(runPathFor(name), "utf8")) as RunRecord;
  } catch {
    return null;
  }
}

/** Names of the pairs in briefs/ (normally one). */
export async function liveNames(): Promise<string[]> {
  const entries = await readdir(briefsDir).catch(() => [] as string[]);
  return entries
    .filter((e) => e.endsWith(NOTES_SUFFIX))
    .map((e) => e.slice(0, -NOTES_SUFFIX.length));
}

/** The newest archive/<timestamp>/ folder holding notes for `name`, or null. */
export async function latestArchived(name: string): Promise<string | null> {
  const stamps = (await readdir(archiveDir, { withFileTypes: true }).catch(() => []))
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort()
    .reverse();
  for (const stamp of stamps) {
    if (await exists(join(archiveDir, stamp, `${name}${NOTES_SUFFIX}`))) {
      return join(archiveDir, stamp);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Draft
// ---------------------------------------------------------------------------

/** Draft notes for a brief: one billed Claude call with web search. */
export async function draftNotes(opts: DraftOptions): Promise<DraftResult> {
  const { name } = opts;
  const now = opts.now ?? (() => new Date());

  // -------------------------------------------------------------------------
  // Checks first, so a mistake never costs a billed call
  // -------------------------------------------------------------------------
  if (!opts.brief.trim()) throw new PrepError("failed", `The brief for "${name}" is empty.`);
  const notesPath = notesPathFor(name);
  if ((await exists(notesPath)) && !opts.force) {
    throw new PrepError(
      "notes_exist",
      `${notesPath} already exists and may hold your edits. Re-run with --force to replace it.`,
    );
  }
  const context = (await Promise.all(config.prep.contextSources.map(loadDir))).flat();
  if (context.length === 0) {
    throw new PrepError(
      "failed",
      `No documents in ${config.prep.contextSources.join(", ")} to draft from.`,
    );
  }

  // Keep the brief next to its notes, so publishing moves the pair.
  await mkdir(draftsDir, { recursive: true });
  await writeFile(join(draftsDir, `${name}${opts.briefExt ?? ".md"}`), opts.brief);

  // -------------------------------------------------------------------------
  // Claude call (with web search), continuing through search pauses
  // -------------------------------------------------------------------------
  const client = opts.client ?? new Anthropic();
  const system = opts.systemAddendum ? `${SYSTEM_PROMPT}\n\n${opts.systemAddendum}` : SYSTEM_PROMPT;
  const messages: BetaMessageParam[] = [
    { role: "user", content: buildPrepMessage(opts.brief, context) },
  ];
  const usage = { input: 0, output: 0, searches: 0 };
  let message: BetaMessage | undefined;

  for (let turn = 0; turn <= MAX_CONTINUATIONS; turn++) {
    // Streaming keeps a long, search-heavy request from hitting HTTP timeouts.
    const stream = client.beta.messages.stream({
      model: config.prep.model,
      max_tokens: config.prep.maxTokens,
      output_config: { effort: config.prep.effort },
      system,
      messages,
      tools: [
        { type: "web_search_20260318", name: "web_search", max_uses: config.prep.maxSearches },
      ],
      // If a safety classifier declines, the API retries on a suitable
      // fallback model inside the same call instead of failing the run.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });

    stream.on("contentBlock", (block) => {
      if (block.type === "server_tool_use" && block.name === "web_search") {
        opts.onSearch?.((block.input as { query?: string }).query ?? "");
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

  // -------------------------------------------------------------------------
  // Read and save the notes
  // -------------------------------------------------------------------------
  if (!message) throw new PrepError("failed", "No response from Claude.");
  if (message.stop_reason === "refusal") {
    throw new PrepError(
      "failed",
      `Claude declined to draft notes for this brief (${message.stop_details?.category ?? "no category"}).`,
    );
  }
  if (message.stop_reason === "pause_turn") {
    throw new PrepError(
      "failed",
      `Research didn't finish after ${MAX_CONTINUATIONS} continuations; try again.`,
    );
  }
  if (message.stop_reason === "max_tokens") {
    throw new PrepError("failed", "The notes were cut off. Raise PREP_MAX_TOKENS and try again.");
  }

  const text = joinText(message.content);
  const notes = extractNotes(text);
  if (!notes)
    throw new PrepError("failed", "Claude's reply had no <notes> block; nothing was saved.");
  await writeFile(notesPath, notes);

  // The possible-clients list is kept apart from the notes, so it's never indexed.
  await mkdir(runsDir, { recursive: true });
  const candidates = extractCandidates(text);
  if (candidates) await writeFile(candidatesPathFor(name), candidates);
  else await rm(candidatesPathFor(name), { force: true });

  const record: RunRecord = {
    name,
    finished_at: now().toISOString(),
    model: message.model,
    usage,
    cost_usd: estimateCost(message.model, usage),
    sources: collectSources(message.content),
    todo: countUnconfirmed(notes),
    ...(opts.meta ? { meta: opts.meta } : {}),
  };
  await writeFile(runPathFor(name), `${JSON.stringify(record, null, 2)}\n`);
  return { ...record, notesPath, notes, candidates };
}

// ---------------------------------------------------------------------------
// Publish and make live
// ---------------------------------------------------------------------------

/**
 * Move whatever is in briefs/ to archive/<timestamp>/, so only one pair is
 * ever live. Returns the archive folder, or null if briefs/ was empty.
 */
async function archiveLive(now: Date): Promise<string | null> {
  await mkdir(briefsDir, { recursive: true });
  const live = await readdir(briefsDir);
  if (live.length === 0) return null;
  const stamp = now.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  let dest = join(archiveDir, stamp);
  // Two swaps in the same second (publish, then make live at once) need two folders.
  for (let n = 2; await exists(dest); n++) dest = join(archiveDir, `${stamp}-${n}`);
  await mkdir(dest, { recursive: true });
  for (const entry of live) await rename(join(briefsDir, entry), join(dest, entry));
  return dest;
}

/**
 * Index a reviewed draft: refuses while any "[to confirm: …]" marker remains
 * (unless forced), archives the live pair, moves this one in, rebuilds.
 */
export async function publishNotes(
  name: string,
  opts: { force?: boolean; now?: () => Date } = {},
): Promise<{ archived: string | null }> {
  const notesPath = notesPathFor(name);
  const pair = await pairIn(draftsDir, name);
  if (!(await exists(notesPath)) || pair.length < 2) {
    throw new PrepError("not_found", `No drafts for "${name}" in ${draftsDir}.`);
  }
  const notes = await readFile(notesPath, "utf8");
  const todo = countUnconfirmed(notes);
  if (todo > 0 && !opts.force) {
    const lines = notes
      .split("\n")
      .flatMap((line, i) => (line.includes("[to confirm:") ? [i + 1] : []));
    throw new PrepError("unconfirmed", `${todo} "[to confirm: …]" marker(s) left to fill.`, lines);
  }

  const archived = await archiveLive((opts.now ?? (() => new Date()))());
  for (const entry of pair) await rename(join(draftsDir, entry), join(briefsDir, entry));
  await buildIndex();
  return { archived };
}

/**
 * Make an earlier, already-reviewed pair live again without a new draft:
 * the newest archived copy of `name` swaps places with the live pair.
 */
export async function activateNotes(
  name: string,
  opts: { now?: () => Date } = {},
): Promise<{ from: string; archived: string | null }> {
  const from = await latestArchived(name);
  if (!from) throw new PrepError("not_found", `No archived notes for "${name}".`);
  const pair = await pairIn(from, name);
  const archived = await archiveLive((opts.now ?? (() => new Date()))());
  for (const entry of pair) await rename(join(from, entry), join(briefsDir, entry));
  // Leave no empty timestamp folders behind.
  if ((await readdir(from)).length === 0) await rmdir(from);
  await buildIndex();
  return { from, archived };
}

// ---------------------------------------------------------------------------
// Reading and editing, for the Prep page
// ---------------------------------------------------------------------------

/** The draft notes for `name` and when they last changed, or null. */
export async function readDraft(
  name: string,
): Promise<{ notes: string; updated_at: string } | null> {
  try {
    const path = notesPathFor(name);
    const [notes, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    return { notes, updated_at: info.mtime.toISOString() };
  } catch {
    return null;
  }
}

/** Save your edits to a draft. Only an existing draft: this never starts one. */
export async function saveDraft(name: string, notes: string): Promise<void> {
  const path = notesPathFor(name);
  if (!(await exists(path))) throw new PrepError("not_found", `No draft notes for "${name}".`);
  const tmp = `${path}.tmp`;
  await writeFile(tmp, notes.endsWith("\n") ? notes : `${notes}\n`);
  await rename(tmp, path);
}

/** The live notes for `name`, or null if it isn't live. */
export async function readLive(name: string): Promise<string | null> {
  return readFile(join(briefsDir, `${name}${NOTES_SUFFIX}`), "utf8").catch(() => null);
}

/** The possible-clients list from the last draft, or null. */
export async function readCandidates(name: string): Promise<string | null> {
  return readFile(candidatesPathFor(name), "utf8").catch(() => null);
}

/** The brief saved with the draft (or the live pair), or null. */
export async function readBrief(name: string): Promise<string | null> {
  for (const dir of [draftsDir, briefsDir]) {
    const text = await readFile(join(dir, `${name}.md`), "utf8").catch(() => null);
    if (text !== null) return text;
  }
  return null;
}
