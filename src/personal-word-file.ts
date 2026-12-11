import { resolve } from "node:path";
import type { LockReleaseNotice } from "./file-lock.ts";
import { readTextFile, updateTextFile } from "./text-file.ts";
import { normalizePersonalWord } from "./word.ts";

// Keep the BOM in the decoded text so an edit doesn't silently drop it.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export type PersonalWordEdit = "add" | "remove";

type WordLine = { raw: string; eol: string; word: string | undefined };

function parse(text: string): { bom: string; lines: WordLine[]; words: Set<string> } {
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  const lines: WordLine[] = [];
  const words = new Set<string>();
  for (const [raw, content = "", eol = ""] of text.slice(bom.length).matchAll(/([^\r\n]*)(\r\n?|\n|$)/g)) {
    if (!raw) break;
    const word = normalizePersonalWord(content);
    lines.push({ raw, eol, word });
    if (word !== undefined) words.add(word);
  }
  return { bom, lines, words };
}

export class PersonalWordFile {
  readonly #path: string;

  constructor(path: string) {
    this.#path = resolve(path);
  }

  async read(): Promise<Set<string>> {
    return parse(await readTextFile(this.#path, utf8) ?? "").words;
  }

  async edit(word: string, action: PersonalWordEdit): Promise<{ words: Set<string>; changed: boolean } & LockReleaseNotice> {
    const normalized = normalizePersonalWord(word);
    if (normalized === undefined) throw new TypeError("Expected a single English word");

    return updateTextFile<{ words: Set<string>; changed: boolean }>(this.#path, utf8, (text = "") => {
      const { bom, lines, words } = parse(text);
      if (words.has(normalized) === (action === "add")) return { result: { words, changed: false } };

      let updated: string;
      if (action === "add") {
        const eol = lines.find((line) => line.eol !== "")?.eol ?? "\n";
        const separator = lines.at(-1)?.eol === "" ? eol : "";
        updated = text + separator + normalized + eol;
      } else {
        const remaining = lines.filter((line) => line.word !== normalized).map((line) => line.raw).join("");
        // Don't promote an ignored, embedded U+FEFF into a file-level BOM.
        const boundary = !bom && remaining.startsWith("\uFEFF") ? (lines[0]?.eol || "\n") : "";
        updated = bom + boundary + remaining;
      }
      return { text: updated, result: { words: parse(updated).words, changed: true } };
    });
  }
}
