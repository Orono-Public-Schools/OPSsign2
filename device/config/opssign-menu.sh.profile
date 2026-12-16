# /etc/profile.d/opssign-menu.sh
# Show the OPSsign admin menu for interactive SSH logins by opstech only.
# Skipped for ansible, scp/sftp, `ssh host cmd`, nested shells, or if
# ~/.nomenu exists.
case "$-" in *i*) ;; *) return 0 2>/dev/null || exit 0 ;; esac
[ "$USER" = "opstech" ] || return 0
[ -n "$SSH_TTY" ] || return 0
[ -z "$SSH_ORIGINAL_COMMAND" ] || return 0
[ -z "$OPSSIGN_MENU_ACTIVE" ] || return 0
[ ! -e "$HOME/.nomenu" ] || return 0
[ -x /opt/opssign/utils/opssign-menu.sh ] || return 0
export OPSSIGN_MENU_ACTIVE=1
/opt/opssign/utils/opssign-menu.sh
unset OPSSIGN_MENU_ACTIVE
# Leaving the menu with q logs out; option 3 drops to a shell inside it.
exit 0
