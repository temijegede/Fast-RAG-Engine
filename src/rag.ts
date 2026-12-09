import { config } from "./config.js";

export interface RetrievedChunk {
  text: string;
  source: string;
  section?: string;
  score: number;
}

/**
 * Embed a single piece of text (the query, at request time).
 * Keep this hot-path cheap: embed ONLY the query, never the corpus.
 *
 * TODO: implement providers.
 *  - "voyage": POST https://api.voyageai.com/v1/embeddings { model, input, input_type: "query" }
 *  - "local":  a local embedding model (e.g. fastembed-js / transformers.js)
 */
export async function embedQuery(text: string): Promise<number[]> {
  if (config.embeddings.provider === "voyage") {
    // TODO: real Voyage call. Placeholder keeps the type honest.
    throw new Error("embedQuery(voyage) not implemented yet");
  }
  throw new Error("embedQuery(local) not implemented yet");
}

/**
 * Vector search against the local LanceDB index.
 * TODO: open table at config.retrieval.lancedbPath and run a top-k search.
 */
export async function retrieve(
  queryVector: number[],
  topK: number = config.retrieval.topK,
): Promise<RetrievedChunk[]> {
  // TODO: const db = await lancedb.connect(config.retrieval.lancedbPath);
  //       const table = await db.openTable(config.retrieval.tableName);
  //       return table.search(queryVector).limit(topK).toArray();
  throw new Error("retrieve() not implemented yet");
}

/** Convenience: query text -> grounded context chunks. */
export async function search(query: string): Promise<RetrievedChunk[]> {
  const vector = await embedQuery(query);
  return retrieve(vector);
}
