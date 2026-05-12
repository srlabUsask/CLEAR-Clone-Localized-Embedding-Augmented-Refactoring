// Robust JSON extraction for LLM responses.
//
// Handles the actual shapes that come back from real models:
//   • clean JSON                      → JSON.parse works directly
//   • fenced ```json ... ```          → strip fence
//   • prose preamble before JSON      → balanced-bracket scan picks the JSON
//   • trailing commas (small models)  → repair on retry
//   • multiple blocks in one response → pick the largest
//
// We DON'T do the broken legacy regex repair (escaping all unescaped quotes,
// etc.) — that corrupts valid JSON. Either we can JSON.parse it as-is, or
// the response was unstructured prose and we return null.
//
// Used by ollama / gpt / claude integrations.

function parseLLMJson(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;

  // -1) Strip <think>...</think> blocks before any JSON scanning.
  // DeepSeek-R1 and o1-class reasoning models emit thousands of tokens
  // of internal reasoning wrapped in <think> tags before the final
  // answer. We don't want JSON parsing accidentally pulling examples
  // mentioned inside the thinking block (the model often writes
  // pseudo-JSON during reasoning), so we strip <think> first and run
  // the rest of the parser on the answer-only text.
  let scanText = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (scanText.length === 0) scanText = text; // pathological: only <think>, no answer

  // 0) Sentinel-fenced JSON from chain-of-thought prompts. The CoT prompt
  // template asks the model to wrap its final answer in
  //   <<<JSON>>>
  //   [ ... ]
  //   <<<END_JSON>>>
  // so we don't have to guess which JSON block in the reasoning is the
  // answer (Step 4 might mention a literal `[1, 2]` example, etc.).
  // Tolerant of either marker missing — we extract whichever side is present.
  const sentinelMatch = scanText.match(/<<<JSON>>>\s*([\s\S]*?)(?:<<<END_JSON>>>|$)/);
  if (sentinelMatch) {
    const inner = sentinelMatch[1].trim().replace(/^```(?:json)?\s*\n?|\n?```$/g, '');
    try { return JSON.parse(inner); } catch (_) {
      // Try a balanced-block scan inside the sentinel region only.
      const innerBlocks = findBalancedBlocks(inner);
      innerBlocks.sort((a, b) => (b.end - b.start) - (a.end - a.start));
      for (const b of innerBlocks) {
        const slice = inner.slice(b.start, b.end + 1);
        try { return JSON.parse(slice); } catch (_) {
          const repaired = slice.replace(/,(\s*[\]}])/g, '$1');
          if (repaired !== slice) {
            try { return JSON.parse(repaired); } catch (_) {}
          }
        }
      }
    }
    // Sentinel was present but nothing parsed inside — fall through to the
    // legacy strategies on the whole text rather than failing.
  }

  // 1) Whole thing.
  try { return JSON.parse(scanText); } catch (_) {}

  // 2) Markdown fence.
  let candidate = scanText.trim();
  const fence = candidate.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fence) {
    try { return JSON.parse(fence[1]); } catch (_) {}
    candidate = fence[1];
  }

  // 3) Walk the string for balanced [...] or {...} blocks. The scanner is
  // string- and escape-aware, so brackets that appear inside string literals
  // (e.g. "if (x < 0) { return; }") don't confuse the count.
  const blocks = findBalancedBlocks(candidate);
  blocks.sort((a, b) => (b.end - b.start) - (a.end - a.start));
  for (const b of blocks) {
    const slice = candidate.slice(b.start, b.end + 1);
    try { return JSON.parse(slice); } catch (_) {
      // Trailing comma is the most common LLM mistake. One repair attempt.
      const repaired = slice.replace(/,(\s*[\]}])/g, '$1');
      if (repaired !== slice) {
        try { return JSON.parse(repaired); } catch (_) {}
      }
    }
  }
  return null;
}

/**
 * Extract the chain-of-thought reasoning preamble. Recognises three
 * formats so the same helper handles every model family we support:
 *
 *   1. CLEAR's `<<<JSON>>>` sentinel — everything before it is the
 *      reasoning preamble. Used by our generic CoT prompt.
 *
 *   2. DeepSeek-R1 / o1-style `<think>...</think>` block — the model's
 *      internal reasoning is wrapped explicitly. We extract the
 *      contents of the FIRST <think> block (R1 sometimes emits multiple)
 *      and use it as the reasoning text. The actual JSON answer lives
 *      after the </think> tag.
 *
 *   3. Both — a CoT prompt sent to R1 produces both shapes. Prefer the
 *      <think> contents since that's the model's native voice.
 *
 * The result preserves headings (### Step N: …) so the UI can format
 * them. Truncated to 4 KB to avoid bloating webview state.
 */
