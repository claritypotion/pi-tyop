# Hunspell WASM

Tyop uses a pinned, unmodified Hunspell 1.7.6 build as its sole spelling engine. The checked-in ESM loader and WASM binary in [`assets/hunspell-wasm/`](../assets/hunspell-wasm/) are about 416 KiB together. They load lazily from disk; no native addon, system Hunspell, Emscripten, or network access is required to use Tyop.

The UTF-8 adapter in [`src/hunspell-wasm.ts`](../src/hunspell-wasm.ts) creates a checker for each selected [affix/dictionary pair](dictionaries.md). A Node worker owns the WASM instances and runs the TypeScript scanner off the editor thread. The session retires workers when checking is disabled, the session closes, or a pack set is replaced; cancelled or superseded loads cannot activate. If a worker fails, Tyop turns off checking for that session. Run `/tyop on` to retry.

## Source and redistribution

[`provenance.txt`](../assets/hunspell-wasm/provenance.txt) records the pinned upstream commit, source checksum, compiler, flags, and artifact checksums. The npm tarball includes the [exact corresponding Hunspell source archive](../assets/hunspell-wasm/hunspell-1.7.6-source.tar.gz), the [build script](../scripts/build-hunspell-wasm.sh), and the [MPL 1.1 license](../assets/hunspell-wasm/COPYING.MPL) under which Tyop distributes the Hunspell binary. It preserves the upstream Hunspell and MySpell notices and the Emscripten, musl, libc++, libc++abi, and compiler-rt notices. The ESDB dictionaries carry separate upstream notices. [Tyop's own code remains MIT-licensed](../LICENSE). Neither the Emscripten SDK nor the native parity probe ships in the tarball.

## Rebuild and verify

Install and activate Emscripten 4.0.10 as shown in the [CI workflow](../.github/workflows/check.yml), then run:

```sh
pnpm install --frozen-lockfile --ignore-scripts --config.strictDepBuilds=false
PI_SPELL_BUILD_NATIVE_PROBE=1 pnpm run build:wasm
pnpm run verify:wasm build/hunspell-wasm
PI_SPELL_COMPARE_NATIVE=1 PI_SPELL_NATIVE_PROBE=build/hunspell-wasm/hunspell-native-probe pnpm run test:wasm
pnpm run smoke:package
```

The rebuild uses the bundled source archive and writes to ignored `build/hunspell-wasm/`. Verification checks the shipped checksums and compares the rebuilt JS, WASM, source archive, notices, and provenance byte for byte. The parity test compares acceptance and ordered suggestions for sampled words in both ESDB packs and a small UTF-8 affix fixture. That fixture does not imply support for another language. The package smoke installs the tarball offline with a fresh cache and runs Tyop inside Pi.
