import type { DictionaryFiles, WordEncoding } from "./hunspell-wasm.ts";

const ISO_8859_PARTS = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "13", "14", "15"]);

/**
 * The one-byte encodings Hunspell knows, matched as it does: ASCII letters and
 * digits only, any case. KOI8-U and ISO8859-10 are left out: Hunspell's tables
 * for them lack case pairs, so it would flag capitalised words.
 */
function decoderLabel(encoding: string): string | undefined {
  const name = encoding.replaceAll(/[^A-Za-z0-9]/g, "").toLowerCase();
  if (name === "koi8r") return "koi8-r";
  if (name === "cp1251" || name === "microsoftcp1251") return "windows-1251";
  if (name === "tis620" || name === "tis6202533" || name === "iso885911") return "tis-620";
  const part = /^iso8859(\d+)$/.exec(name)?.[1];
  return part !== undefined && ISO_8859_PARTS.has(part) ? `iso-8859-${part}` : undefined;
}

function oneByteEncoding(label: string): WordEncoding {
  const decoder = new TextDecoder(label);
  const bytes = new Map<number, number>();
  for (let byte = 0x80; byte < 0x100; byte++) {
    const letter = decoder.decode(Uint8Array.of(byte));
    if (letter.length === 1 && letter !== "�") bytes.set(letter.charCodeAt(0), byte);
  }
  return {
    encode(word) {
      const encoded = new Uint8Array(word.length);
      for (let i = 0; i < word.length; i++) {
        const unit = word.charCodeAt(i);
        const byte = unit < 0x80 ? unit : bytes.get(unit);
        if (byte === undefined) return undefined;
        encoded[i] = byte;
      }
      return encoded;
    },
    decode: (data) => decoder.decode(data),
  };
}

/** The non-ASCII characters a dictionary uses, indexed by UTF-16 code unit. */
function lettersIn(...texts: string[]): Uint8Array {
  const letters = new Uint8Array(0x10000);
  for (const text of texts) {
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      if (unit > 0x7f) letters[unit] = 1;
    }
  }
  // Hunspell also accepts capitalised and all-caps forms of its words.
  for (let unit = 0x80; unit < letters.length; unit++) {
    if (!letters[unit]) continue;
    const letter = String.fromCharCode(unit);
    for (const cased of letter.toUpperCase() + letter.toLowerCase()) letters[cased.charCodeAt(0)] = 1;
  }
  return letters;
}

/**
 * Read a Hunspell pair in the encoding its `SET` line declares. A pair that is
 * not UTF-8 stays as it is and comes with the encoding for its words.
 */
export function readDictionary(files: DictionaryFiles): { files: DictionaryFiles; encoding?: WordEncoding; letters: Uint8Array } {
  const set = /(?:^(?:ï»¿)?|\n)SET[ \t]+(\S+)/.exec(new TextDecoder("latin1").decode(files.aff));
  const name = set?.[1] ?? "ISO8859-1"; // Hunspell's default.
  if (name === "UTF-8") {
    // Stray bytes become U+FFFD, since the checker takes only valid UTF-8.
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    const aff = decoder.decode(files.aff);
    const dic = decoder.decode(files.dic);
    return { files: { aff: encoder.encode(aff), dic: encoder.encode(dic) }, letters: lettersIn(aff, dic) };
  }
  const encoding = (() => {
    const label = decoderLabel(name);
    try {
      if (label !== undefined) return oneByteEncoding(label);
    } catch { /* This Node build lacks the encoding. */ }
    throw new Error(`Unsupported dictionary encoding: ${name}`);
  })();
  return { files, encoding, letters: lettersIn(encoding.decode(files.aff), encoding.decode(files.dic)) };
}
