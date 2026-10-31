# Shared POSIX launcher policy. Source from bash; diagnostics go to stderr.
agenthub_node24() { "$1" -e 'process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 1)' >/dev/null 2>&1; }
if ! agenthub_node24 node; then
  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [ -s "$NVM_DIR/nvm.sh" ]; then
    . "$NVM_DIR/nvm.sh" --no-use >&2 && nvm use --silent 24 >/dev/null
  fi
  if ! agenthub_node24 node; then
    # GUI applications may omit package-manager prefixes from PATH.
    for agenthub_candidate in "${AGENTHUB_NODE:-}" /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.volta/bin/node" "$HOME/.asdf/shims/node" "${AGENTHUB_NODE_FALLBACK:-}"; do
      if [ -n "$agenthub_candidate" ] && agenthub_node24 "$agenthub_candidate"; then
        export PATH="$(dirname "$agenthub_candidate"):$PATH"
        break
      fi
    done
  fi
  if ! agenthub_node24 node; then
    echo "agenthub: Node 24 is not on PATH; install Node 24 or configure nvm / AGENTHUB_NODE" >&2
    exit 1
  fi
fi
unset -f agenthub_node24
