import type { DictionaryFiles } from "./hunspell-wasm.ts";

/** Hunspell's encoding names, compared as it does: lowercase letters and digits only. */
function decoderLabel(encoding: string): string | undefined {
  const name = encoding.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
  if (name === "utf8") return "utf-8";
  if (name === "koi8r" || name === "koi8u") return `koi8-${name.slice(-1)}`;
  if (name === "cp1251" || name === "microsoftcp1251") return "windows-1251";
  if (name.startsWith("tis620")) return "tis-620";
  const part = /^iso8859(\d{1,2})$/.exec(name)?.[1];
  return part === undefined ? undefined : `iso-8859-${part}`;
}

// Where flags appear: an affix's name, its continuation flags, a flag alias, and after a word.
const NON_ASCII_AFFIX_FLAG = /^(?:[SP]FX[ \t]+(?:\S+[ \t]+\S+[ \t]+[^\s/]*\/)?|AF[ \t]+)\S*[^\0-\x7f]/m;
const NON_ASCII_WORD_FLAG = /^(?:[^/\t\n\\]|\\.)*\/\S*[^\0-\x7f]/m;

/**
 * Re-encode a Hunspell pair as UTF-8, whatever its `SET` line declares, and
 * collect the non-ASCII characters it uses (indexed by UTF-16 code unit).
 */
export function toUtf8Dictionary(files: DictionaryFiles): { files: DictionaryFiles; letters: Uint8Array } {
  const set = /^(?:ï»¿)?SET[ \t]+(\S+)/m.exec(new TextDecoder("latin1").decode(files.aff));
  const encoding = set?.[1] ?? "ISO8859-1"; // Hunspell's default.
  const label = decoderLabel(encoding);
  const decoder = (() => {
    try {
      if (label !== undefined) return new TextDecoder(label);
    } catch { /* This Node build lacks the encoding. */ }
    throw new Error(`Unsupported dictionary encoding: ${encoding}`);
  })();
  let aff = decoder.decode(files.aff);
  const dic = decoder.decode(files.dic);
  if (label !== "utf-8") {
    // One-byte flags above ASCII become two bytes; read them as characters.
    const ownFlags = /^FLAG[ \t]/m.test(aff);
    // A pack's own flag format reads bytes, which the conversion changes.
    if (ownFlags && (NON_ASCII_AFFIX_FLAG.test(aff) || NON_ASCII_WORD_FLAG.test(dic))) {
      throw new Error(`Unsupported dictionary flags: non-ASCII flags in ${encoding}`);
    }
    const flag = ownFlags ? "" : "\nFLAG UTF-8";
    aff = set ? aff.replace(/^SET[ \t]+\S+/m, `SET UTF-8${flag}`) : `SET UTF-8${flag}\n${aff}`;
  }
  const letters = new Uint8Array(0x10000);
  for (const text of [aff, dic]) {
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
  const encoder = new TextEncoder();
  return { files: { aff: encoder.encode(aff), dic: encoder.encode(dic) }, letters };
}
