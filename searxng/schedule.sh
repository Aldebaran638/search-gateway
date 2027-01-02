#!/bin/sh
# Administrator-only: schedule the upstream check independently of the Aldera server and plugin permissions.
set -eu
cd "$(dirname "$0")"
units="$HOME/.config/systemd/user"
name=aldera-searxng-update
case ${1:-} in
  enable)
    test -f "$HOME/.pi-mobile/searxng/instances.json" || { echo 'Deploy the instance first'; exit 1; }
    mkdir -p "$units"
    case "$PWD" in *[!a-zA-Z0-9_./-]*) echo 'Use a simple absolute checkout path'; exit 1;; esac
    for ext in service timer; do
      file="$units/$name.$ext"
      if [ -e "$file" ] && ! grep -qx '# Managed by Aldera SearXNG' "$file"; then echo "Refusing to overwrite $file"; exit 1; fi
    done
    cat >"$units/$name.service" <<EOF
# Managed by Aldera SearXNG
[Unit]
Description=Verify the official SearXNG image and stage a healthy candidate
ConditionPathExists=%h/.pi-mobile/searxng/instances.json
[Service]
Type=oneshot
ExecStart=$(command -v node) $PWD/deploy.mjs update
TimeoutStartSec=7min
UMask=0077
NoNewPrivileges=yes
EOF
    cat >"$units/$name.timer" <<EOF
# Managed by Aldera SearXNG
[Unit]
Description=Daily SearXNG upstream check
[Timer]
OnCalendar=*-*-* 04:30:00
RandomizedDelaySec=30min
Persistent=true
[Install]
WantedBy=timers.target
EOF
    systemctl --user enable --now "$name.timer";;
  disable)
    systemctl --user disable --now "$name.timer";;
  *) echo 'Expected enable or disable'; exit 1;;
esac
