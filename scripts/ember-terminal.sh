#!/bin/sh
# Starts the Ember terminal agent on macOS or Linux:  scripts/ember-terminal.sh  [agent flags, e.g. --setup]
# Checks Node.js and Ollama, installs the agent's packages when they are missing or package-lock.json
# changed, then starts the agent in this terminal. It installs no system software: for a missing tool it
# prints the command to install it.
# NODE, NPM and OLLAMA may name the programs to use (the sandbox test passes fakes this way).

set -u

REPO=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
AGENT="$REPO/agent"
NODE=${NODE:-node}
NPM=${NPM:-npm}
OLLAMA=${OLLAMA:-ollama}

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
stop_with() { printf '\n%s\n' "$*"; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# The agent runs in agent/, so a relative --cwd would be read from there. Make it full from the folder
# the script was started in (--cwd X and --cwd=X; the second is passed on as --cwd X).
START_DIR=$(pwd)
from_start() {
  case $1 in
    /*) printf '%s' "$1" ;;
    *) (CDPATH= cd -- "$START_DIR" 2>/dev/null && CDPATH= cd -- "$1" 2>/dev/null && pwd) || printf '%s/%s' "$START_DIR" "$1" ;;
  esac
}
count=$#
want_cwd=no
while [ "$count" -gt 0 ]; do
  a=$1
  shift
  count=$((count - 1))
  if [ "$want_cwd" = yes ]; then
    want_cwd=no
    case $a in
      '' | --*) ;;
      *) set -- "$@" "$(from_start "$a")"; continue ;;
    esac
  fi
  case $a in
    --cwd) want_cwd=yes; set -- "$@" "$a" ;;
    --cwd=?*) set -- "$@" --cwd "$(from_start "${a#--cwd=}")" ;;
    *) set -- "$@" "$a" ;;
  esac
done

case "$(uname -s 2>/dev/null)" in
  Darwin) OS=mac ;;
  *) OS=linux ;;
esac

say ''
say 'Ember terminal agent'
say "Ember folder: $REPO"
[ -f "$AGENT/package.json" ] || stop_with "The agent folder is missing ($AGENT). Download the whole repository and run this again."

# The Node.js version the agent needs, from agent/package.json ("engines": {"node": ">=22"}).
NODE_MIN=$(sed -n 's/.*"node"[^0-9]*\([0-9][0-9]*\).*/\1/p' "$AGENT/package.json" | head -n 1)
[ -n "$NODE_MIN" ] || NODE_MIN=22

# ---------------------------------------------------------------- 1. Node.js
step "Checking Node.js ($NODE_MIN or newer)"
NODE_MAJOR=0
if have "$NODE"; then
  NODE_MAJOR=$("$NODE" --version 2>/dev/null | sed -n 's/^v\{0,1\}\([0-9][0-9]*\)\..*/\1/p')
  [ -n "$NODE_MAJOR" ] || NODE_MAJOR=0
fi
if [ "$NODE_MAJOR" -lt "$NODE_MIN" ]; then
  if [ "$NODE_MAJOR" -gt 0 ]; then say "Node.js $NODE_MAJOR is installed, but Ember needs $NODE_MIN or newer."
  else say 'Node.js is not installed. Ember runs on Node.js.'; fi
  if [ "$OS" = mac ]; then
    say '  Install it with Homebrew:  brew install node'
  else
    say '  Install it with your package manager or nvm, for example:  nvm install --lts'
  fi
  stop_with "  or download the LTS version from https://nodejs.org, then run scripts/ember-terminal.sh again."
fi
have "$NPM" || stop_with 'npm (it comes with Node.js) was not found. Reinstall Node.js LTS from https://nodejs.org.'
say "Node.js: version $NODE_MAJOR"

# ---------------------------------------------------------------- 2. Ollama (local models only)
# Skipped when the agent will use a cloud provider: --provider <name> here, or EMBER_PROVIDER in agent/.env.
PROVIDER=''
WANTS_SETUP=no
prev=''
for a in "$@"; do
  [ "$prev" = '--provider' ] && PROVIDER=$a
  [ "$a" = '--setup' ] && WANTS_SETUP=yes
  prev=$a
done
if [ -z "$PROVIDER" ] && [ -f "$AGENT/.env" ]; then
  PROVIDER=$(sed -n "s/^[[:space:]]*EMBER_PROVIDER[[:space:]]*=[[:space:]]*[\"']\{0,1\}\([A-Za-z0-9_-]*\).*/\1/p" "$AGENT/.env" | tail -n 1)
fi
step 'Checking Ollama (runs local models)'
if [ -n "$PROVIDER" ] && [ "$PROVIDER" != local ] && [ "$WANTS_SETUP" = no ]; then
  say "Ember is set to use $PROVIDER, so Ollama is not needed. (Run scripts/ember-terminal.sh --setup to choose again.)"
elif have "$OLLAMA"; then
  if ! "$OLLAMA" list >/dev/null 2>&1; then
    say 'Ollama is installed but not running; starting it in the background...'
    nohup "$OLLAMA" serve >/dev/null 2>&1 &
    i=0
    while [ $i -lt 15 ]; do
      sleep 1
      "$OLLAMA" list >/dev/null 2>&1 && break
      i=$((i + 1))
    done
  fi
  if "$OLLAMA" list >/dev/null 2>&1; then say 'Ollama: running'
  else say 'Ollama did not answer yet. Ember setup checks again and lets you retry (press r).'; fi
else
  say 'Ollama is not installed. It is only needed for local models (free, private, no API key);'
  say 'with a cloud provider and an API key, Ember works without it. To install it:'
  if [ "$OS" = mac ]; then say '  brew install ollama   (or download the app from https://ollama.com/download)'
  else say '  curl -fsSL https://ollama.com/install.sh | sh   (see https://ollama.com/download)'; fi
  say 'Continuing without Ollama: choose a cloud provider and paste its API key in setup.'
fi

# ---------------------------------------------------------------- 3. Agent packages
step 'Checking the agent packages'
hash_of() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
  elif have shasum; then shasum -a 256 "$1" | cut -d' ' -f1
  else cksum "$1" | cut -d' ' -f1; fi
}
STAMP="$AGENT/node_modules/.ember-terminal-installed"
WANT=$(hash_of "$AGENT/package-lock.json")
HAVE=''
[ -f "$STAMP" ] && HAVE=$(cat "$STAMP")
if [ -d "$AGENT/node_modules" ] && [ "$HAVE" = "$WANT" ]; then
  say 'Packages already installed.'
else
  say 'Installing the agent packages (once, and again only when package-lock.json changes)...'
  say 'This can take a few minutes. "npm warn" and "npm notice" lines are normal; only a failure stops here.'
  (cd "$AGENT" && "$NPM" ci --no-audit --no-fund) ||
    stop_with 'Installing the packages failed (see the message above). Check the internet connection and run this again.'
  mkdir -p "$AGENT/node_modules"
  printf '%s\n' "$WANT" > "$STAMP"
fi

# ---------------------------------------------------------------- 4. Start the agent
step 'Starting Ember'
cd "$AGENT" || exit 1
if [ $# -gt 0 ]; then exec "$NPM" run dev -- "$@"; else exec "$NPM" run dev; fi
