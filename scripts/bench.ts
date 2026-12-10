import { spawnSync } from "node:child_process";
import { loadDictionary } from "../src/dictionary.ts";
import { scanMisspellings } from "../src/scan.ts";

const words = ["please", "chekc", "the", "colour", "and", "spellign", "test", "again", "children", "don't", "handle", "this"];
const rounds = 2000;
const elapsed = (start: number) => (performance.now() - start).toFixed(2);
const loadStart = performance.now();
const engine = await loadDictionary("en-US");
console.log(`Hunspell WASM en-US import + load: ${elapsed(loadStart)} ms`);
let start = performance.now();
let misses = 0;
for (let i = 0; i < rounds; i++) {
  for (const word of words) if (!engine.correct(word)) misses++;
}
console.log(`Hunspell WASM ${rounds * words.length} warm lookups: ${elapsed(start)} ms (${misses / rounds} misses per pass)`);

const draft = `Could you chekc the spelling of this prose? Don't touch \`someFunction()\`.\nSee https://example.com/file.html if necessary. The colur is incorrect.\n`.repeat(32);
start = performance.now();
for (let i = 0; i < rounds; i++) scanMisspellings(draft, (word) => engine.correct(word));
console.log(`Hunspell WASM ${rounds} full scans of a ${draft.length}-unit draft: ${elapsed(start)} ms`);
engine.dispose();
const malformed = "\x9d".repeat(8190) + "\x1bX";
start = performance.now();
for (let i = 0; i < 100; i++) scanMisspellings(malformed, () => true);
console.log(`100 malformed OSC scans of an ${malformed.length}-unit draft: ${elapsed(start)} ms`);

const lua = `vim.wo.spell = true; vim.bo.spelllang = 'en_us'; local words = ${JSON.stringify(words).replace(/^\[/, "{").replace(/\]$/, "}")}; local n = 0; local t = vim.uv.hrtime(); for i = 1, ${rounds} do for _, w in ipairs(words) do if vim.fn.spellbadword(w)[1] ~= '' then n = n + 1 end end end; print(('Neovim %d warm lookups: %.2f ms (%d misses per pass)'):format(${rounds * words.length}, (vim.uv.hrtime()-t)/1e6, n/${rounds}));`;
function runNvim(code: string): string {
  const args = ["--headless", "-u", "NONE", "-i", "NONE", "-n", "-c", `lua ${code}`, "-c", "qa!"];
  const result = spawnSync("nvim", args, { encoding: "utf8", timeout: 5000 });
  if (result.error) throw result.error;
  if (result.status !== 0 || result.stderr.includes("Error detected")) {
    throw new Error(result.stderr || `Neovim exited with status ${result.status}`);
  }
  return result.stdout.trim() || result.stderr.trim();
}

const probe = spawnSync("nvim", ["--version"], { timeout: 5000 });
if (probe.error && "code" in probe.error && probe.error.code === "ENOENT") {
  console.log("Neovim not installed; reference timings skipped.");
} else {
  console.log(runNvim(lua));
  start = performance.now();
  for (let i = 0; i < 10; i++) runNvim("vim.wo.spell = true; vim.bo.spelllang = 'en_us'; assert(vim.fn.spellbadword('chekc')[1] == 'chekc')");
  console.log(`Neovim process startup + a cold lookup: ${((performance.now() - start) / 10).toFixed(2)} ms mean (10 processes)`);
}
