/**
 * Job applications as prep briefs.
 *
 * Reads the archive the Job Apply Workflow keeps on the same machine
 * (JOB_ARCHIVE_DIR, e.g. <n8n folder>/local-files/job-apply/archive), one
 * folder per approved application:
 *
 *   <year>/<date> <Company> - <Title>/
 *     application.json      the record: role, fit, status, recruiter details
 *     job-description.md    the advert, or for a recruiter role their message
 *     cv.md                 the CV as sent (folders archived from 22 Dec 2026)
 *
 * Read-only: nothing here writes to the archive. A brief is built fresh from
 * the folder each time you draft, so a client named later (Telegram /client
 * in Job Apply) is picked up by the next draft.
 *
 * Recruiter roles often keep the employer back. Their brief says so plainly,
 * and the prompt (ingest/notes.ts undisclosedClientAddendum) keeps any guess
 * at the employer out of the notes.
 */
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { JOB_SYSTEM_ADDENDUM, undisclosedClientAddendum } from "./notes.js";

// ---------------------------------------------------------------------------
// Types: the parts of application.json prep reads
// ---------------------------------------------------------------------------

export interface RecruiterInfo {
  client_disclosed: boolean;
  client: string;
  agency: string;
  recruiter_name: string;
  employment_type: string;
  pay: string;
  clearance: string;
  client_hints: string[];
  key_requirements: string[];
  /** When the client was named with /client, if it was. */
  client_named_at?: string;
}

export interface JobApplication {
  job_key: string;
  /** Relative to the archive root: "2026/2026-12-19 Acme - ML Engineer". */
  folder: string;
  title: string;
  company: string;
  location: string;
  remote_type: string | null;
  salary_text: string | null;
  url: string | null;
  score: number | null;
  one_line_pitch: string;
  matched_skills: string[];
  gaps: string[];
  status: string;
  approved_at: string;
  adjacent_claimed: string[];
  jd_md: string;
  cv_md: string | null;
  recruiter: RecruiterInfo | null;
}

// ---------------------------------------------------------------------------
// Parsing (by hand: this repo has no schema library, and only a few fields matter)
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown, fallback = ""): string => (typeof v === "string" ? v : fallback);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

/** A safe file name inside the folder, or null (no paths, no hidden files). */
const fileName = (v: unknown): string | null =>
  typeof v === "string" && /^[^/\\]+$/.test(v) && !v.startsWith(".") ? v : null;

/**
 * application.json → JobApplication, or null if it isn't one. `folder` comes
 * from where the file was found, never from its contents.
 */
