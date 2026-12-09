import type { LoadedDoc } from "./load.js";

export interface Chunk {
  text: string;
  source: string;
  section?: string;
}

// Rough token proxy: ~4 chars/token. Keep chunks self-contained (spec §4.1).
const TARGET_CHARS = 2400; // ~600 tokens
const OVERLAP_CHARS = 360; // ~15% overlap

/**
 * Structural-ish chunking: split on Markdown headings where present, then pack
 * sections into ~TARGET_CHARS windows with overlap. Falls back to fixed-size.
 */
export function chunkDoc(doc: LoadedDoc): Chunk[] {
  const chunks: Chunk[] = [];
  const sections = splitOnHeadings(doc.text);

  for (const { heading, body } of sections) {
    for (const piece of windowText(body)) {
      chunks.push({ text: piece, source: doc.source, section: heading });
    }
  }
  return chunks;
}

function splitOnHeadings(text: string): Array<{ heading?: string; body: string }> {
  const lines = text.split("\n");
  const out: Array<{ heading?: string; body: string }> = [];
  let heading: string | undefined;
  let buf: string[] = [];

  const flush = () => {
    const body = buf.join("\n").trim();
    if (body) out.push({ heading, body });
    buf = [];
  };

  for (const line of lines) {
    const m = /^#{1,6}\s+(.*)/.exec(line);
    if (m) {
      flush();
      heading = m[1].trim();
    } else {
      buf.push(line);
    }
  }
  flush();
  return out.length ? out : [{ body: text }];
}

function windowText(text: string): string[] {
  if (text.length <= TARGET_CHARS) return [text];
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    out.push(text.slice(start, start + TARGET_CHARS));
    start += TARGET_CHARS - OVERLAP_CHARS;
  }
  return out;
}

export function chunkAll(docs: LoadedDoc[]): Chunk[] {
  return docs.flatMap(chunkDoc);
}
