# Tyop

<p align="center">
  <img src="demo/tyop-web.gif" width="720" alt="Tyop underlines “agnts” in the Pi prompt editor and cycles through suggestions until the prompt reads “Have two agents review this patch.”">
</p>

Offline spell checking for the [Pi](https://pi.dev/) prompt editor. Uses Hunspell compiled to WASM.

## Install

```sh
pi install npm:pi-tyop
```

Requires Node 22.19+.

## Usage

Spell checking is off by default. Run `/tyop on` before typing a prompt. Tyop marks misspelled words with a red wavy underline as you finish each word.

Move the cursor to a misspelled word and press `Ctrl+.` to list suggestions. Press it again to apply the first suggestion. Further presses cycle through the rest and back to the original word. Undo works as usual.

## Commands

| Command | Action |
| --- | --- |
| `/tyop` | Open settings |
| `/tyop on` | Enable checking for this session |
| `/tyop off` | Disable checking for this session |
| `/tyop add WORD` | Add a word to your personal word list |
| `/tyop remove WORD` | Remove a word from your personal word list |

Append `--session` to `add` or `remove` for a temporary change, e.g. `/tyop add Tyop --session`.

## Configuration

Use `/tyop` or edit `tyop.json` in Pi's agent directory (normally `~/.pi/agent/`). These are the defaults.

```json
{
  "enabled": false,
  "dictionaries": ["en-US", "en-GB"],
  "suggestionKey": "ctrl+.",
  "suggestionPlace": "top-border"
}
```

To enable checking for new sessions, turn on **Global spell checking** in `/tyop` or set `enabled` to `true`.

### Interrupted saves

On supported local filesystems, Tyop can recover a settings or word-list lock after Pi exits unexpectedly. It uses the system's `/usr/bin/flock` on Linux or `/usr/bin/perl` on macOS. Saves still work without these helpers.

If a timeout persists, close all Pi processes using that agent directory before removing the named `.lock` directory and its contents. This can happen with older locks, interrupted lock setup or cleanup, or when Tyop cannot verify ownership.

### Keybinding

`Ctrl+.` requires the Kitty keyboard protocol, supported by terminals such as Ghostty and kitty. If your terminal doesn't support it, try `Alt+.` in `/tyop`. You can also set `suggestionKey` to any Pi key or `"off"` to disable the binding.

Run `/reload` after changing the key.

### Suggestion placement

| `suggestionPlace` | Where suggestions appear |
| --- | --- |
| `top-border` | Top editor border |
| `bottom-border` | Bottom editor border |
| `row-above` | Separate row above the editor, keeping the draft in place |
| `row-below` | Separate row below the editor, moving the draft up one row |

Border placements take no extra space. If the list doesn't fit, Tyop shows it as a notice. Changing the placement in `/tyop` takes effect immediately.

## Dictionaries

Tyop bundles US and British English dictionaries and selects both by default. A word passes if any selected dictionary accepts it.

For other languages, install a Hunspell dictionary on your system and select it in `/tyop`. See [Dictionaries](docs/dictionaries.md#other-languages) for installation instructions and search paths.

## Compatibility

Tested with Pi 1.8.0 and pi-vim 0.16.0.

## Internals

[Dictionary sources](docs/dictionaries.md) · [Hunspell build](docs/hunspell-wasm.md) · [Performance](docs/performance.md)

## License

Tyop is [MIT-licensed](LICENSE). The bundled Hunspell binary is licensed under [MPL 1.1](assets/hunspell-wasm/COPYING.MPL). [Corresponding source](assets/hunspell-wasm/hunspell-1.7.6-source.tar.gz) · [Dictionary notices](assets/dictionaries/)
