import websocket from "@fastify/websocket";
import Fastify from "fastify";
import { config } from "./config.js";
import { answerStream } from "./llm.js";
import { search } from "./rag.js";

const app = Fastify({ logger: true });
await app.register(websocket);

app.get("/health", async () => ({ ok: true }));

/**
 * Text query -> grounded, streamed answer over Server-Sent Events.
 * This is the testable core of the hot path (milestones 1–2 in the spec).
 *
 *   GET /ask?q=...   ->  text/event-stream of answer tokens
 */
app.get("/ask", async (request, reply) => {
  const q = (request.query as { q?: string }).q;
  if (!q) {
    reply.code(400).send({ error: "missing ?q=" });
    return;
  }

  reply.raw.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });

  try {
    const chunks = await search(q);
    for await (const delta of answerStream(q, chunks)) {
      reply.raw.write(`data: ${JSON.stringify({ delta })}\n\n`);
    }
    reply.raw.write("event: done\ndata: {}\n\n");
  } catch (err) {
    reply.raw.write(`event: error\ndata: ${JSON.stringify({ message: String(err) })}\n\n`);
  } finally {
    reply.raw.end();
  }
});

/**
 * WebSocket for the mic: browser streams audio frames in; we stream STT finals
 * through the RAG + LLM path and push answer tokens back.
 * TODO: connect openSttSession() -> on final transcript -> search() -> answerStream().
 */
app.get("/voice", { websocket: true }, (socket) => {
  socket.on("message", () => {
    // TODO: forward audio to STT; on final transcript, run the hot path.
  });
});

app
  .listen({ port: config.port, host: "0.0.0.0" })
  .then(() => app.log.info(`Fast-RAG-Engine listening on :${config.port}`))
  .catch((err) => {
    app.log.error(err);
    process.exit(1);
  });
