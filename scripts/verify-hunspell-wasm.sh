#!/usr/bin/env bash
# Verify the checked-in release bundle; optionally compare it with a fresh build.
set -euo pipefail

if (( $# > 1 )); then
  printf 'Usage: %s [rebuild-directory]\n' "$0" >&2
  exit 2
fi
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
bundle="$root/assets/hunspell-wasm"
files=(hunspell.mjs hunspell.wasm hunspell-1.7.6-source.tar.gz COPYING COPYING.LESSER COPYING.MPL
  license.hunspell license.myspell LICENSE.emscripten AUTHORS.emscripten COPYRIGHT.musl
  LICENSE.libcxx LICENSE.libcxxabi LICENSE.compiler-rt)
if command -v sha256sum >/dev/null; then
  sha256=(sha256sum)
else
  sha256=(shasum -a 256)
fi

(
  cd -- "$bundle"
  # Check both producers before comparing, so partial checksum output cannot pass.
  expected=$(awk 'seen { print } /^Artifact SHA-256:$/ { seen=1 }' provenance.txt)
  actual=$("${sha256[@]}" "${files[@]}")
  diff -u <(printf '%s\n' "$expected") <(printf '%s\n' "$actual")
)
if (( $# == 1 )); then
  for file in "${files[@]}" provenance.txt; do
    cmp -- "$bundle/$file" "$1/$file"
  done
fi
printf 'Verified shipped Hunspell WASM and corresponding source\n'
