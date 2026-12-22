/**
 * Retrieval: question text -> the most relevant chunks from the corpus.
 *
 * Flow:  question --embed--> query vector --vector search--> top-k chunks
 *
 * The LanceDB table searched here is built offline by `npm run ingest`
 * (ingest/index.ts). If the table doesn't exist yet, run ingest first.
 */
import { type Table, connect } from "@lancedb/lancedb";
import { config } from "./config.js";
import { embed } from "./embed.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** A chunk returned by search, ready to be placed in the LLM prompt. */
export interface RetrievedChunk {
  text: string;
  /** File the chunk came from, used for citations ("from your resume..."). */
  source: string;
  /** Nearest heading above the chunk, if the document had one. */
  section?: string;
  /** Cosine similarity to the query: 1 = identical meaning, ~0 = unrelated. */
  score: number;
}

// ---------------------------------------------------------------------------
// Vector store connection
// ---------------------------------------------------------------------------

/** Thrown when the index hasn't been built yet, so callers can show a clear fix. */
export class IndexNotBuiltError extends Error {
  constructor() {
    super(`No search index at ${config.retrieval.lancedbPath}: run \`npm run ingest\` first.`);
    this.name = "IndexNotBuiltError";
  }
}

// Opened once and reused, so each query skips the connect/open cost.
let table: Promise<Table> | undefined;

async function openTable(): Promise<Table> {
  // Check for a newer version of the table at most every few seconds, so a
  // rebuild (npm run ingest, or a prep publish) is picked up without a restart.
  const db = await connect(config.retrieval.lancedbPath, { readConsistencyInterval: 5 });
  if (!(await db.tableNames()).includes(config.retrieval.tableName)) {
    throw new IndexNotBuiltError();
  }
  return db.openTable(config.retrieval.tableName);
}

/** Forget the open table, so the next search reopens it (after this process rebuilt it). */
export function resetTable(): void {
  table = undefined;
}

function getTable(): Promise<Table> {
  table ??= openTable().catch((err) => {
    // Forget the failure so the next request retries (e.g. after `npm run ingest`).
    table = undefined;
    throw err;
  });
  return table;
}

// ---------------------------------------------------------------------------
// Embedding + search
// ---------------------------------------------------------------------------

/**
 * Embed the user's question. On the hot path we embed ONLY the query —
 * the corpus was already embedded at ingest time.
 */
export async function embedQuery(text: string): Promise<number[]> {
  const [vector] = await embed([text]);
  return vector;
}

/**
 * Find the `topK` chunks whose vectors are closest to the query vector.
 */
export async function retrieve(
  queryVector: number[],
  topK: number = config.retrieval.topK,
): Promise<RetrievedChunk[]> {
  const rows = await (await getTable())
    .vectorSearch(queryVector)
    .distanceType("cosine") // matches the normalized vectors from embed()
    .limit(topK)
    .toArray();

  return rows.map((row) => ({
    text: row.text,
    source: row.source,
    // Ingest stores "" for "no heading"; turn that back into undefined.
    section: row.section || undefined,
    // LanceDB returns cosine *distance* (0 = identical); flip it to similarity.
    score: 1 - row._distance,
  }));
}

/** Convenience: question text -> grounded context chunks, in one call. */
export async function search(query: string): Promise<RetrievedChunk[]> {
  return retrieve(await embedQuery(query));
}
