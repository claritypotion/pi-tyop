import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("WASM verification fails when both a required artifact and its hash row are missing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "tyop-verify-wasm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bundle = join(root, "assets", "hunspell-wasm");
  const verifier = join(root, "scripts", "verify-hunspell-wasm.sh");
  await mkdir(join(root, "scripts"));
  await cp(new URL("../scripts/verify-hunspell-wasm.sh", import.meta.url), verifier);
  await cp(new URL("../assets/hunspell-wasm/", import.meta.url), bundle, { recursive: true });

  const run = () => spawnSync("bash", [verifier], { encoding: "utf8", timeout: 10_000 });
  const valid = run();
  assert.equal(valid.status, 0, valid.error?.message ?? valid.stderr);

  const provenance = join(bundle, "provenance.txt");
  const manifest = await readFile(provenance, "utf8");
  const truncated = manifest.replace(/^[0-9a-f]{64}  hunspell\.wasm\n/m, "");
  assert.notEqual(truncated, manifest);
  await writeFile(provenance, truncated);
  await rm(join(bundle, "hunspell.wasm"));

  const invalid = run();
  assert.equal(invalid.error, undefined);
  assert.notEqual(invalid.status, null);
  assert.notEqual(invalid.status, 0, "a missing artifact must fail even without its hash row");
  assert.match(invalid.stderr, /hunspell\.wasm/);
});
