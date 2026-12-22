/**
 * Job applications as prep briefs (ingest/jobs.ts): reading the Job Apply
 * archive, and the brief and prompt rules built from one application,
 * especially for a recruiter role whose employer isn't named.
 *
 * All data here is made up.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildJobBrief,
  employerLabel,
  isUndisclosed,
  jobSystemAddendum,
  listApplications,
  nestHeadings,
  parseApplication,
  prepName,
} from "../ingest/jobs.js";
import { extractCandidates } from "../ingest/notes.js";
import { estimateCost } from "../ingest/prep-core.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const KEY = "a".repeat(40);
const RKEY = "b".repeat(40);

/** application.json as Job Apply writes it (the fields prep reads, plus some it doesn't). */
function record(overrides: Record<string, unknown> = {}) {
  return {
    job_key: KEY,
    folder: "ignored/when/read",
    job: {
      title: "Machine Learning Engineer",
      company: "Acme Energy",
      location: "Warwick",
      url: "https://jobs.example/acme/1",
      source: "greenhouse",
      remote_type: "hybrid",
      salary_text: "£70,000",
    },
    score: 82,
    fit: {
      one_line_pitch: "Production ML for energy systems.",
      matched_skills: ["Python", "forecasting"],
      gaps: ["Azure ML"],
    },
    approved_at: "2026-12-19T10:00:00Z",
    status: "applied",
    files: {
      cv: "CV.pdf",
      letter: "Letter.pdf",
      jd_pdf: "job-description.pdf",
      jd_md: "job-description.md",
      cv_md: "cv.md",
    },
    adjacent_claimed: ["Azure ML"],
    email: { to: null, subject: "s", body: "b" },
    ...overrides,
  };
}

const recruiter = (overrides: Record<string, unknown> = {}) => ({
  job_key: RKEY,
  received_at: "2026-12-22T09:00:00Z",
  client_disclosed: false,
  client: "",
  agency: "Hays",
  recruiter_name: "Jane Smith",
  recruiter_email: "jane@hays.example",
  employment_type: "permanent",
  pay: "£90k",
  clearance: "",
  client_hints: ["London humanoid robotics start-up", "raised $250M"],
  key_requirements: ["RL for locomotion", "whole-body control"],
  message: "Hi, I have a role…",
  prompt_version: "recruiter@v1",
  ...overrides,
});

function recruiterRecord(brief = recruiter()) {
  return record({
    job_key: RKEY,
    job: {
      title: "Senior RL Engineer",
      company: "Undisclosed client (via Hays)",
      location: "London",
      url: null,
      source: "recruiter",
      remote_type: "hybrid",
      salary_text: null,
    },
    files: { cv: "CV.pdf", letter: null, jd_pdf: "j.pdf", jd_md: "job-description.md" },
    adjacent_claimed: [],
    approved_at: "2026-12-22T10:00:00Z",
    recruiter: brief,
  });
}

const JD = "# Machine Learning Engineer\n\nBuild forecasting models.\n## Requirements\nPython.";
const CV = "# CV: Test Person\n\n## Profile\n\nEngineer.\n";

// ---------------------------------------------------------------------------
// Parsing and listing
// ---------------------------------------------------------------------------

describe("parseApplication", () => {
  it("reads the fields prep needs, taking the folder from where it was found", () => {
    const app = parseApplication(record(), "2026/2026-12-19 Acme Energy - MLE");
    expect(app).toMatchObject({
      job_key: KEY,
      folder: "2026/2026-12-19 Acme Energy - MLE",
      title: "Machine Learning Engineer",
      company: "Acme Energy",
      cv_md: "cv.md",
      recruiter: null,
    });
  });

  it("rejects a bad key, and file names that are paths", () => {
    expect(parseApplication(record({ job_key: "nope" }), "f")).toBeNull();
    const files = { ...record().files, jd_md: "../../etc/passwd" };
    expect(parseApplication(record({ files }), "f")).toBeNull();
    const cv = parseApplication(record({ files: { ...files, jd_md: "jd.md", cv_md: ".x" } }), "f");
    expect(cv?.cv_md).toBeNull();
    expect(parseApplication("not an object", "f")).toBeNull();
  });
});