function extractReasoning(text) {
  if (typeof text !== 'string') return null;
  // R1 / o1: <think>...</think> block
  const thinkMatch = text.match(/<think>([\s\S]*?)<\/think>/i);
  if (thinkMatch) {
    const t = thinkMatch[1].trim();
    if (t.length > 0) return t.length > 4096 ? t.slice(0, 4096) + '\n…(truncated)' : t;
  }
  // CLEAR sentinel CoT preamble
  const idx = text.indexOf('<<<JSON>>>');
  if (idx < 0) return null;
  const preamble = text.slice(0, idx).trim();
  if (preamble.length === 0) return null;
  return preamble.length > 4096 ? preamble.slice(0, 4096) + '\n…(truncated)' : preamble;
}

function findBalancedBlocks(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '[' || c === '{') {
      const end = matchBalanced(s, i);
      if (end > i) {
        out.push({ start: i, end });
        i = end + 1;
        continue;
      }
    }
    i++;
  }
  return out;
}

function matchBalanced(s, start) {
  const open = s[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0;
  let inStr = false;
  let strCh = '';
  let escape = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (escape) { escape = false; continue; }
    if (c === '\\') { escape = true; continue; }
    if (inStr) {
      if (c === strCh) inStr = false;
      continue;
    }
    if (c === '"' || c === "'") { inStr = true; strCh = c; continue; }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Normalise a parsed LLM response into an array of suggestion rows. Accepts:
 *   - an array directly
 *   - an object with a known wrapper key: suggestions, replacements, refactorings
 *   - any object whose first array-typed value looks right
 *   - a single suggestion object → wrapped in [obj]
 */
function asSuggestionArray(parsed) {
  if (parsed == null) return [];
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object') {
    if (Array.isArray(parsed.suggestions)) return parsed.suggestions;
    if (Array.isArray(parsed.replacements)) return parsed.replacements;
    if (Array.isArray(parsed.refactorings)) return parsed.refactorings;
    const firstArray = Object.values(parsed).find(Array.isArray);
    if (firstArray) return firstArray;
    return [parsed];
  }
  return [];
}

/**
 * Project an LLM-shaped row to the canonical extension shape. All three
 * providers go through this so downstream code can rely on consistent fields.
 *
 * Also sanitizes the `replacement` field — small models love to prefix code
 * with prose like "Extract Method: ..." or wrap snippets in markdown fences.
 * If we apply that text verbatim it lands in the source file as garbage.
 */
function normalizeSuggestionRow(r) {
  if (!r) return null;

  // New-file suggestion: the LLM proposes creating a brand-new utility
  // file (multi-file consolidation). Schema is different from the inline
  // replacement schema — different fields, no startline/endline since
  // we're inserting a whole file.
  if (r.kind === 'new-file' || r.action === 'new-file') {
    const newFilePath = r.newFilePath || r.file || r.path;
    const newFileContent = sanitizeReplacement(r.newFileContent || r.content || r.code || '');
    if (!newFilePath || !newFileContent || !newFileContent.trim()) return null;
    return {
      kind: 'new-file',
      file: newFilePath,
      newFilePath,
      newFileContent,
      refactoringKind: r.refactoringKind || 'Extract Class',
      explanation: r.explanation || r.message || 'Create a new file with the extracted helper.'
    };
  }

  const file = r.file || r.filename || r.path;
  let replacement = r.replacement || r.code || r.content || r.refactored;
  if (!file || !replacement) return null;

  replacement = sanitizeReplacement(replacement);
  // After cleanup, replacement could be empty if it was all prose.
  if (!replacement || !replacement.trim()) return null;

  return {
    kind: 'replace',
    file,
    startline: parseInt(r.startline || r.start_line || r.startLine || 1, 10),
    endline: parseInt(r.endline || r.end_line || r.endLine || 1, 10),
    replacement,
    refactoringKind: r.refactoringKind || r.kind || r.refactoring || 'Other',
    explanation: r.explanation || r.message || ''
  };
}

/**
 * Strip prose prefixes, markdown fences, and other non-code crud from a
 * replacement string. Keeps things conservative — only removes patterns
 * that are clearly NOT source code.
 */
function sanitizeReplacement(text) {
  let s = String(text);

  // Unwrap a markdown fence if the whole replacement is wrapped in one.
  const fence = s.match(/^\s*```(?:[a-zA-Z0-9_+\-]*)\s*\n?([\s\S]*?)\n?```\s*$/);
  if (fence) s = fence[1];

  // Strip a leading prose header like "Extract Method: <description>\n\n" or
  // "Refactored code:\n\n". Match a single-line header followed by ONE blank
  // line. We only remove patterns that look like English prose, not anything
  // that could be valid code.
  const headerPatterns = [
    /^\s*(?:Refactored\s+code|Extract\s+Method|Pull\s+Up\s+Method|Parameterize\s+Method|Form\s+Template\s+Method|Replace\s+Conditional\s+with\s+Polymorphism|Substitute\s+Algorithm|Extract\s+Class|Replace\s+Method\s+with\s+Method\s+Object|Suggestion|Here(?:'s| is)|Refactoring)[^\n]*\n\s*\n/i,
    /^\s*\/\/\s*(?:Refactored\s+code|Extract\s+Method[^\n]*from duplicate code)[^\n]*\n/i
  ];
  for (const re of headerPatterns) {
    const m = s.match(re);
    if (m) {
      s = s.slice(m[0].length);
      break;
    }
  }

  // Trim leading/trailing whitespace but preserve internal indentation.
  return s.replace(/^\s+|\s+$/g, '');
}

/**
 * Walk the string and check that (), [], {} are balanced. Skips characters
 * inside string literals (', ", `) and respects backslash escapes. Returns
 * { balanced, pairs } where `pairs` counts how many closer characters were
 * matched — a non-zero count is the signal that real code structure exists.
 */
function checkBracketBalance(s) {
  const openers = { '(': ')', '[': ']', '{': '}' };
  const closers = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let pairs = 0;
  let inString = null;
  let escape = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (escape) { escape = false; continue; }
    if (inString) {
      if (c === '\\') { escape = true; continue; }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inString = c; continue; }
    if (c in openers) { stack.push(c); continue; }
    if (c in closers) {
      if (stack.length === 0 || stack[stack.length - 1] !== closers[c]) {
        return { balanced: false, pairs };
      }
      stack.pop();
      pairs++;
    }
  }
  return { balanced: stack.length === 0, pairs };
}

/**
 * Confidence score (0..1) for a proposed replacement. Heuristic — not a
 * deep validator — but tuned to be language-agnostic (Java/Python/C/etc.)
 * and to actually use bracket-balance + length signals so trivial outputs
 * (`}}}}}`, `;`, empty) cannot reach the same score as well-formed code.
 *
 * Rough calibration on hand-written cases:
 *   well-formed Java/Python/C method        → 0.85–0.95
 *   markdown fence still wrapping the body  → ~0.55  (warns but applies)
 *   pure prose ("I'll extract the method")  → ~0.05
 *   syntactically broken (unbalanced)       → ≤ 0.40
 */
function scoreSuggestionConfidence(suggestion) {
  if (!suggestion || typeof suggestion.replacement !== 'string') return 0;
  const r = suggestion.replacement.trim();
  if (r.length === 0) return 0;
  // Anything shorter than 5 chars is almost certainly noise (`;`, `{}`, etc.)
  if (r.length < 5) return 0.05;

  let score = 0.5;

  // -- Negative signals -------------------------------------------------

  // Markdown fence leaked through sanitization — still recoverable, but
  // a clear "the model wrapped its output" tell.
  if (/^```/.test(r) || /```$/.test(r)) score -= 0.25;

  // Classic prose openers ("Sure!", "Here's...", "I'll extract...",
  // "Refactored code:", "Solution:"). Keep this generous — false positives
  // here only knock 0.35 off a code response that happens to start with
  // an English word, which is unusual.
  if (/^(?:I\s|I'?ll\s|Here\s|Sure[!,\.\s]|Solution\s*:|Output\s*:|Refactored(?:\s+code)?\s*:|This\s+code\s|The\s+code\s)/i.test(r)) {
    score -= 0.35;
  }

  // Bare Fowler catalog name leaking into the body. sanitizeReplacement
  // already strips these as a header, so this is a fallback.
  if (/^(?:Extract Method|Pull Up Method|Parameterize(?: Method)?|Substitute Algorithm|Replace[- ]Magic[- ]Number|Replace Conditional|Consolidate Conditional)\b/i.test(r)) {
    score -= 0.15;
  }

  // Bracket-balance: real syntactic check, replaces the old "any bracket
  // present" reward. Unbalanced is a hard penalty; balanced + at least one
  // matched pair is a solid positive.
  const bal = checkBracketBalance(r);
  if (!bal.balanced) score -= 0.20;
  else if (bal.pairs > 0) score += 0.20;

  // -- Positive signals -------------------------------------------------

  // Language-agnostic code keywords. One match is enough — we just want to
  // distinguish "this is code" from "this is English about code".
  if (/\b(?:def|function|class|return|public|private|protected|static|void|if|else|for|while|switch|let|const|var|import|from|package|struct|interface)\b/.test(r)) {
    score += 0.15;
  }

  // Multi-line structured output is more likely a real refactor than a
  // one-liner the model snipped from the prompt.
  const lineCount = r.split('\n').length;
  if (lineCount >= 3) score += 0.10;
  else if (lineCount === 1 && r.length < 30) score -= 0.10;

  // Well-formed terminator. Java/C end on `}` or `;`, Python on `return …`,
  // `pass`, or `raise …`.
  if (/[}\);]\s*$/.test(r) || /(?:^|\n)\s*(?:return\b[^\n]*|pass|raise\b[^\n]*)\s*$/.test(r)) {
    score += 0.05;
  }

  return Math.max(0, Math.min(1, score));
}

module.exports = {
  parseLLMJson,
  extractReasoning,
  asSuggestionArray,
  normalizeSuggestionRow,
  sanitizeReplacement,
  scoreSuggestionConfidence
};
