/**
 * CLI entry point for offline ingestion.
 * Run with: npm run ingest
 *
 * The pipeline itself lives in build.ts so other commands (prep --publish)
 * can rebuild the index without spawning a second process.
 */
import { buildIndex } from "./build.js";

buildIndex().catch((err) => {
  console.error(err);
  process.exit(1);
});
