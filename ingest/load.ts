import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";

export interface LoadedDoc {
  source: string; // relative path, used as citation
  title: string;
  text: string;
}

const TEXT_EXTENSIONS = new Set([".md", ".markdown", ".txt", ".html", ".htm"]);

/** Recursively load text documents from a directory. */
export async function loadDir(dir: string): Promise<LoadedDoc[]> {
  const out: LoadedDoc[] = [];
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return out; // directory may not exist (e.g. empty corpus)
  }

  for (const entry of entries) {
    const full = join(dir, entry);
    const info = await stat(full);
    if (info.isDirectory()) {
      out.push(...(await loadDir(full)));
    } else if (TEXT_EXTENSIONS.has(extname(entry).toLowerCase())) {
      const text = await readFile(full, "utf8");
      out.push({ source: full, title: entry, text });
    }
    // TODO: add PDF / code loaders as needed.
  }
  return out;
}
