// VRAM-aware tuning for local Ollama models.
//
// The core insight: Ollama allocates the FULL KV cache up front when a
// model is loaded. So picking num_ctx = 32 K on a model whose weights +
// 32 K KV cache exceed the available GPU VRAM forces partial CPU offload
// and 5-10× slower generation, EVEN IF the actual prompts only use a
// fraction of the cache.
//
// This module picks a num_ctx that keeps the model fully on GPU,
// parameterised by the user's actual VRAM. Detection is best-effort via
// nvidia-smi; a manual override (`nicad.ollamaVramGB`) takes precedence.
//
// Sizing heuristic (Q4 weights, FP16 KV cache, rough but accurate to ±15%):
//
//   weights(7-8 B)   ≈ 4-5 GB     KV per 1 K ctx ≈ 0.16 GB
//   weights(13-16 B) ≈ 8-10 GB    KV per 1 K ctx ≈ 0.27 GB
//   weights(20-24 B) ≈ 14-15 GB   KV per 1 K ctx ≈ 0.40 GB
//   weights(32-34 B) ≈ 20-22 GB   KV per 1 K ctx ≈ 0.60 GB
//   weights(70 B)    ≈ 40 GB      KV per 1 K ctx ≈ 1.20 GB
//
// We aim to use ≤92% of VRAM (leaving room for activations, CUDA
// runtime, and any other GPU consumers). Three tier names ("small",
// "medium", "abundant") map to typical consumer + workstation GPUs.

const { execFileSync } = require('child_process');

/**
 * Best-effort VRAM detection. Spawns nvidia-smi with a 2 s timeout.
 * Returns the largest GPU's total VRAM in GB, or null on failure.
 *
 * Cached after first call to avoid repeated subprocess spawns.
 */
let _vramCache = undefined;
function detectVramGB() {
  if (_vramCache !== undefined) return _vramCache;
  try {
    const out = execFileSync(
      'nvidia-smi',
      ['--query-gpu=memory.total', '--format=csv,noheader,nounits'],
      { timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const gpus = out.trim().split('\n').map(s => parseInt(s.trim(), 10)).filter(Number.isFinite);
    if (gpus.length === 0) { _vramCache = null; return null; }
    // Use the largest GPU — most users with multi-GPU machines run
    // Ollama on the biggest one by default.
    const mb = Math.max(...gpus);
    _vramCache = Math.round(mb / 1024);
    return _vramCache;
  } catch (_) {
    _vramCache = null;
    return null;
  }
}

/**
 * Coarse model-size category from the Ollama tag. Used to look up KV
 * cache cost per 1 K ctx.
 */
function modelSizeCategory(modelTag) {
  const m = (modelTag || '').toLowerCase();
  // Order matters — match more-specific patterns first.
  if (/(?::7[0-9]b|:1[0-9][0-9]b|671b)/.test(m)) return '70b';
  if (/:3[0-9]b/.test(m)) return '32b';
  if (/(?::2[0-9]b|22b|24b)/.test(m)) return '22b';
  // 14B / 16B / deepseek-v2-lite (16B sparse) all share KV-cost profile.
  if (/(?::1[3-9]b|16b-lite|16b-base|14b|13b)/.test(m)) return '14b';
  // 6.7B / 7B / 8B / 9B all share profile.
  if (/(?::[6-9]b|6\.7b|:7b|:8b)/.test(m)) return '7b';
  // 1.5B / 3B / 4B reasoning-distilled models (deepseek-r1:1.5b etc.)
  if (/(?::1\.5b|:3b|:4b)/.test(m)) return '7b';
  // No tag = default tag = treat as 7B-class for the major code models.
  if (/(?:codellama|qwen2\.5-coder|deepseek-coder|codegemma|codestral|starcoder|deepseek-r1)/.test(m)) return '7b';
  return '7b'; // safest default
}

// Approximate VRAM costs per category (GB).
const COSTS = {
  '7b':  { weights: 5,  kvPerK: 0.16 },
  '14b': { weights: 10, kvPerK: 0.27 },
  '22b': { weights: 15, kvPerK: 0.40 },
  '32b': { weights: 22, kvPerK: 0.60 },
  '70b': { weights: 40, kvPerK: 1.20 }
};

/**
 * Pick the largest num_ctx whose (weights + KV cache) fits in the given
 * VRAM budget at the safety factor (default 0.92 of total VRAM), capped
 * at the model's published native max so we don't oversize KV beyond
 * what the model was trained for.
 *
 * Returns an integer multiple of 1024 for clean Ollama allocation.
 *
 * @param {string} modelTag    e.g. "qwen2.5-coder:14b"
 * @param {number} vramGB      total GPU VRAM
 * @param {object} [opts]
 * @param {number} [opts.safety]    0..1; default 0.92
 * @param {number} [opts.nativeMax] hard ctx cap; default 65536
 */
function pickContextForVram(modelTag, vramGB, opts = {}) {
  const safety = opts.safety || 0.92;
  const nativeMax = opts.nativeMax || 65536;
  const cat = modelSizeCategory(modelTag);
  const cost = COSTS[cat] || COSTS['7b'];
  const budgetGB = Math.max(0, vramGB * safety - cost.weights);
  if (budgetGB <= 0) {
    // Weights alone exceed VRAM — pick the smallest practical ctx and
    // accept that there'll be CPU spillover. This is the "qwen2.5-coder:14b
    // on a 10 GB GPU" case.
    return 4096;
  }
  const rawCtxK = budgetGB / cost.kvPerK;
  // Round down to next power of 2 (or a sensible step), cap at nativeMax,
  // floor at 4 K so we never go below something useful.
  const ctxK = Math.max(4, Math.min(Math.floor(rawCtxK), Math.floor(nativeMax / 1024)));
  // Snap to standard sizes the user would recognize: 4K, 8K, 12K, 16K,
  // 24K, 32K, 48K, 64K. Larger than that, snap to multiples of 16K.
  const snapPoints = [4, 8, 12, 16, 24, 32, 48, 64];
  let snapped = 4;
  for (const sp of snapPoints) {
    if (ctxK >= sp) snapped = sp;
  }
  if (ctxK >= 64) {
    snapped = 64 + Math.floor((ctxK - 64) / 16) * 16;
  }
  return snapped * 1024;
}

/**
 * VRAM tier name, useful for diagnostic logging and README cross-references.
 */
function vramTier(vramGB) {
  if (!vramGB || vramGB < 12) return 'small';
  if (vramGB < 24) return 'medium';
  if (vramGB < 64) return 'abundant';
  return 'workstation';
}

module.exports = {
  detectVramGB,
  pickContextForVram,
  modelSizeCategory,
  vramTier,
  // Exposed for tests; callers should normally use detectVramGB().
  _resetCache: () => { _vramCache = undefined; }
};
