import "dotenv/config";

/** Centralized config, read once from the environment. */
export const config = {
  port: Number(process.env.PORT ?? 3000),

  llm: {
    model: process.env.LLM_MODEL ?? "claude-haiku-5-5",
    maxTokens: Number(process.env.MAX_TOKENS ?? 768),
    apiKey: process.env.ANTHROPIC_API_KEY, // or use `ant auth login`
  },

  embeddings: {
    // Local ONNX model run in-process by Transformers.js; changing it requires re-running ingest.
    model: process.env.EMBED_MODEL ?? "Xenova/all-MiniLM-L6-v2",
  },

  stt: {
    deepgramApiKey: process.env.DEEPGRAM_API_KEY,
  },

  retrieval: {
    topK: Number(process.env.TOP_K ?? 5),
    lancedbPath: process.env.LANCEDB_PATH ?? "data/index",
    tableName: "chunks",
  },

  corpus: {
    // Directories the ingestion pipeline reads.
    sources: ["data/docs", "data/portfolio", "data/sample"],
  },
} as const;

export type Config = typeof config;
