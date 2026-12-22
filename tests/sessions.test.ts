/**
 * Session logs (src/sessions.ts): the ID check that keeps an ID from becoming
 * a path, the Markdown each question becomes, and the file it's appended to.
 */
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type SessionTurn,
  formatTurn,
  isSessionId,
  makeSessionLog,
  sessionHeader,
} from "../src/sessions.js";

const ID = "2026-12-22-140512-k3f9";
const AT = new Date(2026, 11, 22, 14, 5);

function turn(overrides: Partial<SessionTurn> = {}): SessionTurn {
  return {
    question: "Tell me  about\nyourself.",
    answer: "I'm a control engineer.\n",
    via: "spoken",
    interrupted: false,
    sources: [{ source: "data/portfolio/resume.md", section: "Profile" }],
    at: AT,
    ...overrides,
  };
}

describe("isSessionId", () => {
  it("accepts only the page's ID shape", () => {
    expect(isSessionId(ID)).toBe(true);
    for (const bad of ["", "../../etc/passwd", "2026-12-22-140512", `${ID}/x`, 42, undefined]) {
      expect(isSessionId(bad)).toBe(false);
    }
  });
});

describe("formatting", () => {
  it("makes each question one heading, then the answer and a meta line", () => {
    expect(formatTurn(turn())).toBe(
      "\n## Tell me about yourself.\n\nI'm a control engineer.\n\n_14:05 · spoken · from resume.md › Profile_\n",
    );
  });

  it("marks an interrupted answer", () => {
    expect(formatTurn(turn({ interrupted: true, sources: [] }))).toContain(
      "_14:05 · spoken · interrupted_",
    );
  });

  it("names the live notes in the header", () => {
    expect(sessionHeader(AT, ["job-abc"])).toBe(
      "# Interview session, 22/12/2026, 14:05\n\nLive notes: job-abc\n",
    );
    expect(sessionHeader(AT, [])).toContain("Live notes: none");
  });
});

describe("makeSessionLog", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  it("writes the header once, then appends each question", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "sessions-")), "sessions");
    dirs.push(dir);
    const log = makeSessionLog({ dir, liveNotes: async () => ["job-abc"] });
    await log.record(ID, turn());
    await log.record(ID, turn({ question: "Why this role?", answer: "Because…" }));
    const text = await readFile(join(dir, `${ID}.md`), "utf8");
    expect(text.match(/^# Interview session/gm)).toHaveLength(1);
    expect(text).toContain("## Tell me about yourself.");
    expect(text.indexOf("## Why this role?")).toBeGreaterThan(text.indexOf("## Tell me"));
  });

  it("ignores a missing or bad session ID and an empty answer", async () => {
    const dir = join(await mkdtemp(join(tmpdir(), "sessions-")), "sessions");
    dirs.push(dir);
    const log = makeSessionLog({ dir, liveNotes: async () => [] });
    await log.record(undefined, turn());
    await log.record("../escape", turn());
    await log.record(ID, turn({ answer: "  " }));
    expect(await readdir(dir).catch(() => [])).toEqual([]);
  });

  it("never throws: a write error is only reported", async () => {
    const root = await mkdtemp(join(tmpdir(), "sessions-"));
    dirs.push(root);
    // A file where the folder should be: mkdir fails with ENOTDIR.
    await writeFile(join(root, "blocked"), "");
    const errors: unknown[] = [];
    const log = makeSessionLog({
      dir: join(root, "blocked", "sessions"),
      liveNotes: async () => [],
      onError: (e) => errors.push(e),
    });
    await expect(log.record(ID, turn())).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });
});
