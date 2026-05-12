// Pattern analyzer for code clones.
//
// Produces lightweight structural features for each clone — enough to feed
// the LLM prompt with hints about complexity and control-flow shape, without
// needing a native parser. The previous version used tree-sitter for AST
// extraction, but the downstream consumer (`detectRefactoringPatterns`) only
// ever did string-level analysis, so the AST step added zero value at runtime
// and substantial install/upgrade pain (NODE_MODULE_VERSION ABI breakage,
// C++20 toolchain requirements, OS-specific build quirks).
//
// Features extracted per clone:
//   - lines       — line count
//   - branches    — count of if / else / switch / case / ?:
//   - loops       — count of for / while / do
//   - returns     — count of return statements
//   - calls       — count of function-call sites (simple `name(` pattern)
//   - depth       — max indentation depth (proxy for nesting)
//   - smells      — list of simple structural concerns (long-method, deep-nesting)
//
// Output shape matches the old analyzer so RefactoringAgent doesn't change.

const SMELL_THRESHOLDS = {
  longMethodLines: 30,
  deepNestingLevel: 4
};

class PatternAnalyzer {
  constructor() {
    // Stateless — kept as a class only for backwards compatibility.
  }

  /**
   * Currently a no-op. Kept so callers that probe language support still get
   * a true/false answer; for our string-based features every language works.
   */
  setLanguage(_language) {
    return true;
  }

  parseCode(_code, _language) {
    // No AST any more. Return null so callers know there's no tree.
    return null;
  }

  /**
   * Extract patterns/features for a list of clones.
   * Returns: [{ clone, features, complexity, smells }]
   */
  async extractPatterns(clones, _language) {
    const patterns = [];
    for (const clone of clones || []) {
      try {
        patterns.push(this._analyzeOne(clone));
      } catch (err) {
        console.warn('PatternAnalyzer: skipping clone:', err.message);
      }
    }
    return patterns;
  }

  _analyzeOne(clone) {
    const code = (clone && clone.content) || '';
    const lines = code.split('\n');
    const features = {
      lines: lines.length,
      branches: countMatches(code, /\b(if|else|switch|case)\b/g) + countMatches(code, /\?[^:]+:/g),
      loops: countMatches(code, /\b(for|while|do)\b/g),
      returns: countMatches(code, /\breturn\b/g),
      calls: countMatches(code, /\b[A-Za-z_][A-Za-z0-9_]*\s*\(/g),
      depth: maxIndentDepth(lines),
      nodeTypes: {} // legacy field kept for any caller that reads it
    };

    const smells = [];
    if (features.lines > SMELL_THRESHOLDS.longMethodLines) smells.push('long-method');
    if (features.depth > SMELL_THRESHOLDS.deepNestingLevel) smells.push('deep-nesting');
    if (features.branches > 8) smells.push('high-branching');

    // Simple cyclomatic-complexity proxy: 1 + branches + loops.
    const complexity = 1 + features.branches + features.loops;

    return { clone, features, complexity, smells };
  }
}

function countMatches(text, re) {
  if (!text) return 0;
  const m = text.match(re);
  return m ? m.length : 0;
}

function maxIndentDepth(lines) {
  let max = 0;
  for (const l of lines) {
    if (!l.trim()) continue;
    const m = l.match(/^(\s*)/);
    const ws = m ? m[1] : '';
    // Count tabs as 1 level, every 2 spaces as 1 level. Approximate but
    // consistent across the file.
    const tabs = (ws.match(/\t/g) || []).length;
    const spaces = ws.length - tabs;
    const depth = tabs + Math.floor(spaces / 2);
    if (depth > max) max = depth;
  }
  return max;
}

module.exports = { PatternAnalyzer };
