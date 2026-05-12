// Refactor-priority scoring for NiCad clone classes.
//
// Score = Volume × DispersionFactor × TypeFactor × LearningFactor
//
//   Volume          = nlines × max(nclones − 1, 0)
//                     LOC eliminated by collapsing the class into a single
//                     definition. Standard "duplication mass" proxy used in
//                     Roy & Cordy (NiCad, ICPC '11) and downstream work.
//
//   DispersionFactor = 1 + dispersionWeight × log2(fileCount)
//                     Continuous Clone Location Number (Tairas & Gray '09,
//                     Higo et al. '08): a clone class spread across many
//                     files is more likely to be unintended duplication
//                     than a single-file pattern. Logarithmic so going from
//                     1 → 2 files matters more than 100 → 200.
//
//   TypeFactor       = (similarity / 100)^typePenaltyExp
//                     Penalize Type-3 (gappy near-miss) clones, which are
//                     harder to safely unify than Type-1/Type-2c. Uses
//                     NiCad's own per-class similarity attribute when
//                     available; defaults to 1.0 (no penalty) otherwise.
//                     Grounded in Bellon et al. '07 benchmark observations.
//
//   LearningFactor   = (1 + posLearningWeight × max(0, posSim − posThr))
//                     × (1 − negLearningWeight × max(0, negSim − negThr))
//                     Bidirectional online learning. The closer a clone is
//                     to a previously *accepted* refactoring (cosine over
//                     embeddings), the higher it ranks; the closer it is to
//                     a previously *rejected* attempt, the lower. Both
//                     halves use a soft threshold so weak similarities do
//                     not perturb the ranking. This factor is the novel
//                     contribution of CLEAR's ranker — it closes the loop
//                     between user feedback and prioritization, not just
//                     between feedback and the LLM prompt.
//
// Each factor is exposed via the returned `breakdown` for explainability,
// reproducibility, and ablations. Set any weight to 0 to disable that
// signal — the multiplicative form makes ablations trivial:
//
//     dispersionWeight = 0   →  ignore file dispersion (Volume × Type × Learning)
//     typePenaltyExp   = 0   →  ignore clone-type difficulty
//     posLearningWeight = 0  →  ignore positive RAG signal
//     negLearningWeight = 0  →  ignore negative RAG signal
//
// References:
//   Roy & Cordy, "The NiCad clone detector", ICPC 2011.
//   Bellon et al., "Comparison and evaluation of clone detection tools", TSE 2007.
//   Higo, Kamiya, Kusumoto, Inoue, "ARIES: Refactoring support tool for code clones", ICSE-companion 2008.
//   Tairas & Gray, "Increasing clone maintenance support by unifying clone detection and refactoring activities", IST 2012.
//   Mondal, Roy, Schneider, "An empirical study on clone refactoring", ICSME 2017.

const DEFAULT_WEIGHTS = Object.freeze({
  dispersionWeight: 0.25,   // α in (1 + α·log2(fileCount))
  typePenaltyExp: 1.5,      // β in (sim/100)^β
  posLearningWeight: 0.6,   // γ⁺ in (1 + γ⁺·max(0, posSim − τ⁺))
  posLearningThreshold: 0.5,
  negLearningWeight: 0.5,   // γ⁻ in (1 − γ⁻·max(0, negSim − τ⁻))
  negLearningThreshold: 0.7,
  dispersionCap: 3          // log2 cap → max 1+α·3 = 1.75 with default α
});

function uniqueFiles(cls) {
  const sources = !cls.source ? [] : (Array.isArray(cls.source) ? cls.source : [cls.source]);
  const files = new Set();
  for (const s of sources) {
    if (s && s.$ && s.$.file) files.add(s.$.file);
  }
  return files.size;
}

function readSimilarityPct(cls) {
  // NiCad emits a similarity attribute on each <class> element when
  // similarity-based clustering is in use (Type-2c / Type-3 modes). Range
  // 0..100. Treat missing as 100 (Type-1 baseline) so we don't penalize
  // detectors that don't expose it.
  const raw = cls && cls.$ && cls.$.similarity;
  const v = parseFloat(raw);
  if (!Number.isFinite(v)) return 100;
  return Math.max(0, Math.min(100, v));
}

function clampUnit(x) {
  if (typeof x !== 'number' || !Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
}

/**
 * @param {object} cls                NiCad <class> element from xml2js
 * @param {object} [opts]
 * @param {number} [opts.positiveSimilarity]    cosine similarity to closest accepted refactoring (0..1)
 * @param {number} [opts.negativeSimilarity]    cosine similarity to closest rejected attempt (0..1)
 * @param {number} [opts.ragSimilarity]         deprecated alias for positiveSimilarity
 * @param {object} [opts.weights]               override DEFAULT_WEIGHTS (any subset)
 * @returns {{ score: number, breakdown: object }}
 */
function scoreClass(cls, opts = {}) {
  const w = { ...DEFAULT_WEIGHTS, ...(opts.weights || {}) };

  const nlines = parseInt(cls && cls.$ && cls.$.nlines, 10) || 0;
  const nclones = parseInt(cls && cls.$ && cls.$.nclones, 10) || 0;
  const base = nlines * Math.max(nclones - 1, 0);
  const fileCount = uniqueFiles(cls);
  const similarityPct = readSimilarityPct(cls);

  // -- Dispersion factor (continuous CLN) ---------------------------------
  // log2(fileCount) clamped at `dispersionCap`. fileCount of 0 or 1 →
  // factor 1.0 (no boost, no penalty).
  const logFiles = fileCount > 1 ? Math.min(Math.log2(fileCount), w.dispersionCap) : 0;
  const dispersionFactor = 1 + w.dispersionWeight * logFiles;

  // -- Type factor (clone-type difficulty) -------------------------------
  // (similarity/100)^β. β = 0 disables; default 1.5 makes a 70% Type-3
  // clone worth ~0.59 of an exact Type-1.
  const simUnit = similarityPct / 100;
  const typeFactor = w.typePenaltyExp <= 0 ? 1 : Math.pow(simUnit, w.typePenaltyExp);

  // -- Learning factor (bidirectional online learning) -------------------
  // Accept the legacy `ragSimilarity` name for the positive signal so older
  // callers keep working through this rename.
  const posSim = clampUnit(
    typeof opts.positiveSimilarity === 'number' ? opts.positiveSimilarity : opts.ragSimilarity
  );
  const negSim = clampUnit(opts.negativeSimilarity);

  const posBoost = w.posLearningWeight * Math.max(0, posSim - w.posLearningThreshold);
  const negPenalty = w.negLearningWeight * Math.max(0, negSim - w.negLearningThreshold);
  const learningFactor = Math.max(0, (1 + posBoost) * (1 - negPenalty));

  const score = base * dispersionFactor * typeFactor * learningFactor;

  return {
    score,
    breakdown: {
      base,
      dispersionFactor,
      typeFactor,
      learningFactor,
      posBoost,
      negPenalty,
      nlines,
      nclones,
      fileCount,
      similarityPct,
      positiveSimilarity: posSim || null,
      negativeSimilarity: negSim || null,
      // Keep the legacy field names so existing callers (e.g. the HTML
      // tooltip) that read `ragBonus` / `ragSimilarity` / `crossFileBonus`
      // continue to render until they are updated.
      crossFileBonus: base * (dispersionFactor - 1),
      ragBonus: base * dispersionFactor * typeFactor * (learningFactor - 1),
      ragSimilarity: posSim || null,
      weights: w
    }
  };
}

module.exports = { scoreClass, DEFAULT_WEIGHTS };
