# Tyop

Offline spell checking for the [Pi prompt editor](https://pi.dev/). Misspellings get a red wavy underline. Hunspell WASM and US and British English dictionaries are bundled; [other languages](docs/dictionaries.md#other-languages) use the Hunspell dictionaries installed on your machine.

## Install

In your terminal (Node 22.19+):

```sh
pi install npm:pi-tyop
```

Run `/tyop on` before typing a draft. Type `Please chekc` and press Space to see the underline. Tested with Pi 1.8.0 and pi-vim 0.16.0.

## Commands

- `/tyop` — settings: session checking, default checking for new sessions, and dictionary selection.
- `/tyop on` / `/tyop off` — toggle checking for this session.
- `/tyop add WORD` / `/tyop remove WORD` — edit your saved word list. Add `--session` for a temporary change.

[Dictionary sources](docs/dictionaries.md) · [Hunspell build](docs/hunspell-wasm.md) · [Performance](docs/performance.md)

Tyop is [MIT-licensed](LICENSE). The bundled Hunspell binary is [MPL 1.1](assets/hunspell-wasm/COPYING.MPL); its [corresponding source](assets/hunspell-wasm/hunspell-1.7.6-source.tar.gz) and the [dictionary notices](assets/dictionaries/) are included.
