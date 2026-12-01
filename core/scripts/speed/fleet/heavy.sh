#!/bin/zsh
source "${0:A:h}/state.sh" || exit 1
# heavy.sh <name> -- <command...>
# Runs a CPU-heavy command (pnpm check/test/lint/build/typecheck, vitest, eslint, prettier on the tree)
# only when one of 3 slots is free and no QUIET window belongs to someone else.
name=$1; shift; [ "$1" = "--" ] && shift
[ -n "$name" ] && [ $# -gt 0 ] || { echo "usage: heavy.sh <name> -- <command...>"; exit 2; }
D=$CLOUDS_BENCH/heavy; Q=$CLOUDS_BENCH/QUIET; mkdir -p "$D"
reap() { for s in "$D"/slot*(N); do p=$(awk '{print $2}' "$s/owner" 2>/dev/null); [ -n "$p" ] && ! kill -0 "$p" 2>/dev/null && rm -rf "$s"; done; }
slot=""; said=0
while true; do
  qo=$(awk '{print $1}' "$Q" 2>/dev/null)
  if [ -n "$qo" ] && [ $(( $(date +%s) - $(stat -f %m "$Q") )) -gt 2700 ]; then echo "QUIET by $qo is over 45 min old: ignoring it"; qo=""; fi
  if [ -n "$qo" ] && [ "$qo" != "$name" ]; then
    [ $said -eq 0 ] && echo "QUIET window held by $qo: waiting" && said=1; sleep 10; continue
  fi
  [ "$qo" = "$name" ] && break
  reap
  for s in 1 2 3; do
    if mkdir "$D/slot$s" 2>/dev/null; then echo "$name $$" >| "$D/slot$s/owner"; slot=$s; break 2; fi
  done
  [ $said -eq 0 ] && echo "all heavy slots busy: waiting" && said=1; sleep 5
done
[ -n "$slot" ] && trap 'rm -rf "$D/slot$slot"' EXIT INT TERM
"$@"
