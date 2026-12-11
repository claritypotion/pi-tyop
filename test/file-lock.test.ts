import assert from "node:assert/strict";
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withFileLock } from "../src/file-lock.ts";

test("lock cleanup cannot hide a failed update", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const updateError = new Error("update failed");
  const failedPath = join(dir, "failed");
  await assert.rejects(withFileLock(failedPath, async () => {
    // A nonempty directory makes rmdir fail regardless of process permissions.
    await writeFile(join(`${failedPath}.lock`, "blocker"), "");
    throw updateError;
  }), (error) => error === updateError);
});

test("lock cleanup returns a successful no-op result with a warning", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const path = join(dir, "success");
  const outcome = await withFileLock(path, async () => {
    await writeFile(join(`${path}.lock`, "blocker"), "");
    return "unchanged";
  });
  assert.equal(outcome.result, "unchanged");
  assert.ok(outcome.lockReleaseWarning?.includes(`could not release lock ${path}.lock`));
});

test("a vanished lock warns about unexpected removal, not future timeouts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const path = join(dir, "vanished");
  const outcome = await withFileLock(path, async () => {
    await rmdir(`${path}.lock`);
    return "saved";
  });
  assert.equal(outcome.result, "saved");
  const warning = outcome.lockReleaseWarning;
  assert.ok(warning);
  assert.ok(warning.includes(`${path}.lock disappeared before release`));
  assert.doesNotMatch(warning, /time out/);
});
