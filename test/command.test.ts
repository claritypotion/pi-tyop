import assert from "node:assert/strict";
import { test } from "node:test";
import { parseCommand } from "../src/extension.ts";

const invalidCommand = { action: "invalid", usage: "Usage: /tyop [on|off] or /tyop add|remove WORD [--session]" };
const invalidWordEdit = { action: "invalid", usage: "Usage: /tyop add|remove WORD [--session] (one word)" };

for (const [args, expected] of [
  ["", { action: "settings" }],
  [" \t ", { action: "settings" }],
  [" on ", { action: "on" }],
  ["off", { action: "off" }],
  ["add Tyop", { action: "add", word: "tyop", temporary: false }],
  ["remove Tyop", { action: "remove", word: "tyop", temporary: false }],
  ["add  Don’t\t--session ", { action: "add", word: "don't", temporary: true }],
  ["remove Tyop --session", { action: "remove", word: "tyop", temporary: true }],

  ["settings", invalidCommand],
  ["--session", invalidCommand],
  ["on --session", invalidCommand],
  ["off now", invalidCommand],

  ["add", invalidWordEdit],
  ["remove", invalidWordEdit],
  ["add --session", invalidWordEdit],
  ["remove --session Tyop", invalidWordEdit],
  ["add two-words", invalidWordEdit],
  ["remove two words", invalidWordEdit],
  ["add Tyop --saved", invalidWordEdit],
  ["remove Tyop --global", invalidWordEdit],
  ["add Tyop --session extra", invalidWordEdit],
  ["remove Tyop --session --session", invalidWordEdit],
] as const) {
  test(`/tyop parses ${JSON.stringify(args)}`, () => {
    assert.deepEqual(parseCommand(args), expected);
  });
}
