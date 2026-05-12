#!/usr/bin/env bash
# Reproduces the headline parse-rate / accept-rate evaluation table from
# the paper. Runs the eval harness (src/eval/runEvaluation.js) over the
# bundled fixtures (tests/eval-fixtures/) in three modes —
#
#     baseline:   LLM-only (no RAG retrieval, no verifier)
#     rag:        with RAG retrieval, no verifier
#     full:       with RAG retrieval + compile verification + repair
#
# — and writes JSON results plus a printed summary table.
#
# Requires Ollama to be running with qwen2.5-coder:7b + nomic-embed-text
# pulled (the entrypoint takes care of this in the Docker image).
#
# Usage:    scripts/reproduce-eval.sh [output-dir]
# Default:  scripts/reproduce-eval.sh ./eval-results/
#
# Outputs (in $OUT_DIR):
#   baseline.json   per-fixture results for the no-RAG, no-verifier mode
#   rag.json        per-fixture results for RAG-enabled, verifier-off
#   full.json       per-fixture results for RAG + verifier + repair
#   summary.txt     human-readable comparison table

set -e

OUT_DIR="${1:-$(pwd)/eval-results}"
mkdir -p "$OUT_DIR"

cd "$(dirname "$0")/.."   # repo root

echo "=========================================="
echo "CLEAR — paper reproduction harness"
echo "=========================================="
echo "Fixtures: tests/eval-fixtures/"
echo "Output:   $OUT_DIR"
echo

run_one () {
  local label="$1"; shift
  local outfile="$OUT_DIR/$label.json"
  echo ">>> Running $label mode → $outfile"
  node src/eval/runEvaluation.js --mode "$@" --out "$outfile" || {
    echo "!!! $label run failed; partial output in $outfile"
    return 1
  }
  echo
}

# Baseline: no RAG, no verifier. The eval harness has a `--mode baseline`
# flag that disables retrieval; we additionally set verifier off via env
# var so the run is purely LLM-only.
CLEAR_VERIFIER=off run_one baseline baseline

# RAG: retrieval enabled, verifier off. Same mode flag set differently.
CLEAR_VERIFIER=off run_one rag rag

# Full: retrieval + verifier + bounded repair.
CLEAR_VERIFIER=on run_one full rag

# Summary table — read each JSON's aggregate block and produce a tidy
# comparison the paper's Table 3 can quote directly.
echo "=========================================="
echo "Summary"
echo "=========================================="
node -e '
  const fs = require("fs"), path = require("path");
  const dir = process.env.OUT || "./eval-results";
  const tries = ["baseline", "rag", "full"];
  const rows = [];
  for (const t of tries) {
    const p = path.join(dir, t + ".json");
    if (!fs.existsSync(p)) continue;
    const d = JSON.parse(fs.readFileSync(p, "utf8"));
    const a = (d.aggregate && d.aggregate.rag) || (d.aggregate && d.aggregate.baseline) || null;
    if (a) {
      rows.push([t, a.totalSuggestions, a.parsedOk, (a.parseRate * 100).toFixed(1) + "%", a.repaired || 0]);
    }
  }
  console.log(["mode", "suggestions", "parsed", "parse-rate", "repaired"].map(c => c.padEnd(14)).join("|"));
  console.log("-".repeat(80));
  for (const r of rows) {
    console.log(r.map(c => String(c).padEnd(14)).join("|"));
  }
' OUT="$OUT_DIR" | tee "$OUT_DIR/summary.txt"

echo
echo "Done. JSON results + summary in $OUT_DIR"
