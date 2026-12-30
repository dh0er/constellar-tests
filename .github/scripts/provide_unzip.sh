#!/usr/bin/env bash
# flutter-action unpacks a downloaded SDK with `unzip`, which the Windows image
# lacks. It only shows when the SDK is not in the cache. The tar of Windows
# reads zip files. Same step as "Provide unzip" in release-build.yml of the
# source repository.
set -euo pipefail
if command -v unzip; then exit 0; fi
mkdir -p "$RUNNER_TEMP/unzip-bin"
cat > "$RUNNER_TEMP/unzip-bin/unzip" <<'SH'
#!/usr/bin/env bash
# Only the call of flutter-action: unzip -q -o <archive> -d <directory>
set -euo pipefail
if [ "$#" -ne 5 ] || [ "$1 $2 $4" != "-q -o -d" ]; then
  echo "unzip shim: unexpected arguments: $*" >&2
  exit 2
fi
exec "$(cygpath -S)/tar.exe" -xf "$3" -C "$5"
SH
chmod +x "$RUNNER_TEMP/unzip-bin/unzip"
cygpath -w "$RUNNER_TEMP/unzip-bin" >> "$GITHUB_PATH"
