import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { hasCode, withFileLock, type LockReleaseNotice } from "./file-lock.ts";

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
  // O_NOFOLLOW also rejects a dangling link; O_NONBLOCK makes opening a FIFO
  // safe until we can check the type of the open file itself.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (file === undefined) return "";
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("Personal word path is not a regular file");
    if (stat.size > MAX_FILE_BYTES) throw sizeError();

    // The file can grow after stat(), so enforce the cap during reading too.
    const bytes = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      // eslint-disable-next-line no-await-in-loop -- The next read depends on this one's byte count.
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) return utf8.decode(bytes.subarray(0, length));
      length += bytesRead;
    }
    throw sizeError();
  } finally {
    await file.close();
  }
}

async function replaceFile(path: string, text: string): Promise<void> {
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw sizeError();
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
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
      await replaceFile(this.#path, updated);
      return { words: parse(updated).words, changed: true };
    });
    return { ...result, ...notice };
  }
}
