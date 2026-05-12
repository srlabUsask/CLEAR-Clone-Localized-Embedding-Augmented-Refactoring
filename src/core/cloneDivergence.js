// Clone-class divergence analysis.
//
// NiCad reports a *clone class* — N code instances that share enough
// structure to count as duplicates under whichever similarity threshold
// (default-report = 70% near-miss). But the instances are NOT necessarily
// behaviour-equivalent. A common foot-gun: one instance has a bug-fix
// (extra null-check, extra branch, different error path) that the others
// don't. Mechanically consolidating into a shared helper would silently
// lose that fix.
//
// This module does a quick, AST-free divergence scan over a clone class
// and tags each instance with how much it differs from the cluster
// "centroid" (the median tokenised body). The UI surfaces this as a
// per-clone warning: "Clone #2 diverges 35% from the cluster — has 3
// statements not present in the others; review carefully before
// consolidating."
//
// We use Jaccard distance over a multiset of normalised tokens — fast,
// language-agnostic, and good enough to flag the substantive differences
// (extra statements, missing branches) while ignoring whitespace /
// identifier-rename noise. Not as precise as an AST diff, but ships in
// 100 LoC and works for every NiCad-supported language.

const TOKEN_RE = /[A-Za-z_][A-Za-z0-9_]*|[+\-*/%<>=!&|^~?:.,;(){}\[\]]+|\d+/g;

/**
 * Normalise a clone body into a multiset of tokens. Identifiers are
 * collapsed to two buckets (LOCAL_NAME, KEYWORD) so renames don't
 * register as divergence — but operators, literals, and structural
 * punctuation are kept verbatim so missing branches DO show up.
 */
function tokenizeBody(text) {
  const tokens = [];
  if (typeof text !== 'string' || !text) return tokens;
  const KEYWORDS = new Set([
    'if','else','for','while','do','return','break','continue','switch','case','default','new','class','interface','public','private','protected','static','final','void','int','long','double','float','boolean','char','byte','short','String','this','super','null','true','false','try','catch','finally','throw','throws','def','from','import','as','pass','raise','with','yield','lambda','None','True','False','self','async','await'
  ]);
  let m;
  TOKEN_RE.lastIndex = 0;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    const t = m[0];
    if (/^[A-Za-z_]/.test(t)) {
      tokens.push(KEYWORDS.has(t) ? t : 'ID');
    } else if (/^\d/.test(t)) {
      tokens.push('NUM');
    } else {
      tokens.push(t);
    }
  }
  return tokens;
}

/**
 * Multiset Jaccard distance: 1 - |A ∩ B| / |A ∪ B| using counts. Two
 * identical token streams → 0. Completely different → ~1.
 */
function multisetJaccardDistance(a, b) {
  const counts = new Map();
  for (const t of a) counts.set(t, (counts.get(t) || 0) + 1);
  let union = 0, intersect = 0;
  const seenInB = new Map();
  for (const t of b) seenInB.set(t, (seenInB.get(t) || 0) + 1);
  // Walk both maps to compute intersect / union.
  const all = new Set([...counts.keys(), ...seenInB.keys()]);
  for (const t of all) {
    const ca = counts.get(t) || 0;
    const cb = seenInB.get(t) || 0;
    intersect += Math.min(ca, cb);
    union += Math.max(ca, cb);
  }
  if (union === 0) return 0;
  return 1 - (intersect / union);
}

/**
 * Pick a "centroid" — the clone whose total distance to all others is
 * minimised. With small N (typically 2-15) the O(N²) cost is negligible
 * (a 15-instance clone class with 200-token bodies is ~45 K compares,
 * <10 ms).
 */
function pickCentroidIndex(tokenizedBodies) {
  if (tokenizedBodies.length <= 1) return 0;
  let bestIdx = 0;
  let bestSum = Infinity;
  for (let i = 0; i < tokenizedBodies.length; i++) {
    let sum = 0;
    for (let j = 0; j < tokenizedBodies.length; j++) {
      if (i === j) continue;
      sum += multisetJaccardDistance(tokenizedBodies[i], tokenizedBodies[j]);
    }
    if (sum < bestSum) {
      bestSum = sum;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * Estimate "extra statements" by counting standalone semicolons (or for
 * Python, newlines that start with non-whitespace at indent 0 of the
 * body). This is rough but useful as a UI hint. Returns the number of
 * tokens present in `clone` but absent from `centroid`.
 */
function extraTokens(centroid, clone) {
  const cm = new Map();
  for (const t of centroid) cm.set(t, (cm.get(t) || 0) + 1);
  let extra = 0;
  for (const t of clone) {
    const remaining = (cm.get(t) || 0);
    if (remaining > 0) cm.set(t, remaining - 1);
    else extra++;
  }
  return extra;
}

/**
 * Analyze a clone class's instance bodies and return a divergence report.
 *
 * @param {string[]} bodies   raw clone body text per instance
 * @returns {{
 *   centroidIndex: number,
 *   distances: number[],   // per-instance Jaccard distance to centroid (0..1)
 *   extras: number[],      // per-instance count of tokens not in centroid
 *   warnings: Array<{ index: number, distance: number, extras: number, message: string }>
 * }}
 */
function analyze(bodies) {
  if (!Array.isArray(bodies) || bodies.length === 0) {
    return { centroidIndex: -1, distances: [], extras: [], warnings: [] };
  }
  const tokenized = bodies.map(tokenizeBody);
  const centroidIndex = pickCentroidIndex(tokenized);
  const centroid = tokenized[centroidIndex];
  const distances = tokenized.map(t => multisetJaccardDistance(centroid, t));
  const extras = tokenized.map(t => extraTokens(centroid, t));

  // Threshold: 25% Jaccard distance OR 8+ extra tokens flags an instance.
  // 25% is empirical — at <20% the divergence is usually identifier-only;
  // at >25% there are real statement-level differences worth a human look.
  // The token count threshold catches "extra null-check + return" style
  // additions that mostly don't shift Jaccard much on long bodies.
  const DIST_THRESH = 0.25;
  const EXTRA_THRESH = 8;
  const warnings = [];
  for (let i = 0; i < bodies.length; i++) {
    if (i === centroidIndex) continue;
    const d = distances[i];
    const e = extras[i];
    if (d >= DIST_THRESH || e >= EXTRA_THRESH) {
      const pct = Math.round(d * 100);
      let message = `diverges ${pct}% from cluster centroid`;
      if (e >= EXTRA_THRESH) message += `; ${e} tokens not present in the centroid (likely extra statement(s) or branch(es))`;
      message += '. Consolidating may lose this divergence — review before applying.';
      warnings.push({ index: i, distance: d, extras: e, message });
    }
  }
  return { centroidIndex, distances, extras, warnings };
}

module.exports = {
  analyze,
  tokenizeBody,
  multisetJaccardDistance,
  pickCentroidIndex,
  extraTokens
};
