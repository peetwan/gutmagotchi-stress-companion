#!/bin/bash
# applab-blocker.sh — auto-stop App Lab dev container when it starts
# Listens for Docker events; kills stress_detector-main-1 to prevent Bridge conflict
docker events --filter 'type=container' --filter 'event=start' --format '{{.Actor.Attributes.name}}' | \
  while read name; do
    if [ "$name" = "stress_detector-main-1" ]; then
      logger -t applab-blocker "stress_detector-main-1 started, stopping immediately"
      docker stop stress_detector-main-1 >/dev/null 2>&1
    fi
  done
