import path from "node:path";
import { skyport } from "./skyportRuntime.ts";

/**
 * Reduces a file name to the form the panel and daemon compare on disk: they strip leading
 * folders and surrounding whitespace or invisible characters before writing.
 */
function toComparableName(name: string): string {
  return path.posix
    .basename(name.replace(/\\/g, "/"))
    .replace(/^[\s\p{C}\p{Default_Ignorable_Code_Point}]+/u, "")
    .replace(/[\s\p{C}\p{Default_Ignorable_Code_Point}]+$/u, "");
}

/**
 * Returns the first of `names` that already exists in `directory`, or null when all are new.
 *
 * Toledo writes with the panel admin key, so Skyport cannot tell that the caller lacks
 * `file.update` and would replace the file. Callers must check this first for such subusers.
 * Upstream listing errors propagate, so an unverified write is never let through.
 */
export async function findExistingFileName(
  serverId: string,
  directory: string,
  names: string[],
): Promise<string | null> {
  const listing = await skyport.client.files.list(serverId, directory);
  const entries = listing?.attributes?.entries;
  if (!Array.isArray(entries)) {
    throw new Error("Unable to verify whether the file already exists");
  }
  const existing = new Set(entries.map((entry) => toComparableName(entry.name)));
  return names.find((name) => existing.has(toComparableName(name))) ?? null;
}
