/**
 * Offline ingestion: load -> chunk -> embed -> write to the vector store.
 * Used by `npm run ingest` (ingest/index.ts) and by `npm run prep -- --publish`.
 *
 * Rebuilds the whole index from scratch each time. Re-run it whenever the
 * documents in data/ change, or after changing the embedding model.
 */
import { connect } from "@lancedb/lancedb";
import { config } from "../src/config.js";
import { embed } from "../src/embed.js";
import { chunkAll } from "./chunk.js";
import { loadDir } from "./load.js";

// How many chunks to embed per model call. Larger batches are faster overall
// but use more memory; 32 is a safe middle ground for a laptop.
const BATCH_SIZE = 32;

/**
 * One row in the LanceDB table: the chunk, its metadata, and its vector.
 * A `type` (not `interface`) so it satisfies LanceDB's Record<string, unknown>.
 */
type IndexRow = {
  text: string;
  source: string;
  section: string;
  vector: number[];
};

/** Rebuild the whole vector index from every corpus folder. */
export async function buildIndex(): Promise<void> {
  // -------------------------------------------------------------------------
  // 1. Load documents from every corpus folder
  // -------------------------------------------------------------------------
  const docs = (await Promise.all(config.corpus.sources.map(loadDir))).flat();
  console.log(`Loaded ${docs.length} document(s) from ${config.corpus.sources.join(", ")}`);

  // -------------------------------------------------------------------------
  // 2. Split documents into chunks (heading-aware, with overlap)
  // -------------------------------------------------------------------------
  const chunks = chunkAll(docs);
  console.log(`Produced ${chunks.length} chunk(s)`);
  if (chunks.length === 0) {
    console.log("Nothing to index.");
    return;
  }

  // -------------------------------------------------------------------------
  // 3. Embed chunks in batches and build the table rows
  // -------------------------------------------------------------------------
  const rows: IndexRow[] = [];
  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const batch = chunks.slice(i, i + BATCH_SIZE);
    const vectors = await embed(batch.map((c) => c.text));

    batch.forEach((c, j) => {
      // Empty string rather than undefined so LanceDB infers a consistent column type.
      rows.push({ text: c.text, source: c.source, section: c.section ?? "", vector: vectors[j] });
    });
    console.log(`Embedded ${Math.min(i + BATCH_SIZE, chunks.length)}/${chunks.length}`);
  }

  // -------------------------------------------------------------------------
  // 4. Write to LanceDB, replacing any previous index
  // -------------------------------------------------------------------------
  const db = await connect(config.retrieval.lancedbPath);
  await db.createTable(config.retrieval.tableName, rows, { mode: "overwrite" });
  console.log(`Wrote ${rows.length} row(s) to ${config.retrieval.lancedbPath}`);
}
