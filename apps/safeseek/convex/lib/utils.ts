/**
 * Shared utility functions for SafeStudy backend.
 *
 * NOTE: This file must NOT use "use node" so it can be imported from both
 * node-runtime actions and regular queries/mutations. Only pure JS here.
 */

export const STOP_WORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "what", "how", "why",
  "who", "where", "when", "do", "does", "did", "can", "could", "will",
  "would", "should", "tell", "me", "about", "please",
]);

/**
 * Normalize a search query for cache lookups:
 * lowercase, trim, remove punctuation, remove stop words, sort words alphabetically.
 */
export function normalizeQuery(query: string): string {
  return query
    .toLowerCase()
    .trim()
    .replace(/[^\w\s]/g, "")
    .split(/\s+/)
    .filter((word) => word.length > 0 && !STOP_WORDS.has(word))
    .sort()
    .join(" ");
}

/**
 * Short, stable, non-cryptographic hash (FNV-1a, 32-bit, hex). Used to fold
 * caller-supplied free text (a passage, a section body, accessibility notes)
 * into a SHARED cache key, so text one family sent can never be served to
 * another family that sent different text. Pure JS on purpose: this file is
 * imported from both the V8 and the Node runtimes.
 */
export function shortHash(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
