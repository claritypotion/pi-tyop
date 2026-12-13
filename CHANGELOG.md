# Changelog

## 0.3.1

- Recover an interrupted save: if Pi exits while Tyop is writing settings or a word list, the leftover `.lock` directory no longer blocks later saves. On supported local filesystems, Tyop holds the lock with the system's `/usr/bin/flock` on Linux or `/usr/bin/perl` on macOS, and only the marker that took the lock can release it. Saves still work without these helpers. Older locks, and ones Tyop cannot verify, are left for manual recovery: close all Pi processes using that agent directory, then remove the named `.lock` directory and its contents.
- Type faster in long Pi drafts: after an edit, Tyop can now map just the changed line instead of the whole draft. In three local runs on macOS arm64 with Node 26 and Pi 1.8.0, 27 paced keystrokes near the start of an 8,164-unit draft cut median total paint time from 49.5 to 8.2 ms. The shortcut requires at least 2,048 UTF-16 units outside the edited line and another line that wraps; otherwise Tyop uses the full map as before, and it also falls back when another extension supplies the editor or wraps Tyop's factory.

## 0.3.0

- Fix a misspelling without retyping it: with the cursor on the word, `Ctrl+.` lists its suggestions in the editor's top border. Press again to write the first one, and again for the next; after the last, the original word comes back. The list shares the border with a working status, scroll count or pi-vim's mode; when there is no room, the suggestions appear as a notice. Change the key in `/tyop`, or set `suggestionKey` in `tyop.json`; a new key applies after `/reload`.
- Choose where the suggestion list shows: `/tyop` has a Suggestion list setting (`suggestionPlace` in `tyop.json`) with `top-border`, `bottom-border`, `row-above` and `row-below`. It applies at once.
- In stock Pi, a misspelled word keeps its underline when you move the cursor into it. The underline is still held back while the cursor is at the end of the word. With pi-vim, Insert mode is unchanged.
- Check other languages: `/tyop` lists the Hunspell dictionaries installed on your machine, in the folders the `hunspell` command searches. See [Other languages](docs/dictionaries.md#other-languages).
- Accept words with non-ASCII letters in `/tyop add`.
- Use less memory: dictionary files are released once loaded. That is about 1 MB for the two bundled dictionaries, and more for large system dictionaries.
- Check edits faster: an unchanged range is reused without testing each character with a regular expression. An edit in an 8K draft went from up to 268 µs to at most 58 µs.
- If another extension replaced the editor while Tyop was still starting, a later `/tyop on` now attaches to the new editor instead of only reporting that dictionaries are still loading. An editor holding a restored draft is still never replaced.
- Personal word file errors are clearer: a wrong kind of file reads "not a regular file", and an oversized one reads "file exceeds 65536 bytes".
- Mark the Pi packages Tyop uses as optional peer dependencies, so installing with pnpm or npm no longer pulls in all of Pi. Also declare `@earendil-works/pi-tui`, which Tyop imports.

## 0.2.4

- Load spell dictionaries in the background so Pi can start without waiting. Tyop shows when dictionaries are still loading and leaves restored drafts alone.
- Keep spell underlines when a compatible extension wraps the editor. If another extension replaces the editor outright, Tyop leaves the draft alone and stops decorating the old editor.
- Report lock cleanup warnings separately from successful saves, and explain how to recover safely from a leftover lock.
- Handle a spell check that completes inline without incorrectly reporting an incompatible editor.

## 0.2.3

- Published from GitHub Actions with npm provenance. No changes to Tyop itself.

## 0.2.2

- Tagged but not published to npm, because the release workflow failed.

## 0.2.1

- Made Tyop installable from npm as `pi-tyop`. The `/tyop` command and saved word location are unchanged.

## 0.2.0

- Renamed pi-spell to Tyop. The command is now `/tyop`; saved words still use `pi-spell/words/en.txt`.
- Added native Pi settings for the current session, the default for future sessions, and the shared dictionary selection. `/tyop on` and `/tyop off` affect only the current session.
- Replaced nspell with bundled Hunspell 1.7.6 WASM and added official ESDB 2026.02.25 US and British English dictionaries. Both are selected by default and work offline.
- Added saved and session-only personal word lists for both dictionaries.
- Moved draft checks to a background worker. Tyop checks newer drafts as you type and can keep underlines on unchanged text while a new check runs.
- Packaged Tyop for offline installation from a local tarball.

## 0.1.0

- Added opt-in US English spell checking with inline underlines in the Pi prompt editor, toggled with `/pi-spell`.
- Skipped the word at the insert cursor and supported inline underlines with pi-vim.
