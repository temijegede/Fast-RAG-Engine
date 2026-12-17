/**
 * HTTP routes for the hot path. Built here, started in server.ts, so tests can
 * exercise the routes with `app.inject()` without opening a real port.
 *
 *   GET /health        -> { ok: true }
 *   GET /ask?q=...     -> Server-Sent Events: sources, answer text, done (with timings)
 *   GET /voice  (WS)   -> audio in, answer out (roadmap step 3)
 */
import { performance } from "node:perf_hooks";
import Anthropic from "@anthropic-ai/sdk";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { answer } from "./llm.js";
import { IndexNotBuiltError, search } from "./rag.js";

/** Milliseconds since `start`, rounded for readable logs. */
const since = (start: number) => Math.round(performance.now() - start);

/** Turn an error into a message the user can act on. */
function describeError(err: unknown): string {
  if (err instanceof IndexNotBuiltError) return err.message;
  if (err instanceof Anthropic.CredentialsError) {
    return "No Claude credentials: set ANTHROPIC_API_KEY in .env (or run `ant auth login`).";
  }
  if (err instanceof Anthropic.AuthenticationError) {
    return "Claude rejected the credentials: check ANTHROPIC_API_KEY in .env.";
  }
  if (err instanceof Anthropic.RateLimitError) return "Claude rate limit hit: try again shortly.";
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status}: ${err.message}`;
  return String(err);
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  await app.register(websocket);

  app.get("/health", async () => ({ ok: true }));

  // -------------------------------------------------------------------------
  // GET /ask: typed question -> retrieved chunks -> streamed Claude answer
  // -------------------------------------------------------------------------
  //
  // SSE events, in order:
  //   event: sources  data: [{ source, section, score }]   which chunks were used
  //   data: { delta }                                       answer text, many times
  //   event: done     data: { stopReason, timings, tokens } once, at the end
  //   event: error    data: { message }                     instead of done, on failure
  app.get("/ask", async (request, reply) => {
    const start = performance.now();
    const q = (request.query as { q?: string }).q?.trim();
    if (!q) {
      return reply.code(400).send({ error: "missing ?q=" });
    }

    // We write the SSE stream ourselves, so tell Fastify not to send a reply.
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (event: string | null, data: unknown) => {
      res.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    };

    // Cancel Claude if the browser goes away mid-answer, so we stop paying for
    // tokens nobody will read. "close" also fires after a normal end; ignore that.
    const cancel = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) cancel.abort();
    });

    try {
      // 1. Retrieve: embed the question and find the closest chunks.
      const chunks = await search(q);
      const searchMs = since(start);
      send(
        "sources",
        chunks.map(({ source, section, score }) => ({ source, section, score })),
      );

      // 2. Generate: stream Claude's answer, timing the first word.
      const llmStart = performance.now();
      let ttftMs: number | undefined;
      const result = await answer(
        q,
        chunks,
        (delta) => {
          ttftMs ??= since(start);
          send(null, { delta });
        },
        cancel.signal,
      );

      // 3. Report: timings against the 5-second budget, plus why Claude stopped.
      const timings = {
        searchMs, // embed + vector search
        llmTtftMs: ttftMs === undefined ? null : ttftMs - searchMs, // Claude alone
        ttftMs: ttftMs ?? null, // what the user feels: request -> first word
        totalMs: since(start),
        llmMs: since(llmStart),
      };
      request.log.info({ q, timings, ...result }, "answered");
      if (result.stopReason !== "end_turn") {
        request.log.warn({ stopReason: result.stopReason }, "answer did not finish normally");
      }
      send("done", { stopReason: result.stopReason, timings, tokens: result });
    } catch (err) {
      if (cancel.signal.aborted) {
        request.log.info({ q, afterMs: since(start) }, "client disconnected; answer cancelled");
        return;
      }
      request.log.error(err);
      send("error", { message: describeError(err) });
    } finally {
      res.end();
    }
  });

  // -------------------------------------------------------------------------
  // GET /voice: audio in, answer out (roadmap step 3)
  // -------------------------------------------------------------------------
  app.get("/voice", { websocket: true }, (socket) => {
    socket.on("message", () => {
      // TODO (step 3): collect audio until button release, transcribe with
      // whisper, then run the same search -> answer path as /ask.
    });
  });

  return app;
}
