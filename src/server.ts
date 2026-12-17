/**
 * Entry point: build the app and start listening.
 * Run with: npm run dev (watch mode) or npm start (after npm run build).
 */
import { buildApp } from "./app.js";
import { config } from "./config.js";

const app = await buildApp();

try {
  // Bound to config.host (127.0.0.1 by default): only this machine can connect
  // directly; other devices reach it through `tailscale serve` over HTTPS.
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
