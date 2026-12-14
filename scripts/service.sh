#!/usr/bin/env bash
# service.sh: runs the watchdog server as a systemd user service.
#
#   scripts/service.sh install    write ~/.config/systemd/user/effective-doodle.service
#   scripts/service.sh enable     install, start now and start at every boot
#   scripts/service.sh disable    no start at boot; stop it now
#   scripts/service.sh uninstall  disable and remove the unit file
#   scripts/service.sh status     show whether it is enabled and running
#
# Starting at boot also needs lingering (the user's services run without a
# login) and Docker enabled. See docs/AUTOSTART.md.
set -euo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
UNIT=effective-doodle.service
UNIT_DIR=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
UNIT_FILE=$UNIT_DIR/$UNIT

die() { echo "Error: $*" >&2; exit 1; }

install_unit() {
  local node
  node=$(command -v node) || die "node is not on PATH"
  [ -f "$ROOT/config/stacks.json" ] || die "$ROOT/config/stacks.json is missing. Copy config/stacks.example.json first."
  mkdir -p "$UNIT_DIR"
  cat > "$UNIT_FILE" <<UNITEOF
[Unit]
Description=effective-doodle watchdog, log register and autorestarter
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$ROOT
Environment="PATH=$(dirname "$node"):$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
Environment="WATCHDOG_CONFIG=$ROOT/config/stacks.json"
# Optional settings (WATCHDOG_PORT, WATCHDOG_TOKEN, variables the config uses).
EnvironmentFile=-$ROOT/.env
ExecStart="$node" "$ROOT/src/server.js"
Restart=on-failure
RestartSec=10s

[Install]
WantedBy=default.target
UNITEOF
  systemctl --user daemon-reload
  echo "Wrote $UNIT_FILE"
}

linger_note() {
  if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)" != yes ]; then
    echo "Note: lingering is off, so the service starts at login, not at boot."
    echo "      To start it at boot, someone with sudo runs: sudo loginctl enable-linger $USER"
  fi
  if [ "$(systemctl is-enabled docker.service 2>/dev/null || true)" != enabled ]; then
    echo "Note: docker.service is not enabled, so Docker stacks stay down after a boot."
    echo "      To start Docker at boot: sudo systemctl enable docker.service docker.socket"
  fi
}

case ${1-} in
  install)
    install_unit
    ;;
  enable)
    install_unit
    systemctl --user enable --now "$UNIT"
    echo "$UNIT is enabled and running."
    linger_note
    ;;
  disable)
    systemctl --user disable --now "$UNIT" 2>/dev/null || true
    echo "$UNIT is disabled and stopped. It does not start at boot."
    ;;
  uninstall)
    systemctl --user disable --now "$UNIT" 2>/dev/null || true
    rm -f "$UNIT_FILE"
    systemctl --user daemon-reload
    echo "Removed $UNIT_FILE"
    ;;
  status)
    # "is-enabled" prints its answer and exits non-zero when not enabled.
    value() { local out; out=$("$@" 2>/dev/null || true); printf '%s' "${out:-unknown}"; }
    [ -f "$UNIT_FILE" ] || echo "unit:    not installed ($UNIT_FILE)"
    echo "enabled: $(value systemctl --user is-enabled "$UNIT")"
    echo "active:  $(value systemctl --user is-active "$UNIT")"
    echo "linger:  $(value loginctl show-user "$USER" -p Linger --value)"
    echo "docker:  $(value systemctl is-enabled docker.service) at boot"
    ;;
  *)
    echo "Usage: $0 <install|enable|disable|uninstall|status>" >&2
    exit 2
    ;;
esac
