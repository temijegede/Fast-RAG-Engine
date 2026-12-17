/**
 * Retrieval debugging tool: shows which chunks a question would pull from the
 * index, with their similarity scores. No LLM call involved.
 *
 * Usage: npm run search -- "your question"
 * Requires an index built by `npm run ingest`.
 */
import { search } from "./rag.js";

// ---------------------------------------------------------------------------
// Parse the question from the command line
// ---------------------------------------------------------------------------
const query = process.argv.slice(2).join(" ");
if (!query) {
  console.error('Usage: npm run search -- "your question"');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Run the search and print results, best match first
// ---------------------------------------------------------------------------
for (const [i, chunk] of (await search(query)).entries()) {
  const where = chunk.section ? `${chunk.source} › ${chunk.section}` : chunk.source;
  console.log(`\n#${i + 1}  score=${chunk.score.toFixed(3)}  ${where}`);
  console.log(chunk.text);
}