describe("listApplications", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("lists every readable folder, newest approval first, skipping broken ones", async () => {
    const root = await mkdtemp(join(tmpdir(), "jobs-"));
    dirs.push(root);
    const put = async (folder: string, content: string) => {
      await mkdir(join(root, folder), { recursive: true });
      await writeFile(join(root, folder, "application.json"), content);
    };
    await put("2026/a", JSON.stringify(record()));
    await put("2026/b", JSON.stringify(recruiterRecord()));
    await put("2026/broken", "{");
    await mkdir(join(root, "not-a-year"));
    const apps = await listApplications(root);
    expect(apps.map((a) => a.job_key)).toEqual([RKEY, KEY]);
    expect(await listApplications(join(root, "missing"))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The brief
// ---------------------------------------------------------------------------

describe("buildJobBrief", () => {
  it("has the role, the fit, the advert and the CV as sent, headings nested", () => {
    const app = parseApplication(record(), "f");
    if (!app) throw new Error("fixture");
    const brief = buildJobBrief(app, JD, CV);
    expect(brief).toMatch(/^# Machine Learning Engineer at Acme Energy: job application brief/);
    expect(brief).toContain("- Employer: Acme Energy");
    expect(brief).toContain("- Gaps noted when scoring: Azure ML");
    expect(brief).toContain("## The Machine Learning Engineer advert");
    // The advert's own headings sit under the brief's "## " sections.
    expect(brief).toContain("### Machine Learning Engineer");
    expect(brief).toContain("#### Requirements");
    expect(brief).toContain("## The CV I sent for the Machine Learning Engineer role");
    expect(brief).toContain("## Tools my CV lists through related experience\n\n- Azure ML");
    expect(brief).not.toContain("recruiter");
  });

  it("never names an employer for a recruiter role with no client named", () => {
    const app = parseApplication(recruiterRecord(), "f");
    if (!app) throw new Error("fixture");
    expect(isUndisclosed(app)).toBe(true);
    expect(employerLabel(app)).toBe("the client (via Hays)");
    const brief = buildJobBrief(app, "Role from a recruiter's message.", null);
    expect(brief).toMatch(/^# Senior RL Engineer at the client \(via Hays\)/);
    expect(brief).toContain("Employer: not named by the recruiter yet. Don't name or guess it.");
    expect(brief).toContain("- About the client: London humanoid robotics start-up; raised $250M");
    expect(brief).toContain("## The recruiter's message about the Senior RL Engineer role");
    expect(brief).not.toContain("Undisclosed client");
    // The recruiter's email isn't needed for prep, so it stays out of the brief.
    expect(brief).not.toContain("jane@hays.example");

    const system = jobSystemAddendum(app);
    expect(system).toContain("Never name, guess or hint at a specific employer");
    expect(system).toContain("## About the client behind the Senior RL Engineer role");
    expect(system).toContain("<candidates>");
  });

  it("uses the client once the recruiter has named it, over the older message", () => {
    const brief = recruiter({
      client_disclosed: true,
      client: "Humanoid Robotics Ltd",
      client_named_at: "2026-12-23T09:00:00Z",
    });
    const app = parseApplication(
      {
        ...recruiterRecord(brief),
        job: { ...recruiterRecord().job, company: "Humanoid Robotics Ltd" },
      },
      "f",
    );
    if (!app) throw new Error("fixture");
    expect(isUndisclosed(app)).toBe(false);
    const text = buildJobBrief(app, "Client: not named by the recruiter.", null);
    expect(text).toContain("- Employer: Humanoid Robotics Ltd");
    expect(text).toContain("ignore that: it is Humanoid Robotics Ltd.");
    expect(jobSystemAddendum(app)).not.toContain("Never name");
  });
});

describe("small helpers", () => {
  it("names a job's prep files by its key", () => {
    expect(prepName(KEY)).toBe("job-aaaaaaaaaaaa");
  });

  it("nests headings two levels down, leaving other lines alone", () => {
    expect(nestHeadings("# A\ntext #1\n## B")).toBe("### A\ntext #1\n#### B");
  });

  it("reads the possible-clients block", () => {
    expect(extractCandidates("<notes>x</notes>\n<candidates>\n- Acme\n</candidates>")).toBe(
      "- Acme\n",
    );
    expect(extractCandidates("<notes>x</notes>")).toBeNull();
  });

  it("estimates a draft's cost from list prices", () => {
    // 50k in × $4/M + 8k out × $20/M + 8 searches × $0.01 = 0.20 + 0.16 + 0.08
    expect(estimateCost("claude-opus-5-5", { input: 50_000, output: 8_000, searches: 8 })).toBe(
      0.44,
    );
    expect(estimateCost("some-other-model", { input: 1, output: 1, searches: 0 })).toBeNull();
  });
});
