# Dictionaries

## Bundled English packs

Tyop bundles the official [ESDB `rel-2026.02.25` Hunspell release](https://github.com/en-wl/wordlist/releases/tag/rel-2026.02.25). US English (`en-US`) uses `en_US`; British English (`en-GB`) uses `en_GB-ise`. The unmodified UTF-8 `.aff` and `.dic` files and the original `README_*.txt` notices are in [`assets/dictionaries/`](../assets/dictionaries/) and ship in the npm tarball.

Both packs are selected by default. Change the selection in `/tyop`. When checking is enabled, the [Hunspell WASM engine](hunspell-wasm.md) loads only the selected packs, from disk in a worker. A word passes if any selected pack accepts it; personal words form a separate allowlist, so dictionary upgrades do not touch them. Installation and checking do not download dictionary data.

## Other languages

Tyop also offers any Hunspell dictionary installed on your machine. It looks for a `.aff` and `.dic` pair with the same name in the folders the `hunspell` command searches, in this order:

1. Folders listed in the `DICPATH` environment variable.
2. `~/.local/share/hunspell`, or `$XDG_DATA_HOME/hunspell`.
3. `hunspell` under each `$XDG_DATA_DIRS` entry (by default `/usr/local/share` and `/usr/share`).
4. `/usr/share/hunspell`, `/usr/share/myspell` and `/usr/share/myspell/dicts`.
5. On macOS, `/Library/Spelling` and `~/Library/Spelling`. On Windows, only `DICPATH` and `%USERPROFILE%\AppData\Roaming\hunspell`.

On Linux, a distribution package such as `hunspell-de-de` is enough. Otherwise download the two files, for example German from [LibreOffice's dictionaries](https://github.com/LibreOffice/dictionaries):

```sh
mkdir -p ~/.local/share/hunspell && cd ~/.local/share/hunspell
base=https://raw.githubusercontent.com/LibreOffice/dictionaries/master/de
curl -fLO "$base/de_DE_frami.aff" -O "$base/de_DE_frami.dic"
```

Then turn it on under Dictionaries in `/tyop`. Nothing new is selected by default: a word passes if any selected dictionary accepts it, so every extra language hides some typos. Tyop only reads these files. Each dictionary keeps its own licence, and Tyop does not ship or download any.

- Files in older one-byte encodings (`SET ISO8859-1` and similar, KOI8-R, CP1251, TIS-620) work as they are. KOI8-U and ISO8859-10 do not: use a UTF-8 dictionary.
- A word with non-ASCII letters is checked only if a selected dictionary uses all of its letters. With English alone, `café` and `Привет` are skipped as before.
- A selected dictionary that is no longer installed, or that cannot be loaded, is skipped with one warning per session. The others are still checked, and `/tyop` shows the reason next to it.
- A large dictionary costs memory and load time: about 30 MB and 0.1 s for German, more for Greek or Turkish.
- Tried with German, Polish, Greek and Hungarian from LibreOffice, and French, Romanian, Catalan, Ukrainian, Bulgarian and Russian. LibreOffice has no Finnish Hunspell dictionary. Words joined by a middle dot, like Catalan `col·legi`, are checked as two words.

## Personal words

Saved words are stored in `pi-spell/words/en.txt` relative to the Pi agent directory, whatever their language. If a write times out waiting for `en.txt.lock` (saved words) or `tyop.json.lock` (global settings), close all Pi processes using that agent directory before removing the lock directory named in the error. Do not remove a lock while a writer might still own it.

## Update the pinned release

1. Review the tagged upstream release, the two Hunspell ZIP assets, and their notices. Update `VERSION` and both ZIP SHA-256 digests in [`scripts/update-english-dictionaries.py`](../scripts/update-english-dictionaries.py) from the upstream release metadata.
2. Run `pnpm run update:dictionaries`. The importer verifies each ZIP digest before reading its members, expects exactly the pack's `.aff`, `.dic`, and notice, validates UTF-8, and preserves upstream bytes. `pnpm run update:dictionaries --check` downloads the pinned ZIPs and compares all six files without writing.
3. Review changes to regional spellings, inflections, and representative suggestions. Run `pnpm run check` and `pnpm run smoke:package` before shipping.
