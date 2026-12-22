import { resolve } from "node:path";
/**
 * HTTP routes. Built here, started in server.ts, so tests can exercise the
 * routes with `app.inject()` / `app.injectWS()` without opening a real port.
 *
 *   GET /              -> the browser client (public/index.html)
 *   GET /health        -> { ok: true }
 *   GET /ask?q=...     -> Server-Sent Events: sources, answer text, done (with timings)
 *   GET /voice  (WS)   -> hold-to-listen audio in; transcript, sources, answer out
 *   /prep.html, /api/prep/* -> interview notes for job applications (src/prep-routes.ts)
 */
import { performance } from "node:perf_hooks";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { config } from "./config.js";
import { describeError, runQuestion, since } from "./pipeline.js";
import { type PrepDeps, registerPrepRoutes } from "./prep-routes.js";
import { SAMPLE_RATE, pcmFromChunks, transcribe } from "./stt.js";

export async function buildApp(opts: { prep?: Partial<PrepDeps> } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: process.env.NODE_ENV !== "test" });
  await app.register(websocket);

  // Serves public/ at "/" (index.html, app.js, recorder-worklet.js).
  // Resolved from the working directory, like data/, so it works from src/ and dist/.
  await app.register(fastifyStatic, { root: resolve("public") });

  app.get("/health", async () => ({ ok: true }));

  registerPrepRoutes(app, {
    archiveDir: config.jobs.archiveDir,
    allowedLogins: config.jobs.allowedLogins,
    ...opts.prep,
  });

  // -------------------------------------------------------------------------
  // GET /ask: typed question -> streamed answer over Server-Sent Events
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
      const { timings, ...result } = await runQuestion(
        q,
        {
          onSources: (sources) => send("sources", sources),
          onText: (delta) => send(null, { delta }),
        },
        cancel.signal,
        start,
      );
      request.log.info({ q, timings, ...result }, "answered");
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
  // GET /voice: hold-to-listen over a WebSocket
  // -------------------------------------------------------------------------
  //
  // Browser -> server:
  //   { type: "start" }    button pressed: begin a new utterance (cancels any answer in progress)
  //   <binary>             Float32 samples, 16 kHz mono, sent while the button is held
  //   { type: "stop" }     button released: transcribe and answer
  //   { type: "cancel" }   discard the utterance (e.g. an accidental tap)
  //
  // Server -> browser (JSON):
  //   { type: "transcript", text }
  //   { type: "sources", sources }
  //   { type: "delta", text }                             many times
  //   { type: "done", stopReason, timings, tokens }
  //   { type: "error", message }
  app.get("/voice", { websocket: true }, (socket, request) => {
    const maxBytes = config.stt.maxSeconds * SAMPLE_RATE * 4; // 4 bytes per Float32 sample
    let chunks: Buffer[] = [];
    let bytes = 0;
    let recording = false;
    let current: AbortController | undefined; // the utterance being answered, if any

    const send = (msg: Record<string, unknown>) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(msg));
    };

    const resetAudio = () => {
      chunks = [];
      bytes = 0;
    };

    socket.on("message", (data: RawData, isBinary: boolean) => {
      // Audio: keep it only while recording, up to the length cap.
      if (isBinary) {
        if (!recording) return;
        const buf = toBuffer(data);
        if (bytes + buf.length > maxBytes) return; // over the cap: ignore the rest
        chunks.push(buf);
        bytes += buf.length;
        return;
      }

      // Control messages.
      let msg: { type?: string };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return send({ type: "error", message: "Malformed control message." });
      }
      switch (msg.type) {
        case "start":
          current?.abort(); // a new question replaces any answer still streaming
          resetAudio();
          recording = true;
          break;
        case "cancel":
          current?.abort();
          resetAudio();
          recording = false;
          break;
        case "stop": {
          recording = false;
          const audio = pcmFromChunks(chunks);
          resetAudio();
          current?.abort();
          current = new AbortController();
          void answerUtterance(audio, current.signal, send, request.log);
          break;
        }
      }
    });

    socket.on("close", () => current?.abort());
  });

  return app;
}

// ---------------------------------------------------------------------------
// Voice helpers
// ---------------------------------------------------------------------------

/** What the WebSocket library delivers for one message, depending on framing. */
type RawData = Buffer | ArrayBuffer | Buffer[];

/** Normalize any incoming message to a single Buffer. */
function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * Transcribe one utterance, then run it through the shared hot path,
 * streaming every step back over the socket.
 */
async function answerUtterance(
  audio: Float32Array,
  signal: AbortSignal,
  send: (msg: Record<string, unknown>) => void,
  log: FastifyInstance["log"],
): Promise<void> {
  const start = performance.now(); // the user's wait starts at button release
  const audioMs = Math.round((audio.length / SAMPLE_RATE) * 1000);

  if (audio.length < config.stt.minSeconds * SAMPLE_RATE) {
    send({ type: "error", message: "Too short: hold the button while the question is asked." });
    return;
  }

  try {
    // 1. Transcribe the whole utterance in one batch.
    const text = await transcribe(audio);
    const transcribeMs = since(start);
    if (signal.aborted) return; // a newer question arrived while transcribing
    if (!text) {
      send({
        type: "error",
        message: "Didn't catch any speech. Check the source is playing audio.",
      });
      return;
    }
    send({ type: "transcript", text });

    // 2. Search + answer, exactly as for a typed question.
    const { timings, ...result } = await runQuestion(
      text,
      {
        onSources: (sources) => send({ type: "sources", sources }),
        onText: (delta) => send({ type: "delta", text: delta }),
      },
      signal,
      start,
    );
    const allTimings = { audioMs, transcribeMs, ...timings };
    log.info({ q: text, timings: allTimings, ...result }, "answered (voice)");
    send({ type: "done", stopReason: result.stopReason, timings: allTimings, tokens: result });
  } catch (err) {
    if (signal.aborted) return; // cancelled by the user; nothing to report
    log.error(err);
    send({ type: "error", message: describeError(err) });
  }
}
