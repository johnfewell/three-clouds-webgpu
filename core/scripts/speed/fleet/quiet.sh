#!/bin/zsh
source "${0:A:h}/state.sh" || exit 1
# quiet.sh on <name> | off <name> | status
# A QUIET window pauses every other agent's heavy.sh jobs so an e2e run or capture sees a calm machine.
# Only the GPU-lock holder may open one. "on" blocks until running heavy jobs drain (max 15 min).
Q=$CLOUDS_BENCH/QUIET; D=$CLOUDS_BENCH/heavy; L=$CLOUDS_BENCH/GPU.lock
case "$1" in
  on)
    [ -n "$2" ] || { echo "usage: quiet.sh on <name>"; exit 2; }
    g=$(cut -d' ' -f1 "$L/owner" 2>/dev/null)
    [ "$g" = "$2" ] || { echo "REFUSING: take the GPU lock first (held by '${g:-nobody}')"; exit 1; }
    qo=$(awk '{print $1}' "$Q" 2>/dev/null)
    # A marker past the 45 min cap is dead (heavy.sh already ignores it): break it, log it
    if [ -n "$qo" ] && [ "$qo" != "$2" ] && [ $(( $(date +%s) - $(stat -f %m "$Q") )) -ge 2700 ]; then
      echo "$(date "+%F %T") $2 broke stale QUIET of $qo ($(cat "$Q"))" >> "$CLOUDS_BENCH/stale-breaks.log"
      echo "NOTE: breaking stale QUIET held by $qo since $(cut -d" " -f2 "$Q") (past the 45 min cap)"; rm -f "$Q"; qo=""
    fi
    [ -z "$qo" ] || [ "$qo" = "$2" ] || { echo "REFUSING: QUIET held by $qo"; exit 1; }
    if [ "$qo" = "$2" ]; then echo "QUIET already yours since $(cat "$Q"): NOT refreshed (the 45 min cap runs from the original open)"; exit 0; fi
    lf=$CLOUDS_BENCH/heavy/quiet-last-$2
    if [ -f "$lf" ] && [ $(( $(date +%s) - $(stat -f %m "$lf") )) -lt 900 ]; then echo "REFUSING: $2 closed a QUIET window under 15 min ago; others get a turn first"; exit 1; fi
    echo "$2 $(date '+%H:%M:%S')" >| "$Q"
    for i in $(seq 1 180); do
      n=0; for s in "$D"/slot*(N); do n=$((n + 1)); done
      [ $n -eq 0 ] && { echo "QUIET on for $2, machine drained. uptime: $(uptime | sed 's/.*load/load/')"; exit 0; }
      sleep 5
    done
    echo "QUIET on for $2, but $n heavy job(s) still running after 15 min. uptime: $(uptime | sed 's/.*load/load/')"
    ;;
  off)
    qo=$(awk '{print $1}' "$Q" 2>/dev/null)
    [ "$qo" = "$2" ] && rm -f "$Q" && touch "$CLOUDS_BENCH/heavy/quiet-last-$2" && echo "QUIET off (15 min cooldown before you can reopen)" || { echo "REFUSING: QUIET held by '${qo:-nobody}'"; exit 1; }
    ;;
  status) cat "$Q" 2>/dev/null || echo "no QUIET window"; ls "$D" 2>/dev/null | sed 's/^/heavy /' ;;
  *) echo "usage: quiet.sh on|off <name> | status"; exit 2 ;;
esac
