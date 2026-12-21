// Looks up MITRE CWE reference notes (built by `python -m ember.reference`, see llm/README.md) so a
// /review finding like CWE-89 can show MITRE's official name and top mitigation next to the model's
// own explanation. A plain lookup by id: no embedding model, no network.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type CweNote = {
  id: string;
  name: string;
  alsoKnownAs?: string;
  /** MITRE's first mitigation, shortened to whole sentences for the verdict card. */
  mitigation?: string;
  /** The same mitigation in full, for /explain. */
  mitigationFull?: string;
};

const CWE_ID = /^CWE-[1-9][0-9]{0,3}$/;
const MAX_MITIGATION_CHARS = 320;

/** Shorten to whole sentences within the limit; a single long sentence is cut at a word and gets an ellipsis. */
export function shortenToSentences(text: string, max: number = MAX_MITIGATION_CHARS): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  const end = Math.max(head.lastIndexOf(". "), head.lastIndexOf("; "));
  if (end >= 60) return head.slice(0, end + 1).trim();
  const space = head.lastIndexOf(" ", max - 2);
  return `${head.slice(0, space > 0 ? space : max - 1).trimEnd()}…`;
}

// EMBER_REFERENCE_DIR wins; otherwise <repo>/data/reference/cwe next to this agent folder.
export function defaultCweDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.EMBER_REFERENCE_DIR?.trim()) return path.join(env.EMBER_REFERENCE_DIR.trim(), "cwe");
  const here = path.dirname(fileURLToPath(import.meta.url)); // agent/src
  return path.resolve(here, "..", "..", "data", "reference", "cwe");
}

export function parseCweNote(id: string, text: string): CweNote | null {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const title = lines[0]?.match(/^#\s*(CWE-\d+):\s*(.+)$/);
  if (!title || title[1] !== id) return null;
  const note: CweNote = { id, name: title[2]!.trim() };
  const aka = text.match(/Also known as:\s*([^\n]+?)\.?\s*$/m);
  if (aka) note.alsoKnownAs = aka[1]!.trim();
  const section = text.split(/^## .*potential mitigations\s*$/im)[1];
  const first = section?.split(/\n\s*\n|^## /m).map((s) => s.trim()).find((s) => s.startsWith("-"));
  if (first) {
    let m = first
      .replace(/^-\s*/, "")
      .replace(/^\[CWE-\d+\]\s*/, "")
      .replace(/\s*\[REF-\d+\]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    note.mitigationFull = m;
    note.mitigation = shortenToSentences(m);
  }
  return note;
}

// Returns null for anything that is not a plain CWE id (no path tricks), a missing note, or a bad file.
export function lookupCwe(id: string, dir: string = defaultCweDir()): CweNote | null {
  if (!CWE_ID.test(id)) return null;
  const file = path.join(dir, `${id}.md`);
  if (!existsSync(file)) return null;
  try {
    return parseCweNote(id, readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}
