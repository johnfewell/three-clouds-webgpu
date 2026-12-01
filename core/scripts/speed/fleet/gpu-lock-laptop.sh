#!/bin/zsh
source "${0:A:h}/state.sh" || exit 1
# Coordinate access to the laptop GPU independently of the other benchmark host
L=$CLOUDS_BENCH/GPU-LAPTOP.lock
case "$1" in
  acquire)
    [ -n "$2" ] || { echo "usage: gpu-lock.sh acquire <name>"; exit 2; }
    waited=0
    until mkdir "$L" 2>/dev/null; do
      # A lock held past 60 min outlives any legal run (QUIET caps at 45): break it, log it
      if [ -f "$L/owner" ] && [ $(( $(date +%s) - $(stat -f %m "$L/owner") )) -ge 3600 ]; then
        echo "$(date "+%F %T") $2 broke stale GPU lock of $(cat "$L/owner")" >> "$CLOUDS_BENCH/stale-breaks-laptop.log"
        echo "NOTE: breaking stale GPU lock held by $(cat "$L/owner") (over 60 min)"; rm -f "$L/owner"; rmdir "$L" 2>/dev/null; continue
      fi
      if [ $((waited % 60)) -eq 0 ]; then echo "GPU busy: $(cat "$L/owner" 2>/dev/null); waiting"; fi
      sleep 5; waited=$((waited + 5))
    done
    echo "$2 $(date '+%Y-%m-%d %H:%M:%S')" >| "$L/owner"
    echo "GPU acquired by $2"
    ;;
  release)
    [ -n "$2" ] || { echo "usage: gpu-lock.sh release <name>"; exit 2; }
    o=$(cut -d' ' -f1 "$L/owner" 2>/dev/null)
    if [ "$o" = "$2" ]; then rm -f "$L/owner" && rmdir "$L" && echo "GPU released by $2"
    else echo "REFUSING: lock held by '${o:-nobody}', not $2"; exit 1; fi
    ;;
  status) if [ -f "$L/owner" ]; then m=$(( ($(date +%s) - $(stat -f %m "$L/owner")) / 60 )); echo "$(cat "$L/owner") (${m} min)$([ $m -ge 60 ] && echo " STALE: the next acquire breaks it")"; else echo "GPU free"; fi ;;
  *) echo "usage: gpu-lock.sh acquire|release <name> | status"; exit 2 ;;
esac
