#!/bin/bash
# Stable entry point: Node 24 on PATH first, nvm only as a fallback.
case "$0" in
  /*) agenthub_command="$0" ;;
  *) agenthub_command="$PWD/$0" ;;
esac
# Resolve this symlink before Node is available, including relative link targets.
agenthub_source="$agenthub_command"
while [ -L "$agenthub_source" ]; do
  agenthub_link=$(readlink "$agenthub_source") || exit 1
  case "$agenthub_link" in
    /*) agenthub_source="$agenthub_link" ;;
    *) agenthub_source="$(dirname "$agenthub_source")/$agenthub_link" ;;
  esac
done
. "$(dirname "$agenthub_source")/../shared/node24.sh" || exit 1
agenthub_package_dir="${AGENTHUB_PACKAGE_DIR:-$(node --input-type=commonjs -e '
  const fs = require("node:fs"), path = require("node:path");
  process.stdout.write(path.resolve(path.dirname(fs.realpathSync(process.argv[1])), ".."));
' "$agenthub_command")}" || exit 1
agenthub_entry=$(node --input-type=commonjs -e '
  const fs = require("node:fs"), path = require("node:path");
  const root = process.argv[1];
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const entry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.agenthub;
  if (!entry) throw new Error("package.json has no agenthub executable");
  process.stdout.write(path.resolve(root, entry));
' "$agenthub_package_dir") || exit 1
export AGENTHUB_COMMAND="${AGENTHUB_COMMAND:-$agenthub_command}"
if [ "$#" -eq 0 ] || [ "$1" = "start" ]; then
  exec node --env-file-if-exists="$agenthub_package_dir/.env" "$agenthub_entry" "$@"
fi
exec node "$agenthub_entry" "$@"
