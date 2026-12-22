/**
 * The Prep page's API: interview notes for the job applications in the Job
 * Apply archive (config.jobs.archiveDir), from your phone.
 *
 *   GET  /api/prep                  every application, with its prep state
 *   GET  /api/prep/:key             one: draft or live notes, possible clients, the run
 *   POST /api/prep/:key/draft       start a draft in the background {force?}  → 202
 *   PUT  /api/prep/:key/notes       save your edits to the draft {notes}
 *   POST /api/prep/:key/publish     index the reviewed draft {force?}
 *   POST /api/prep/:key/activate    make the newest archived notes live again
 *
 * The page itself is public/prep.html. Drafting is one billed Opus call with
 * web search, the same as `npm run prep -- --job <key>` (ingest/prep-core.ts),
 * and runs in the background because it takes a minute or more: the page
 * polls GET /api/prep/:key for progress. One draft runs at a time.
 *
 * Who can use it: every device on your tailnet, like the rest of the app,
 * narrowed to PREP_ALLOWED_LOGINS when set (`tailscale serve` adds the
 * Tailscale-User-Login header). Every change must be sent as JSON, which a
 * page on another site can't do without a CORS preflight this app never
 * answers, so a link or form elsewhere can't start a billed draft.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  type JobApplication,
  buildJobBrief,
  employerLabel,
  isUndisclosed,
  jobSystemAddendum,
  listApplications,
  prepName,
  readApplicationFiles,
} from "../ingest/jobs.js";
import { countUnconfirmed } from "../ingest/notes.js";
import * as core from "../ingest/prep-core.js";
import { config } from "./config.js";
import { resetTable } from "./rag.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PrepDeps {
  archiveDir: string;
  allowedLogins: string[];
  /** Replaced in tests. */
  draft?: typeof core.draftNotes;
}

