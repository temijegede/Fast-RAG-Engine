/**
 * Local text embeddings.
 *
 * Turns text into vectors (lists of numbers) that capture meaning, so similar
 * texts end up close together. Used in two places:
 *   - ingest/index.ts — embeds every chunk of the corpus (offline)
 *   - src/rag.ts      — embeds the user's question (hot path)
 * Both MUST use the same model, or query and chunk vectors won't be comparable.
 *
 * The model runs in-process via Transformers.js (ONNX): no API key, no network
 * hop after the first download.
 */
import { type FeatureExtractionPipeline, pipeline } from "@huggingface/transformers";
import { config } from "./config.js";

// ---------------------------------------------------------------------------
// Model loading
// ---------------------------------------------------------------------------

// Cached as a promise so concurrent first calls share a single load.
let extractor: Promise<FeatureExtractionPipeline> | undefined;

/**
 * Lazily load the embedding model once and reuse it for every call.
 * The first call downloads the model (~90 MB) into the local cache; later
 * runs load it from disk. Keeping it warm avoids paying that cost per query.
 */
function getExtractor(): Promise<FeatureExtractionPipeline> {
  // fp32 = full-precision weights: matches the reference model's accuracy.
  extractor ??= pipeline("feature-extraction", config.embeddings.model, { dtype: "fp32" });
  return extractor;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Embed a batch of texts into vectors (384 numbers each for MiniLM).
 *
 * - pooling "mean": the model outputs one vector per token; averaging them
 *   gives a single vector for the whole text.
 * - normalize: scales every vector to length 1, so cosine similarity reduces
 *   to a simple dot product and scores are comparable across texts.
 */
export async function embed(texts: string[]): Promise<number[][]> {
  const extract = await getExtractor();
  const output = await extract(texts, { pooling: "mean", normalize: true });
  // Convert the tensor into plain JS arrays that LanceDB can store.
  return output.tolist() as number[][];
}
