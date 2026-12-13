#!/bin/bash
# Install the phone link helper (ao-link) as a launchd agent, so an iPhone can reach this Mac by
# scanning a code, with no Tailscale. Safe to run again; asks for no password; needs no Rust.
#   voice/link/install.sh                download the release pinned in RELEASE, check its sha256
#   voice/link/install.sh --from-source  build it here with cargo instead (only if cargo exists)
#   voice/link/install.sh --direct       also allow direct network paths (may show the macOS
#                                        Local Network prompt; the default never dials the LAN)
# Puts: ~/.agentoperator/bin/ao-link (the helper), ~/.agentoperator/link (its keys and paired
# phones, 0700), ~/Library/LaunchAgents/<label>.plist (the label is the one in this folder's
# plist template), voice/link/logs (logs).
# The bridge's "Connect your iPhone" card finds the helper and its state at those same paths.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
TEMPLATE="$(ls "$HERE"/*.plist 2>/dev/null | head -1)"
[ -n "$TEMPLATE" ] || { echo "link: error: no launchd template (*.plist) in $HERE" >&2; exit 1; }
LABEL="$(/usr/libexec/PlistBuddy -c 'Print :Label' "$TEMPLATE")"
AO="$HOME/.agentoperator"
BIN="$AO/bin/ao-link"
LINK_HOME="$AO/link"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"

FROM_SOURCE=0
DIRECT=0
for a in "$@"; do
  case "$a" in
    --from-source) FROM_SOURCE=1 ;;
    --direct) DIRECT=1 ;;
    -h|--help) sed -n '2,11p' "$0"; exit 0 ;;
    *) echo "link: unknown option $a (see --help)" >&2; exit 2 ;;
  esac
done

say() { echo "link: $*"; }
die() { echo "link: error: $*" >&2; exit 1; }
sha_of() { shasum -a 256 "$1" | cut -d' ' -f1; }
val() { sed -n "s/^$1=//p" "$HERE/RELEASE" | head -1; }

[ "$(uname -s)" = Darwin ] || die "the phone link helper installs on macOS only"
mkdir -p "$AO/bin" "$HERE/logs" "$HOME/Library/LaunchAgents"
mkdir -p -m 700 "$LINK_HOME"
tmp_bin=""
tmp_plist=""
trap 'rm -f "$tmp_bin" "$tmp_plist"' EXIT
changed=0

# ---- 1. the helper binary ----
if [ "$FROM_SOURCE" = 1 ]; then
  export PATH="$HOME/.cargo/bin:$PATH"
  command -v cargo >/dev/null || die "--from-source needs Rust (cargo); run without it to download the ready-made helper"
  say "building from source (a few minutes the first time)"
  (cd "$HERE" && nice -n 19 cargo build --release --locked --bin ao-link -j 3 --quiet)
  if [ ! -x "$BIN" ] || ! cmp -s "$HERE/target/release/ao-link" "$BIN"; then
    tmp_bin=$(mktemp "$AO/bin/.ao-link.XXXXXX")
    cp "$HERE/target/release/ao-link" "$tmp_bin"
    chmod 755 "$tmp_bin" && mv -f "$tmp_bin" "$BIN" && tmp_bin=""
    changed=1
  fi
else
  REPO=$(val repo); VERSION=$(val version); SHA=$(val sha256)
  [[ "$SHA" =~ ^[0-9a-f]{64}$ ]] || die "voice/link/RELEASE has no sha256 yet; pull the repo again later, or use --from-source"
  if [ -x "$BIN" ] && [ "$(sha_of "$BIN")" = "$SHA" ]; then
    say "helper $VERSION already in place"
  else
    url="https://github.com/$REPO/releases/download/ao-link-v$VERSION/ao-link"
    say "downloading helper $VERSION"
    tmp_bin=$(mktemp "$AO/bin/.ao-link.XXXXXX")
    curl -fsSL --retry 3 --connect-timeout 20 -o "$tmp_bin" "$url" || die "could not download $url (check the internet connection, then run this again)"
    got=$(sha_of "$tmp_bin")
    [ "$got" = "$SHA" ] || die "the download does not match the pinned sha256 (got $got); nothing was installed"
    chmod 755 "$tmp_bin"
    xattr -c "$tmp_bin" 2>/dev/null || true
    mv -f "$tmp_bin" "$BIN" && tmp_bin=""
    changed=1
  fi
fi

# ---- 2. the launchd job ----
# Default: relay only. The code has no "direct but not on the LAN" switch yet, and dialing a LAN
# address is what raises the macOS Local Network prompt, so the safe default drops IP transports.
args='<string>serve</string>'
[ "$DIRECT" = 1 ] || args='<string>serve</string><string>--relay-only</string>'
tmp_plist=$(mktemp "${TMPDIR:-/tmp}/ao-link-plist.XXXXXX")
sed -e "s#/Users/alex/code/AgentOperator/voice/link/target/release/ao-link#$BIN#g" \
    -e "s#/Users/alex/code/AgentOperator/voice/link#$HERE#g" \
    -e "s#<string>serve</string>#$args#" \
    -e "s#/Users/alex#$HOME#g" \
    "$TEMPLATE" > "$tmp_plist"
plutil -lint -s "$tmp_plist" || die "the generated launchd file is not valid"
if [ ! -f "$PLIST" ] || ! cmp -s "$tmp_plist" "$PLIST"; then
  mv -f "$tmp_plist" "$PLIST" && tmp_plist=""
  chmod 644 "$PLIST"
  changed=1
fi

loaded=0
launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 && loaded=1
if [ "$loaded" = 1 ] && [ "$changed" = 0 ]; then
  say "already running"
else
  if [ "$loaded" = 1 ]; then
    launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
    # bootout returns before the job is gone; bootstrap too early fails with error 5.
    for _ in $(seq 1 20); do launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
  fi
  rm -f "$LINK_HOME/status.json"
  ok=0
  for _ in 1 2 3 4 5; do launchctl bootstrap "$DOMAIN" "$PLIST" && { ok=1; break; }; sleep 1; done
  [ "$ok" = 1 ] || die "launchd would not load $PLIST"
fi

# ---- 3. wait until the helper says it is up ----
for _ in $(seq 1 30); do
  if [ -f "$LINK_HOME/status.json" ]; then
    pid=$(sed -n 's/.*"pid"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$LINK_HOME/status.json" | head -1)
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "Phone link is on. To connect an iPhone, choose \"Connect your iPhone\" on the Agent Operator page on this Mac."
      exit 0
    fi
  fi
  sleep 1
done
die "the helper did not start within 30 seconds; see $HERE/logs/link.err.log"
