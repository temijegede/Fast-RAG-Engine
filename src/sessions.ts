/**
 * Interview sessions: every answered question, saved as Markdown.
 *
 * The page sends a session ID with each question (GET /ask ?session=, or the
 * /voice "stop" message). Each answered question is appended to
 * data/sessions/<id>.md, so a whole interview can be read back afterwards and
 * turned into notes. data/sessions/ is not a corpus source: a session never
 * feeds back into answers.
 *
 *   # Interview session, 22/12/2026, 14:05
 *
 *   Live notes: job-b093909ea7cf
 *
 *   ## Tell me about yourself.
 *
 *   I'm a control software architect…
 *
 *   _14:05 · spoken · from resume.md › Profile; stories.md › Leadership_
 *
 * Saving never blocks or fails an answer: a write error is only logged.
 */
import { appendFile, mkdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SessionTurn {
  question: string;
  answer: string;
  via: "typed" | "spoken";
  /** Cut off by a newer question, or by the page going away. */
  interrupted: boolean;
  sources: Array<{ source: string; section?: string }>;
  at: Date;
}

export interface SessionLog {
  /** Append one answered question. Ignores an invalid session ID. */
  record(sessionId: string | undefined, turn: SessionTurn): Promise<void>;
}

// ---------------------------------------------------------------------------
// Session IDs
// ---------------------------------------------------------------------------

/**
 * "2026-12-22-140512-k3f9": the page's local start time plus a random
 * suffix. Only this shape is accepted, so an ID can never become a path.
 */
export const SESSION_ID = /^\d{4}-\d{2}-\d{2}-\d{6}-[a-z0-9]{4}$/;

export function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID.test(value);
}

// ---------------------------------------------------------------------------
// Formatting (exported for tests)
// ---------------------------------------------------------------------------

const time = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** The file's first lines, written when the session's first answer arrives. */
export function sessionHeader(at: Date, live: string[]): string {
  const when = `${at.toLocaleDateString("en-GB")}, ${time(at)}`;
  const notes = live.length > 0 ? live.join(", ") : "none";
  return `# Interview session, ${when}\n\nLive notes: ${notes}\n`;
}

/** One question and its answer, as a "## " section. */
export function formatTurn(turn: SessionTurn): string {
  const from = turn.sources
    .map((s) => `${basename(s.source)}${s.section ? ` › ${s.section}` : ""}`)
    .join("; ");
  const meta = [
    time(turn.at),
    turn.via,
    turn.interrupted ? "interrupted" : "",
    from && `from ${from}`,
  ]
    .filter(Boolean)
    .join(" · ");
  // A question on one line, so it stays one heading.
  const question = turn.question.replace(/\s+/g, " ").trim();
  return `\n## ${question}\n\n${turn.answer.trim() || "(no answer)"}\n\n_${meta}_\n`;
}

// ---------------------------------------------------------------------------
// The log
// ---------------------------------------------------------------------------

export function makeSessionLog(deps: {
  dir: string;
  /** The live brief(s) at the time, named in the header. */
  liveNotes: () => Promise<string[]>;
  onError?: (err: unknown) => void;
}): SessionLog {
  return {
    async record(sessionId, turn) {
      if (!isSessionId(sessionId)) return;
      if (!turn.answer.trim() && !turn.interrupted) return;
      try {
        await mkdir(deps.dir, { recursive: true });
        const path = join(deps.dir, `${sessionId}.md`);
        const isNew = await stat(path).then(
          () => false,
          () => true,
        );
        const head = isNew ? sessionHeader(turn.at, await deps.liveNotes()) : "";
        await appendFile(path, head + formatTurn(turn));
      } catch (err) {
        deps.onError?.(err);
      }
    },
  };
}
