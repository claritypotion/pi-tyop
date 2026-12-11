# Working in pi-tyop

Run `pnpm run check` before calling a change done. For changes to the editor,
startup or packaging, also run `pnpm run smoke`, `pnpm run smoke:vim` and
`pnpm run smoke:package`.

## Where things live

- What counts as a word, and apostrophe folding: `src/word.ts`.
- What gets scanned, Markdown and paste-marker rules, range reuse: `src/scan.ts`.
- Reading and writing the settings and word-list files: `src/text-file.ts`.
- Dictionary packs and their names: `src/dictionary.ts`. List packs with
  `BUILTIN_DICTIONARY_IDS`; use `DEFAULT_DICTIONARY_IDS` only for the default.
- Pi's API: `src/extension.ts`, `src/pi-editor-host.ts`, `src/settings-panel.ts`.

Lint and `test/one-home.test.ts` enforce most of this. If one fails, move the
code; don't loosen the rule.

## Rules the checks can't enforce

- Before adding a regex, limit or format string, search for an existing one.
- No default arguments or optional parameters that only tests use.
- No exports that only tests use, unless a comment says why.
- A refactor PR lists every user-visible change, including error wording.
- A workaround for Pi's editor internals gets a comment naming the Pi behaviour.
