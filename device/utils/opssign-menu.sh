#!/bin/bash
# OPSsign2 admin menu - shown when opstech logs in over SSH.
#
#   /opt/opssign/utils/opssign-menu.sh
#
# Escape hatches: option 0/q (shell), `ssh opstech@sign /bin/bash`, or
# `touch ~/.nomenu` to turn the menu off for that account.

OPSSIGN_ROOT="/opt/opssign"
UTILS="$OPSSIGN_ROOT/utils"
SCRIPTS="$OPSSIGN_ROOT/scripts"
CONF="$OPSSIGN_ROOT/config/device.conf"

# --- helpers ----------------------------------------------------------------
boot_mount() { [ -d /boot/firmware ] && echo /boot/firmware || echo /boot; }
cmdline_file() { echo "$(boot_mount)/cmdline.txt"; }

overlay_running() { [ "$(findmnt -n -o FSTYPE / 2>/dev/null)" = "overlay" ]; }
# What the NEXT boot will do (kernel cmdline token, or raspi-config state)
overlay_next() {
    if grep -q "overlayroot=" "$(cmdline_file)" 2>/dev/null; then echo on
    elif grep -q "boot=overlay\|overlayfs" "$(cmdline_file)" 2>/dev/null; then echo on
    else echo off; fi
}
boot_opts() { findmnt -n -o OPTIONS "$(boot_mount)" 2>/dev/null | cut -d, -f1; }

c() { # colour only on a terminal
    [ -t 1 ] || { shift; printf '%s' "$*"; return; }
    case "$1" in
        g) printf '\033[32m%s\033[0m' "${*:2}" ;;
        r) printf '\033[31m%s\033[0m' "${*:2}" ;;
        y) printf '\033[33m%s\033[0m' "${*:2}" ;;
        b) printf '\033[1m%s\033[0m' "${*:2}" ;;
        *) printf '%s' "${*:2}" ;;
    esac
}

kiosk_state() {
    if systemctl cat opssign-kiosk.service >/dev/null 2>&1; then
        systemctl is-active --quiet opssign-kiosk.service && c g "running" || c r "STOPPED"
    elif pgrep -u opssign -x chromium >/dev/null 2>&1 \
      || pgrep -u opssign -f chromium >/dev/null 2>&1; then
        c g "running"
    else
        c r "NOT RUNNING"
    fi
}
svc_state() {
    systemctl is-active --quiet "$1" && c g "running" || c r "STOPPED"
}

pause() { echo; read -r -p "Press Enter to return to the menu... " _; }
confirm() { local a; read -r -p "$1 [y/N] " a; [[ "$a" =~ ^[Yy]([Ee][Ss])?$ ]]; }

dashboard() {
    local ov_now ov_next did
    overlay_running && ov_now="ACTIVE (writes go to RAM)" || ov_now="off (writes go to the card)"
    ov_next=$(overlay_next)
    did=$(grep '^DEVICE_ID=' "$CONF" 2>/dev/null | cut -d= -f2-)
    clear 2>/dev/null
    echo "=============================================================="
    printf ' %s   %s\n' "$(c b "OPSsign admin")" "$(hostname)"
    echo "=============================================================="
    printf ' Device ID   : %s\n' "${did:-unknown}"
    printf ' IP address  : %s\n' "$(hostname -I 2>/dev/null | awk '{print $1}')"
    printf ' Kernel      : %s   Up: %s\n' "$(uname -r)" "$(uptime -p | sed 's/^up //')"
    echo " --------------------------------------------------------------"
    if overlay_running; then
        printf ' Overlay now : %s\n' "$(c y "$ov_now")"
    else
        printf ' Overlay now : %s\n' "$(c g "$ov_now")"
    fi
    local nx="$ov_next"
    if { overlay_running && [ "$nx" = on ]; } || { ! overlay_running && [ "$nx" = off ]; }; then
        printf ' Next boot   : %s\n' "$nx"
    else
        printf ' Next boot   : %s  %s\n' "$nx" "$(c y "<-- differs; reboot to apply")"
    fi
    local bo; bo=$(boot_opts)
    if [ "$bo" = rw ]; then
        printf ' Boot part.  : %s\n' "$(c g rw)"
    else
        printf ' Boot part.  : %s  %s\n' "$(c y "${bo:-?}")" "(read-only: kernel updates will fail)"
    fi
    echo " --------------------------------------------------------------"
    printf ' Kiosk (Chromium) : %s\n' "$(kiosk_state)"
    printf ' x11vnc           : %s\n' "$(svc_state x11vnc.service)"
    local pend; pend=$(cat "$(boot_mount)/opssign-update-stage" 2>/dev/null)
    [ -n "$pend" ] && printf ' Update in progress: stage "%s"\n' "$(c y "$pend")"
    echo "=============================================================="
}

