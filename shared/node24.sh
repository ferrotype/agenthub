# Shared POSIX launcher policy. Source from bash; never write diagnostics to stdout.
# A usable Node 24 on PATH wins, including a non-nvm installation.
if ! node -e 'process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 1)' >/dev/null 2>&1; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ ! -s "$NVM_DIR/nvm.sh" ]; then
    echo "agenthub: Node 24 is not on PATH and nvm is unavailable at $NVM_DIR/nvm.sh" >&2
    exit 1
  fi
  if ! . "$NVM_DIR/nvm.sh" --no-use >&2; then
    echo "agenthub: could not initialize nvm" >&2
    exit 1
  fi
  if ! nvm use --silent 24 >/dev/null; then
    echo "agenthub: install Node 24 on PATH or a Node 24 release with nvm" >&2
    exit 1
  fi
  if ! node -e 'process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 1)' >/dev/null 2>&1; then
    echo "agenthub: nvm did not select a usable Node 24" >&2
    exit 1
  fi
fi