export function parseApplication(raw: unknown, folder: string): JobApplication | null {
  if (!isObj(raw) || !isObj(raw.job) || !isObj(raw.files)) return null;
  const key = str(raw.job_key);
  if (!/^[a-f0-9]{40}$/.test(key)) return null;
  const jd = fileName(raw.files.jd_md);
  if (!jd) return null;
  const fit = isObj(raw.fit) ? raw.fit : {};
  const r = isObj(raw.recruiter) ? raw.recruiter : null;
  return {
    job_key: key,
    folder,
    title: str(raw.job.title, "Untitled role"),
    company: str(raw.job.company),
    location: str(raw.job.location),
    remote_type: strOrNull(raw.job.remote_type),
    salary_text: strOrNull(raw.job.salary_text),
    url: strOrNull(raw.job.url),
    score: typeof raw.score === "number" ? raw.score : null,
    one_line_pitch: str(fit.one_line_pitch),
    matched_skills: strings(fit.matched_skills),
    gaps: strings(fit.gaps),
    status: str(raw.status, "approved"),
    approved_at: str(raw.approved_at),
    adjacent_claimed: strings(raw.adjacent_claimed),
    jd_md: jd,
    cv_md: fileName(raw.files.cv_md),
    recruiter: r
      ? {
          client_disclosed: r.client_disclosed === true,
          client: str(r.client),
          agency: str(r.agency),
          recruiter_name: str(r.recruiter_name),
          employment_type: str(r.employment_type),
          pay: str(r.pay),
          clearance: str(r.clearance),
          client_hints: strings(r.client_hints),
          key_requirements: strings(r.key_requirements),
          ...(typeof r.client_named_at === "string" ? { client_named_at: r.client_named_at } : {}),
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Listing the archive
// ---------------------------------------------------------------------------

/** Every readable application, newest approval first. Unreadable folders are skipped. */
export async function listApplications(root: string): Promise<JobApplication[]> {
  const out: JobApplication[] = [];
  const years = (await readdir(root).catch(() => [] as string[])).filter((y) => /^\d{4}$/.test(y));
  for (const year of years) {
    for (const name of await readdir(join(root, year)).catch(() => [] as string[])) {
      const folder = `${year}/${name}`;
      try {
        const raw = JSON.parse(await readFile(join(root, folder, "application.json"), "utf8"));
        const app = parseApplication(raw, folder);
        if (app) out.push(app);
      } catch {
        // Not an application folder, or one being written right now.
      }
    }
  }
  return out.sort((a, b) => b.approved_at.localeCompare(a.approved_at));
}

/** The advert and the CV as sent, read from the application's folder. */
export async function readApplicationFiles(
  root: string,
  app: JobApplication,
): Promise<{ jd: string; cv: string | null }> {
  const dir = join(root, app.folder);
  const jd = await readFile(join(dir, app.jd_md), "utf8");
  const cv = app.cv_md ? await readFile(join(dir, app.cv_md), "utf8").catch(() => null) : null;
  return { jd, cv };
}

// ---------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------

/** One stable name per application, used for its drafts, notes and run record. */
export function prepName(jobKey: string): string {
  return `job-${jobKey.slice(0, 12)}`;
}

/** True while a recruiter role's employer is still unnamed. */
export function isUndisclosed(app: JobApplication): boolean {
  return app.recruiter !== null && !app.recruiter.client_disclosed;
}

/** "the client (via Hays)", or the company. */
export function employerLabel(app: JobApplication): string {
  if (!isUndisclosed(app)) return app.company;
  const agency = app.recruiter?.agency;
  return agency ? `the client (via ${agency})` : "the client";
}

/** Push every Markdown heading down two levels, so a file nests under a "## " section. */
export function nestHeadings(markdown: string): string {
  return markdown.replace(/^(#{1,4}) /gm, (_m, hashes: string) => `${hashes}## `);
}

/**
 * The brief Claude researches from: the role, the fit, what a recruiter said,
 * the advert and the CV as sent. Plain Markdown with one "## " per part, so
 * once published it chunks and retrieves like the rest of the corpus.
 */
export function buildJobBrief(app: JobApplication, jd: string, cv: string | null): string {
  const r = app.recruiter;
  const employer = employerLabel(app);
  const line = (label: string, value: string | null | undefined) =>
    value ? `- ${label}: ${value}` : null;
  const parts: (string | null)[] = [
    `# ${app.title} at ${employer}: job application brief`,
    "",
    `## The ${app.title} role`,
    "",
    line("Role", app.title),
    isUndisclosed(app)
      ? "- Employer: not named by the recruiter yet. Don't name or guess it."
      : line("Employer", app.company),
    r?.client_disclosed && r.client_named_at
      ? `- The recruiter named the client after first contact. Where the advert or message below says the client isn't named, ignore that: it is ${r.client}.`
      : null,
    line("Agency", r?.agency),
    line("Location", app.location),
    line("Working pattern", app.remote_type),
    line("Pay", app.salary_text || r?.pay),
    line("Contract", r && r.employment_type !== "unknown" ? r.employment_type : null),
    line("Clearance", r?.clearance),
    line("Application status", `${app.status} (approved ${app.approved_at.slice(0, 10)})`),
    line("Advert", app.url),
    "",
  ];

  if (app.one_line_pitch || app.matched_skills.length > 0 || app.gaps.length > 0) {
    parts.push(
      `## Why the ${app.title} role scored as a fit`,
      "",
      line("Pitch", app.one_line_pitch),
      line("Matched skills", app.matched_skills.join(", ")),
      line("Gaps noted when scoring", app.gaps.join("; ")),
      "",
    );
  }

  if (r) {
    parts.push(
      `## What the recruiter told me about the ${app.title} role`,
      "",
      line("Recruiter", [r.recruiter_name, r.agency].filter(Boolean).join(", ")),
      line("About the client", r.client_hints.join("; ")),
      line("What they asked for", r.key_requirements.join("; ")),
      "",
    );
  }

  parts.push(
    r ? `## The recruiter's message about the ${app.title} role` : `## The ${app.title} advert`,
    "",
    nestHeadings(jd.trim()),
    "",
  );

  if (cv) {
    parts.push(`## The CV I sent for the ${app.title} role`, "", nestHeadings(cv.trim()), "");
  }
  if (app.adjacent_claimed.length > 0) {
    parts.push(
      "## Tools my CV lists through related experience",
      "",
      ...app.adjacent_claimed.map((t) => `- ${t}`),
      "",
    );
  }
  return `${parts
    .filter((p) => p !== null)
    .join("\n")
    .trim()}\n`;
}

/** Extra system prompt for this application: always the job rules, plus the unnamed-client rules. */
export function jobSystemAddendum(app: JobApplication): string {
  return isUndisclosed(app)
    ? `${JOB_SYSTEM_ADDENDUM}\n\n${undisclosedClientAddendum(app.title)}`
    : JOB_SYSTEM_ADDENDUM;
}
