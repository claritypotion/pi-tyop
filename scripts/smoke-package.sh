#!/usr/bin/env bash
# Exercise the npm tarball in Pi without publishing or modifying the user's agent.
# Optionally pass a candidate tarball instead of packing the checkout.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
work=$(mktemp -d "${TMPDIR:-/tmp}/tyop-package.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
name=$(node -p 'require(process.argv[1]).name' "$root/package.json")
archive="$work/$name.tgz"
bash "$root/scripts/verify-hunspell-wasm.sh"
if [[ $# -gt 0 ]]; then
  archive=$(cd -- "$(dirname -- "$1")" && printf '%s/%s\n' "$PWD" "$(basename -- "$1")")
else
  (cd "$root" && pnpm pack --ignore-scripts --out "$archive")
fi
printf 'Packed size: %s bytes\n' "$(wc -c < "$archive" | tr -d ' ')"

tar -tzf "$archive" > "$work/contents"
while IFS= read -r member; do
  case "$member" in
    package/package.json|package/README.md|package/LICENSE|package/CHANGELOG.md) ;;
    package/assets/dictionaries/en_US.aff|package/assets/dictionaries/en_US.dic|package/assets/dictionaries/README_en_US.txt) ;;
    package/assets/dictionaries/en_GB-ise.aff|package/assets/dictionaries/en_GB-ise.dic|package/assets/dictionaries/README_en_GB-ise.txt) ;;
    package/assets/hunspell-wasm/*) test -f "$root/${member#package/}" ;;
    package/scripts/build-hunspell-wasm.sh) ;;
    package/src/*.ts|package/src/spell-worker-bootstrap.mjs) ;;
    *) printf 'Unexpected file in package: %s\n' "$member" >&2; exit 1 ;;
  esac
done < "$work/contents"
grep -Fxq package/src/extension.ts "$work/contents"
grep -Fxq package/src/hunspell-wasm.ts "$work/contents"
for file in spell-worker-bootstrap.mjs spell-worker-client.ts spell-worker.ts verdict-cache.ts; do
  tar -xOzf "$archive" "package/src/$file" | cmp - "$root/src/$file"
done
tar -xOzf "$archive" package/scripts/build-hunspell-wasm.sh | cmp - "$root/scripts/build-hunspell-wasm.sh"
for path in "$root/assets/hunspell-wasm/"*; do
  tar -xOzf "$archive" "package/assets/hunspell-wasm/${path##*/}" | cmp - "$path"
done
for stem in en_US en_GB-ise; do
  for file in "$stem.aff" "$stem.dic" "README_$stem.txt"; do
    tar -xOzf "$archive" "package/assets/dictionaries/$file" | cmp - "$root/assets/dictionaries/$file"
  done
done

mkdir "$work/install"
cd "$work/install"
printf '%s\n' '{"name":"tyop-smoke-install","private":true}' > package.json
# Match Pi's npm peer policy. The pinned Pi executable on PATH supplies the host API.
npm install --offline --cache "$work/empty-cache" --ignore-scripts --omit=dev --legacy-peer-deps --no-audit --no-fund "$archive"
test ! -e node_modules/@earendil-works/pi-coding-agent
test ! -e node_modules/nspell
node -e '
  const assert = require("node:assert/strict");
  const candidate = require(process.argv[1]);
  const installed = require(process.argv[2]);
  assert.equal(installed.name, candidate.name);
  assert.equal(installed.version, candidate.version);
  assert.equal(installed.private, candidate.private);
  assert.deepEqual(installed.dependencies ?? {}, {});
' "$root/package.json" "./node_modules/$name/package.json"
TYOP_SMOKE_EXTENSION="$work/install/node_modules/$name" PI_SPELL_VIM_EXTENSION= \
  python3 "$root/scripts/smoke.py"
