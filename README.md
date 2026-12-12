# Tyop

Offline spell checking for the [Pi prompt editor](https://pi.dev/). Misspellings get a red wavy underline. Hunspell WASM and US and British English dictionaries are bundled; [other languages](docs/dictionaries.md#other-languages) use the Hunspell dictionaries installed on your machine.

## Install

In your terminal (Node 22.19+):

```sh
pi install npm:pi-tyop
```

Run `/tyop on` before typing a draft. Type `Please chekc` and press Space to see the underline. Tested with Pi 1.8.0 and pi-vim 0.16.0.

## Commands

- `/tyop` — settings: session checking, default checking for new sessions, dictionary selection, the suggestion key, and where the suggestion list shows.
- `/tyop on` / `/tyop off` — toggle checking for this session.
- `/tyop add WORD` / `/tyop remove WORD` — edit your saved word list. Add `--session` for a temporary change.
- `Ctrl+.` — with the cursor on a misspelled word, list its suggestions in the editor's top border. Press again to write the first one, and again for the next; after the last one the original word comes back. Undo works as usual. The list shares the border with whatever else is there, such as the working status; when there is no room for it, the suggestions appear as a notice. `Ctrl+.` needs a terminal with the Kitty keyboard protocol, such as Ghostty or kitty. For another terminal, pick a different key in `/tyop`, or set `suggestionKey` in `tyop.json` to any Pi key; a new key applies after `/reload`.
- Suggestion list — pick where the list shows in `/tyop`, or set `suggestionPlace` in `tyop.json`. `top-border` (the default) and `bottom-border` add no row. `row-above` and `row-below` give the list a row of its own for as long as it shows: above the editor the draft stays where it is, below it the draft moves up a row. A change applies at once.

[Dictionary sources](docs/dictionaries.md) · [Hunspell build](docs/hunspell-wasm.md) · [Performance](docs/performance.md)

Tyop is [MIT-licensed](LICENSE). The bundled Hunspell binary is [MPL 1.1](assets/hunspell-wasm/COPYING.MPL); its [corresponding source](assets/hunspell-wasm/hunspell-1.7.6-source.tar.gz) and the [dictionary notices](assets/dictionaries/) are included.
