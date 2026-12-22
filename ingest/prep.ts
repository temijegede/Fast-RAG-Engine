/**
 * Prep: turn any brief into reviewed, first-person notes in the index.
 *
 *   npm run prep -- <path/to/brief.md>      draft notes (one billed Claude call)
 *   npm run prep -- --job <job key>         the same, for a job application in
 *                                           the Job Apply archive (JOB_ARCHIVE_DIR)
 *   npm run prep -- --publish <name>        move the reviewed pair into the index
 *   npm run prep -- --activate <name>       make an earlier pair live again
 *
 * Step 1 saves the brief in data/drafts/ and asks Claude (with web search) to
 * research what the brief mentions and write notes linking it to your corpus,
 * saved as data/drafts/<name>.notes.md. Nothing is indexed yet: you read and
 * edit the notes first, filling every "[to confirm: …]" marker.
 *
 * Step 2 moves whatever is in data/briefs/ to data/archive/<timestamp>/, moves
 * the brief and its notes into data/briefs/, and rebuilds the index, so only
 * one brief is ever live and older ones stop showing up in answers.
 *
 * Add --force to either step to overwrite existing notes / publish despite
 * unconfirmed markers. The steps themselves live in ingest/prep-core.ts,
 * shared with the Prep page.
 */
import { readFile } from "node:fs/promises";
import { extname, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { config } from "../src/config.js";
import {
  buildJobBrief,
  isUndisclosed,
  jobSystemAddendum,
  listApplications,
  prepName,
  readApplicationFiles,
} from "./jobs.js";
import { CONFIRM_MARKER, stemOf } from "./notes.js";
import {
  type DraftOptions,
  PrepError,
  activateNotes,
  candidatesPathFor,
  draftNotes,
  notesPathFor,
  publishNotes,
} from "./prep-core.js";

// ---------------------------------------------------------------------------
// Drafting
// ---------------------------------------------------------------------------

/** Draft from a brief file anywhere on disk. */
async function draftFile(briefPath: string, force: boolean): Promise<void> {
  // A brief left in an indexed folder would be indexed twice once published.
  const indexed = config.corpus.sources.find(
    (dir) => !relative(resolve(dir), resolve(briefPath)).startsWith(".."),
  );
  if (indexed) {
    console.warn(
      `Note: ${briefPath} is inside ${indexed}, which is indexed. Consider removing it.`,
    );
  }
  await draft({
    name: stemOf(briefPath),
    brief: await readFile(briefPath, "utf8"),
    briefExt: extname(briefPath) || ".md",
    force,
  });
}

/** Draft for one job application, by its key (or the first 6+ characters of it). */
async function draftJob(keyArg: string, force: boolean): Promise<void> {
  const root = config.jobs.archiveDir;
  if (!root) throw new Error("Set JOB_ARCHIVE_DIR in .env to the Job Apply archive folder.");
  const key = keyArg.toLowerCase();
  if (!/^[a-f0-9]{6,40}$/.test(key)) throw new Error(`"${keyArg}" isn't a job key.`);
  const matches = (await listApplications(root)).filter((a) => a.job_key.startsWith(key));
  if (matches.length !== 1) {
    throw new Error(
      matches.length === 0
        ? `No application in ${root} has a key starting ${key}.`
        : `${key} matches ${matches.length} applications: give more characters.`,
    );
  }
  const app = matches[0];
  const { jd, cv } = await readApplicationFiles(root, app);
  if (!cv) console.warn("Note: no cv.md in this folder (archived before 22 Dec 2026).");
  console.log(`${app.title} · ${app.company}${isUndisclosed(app) ? " (client not named)" : ""}`);
  await draft({
    name: prepName(app.job_key),
    brief: buildJobBrief(app, jd, cv),
    systemAddendum: jobSystemAddendum(app),
    force,
    meta: { job_key: app.job_key, client_disclosed: !isUndisclosed(app) },
  });
}

async function draft(opts: DraftOptions): Promise<void> {
  console.log(`Drafting notes for "${opts.name}" with ${config.prep.model}…`);
  const result = await draftNotes({
    ...opts,
    onSearch: (q) => console.log(`  searching: ${q}`),
  });
  const { usage } = result;
  const cost = result.cost_usd === null ? "" : ` (about $${result.cost_usd.toFixed(2)})`;
  console.log(
    `Used ${usage.input} input + ${usage.output} output tokens and ${usage.searches} web search(es)${cost}.`,
  );
  if (result.sources.length > 0) {
    console.log("\nSources cited:");
    for (const s of result.sources) console.log(`  ${s.title} — ${s.url}`);
  }
  if (result.candidates) {
    console.log(`\nPossible clients (not indexed): ${candidatesPathFor(opts.name)}`);
  }
  console.log(`\nWrote ${notesPathFor(opts.name)}`);
  console.log(
    result.todo > 0
      ? `Fill the ${result.todo} "${CONFIRM_MARKER} …]" marker(s), check every claim, then run:`
      : "Check every claim, then run:",
  );
  console.log(`  npm run prep -- --publish "${opts.name}"`);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage:
  npm run prep -- <path/to/brief.md> [--force]   draft notes for review
  npm run prep -- --job <job key> [--force]      draft notes for a Job Apply application
  npm run prep -- --publish <name> [--force]     index the reviewed brief and notes
  npm run prep -- --activate <name>              make an earlier brief live again`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      publish: { type: "boolean", default: false },
      activate: { type: "boolean", default: false },
      job: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });

  const modes = [values.publish, values.activate, values.job].filter(Boolean).length;
  if (values.help || positionals.length !== 1 || modes > 1) {
    console.log(USAGE);
    process.exit(values.help ? 0 : 1);
  }
  const [arg] = positionals;

  // Accept "acme", "acme.md" or a drafts path for --publish and --activate.
  if (values.publish) {
    const name = stemOf(arg);
    console.log(`Publishing "${name}" and rebuilding the index…`);
    const { archived } = await publishNotes(name, { force: values.force });
    if (archived) console.log(`Archived the previous brief to ${archived}`);
    console.log(`Published "${name}".`);
  } else if (values.activate) {
    const { from } = await activateNotes(stemOf(arg));
    console.log(`Made the notes from ${from} live again.`);
  } else if (values.job) {
    await draftJob(arg, values.force);
  } else {
    await draftFile(arg, values.force);
  }
}

main().catch((err) => {
  if (err instanceof PrepError && err.code === "unconfirmed") {
    for (const n of err.lines) console.error(`  line ${n}`);
    console.error(`${err.message} (or use --force)`);
  } else {
    console.error(err instanceof Error ? err.message : err);
  }
  process.exit(1);
});
