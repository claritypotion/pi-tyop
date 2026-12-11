import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { readBoundedText, replaceTextFile } from "./file-io.ts";
import { withFileLock, type LockReleaseNotice } from "./file-lock.ts";

const MAX_WORD_UNITS = 128;
const MAX_FILE_BYTES = 64 * 1024;
// Keep the BOM in the decoded text so an edit doesn't silently drop it.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function normalizePersonalWord(input: string): string | undefined {
  if (input.length > MAX_WORD_UNITS || !/^[a-z]+(?:['’][a-z]+)*$/i.test(input)) return undefined;
  return input.toLowerCase().replaceAll("’", "'");
}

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

function sizeError(): RangeError {
  return new RangeError(`Personal word file exceeds ${MAX_FILE_BYTES} bytes`);
}

async function readText(path: string): Promise<string> {
  return (await readBoundedText(path, {
    maxBytes: MAX_FILE_BYTES,
    decoder: utf8,
    notRegularFile: "Personal word path is not a regular file",
    sizeError,
  })) ?? "";
}

export class PersonalWordFile {
  readonly #path: string;

  constructor(path: string) {
    this.#path = resolve(path);
  }

  async read(): Promise<Set<string>> {
    return parse(await readText(this.#path)).words;
  }

  async edit(word: string, action: PersonalWordEdit): Promise<{ words: Set<string>; changed: boolean } & LockReleaseNotice> {
    const normalized = normalizePersonalWord(word);
    if (normalized === undefined) throw new TypeError("Expected a single English word");

    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    const { result, ...notice } = await withFileLock(this.#path, async () => {
      const text = await readText(this.#path);
      const { bom, lines, words } = parse(text);
      if (words.has(normalized) === (action === "add")) return { words, changed: false };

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
      if (Buffer.byteLength(updated, "utf8") > MAX_FILE_BYTES) throw sizeError();
      await replaceTextFile(this.#path, () => updated);
      return { words: parse(updated).words, changed: true };
    });
    return { ...result, ...notice };
  }
}
