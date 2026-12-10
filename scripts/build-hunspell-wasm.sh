#!/usr/bin/env bash
# Build the pinned upstream Hunspell C API for Node. Stage release updates in build/ first.
set -euo pipefail

readonly version=1.7.6
readonly commit=15faca15532b34db3106d50f162e5edc2503d6d6
readonly source_url="https://codeload.github.com/hunspell/hunspell/tar.gz/$commit"
readonly source_sha256=58eb4c2933c2c4c20952c3022fcbf99c0f1d95eaaeda35ad32ac1706b34194d6
readonly emscripten_version=4.0.10
readonly emscripten_commit=b7dc6e5747465580df5984e723b9d1f10d8e804b
readonly source_name="hunspell-$version-source.tar.gz"
readonly project_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

usage() {
  printf 'Usage: %s [output-directory]\nDefault: build/hunspell-wasm (relative to the working directory)\nRequires Emscripten %s (em++ on PATH).\nSet PI_SPELL_HUNSPELL_SOURCE to use a local source archive instead of the shipped one.\nSet PI_SPELL_BUILD_NATIVE_PROBE=1 to also build the test-only native checker.\n' \
    "${0##*/}" "$emscripten_version"
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

if [[ ${1:-} == -h || ${1:-} == --help ]]; then
  usage
  exit 0
fi
if (( $# > 1 )) || [[ ${1:-} == -* ]]; then
  usage >&2
  exit 2
fi
output=${1:-build/hunspell-wasm}
[[ $output == /* ]] || output="$PWD/$output"

command -v em++ >/dev/null || die "Install and activate official emsdk $emscripten_version, then source emsdk_env.sh."
compiler=$(em++ --version)
compiler_banner=${compiler%%$'\n'*}
version_pattern=${emscripten_version//./[.]}
if ! [[ $compiler_banner =~ ^emcc\ \(Emscripten\ .*\)\ $version_pattern\ \($emscripten_commit\)$ ]]; then
  die "Expected Emscripten $emscripten_version ($emscripten_commit); got: $compiler_banner"
fi
emscripten_root=$(cd -- "$(dirname -- "$(command -v em++)")" && pwd -P)

if command -v sha256sum >/dev/null; then
  sha256=(sha256sum)
elif command -v shasum >/dev/null; then
  sha256=(shasum -a 256)
else
  die 'Install sha256sum or shasum to verify the source archive.'
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/hunspell-wasm.XXXXXXXX")
work=$(cd -- "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

archive="$work/$source_name"
bundled="$project_root/assets/hunspell-wasm/$source_name"
if [[ -n ${PI_SPELL_HUNSPELL_SOURCE:-} || -f $bundled ]]; then
  cp -- "${PI_SPELL_HUNSPELL_SOURCE:-$bundled}" "$archive"
else
  printf 'Fetching Hunspell %s (%s)\n' "$version" "$commit"
  curl -q --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --retry 3 --connect-timeout 20 --output "$archive" "$source_url"
fi
actual_sha256=$("${sha256[@]}" < "$archive")
actual_sha256=${actual_sha256%% *}
[[ $actual_sha256 == "$source_sha256" ]] || die "Source SHA-256 mismatch: expected $source_sha256, got $actual_sha256"
tar -xzf "$archive" -C "$work"
source_dir="$work/hunspell-$commit"
staging="$work/artifacts"
mkdir "$staging"

# Match configure.ac's substitutions for the pinned version and a static-only
# library with Clang visibility support. Only these build headers are generated;
# the upstream library sources are not patched.
IFS=. read -r major minor patch <<< "$version"
headers="$source_dir/src/hunspell"
sed -e "s/@HUNSPELL_VERSION_MAJOR@/$major/g" \
    -e "s/@HUNSPELL_VERSION_MINOR@/$minor/g" \
    -e "s/@HUNSPELL_VERSION_PATCH@/$patch/g" \
    -e "s/@VERSION@/$version/g" \
    "$headers/hunversion.h.in" > "$headers/hunversion.h"
sed -e 's/@HUNSPELL_STATIC_ONLY@/1/g' -e 's/@HAVE_VISIBILITY@/1/g' \
    "$headers/hunvisapi.h.in" > "$headers/hunvisapi.h"

# The .cxx entries in upstream src/hunspell/Makefile.am, in its order.
sources=(
  affentry.cxx affixmgr.cxx csutil.cxx filemgr.cxx hashmgr.cxx hunspell.cxx
  hunspelltrace.cxx hunzip.cxx phonet.cxx replist.cxx suggestmgr.cxx
)
exports='["_Hunspell_create","_Hunspell_destroy","_Hunspell_spell","_Hunspell_suggest","_Hunspell_free_list","_malloc","_free"]'
runtime='["FS","UTF8ToString","stringToUTF8","lengthBytesUTF8","getValue"]'
args=(
  -std=c++14 -Oz -fvisibility=hidden -DBUILDING_LIBHUNSPELL -DHUNSPELL_STATIC
  --no-entry -sENVIRONMENT=node -sMODULARIZE=1 -sEXPORT_ES6=1
  -sFORCE_FILESYSTEM=1 -sALLOW_MEMORY_GROWTH=1
  "-sEXPORTED_FUNCTIONS=$exports" "-sEXPORTED_RUNTIME_METHODS=$runtime"
  "${sources[@]/#/src/hunspell/}" -o ../artifacts/hunspell.mjs
)
printf 'Compiling with %s\n' "$compiler_banner"
(cd "$source_dir" && em++ "${args[@]}")

licenses=(COPYING COPYING.LESSER COPYING.MPL license.hunspell license.myspell)
for license in "${licenses[@]}"; do
  cp "$source_dir/$license" "$staging/"
done
cp "$archive" "$staging/"
cp "$emscripten_root/LICENSE" "$staging/LICENSE.emscripten"
cp "$emscripten_root/AUTHORS" "$staging/AUTHORS.emscripten"
cp "$emscripten_root/system/lib/libc/musl/COPYRIGHT" "$staging/COPYRIGHT.musl"
for library in libcxx libcxxabi compiler-rt; do
  cp "$emscripten_root/system/lib/$library/LICENSE.TXT" "$staging/LICENSE.$library"
done
chmod 644 "$staging/hunspell.wasm"
artifacts=(hunspell.mjs hunspell.wasm "$source_name" "${licenses[@]}" LICENSE.emscripten AUTHORS.emscripten
  COPYRIGHT.musl LICENSE.libcxx LICENSE.libcxxabi LICENSE.compiler-rt)
{
  printf 'Hunspell version: %s\nCommit: %s\nSource archive: %s\nSource SHA-256: %s\n' \
    "$version" "$commit" "$source_url" "$source_sha256"
  printf 'Hunspell binary redistribution: MPL 1.1 (see COPYING.MPL); this distribution includes the corresponding upstream source as %s. Hunspell is separate from Tyop, which remains MIT-licensed.\n' "$source_name"
  printf 'Emscripten: %s\n' "$compiler_banner"
  printf 'Generated headers: hunversion.h (version %s), hunvisapi.h (static-only=1, visibility=1)\n' "$version"
  printf 'Build command (from the extracted source root): em++'
  printf ' %q' "${args[@]}"
  printf '\nArtifact SHA-256:\n'
  (cd "$staging" && "${sha256[@]}" "${artifacts[@]}")
} > "$staging/provenance.txt"

artifacts+=(provenance.txt)
if [[ ${PI_SPELL_BUILD_NATIVE_PROBE:-0} == 1 ]]; then
  command -v c++ >/dev/null || die 'The optional parity probe requires a native C++ compiler.'
  probe_src="$project_root/scripts/hunspell-native-probe.cc"
  printf 'Compiling the native parity probe\n'
  (cd "$source_dir" && c++ -std=c++14 -O2 -DHUNSPELL_STATIC -DBUILDING_LIBHUNSPELL -Isrc/hunspell \
    "${sources[@]/#/src/hunspell/}" "$probe_src" -o "$staging/hunspell-native-probe")
  artifacts+=(hunspell-native-probe)
fi
mkdir -p -- "$output"
for artifact in "${artifacts[@]}"; do
  path="$output/$artifact"
  if [[ -L $path || ( -e $path && ! -f $path ) ]]; then
    die "Refusing to overwrite $path (not a regular file)"
  fi
done
# Keep generated artifacts untracked without changing the repository's ignore
# rules. Do not replace an ignore file that the caller already manages.
if [[ $output != "$project_root/assets/hunspell-wasm" && ! -e $output/.gitignore && ! -L $output/.gitignore ]]; then
  (set -o noclobber; printf '/%s\n' .gitignore "${artifacts[@]}" > "$output/.gitignore")
fi
for artifact in "${artifacts[@]}"; do
  mv -f -- "$staging/$artifact" "$output/"
done
printf 'Built Hunspell WASM in %s\n' "$output"
