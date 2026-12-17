/**
 * Entry point: build the app, start listening, then load the models.
 * Run with: npm run dev (watch mode) or npm start (after npm run build).
 */
import { performance } from "node:perf_hooks";
import { buildApp } from "./app.js";
import { config } from "./config.js";
import { embed } from "./embed.js";
import { since } from "./pipeline.js";
import { warmUpStt } from "./stt.js";

const app = await buildApp();

try {
  // Bound to config.host (127.0.0.1 by default): only this machine can connect
  // directly; other devices reach it through `tailscale serve` over HTTPS.
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Warm-up: load both local models now rather than on the first question,
// which would otherwise wait several seconds (longer on the very first run,
// when the models are downloaded).
// ---------------------------------------------------------------------------
const warmStart = performance.now();
Promise.all([embed(["warm-up"]), warmUpStt()])
  .then(() => app.log.info({ ms: since(warmStart) }, "models loaded"))
  .catch((err) => app.log.error(err, "model warm-up failed; will retry on first question"));
