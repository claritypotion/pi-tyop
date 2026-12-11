# English dictionary packs

Tyop bundles the official [ESDB `rel-2026.02.25` Hunspell release](https://github.com/en-wl/wordlist/releases/tag/rel-2026.02.25). US English (`en-US`) uses `en_US`; British English (`en-GB`) uses `en_GB-ise`. The unmodified UTF-8 `.aff` and `.dic` files and the original `README_*.txt` notices are in [`assets/dictionaries/`](../assets/dictionaries/) and ship in the npm tarball.

Both packs are selected by default. Change the selection in `/tyop`. When checking is enabled, the [Hunspell WASM engine](hunspell-wasm.md) loads only the selected packs, from disk in a worker. A word passes if any selected pack accepts it; personal words form a separate allowlist, so dictionary upgrades do not touch them. Installation and checking do not download dictionary data. The tokenizer targets English prose only; other languages are not supported.

## Personal words

Saved words are stored in `pi-spell/words/en.txt` relative to the Pi agent directory. If a write times out waiting for `en.txt.lock` (saved words) or `tyop.json.lock` (global settings), close all Pi processes using that agent directory before removing the lock directory named in the error. Do not remove a lock while a writer might still own it.

## Update the pinned release

1. Review the tagged upstream release, the two Hunspell ZIP assets, and their notices. Update `VERSION` and both ZIP SHA-256 digests in [`scripts/update-english-dictionaries.py`](../scripts/update-english-dictionaries.py) from the upstream release metadata.
2. Run `pnpm run update:dictionaries`. The importer verifies each ZIP digest before reading its members, expects exactly the pack's `.aff`, `.dic`, and notice, validates UTF-8, and preserves upstream bytes. `pnpm run update:dictionaries --check` downloads the pinned ZIPs and compares all six files without writing.
3. Review changes to regional spellings, inflections, and representative suggestions. Run `pnpm run check` and `pnpm run smoke:package` before shipping.
