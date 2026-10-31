#!/bin/bash
# Optional nvm-backed entry point; install a stable symlink to this script.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ ! -s "$NVM_DIR/nvm.sh" ]; then
  echo "agenthub: nvm is unavailable at $NVM_DIR/nvm.sh" >&2
  exit 1
fi
if ! . "$NVM_DIR/nvm.sh" --no-use; then
  echo "agenthub: could not initialize nvm" >&2
  exit 1
fi
if ! nvm use --silent 24 >/dev/null; then
  echo "agenthub: install a Node 24 release with nvm before starting AgentHub" >&2
  exit 1
fi
case "$0" in
  /*) agenthub_command="$0" ;;
  *) agenthub_command="$PWD/$0" ;;
esac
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
