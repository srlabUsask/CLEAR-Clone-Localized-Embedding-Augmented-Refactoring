#!/usr/bin/env bash
# Container entrypoint. Starts Ollama in the background (so /api/tags
# becomes reachable), waits for it to be ready, optionally pulls the
# minimal model set if not already cached, then exec's whatever CMD was
# passed (default: bash for interactive use; reproduce-eval.sh for
# headless replication).

set -e

OLLAMA_LOG=/tmp/ollama.log
mkdir -p /root/.ollama

# Start Ollama in the background. With --gpus all on `docker run`, it
# auto-detects the GPU; otherwise it falls back to CPU.
if ! pgrep -x ollama > /dev/null; then
  ollama serve > "$OLLAMA_LOG" 2>&1 &
  OLLAMA_PID=$!
  echo "[entrypoint] started ollama serve (PID $OLLAMA_PID)"

  # Wait up to 30s for the API to come up
  for i in $(seq 1 30); do
    if curl -fs http://localhost:11434/api/tags >/dev/null 2>&1; then
      break
    fi
    sleep 1
  done
fi

# Pull minimal model set if missing (qwen2.5-coder:7b is the recommended
# demo model; nomic-embed-text is the embedding workhorse). This is the
# lightest pair that exercises the full pipeline. ~5 GB total.
if ! ollama list 2>/dev/null | grep -q "qwen2.5-coder:7b"; then
  echo "[entrypoint] pulling qwen2.5-coder:7b (one-time, ~4.7 GB)..."
  ollama pull qwen2.5-coder:7b
fi
if ! ollama list 2>/dev/null | grep -q "nomic-embed-text"; then
  echo "[entrypoint] pulling nomic-embed-text (one-time, ~270 MB)..."
  ollama pull nomic-embed-text
fi

echo "[entrypoint] models ready:"
ollama list

cd /workspace/clear
exec "$@"