/** A draft in progress, or the last one that failed. Successful runs are on disk. */
interface Running {
  name: string;
  job_key: string;
  state: "running" | "failed";
  started_at: string;
  searches: string[];
  error?: string;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerPrepRoutes(app: FastifyInstance, deps: PrepDeps): void {
  const draft = deps.draft ?? core.draftNotes;
  const runs = new Map<string, Running>();
  /** Publishing and making live rebuild the index: one at a time. */
  let indexing = false;

  // -------------------------------------------------------------------------
  // Guards: who may call, and changes only as JSON
  // -------------------------------------------------------------------------
  app.addHook("onRequest", async (request, reply) => {
    if (!request.url.startsWith("/api/prep")) return;
    if (deps.allowedLogins.length > 0) {
      const login = String(request.headers["tailscale-user-login"] ?? "").toLowerCase();
      if (!deps.allowedLogins.includes(login)) {
        return reply.code(403).send({ error: "not allowed" });
      }
    }
    if (request.method !== "GET" && !isJson(request)) {
      return reply.code(415).send({ error: "send JSON" });
    }
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------
  async function applications(): Promise<JobApplication[]> {
    return deps.archiveDir ? listApplications(deps.archiveDir) : [];
  }

  /** The application for :key, or a 404 sent. */
  async function find(request: FastifyRequest, reply: FastifyReply) {
    const key = (request.params as { key: string }).key;
    const app = /^[a-f0-9]{40}$/.test(key)
      ? (await applications()).find((a) => a.job_key === key)
      : undefined;
    if (!app) {
      reply.code(404).send({ error: "no such application" });
      return null;
    }
    return app;
  }

  async function summary(app: JobApplication, live: string[]) {
    const name = prepName(app.job_key);
    const [draftNotes, run, archived] = await Promise.all([
      core.readDraft(name),
      core.readRun(name),
      core.latestArchived(name),
    ]);
    const drafted = run?.meta?.client_disclosed;
    return {
      job_key: app.job_key,
      name,
      title: app.title,
      employer: employerLabel(app),
      location: app.location,
      status: app.status,
      approved_at: app.approved_at,
      score: app.score,
      recruiter: app.recruiter
        ? { agency: app.recruiter.agency, client_disclosed: app.recruiter.client_disclosed }
        : null,
      has_cv: app.cv_md !== null,
      draft: draftNotes
        ? { todo: countUnconfirmed(draftNotes.notes), updated_at: draftNotes.updated_at }
        : null,
      live: live.includes(name),
      archived: archived !== null,
      run: run ? { finished_at: run.finished_at, cost_usd: run.cost_usd, model: run.model } : null,
      // Drafted while the client was unnamed, and named since: worth a new draft.
      client_named_since_draft: drafted === false && !isUndisclosed(app),
      progress: runs.get(name) ?? null,
    };
  }

  const busy = () => [...runs.values()].find((r) => r.state === "running");

  // -------------------------------------------------------------------------
  // Reading
  // -------------------------------------------------------------------------
  app.get("/api/prep", async () => {
    const live = await core.liveNames();
    const apps = await applications();
    return {
      archive_configured: deps.archiveDir !== "",
      model: config.prep.model,
      max_searches: config.prep.maxSearches,
      live,
      running: busy() ?? null,
      jobs: await Promise.all(apps.map((a) => summary(a, live))),
    };
  });

  app.get("/api/prep/:key", async (request, reply) => {
    const job = await find(request, reply);
    if (!job) return reply;
    const name = prepName(job.job_key);
    const [base, draftNotes, liveNotes, candidates, run] = await Promise.all([
      summary(job, await core.liveNames()),
      core.readDraft(name),
      core.readLive(name),
      core.readCandidates(name),
      core.readRun(name),
    ]);
    return {
      ...base,
      draft_notes: draftNotes?.notes ?? null,
      live_notes: liveNotes,
      candidates,
      sources: run?.sources ?? [],
      usage: run?.usage ?? null,
    };
  });

  // -------------------------------------------------------------------------
  // Drafting (background)
  // -------------------------------------------------------------------------
  app.post("/api/prep/:key/draft", async (request, reply) => {
    const job = await find(request, reply);
    if (!job) return reply;
    const force = (request.body as { force?: unknown } | null)?.force === true;
    const name = prepName(job.job_key);
    const running = busy();
    if (running) {
      return reply.code(409).send({
        error: "busy",
        message: `A draft is already running (${running.name}). Wait for it to finish.`,
      });
    }
    if (!force && (await core.readDraft(name))) {
      return reply.code(409).send({
        error: "notes_exist",
        message: "A draft is already there and may hold your edits. Re-draft to replace it.",
      });
    }

    const { jd, cv } = await readApplicationFiles(deps.archiveDir, job);
    const run: Running = {
      name,
      job_key: job.job_key,
      state: "running",
      started_at: new Date().toISOString(),
      searches: [],
    };
    runs.set(name, run);
    request.log.info({ name, job_key: job.job_key, force }, "prep draft started");

    // Not awaited: the page polls for progress.
    void draft({
      name,
      brief: buildJobBrief(job, jd, cv),
      systemAddendum: jobSystemAddendum(job),
      force: true, // checked above, before anything was billed
      meta: { job_key: job.job_key, client_disclosed: !isUndisclosed(job) },
      onSearch: (q) => run.searches.push(q),
    })
      .then((result) => {
        runs.delete(name);
        request.log.info(
          { name, usage: result.usage, cost_usd: result.cost_usd, todo: result.todo },
          "prep draft done",
        );
      })
      .catch((err: unknown) => {
        run.state = "failed";
        run.error = err instanceof Error ? err.message : String(err);
        request.log.error({ name, err }, "prep draft failed");
      });

    return reply.code(202).send({ started: true, name });
  });

  // -------------------------------------------------------------------------
  // Editing, publishing, making live
  // -------------------------------------------------------------------------
  app.put("/api/prep/:key/notes", async (request, reply) => {
    const job = await find(request, reply);
    if (!job) return reply;
    const notes = (request.body as { notes?: unknown } | null)?.notes;
    if (typeof notes !== "string" || !notes.trim() || notes.length > 200_000) {
      return reply.code(400).send({ error: "notes must be non-empty text" });
    }
    const name = prepName(job.job_key);
    if (runs.get(name)?.state === "running") {
      return reply.code(409).send({ error: "busy", message: "A draft is being written." });
    }
    try {
      await core.saveDraft(name, notes);
    } catch (err) {
      return sendPrepError(reply, err);
    }
    return { saved: true, todo: countUnconfirmed(notes) };
  });

  app.post("/api/prep/:key/publish", async (request, reply) => {
    const job = await find(request, reply);
    if (!job) return reply;
    const force = (request.body as { force?: unknown } | null)?.force === true;
    const name = prepName(job.job_key);
    if (indexing || runs.get(name)?.state === "running") {
      return reply.code(409).send({ error: "busy", message: "Wait for the current step." });
    }
    indexing = true;
    try {
      const { archived } = await core.publishNotes(name, { force });
      resetTable();
      request.log.info({ name, archived }, "prep published");
      return { published: true, archived: archived !== null };
    } catch (err) {
      return sendPrepError(reply, err);
    } finally {
      indexing = false;
    }
  });

  app.post("/api/prep/:key/activate", async (request, reply) => {
    const job = await find(request, reply);
    if (!job) return reply;
    if (indexing)
      return reply.code(409).send({ error: "busy", message: "Wait for the current step." });
    indexing = true;
    try {
      await core.activateNotes(prepName(job.job_key));
      resetTable();
      return { live: true };
    } catch (err) {
      return sendPrepError(reply, err);
    } finally {
      indexing = false;
    }
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isJson(request: FastifyRequest): boolean {
  return String(request.headers["content-type"] ?? "").startsWith("application/json");
}

/** PrepError → 404 / 409 with its message; anything else is a 500. */
function sendPrepError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof core.PrepError) {
    const code = err.code === "not_found" ? 404 : err.code === "failed" ? 500 : 409;
    return reply.code(code).send({ error: err.code, message: err.message, lines: err.lines });
  }
  throw err;
}
