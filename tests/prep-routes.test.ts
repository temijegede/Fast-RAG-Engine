/**
 * The Prep page's API (src/prep-routes.ts). The prep steps that touch
 * data/ and Claude (ingest/prep-core.ts) are replaced with fakes, so these
 * tests never bill, never write to data/ and never rebuild the index. The
 * Job Apply archive is a temporary folder of made-up applications.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/rag.js", () => ({ resetTable: vi.fn() }));
vi.mock("../ingest/prep-core.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../ingest/prep-core.js")>();
  return {
    // Keep the real PrepError, so instanceof works in the routes.
    PrepError: real.PrepError,
    draftNotes: vi.fn(),
    publishNotes: vi.fn(),
    activateNotes: vi.fn(),
    readDraft: vi.fn(async () => null),
    saveDraft: vi.fn(),
    readLive: vi.fn(async () => null),
    readCandidates: vi.fn(async () => null),
    readRun: vi.fn(async () => null),
    liveNames: vi.fn(async () => []),
    latestArchived: vi.fn(async () => null),
  };
});

const core = await import("../ingest/prep-core.js");
const { resetTable } = await import("../src/rag.js");
const { registerPrepRoutes } = await import("../src/prep-routes.js");

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const KEY = "c".repeat(40);
const NAME = "job-cccccccccccc";
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "prep-routes-"));
  const folder = join(root, "2026", "2026-12-22 Undisclosed client (via Hays) - RL Engineer");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "job-description.md"), "Role from a recruiter's message.");
  await writeFile(join(folder, "cv.md"), "# CV: Test Person\n");
  await writeFile(
    join(folder, "application.json"),
    JSON.stringify({
      job_key: KEY,
      job: { title: "RL Engineer", company: "Undisclosed client (via Hays)", location: "London" },
      fit: {},
      status: "approved",
      approved_at: "2026-12-22T10:00:00Z",
      files: { jd_md: "job-description.md", cv_md: "cv.md" },
      adjacent_claimed: [],
      recruiter: {
        client_disclosed: false,
        client: "",
        agency: "Hays",
        client_hints: ["humanoids"],
      },
    }),
  );
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  vi.mocked(core.draftNotes).mockReset();
  vi.mocked(core.publishNotes).mockReset();
  vi.mocked(core.readDraft).mockResolvedValue(null);
});

async function app(allowedLogins: string[] = []): Promise<FastifyInstance> {
  const a = Fastify({ logger: false });
  registerPrepRoutes(a, { archiveDir: root, allowedLogins });
  await a.ready();
  return a;
}

const json = { "content-type": "application/json" };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("GET /api/prep", () => {
  it("lists the archive's applications with their prep state", async () => {
    const res = await (await app()).inject({ method: "GET", url: "/api/prep" });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.archive_configured).toBe(true);
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0]).toMatchObject({
      job_key: KEY,
      name: NAME,
      title: "RL Engineer",
      employer: "the client (via Hays)",
      has_cv: true,
      draft: null,
      live: false,
      client_named_since_draft: false,
    });
  });

  it("flags nothing while the client is still unnamed", async () => {
    vi.mocked(core.readRun).mockResolvedValueOnce({
      name: NAME,
      finished_at: "2026-12-22T11:00:00Z",
      model: "claude-opus-5-5",
      usage: { input: 1, output: 1, searches: 0 },
      cost_usd: 0.4,
      sources: [],
      todo: 0,
      meta: { client_disclosed: false },
    });
    const res = await (await app()).inject({ method: "GET", url: "/api/prep" });
    // Drafted with the client unnamed, and still unnamed: nothing new to research.
    expect(res.json().jobs[0].client_named_since_draft).toBe(false);
  });
});

describe("guards", () => {
  it("answers only allowed Tailscale logins when a list is set", async () => {
    const a = await app(["me@example.com"]);
    expect((await a.inject({ method: "GET", url: "/api/prep" })).statusCode).toBe(403);
    const ok = await a.inject({
      method: "GET",
      url: "/api/prep",
      headers: { "tailscale-user-login": "Me@Example.com" },
    });
    expect(ok.statusCode).toBe(200);
  });

  it("refuses a change not sent as JSON, so another site's form can't start a draft", async () => {
    const res = await (await app()).inject({
      method: "POST",
      url: `/api/prep/${KEY}/draft`,
      headers: { "content-type": "text/plain" },
      payload: "{}",
    });
    expect(res.statusCode).toBe(415);
    expect(core.draftNotes).not.toHaveBeenCalled();
  });

  it("404s an unknown or malformed key", async () => {
    const a = await app();
    expect((await a.inject({ method: "GET", url: `/api/prep/${"d".repeat(40)}` })).statusCode).toBe(
      404,
    );
    expect((await a.inject({ method: "GET", url: "/api/prep/..%2F..%2Fetc" })).statusCode).toBe(
      404,
    );
  });
});

describe("drafting", () => {
  it("starts in the background with the job brief and the unnamed-client rules, then shows progress", async () => {
    let finish: () => void = () => {};
    vi.mocked(core.draftNotes).mockImplementation(async (opts) => {
      opts.onSearch?.("humanoid robotics start-up London");
      await new Promise<void>((r) => {
        finish = r;
      });
      return {} as Awaited<ReturnType<typeof core.draftNotes>>;
    });
    const a = await app();
    const res = await a.inject({
      method: "POST",
      url: `/api/prep/${KEY}/draft`,
      headers: json,
      payload: {},
    });
    expect(res.statusCode).toBe(202);

    const opts = vi.mocked(core.draftNotes).mock.calls[0][0];
    expect(opts.name).toBe(NAME);
    expect(opts.brief).toContain("Employer: not named by the recruiter yet");
    expect(opts.brief).toContain("# CV: Test Person");
    expect(opts.systemAddendum).toContain("Never name, guess or hint at a specific employer");
    expect(opts.meta).toEqual({ job_key: KEY, client_disclosed: false });

    const during = (await a.inject({ method: "GET", url: `/api/prep/${KEY}` })).json();
    expect(during.progress).toMatchObject({
      state: "running",
      searches: ["humanoid robotics start-up London"],
    });

    // A second draft while one runs is refused, and nothing is billed for it.
    const again = await a.inject({
      method: "POST",
      url: `/api/prep/${KEY}/draft`,
      headers: json,
      payload: {},
    });
    expect(again.statusCode).toBe(409);
    expect(core.draftNotes).toHaveBeenCalledTimes(1);

    finish();
    await vi.waitFor(async () => {
      const after = (await a.inject({ method: "GET", url: `/api/prep/${KEY}` })).json();
      expect(after.progress).toBeNull();
    });
  });

  it("won't replace a draft you may have edited unless asked", async () => {
    vi.mocked(core.readDraft).mockResolvedValue({
      notes: "## x",
      updated_at: "2026-12-22T12:00:00Z",
    });
    const res = await (await app()).inject({
      method: "POST",
      url: `/api/prep/${KEY}/draft`,
      headers: json,
      payload: {},
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe("notes_exist");
    expect(core.draftNotes).not.toHaveBeenCalled();
  });

  it("reports a failed draft on the next poll", async () => {
    vi.mocked(core.draftNotes).mockRejectedValue(new core.PrepError("failed", "Claude declined"));
    const a = await app();
    await a.inject({ method: "POST", url: `/api/prep/${KEY}/draft`, headers: json, payload: {} });
    await vi.waitFor(async () => {
      const after = (await a.inject({ method: "GET", url: `/api/prep/${KEY}` })).json();
      expect(after.progress).toMatchObject({ state: "failed", error: "Claude declined" });
    });
  });
});

describe("editing and publishing", () => {
  it("saves edits and counts the markers left", async () => {
    const res = await (await app()).inject({
      method: "PUT",
      url: `/api/prep/${KEY}/notes`,
      headers: json,
      payload: { notes: "## A\n[to confirm: why]\n" },
    });
    expect(res.json()).toEqual({ saved: true, todo: 1 });
    expect(core.saveDraft).toHaveBeenCalledWith(NAME, "## A\n[to confirm: why]\n");
  });

  it("passes publish's refusal back, then publishes when forced and refreshes search", async () => {
    vi.mocked(core.publishNotes).mockRejectedValueOnce(
      new core.PrepError("unconfirmed", "2 marker(s) left", [3, 9]),
    );
    const a = await app();
    const refused = await a.inject({
      method: "POST",
      url: `/api/prep/${KEY}/publish`,
      headers: json,
      payload: {},
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "unconfirmed", lines: [3, 9] });

    vi.mocked(core.publishNotes).mockResolvedValueOnce({ archived: "data/archive/x" });
    const ok = await a.inject({
      method: "POST",
      url: `/api/prep/${KEY}/publish`,
      headers: json,
      payload: { force: true },
    });
    expect(ok.json()).toEqual({ published: true, archived: true });
    expect(core.publishNotes).toHaveBeenLastCalledWith(NAME, { force: true });
    expect(resetTable).toHaveBeenCalled();
  });
});
