import { config } from "../src/config.js";
import { chunkAll } from "./chunk.js";
import { loadDir } from "./load.js";

/**
 * Offline ingestion: load -> chunk -> embed -> upsert into the vector store.
 * Run with: npm run ingest
 */
async function main() {
  const docs = (await Promise.all(config.corpus.sources.map(loadDir))).flat();
  console.log(`Loaded ${docs.length} document(s) from ${config.corpus.sources.join(", ")}`);

  const chunks = chunkAll(docs);
  console.log(`Produced ${chunks.length} chunk(s)`);

  // TODO: embed each chunk (batch) with the configured provider, then upsert
  // into LanceDB at config.retrieval.lancedbPath with metadata
  // { text, source, section, vector }.
  //
  //   const db = await lancedb.connect(config.retrieval.lancedbPath);
  //   await db.createTable(config.retrieval.tableName, rows, { mode: "overwrite" });

  console.log("TODO: embed + upsert not implemented yet.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
