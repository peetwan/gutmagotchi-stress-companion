#!/bin/bash
# bluez-power-keeper.sh — ensure BlueZ adapter stays Powered=yes
# Run periodically via systemd timer
while true; do
  if ! bluetoothctl show 2>/dev/null | grep -q "Powered: yes"; then
    logger -t bluez-keeper "BlueZ not powered, running power on"
    bluetoothctl power on >/dev/null 2>&1
  fi
  sleep 300  # every 5 minutes
done
