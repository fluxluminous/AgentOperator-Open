#!/bin/bash
# Menu-bar glanceable state: SwiftBar + the fleet plugin. Idempotent.
set -euo pipefail

FLEET_DIR="$(cd "$(dirname "$0")" && pwd)"
PLUGINS="$HOME/.agentoperator/swiftbar-plugins"

brew list --cask swiftbar >/dev/null 2>&1 || brew install --cask swiftbar
mkdir -p "$PLUGINS"
ln -sf "$FLEET_DIR/menubar/fleet.30s.sh" "$PLUGINS/fleet.30s.sh"
chmod +x "$FLEET_DIR/menubar/fleet.30s.sh"

# Point SwiftBar at our plugin folder before first launch (skips the chooser).
defaults write com.ameba.SwiftBar PluginDirectory "$PLUGINS"
defaults write com.ameba.SwiftBar SUEnableAutomaticChecks -bool false

open -a SwiftBar
echo "SwiftBar running; the fleet lives in your menu bar (updates every 30s)."
