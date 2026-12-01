# All fleet clients on a machine must share one lock namespace
CLOUDS_BENCH=$HOME/.local/state/three-clouds-webgpu/bench
if [ -x "$HOME/code/dispatch/gpu-lock.sh" ] || [ -x "$HOME/code/dispatch/imp/gpu-lock-laptop.sh" ]; then
  echo "Legacy GPU scheduler installed. Switch the host's fleet together before using the new lock." >&2
  return 1
fi
mkdir -p "$CLOUDS_BENCH/heavy"