# --- actions ----------------------------------------------------------------
do_updates() {
    echo "Refreshing package lists (needs the network)..."
    if overlay_running; then
        echo "(Overlay is on, so this list is only a preview; it is not saved.)"
    fi
    sudo apt-get update -qq 2>&1 | tail -3
    local list; list=$(apt list --upgradable 2>/dev/null | grep -v '^Listing')
    if [ -z "$list" ]; then
        echo; c g "No updates available."; echo
        pause; return
    fi
    echo; echo "$(echo "$list" | wc -l) package(s) can be upgraded:"
    echo "$list" | cut -d/ -f1 | column -c 78 2>/dev/null || echo "$list" | cut -d/ -f1
    echo
    echo "Applying updates will:"
    echo "  - turn the overlay off and reboot, upgrade, then turn it back on"
    echo "  - reboot the sign 2-4 times (about 5-15 minutes in total)"
    echo "  - disconnect this SSH session; log back in later to check"
    echo
    confirm "Apply updates now?" || { echo "Cancelled."; pause; return; }
    echo "Starting. The sign will reboot shortly..."
    sudo "$SCRIPTS/update-device.sh" --full
    pause
}

do_overlay_toggle() {
    if overlay_running || [ "$(overlay_next)" = on ]; then
        echo "Overlay is set to ON. Turning it OFF makes / writable after a reboot."
        confirm "Disable the overlay?" || { echo "Cancelled."; pause; return; }
        sudo "$UTILS/setup-overlay.sh" disable
        echo
        if confirm "Reboot now to apply?"; then sudo reboot; fi
    else
        echo "Overlay is OFF. Turning it ON locks / (writes go to RAM) after a reboot."
        confirm "Enable the overlay?" || { echo "Cancelled."; pause; return; }
        sudo "$UTILS/setup-overlay.sh" enable
        echo
        if confirm "Reboot now to apply?"; then sudo reboot; fi
    fi
    pause
}

do_test_display()  { "$UTILS/test-display.sh"; pause; }
do_reset_kiosk()   {
    confirm "Restart the kiosk session (screen will blank briefly)?" || return
    sudo "$UTILS/reset-kiosk.sh"; pause
}
do_set_id() {
    if overlay_running; then
        echo "Overlay is active; turn it off and reboot before changing the device ID."
        pause; return
    fi
    read -r -p "New device ID (e.g. OPSsign-HS2): " id
    [ -n "$id" ] || return
    sudo "$UTILS/set-device-id.sh" "$id"; pause
}
do_status_full()   { "$UTILS/setup-overlay.sh" status; pause; }
do_shell()         { echo "Type 'exit' to return to the menu."; OPSSIGN_MENU_ACTIVE=1 bash -l; }

# --- main loop --------------------------------------------------------------
while true; do
    dashboard
    cat <<'MENU'
  1) Software updates
  2) Overlay on/off (toggle)
  3) Command shell
  4) Reboot
  5) Shut down
  --- tools ---
  6) Test display (diagnostic)
  7) Restart kiosk session
  8) Set device ID
  9) Overlay details
  q) Quit (log out)
MENU
    read -r -p "Choose: " ch || exit 0
    case "$ch" in
        1) do_updates ;;
        2) do_overlay_toggle ;;
        3) do_shell ;;
        4) confirm "Reboot this sign now?" && { sudo reboot; exit 0; } ;;
        5) confirm "Shut down this sign? (it needs a power cycle to come back)" && { sudo shutdown -h now; exit 0; } ;;
        6) do_test_display ;;
        7) do_reset_kiosk ;;
        8) do_set_id ;;
        9) do_status_full ;;
        q|Q|0) exit 0 ;;
        *) ;;
    esac
done
