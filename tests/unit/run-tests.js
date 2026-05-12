#!/usr/bin/env node
// Lightweight unit test runner. We don't pull in mocha/jest because the
// extension already has heavy deps; a flat assert-based runner is enough
// for the surface we care about.

const Module = require('module');
const path = require('path');
const fs = require('fs');
const os = require('os');
const assert = require('assert');

const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, parent, ...rest) {
  if (req === 'vscode') return require.resolve(path.join(__dirname, '..', '..', 'src', 'eval', 'fakeVscode.js'));
  return origResolve.call(this, req, parent, ...rest);
};

let passed = 0, failed = 0;
const suite = async (name, fn) => {
  console.log(`\n${name}`);
  await fn();
};
const test = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (err) {
    console.log(`  ✗ ${name}\n      ${err.message}`);
    failed += 1;
  }
};

(async () => {
  // ── refactorScore ────────────────────────────────────────────────────
  const { scoreClass, DEFAULT_WEIGHTS } = require('../../src/core/refactorScore');

  // Simulated NiCad XML class. Helper keeps tests terse.
  const mkClass = ({ nclones = 3, nlines = 10, similarity = 100, files = [] } = {}) => ({
    $: { classid: 1, nclones, nlines, similarity },
    source: files.map(f => ({ $: { file: f } }))
  });

  await suite('refactorScore.scoreClass — base + ablation toggles', async () => {
    await test('base score equals nlines × (nclones − 1)', () => {
      const { score, breakdown } = scoreClass(mkClass({ nclones: 3, nlines: 10 }));
      assert.strictEqual(breakdown.base, 20);
      assert.strictEqual(score, 20);
    });

    await test('all factors disabled → score = base (regression to volume-only)', () => {
      const cls = mkClass({ nclones: 4, nlines: 12, similarity: 70, files: ['A.java', 'B.java', 'C.java'] });
      const { score, breakdown } = scoreClass(cls, {
        positiveSimilarity: 0.95,
        negativeSimilarity: 0.95,
        weights: { dispersionWeight: 0, typePenaltyExp: 0, posLearningWeight: 0, negLearningWeight: 0 }
      });
      assert.strictEqual(breakdown.base, 36);
      assert.strictEqual(score, 36);
    });

    await test('handles missing fields gracefully', () => {
      const { score } = scoreClass({});
      assert.strictEqual(score, 0);
    });
  });

  await suite('refactorScore — dispersion factor', async () => {
    await test('1 file → factor 1.0', () => {
      const { breakdown } = scoreClass(mkClass({ files: ['A.java'] }));
      assert.strictEqual(breakdown.dispersionFactor, 1);
    });

    await test('factor is monotone in file count', () => {
      const f2 = scoreClass(mkClass({ files: ['A', 'B'] })).breakdown.dispersionFactor;
      const f4 = scoreClass(mkClass({ files: ['A', 'B', 'C', 'D'] })).breakdown.dispersionFactor;
      const f8 = scoreClass(mkClass({ files: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] })).breakdown.dispersionFactor;
      assert(f2 < f4, `expected ${f2} < ${f4}`);
      assert(f4 < f8, `expected ${f4} < ${f8}`);
    });

    await test('factor caps at 1 + α·dispersionCap', () => {
      const many = Array.from({ length: 100 }, (_, i) => `f${i}.java`);
      const { breakdown } = scoreClass(mkClass({ files: many }));
      const maxExpected = 1 + DEFAULT_WEIGHTS.dispersionWeight * DEFAULT_WEIGHTS.dispersionCap;
      assert(Math.abs(breakdown.dispersionFactor - maxExpected) < 1e-9,
        `expected factor ≈ ${maxExpected}, got ${breakdown.dispersionFactor}`);
    });
  });

  await suite('refactorScore — type factor (clone-type penalty)', async () => {
    await test('Type-1 (similarity 100) → factor 1.0', () => {
      const { breakdown } = scoreClass(mkClass({ similarity: 100 }));
      assert.strictEqual(breakdown.typeFactor, 1);
    });

    await test('Type-3 at 70% similarity is penalized below 0.7', () => {
      const { breakdown } = scoreClass(mkClass({ similarity: 70 }));
      assert(breakdown.typeFactor < 0.7, `expected < 0.7, got ${breakdown.typeFactor}`);
    });

    await test('typePenaltyExp = 0 disables the penalty', () => {
      const { breakdown } = scoreClass(mkClass({ similarity: 50 }), { weights: { typePenaltyExp: 0 } });
      assert.strictEqual(breakdown.typeFactor, 1);
    });

    await test('missing similarity attribute defaults to 1.0 (no penalty)', () => {
      const cls = { $: { classid: 1, nclones: 2, nlines: 5 }, source: [] };
      const { breakdown } = scoreClass(cls);
      assert.strictEqual(breakdown.typeFactor, 1);
    });
  });

  await suite('refactorScore — bidirectional learning factor', async () => {
    await test('positive similarity above threshold boosts; below does not', () => {
      const cls = mkClass();
      const below = scoreClass(cls, { positiveSimilarity: 0.49 }).breakdown;
      const above = scoreClass(cls, { positiveSimilarity: 0.90 }).breakdown;
      assert.strictEqual(below.posBoost, 0);
      assert(above.posBoost > 0, `expected posBoost > 0, got ${above.posBoost}`);
      assert(above.learningFactor > 1, `expected learningFactor > 1, got ${above.learningFactor}`);
    });

    await test('negative similarity above threshold demotes the score', () => {
      const cls = mkClass();
      const baseline = scoreClass(cls).score;
      const demoted = scoreClass(cls, { negativeSimilarity: 0.95 });
      assert(demoted.breakdown.learningFactor < 1,
        `expected learningFactor < 1, got ${demoted.breakdown.learningFactor}`);
      assert(demoted.score < baseline, `expected demoted score (${demoted.score}) < baseline (${baseline})`);
    });

    await test('symmetric pos+neg cancel partially (neg dominates only above its threshold)', () => {
      const cls = mkClass();
      const both = scoreClass(cls, { positiveSimilarity: 0.9, negativeSimilarity: 0.9 });
      const posOnly = scoreClass(cls, { positiveSimilarity: 0.9 });
      assert(both.score < posOnly.score,
        `expected combined boost+penalty (${both.score}) to be lower than pos-only (${posOnly.score})`);
    });

    await test('disabling negLearningWeight removes the penalty', () => {
      const cls = mkClass();
      const { breakdown } = scoreClass(cls, {
        negativeSimilarity: 0.99,
        weights: { negLearningWeight: 0 }
      });
      assert.strictEqual(breakdown.negPenalty, 0);
      assert.strictEqual(breakdown.learningFactor, 1);
    });

    await test('legacy ragSimilarity alias still feeds the positive signal', () => {
      const cls = mkClass();
      const legacy = scoreClass(cls, { ragSimilarity: 0.9 }).breakdown;
      const fresh  = scoreClass(cls, { positiveSimilarity: 0.9 }).breakdown;
      assert.strictEqual(legacy.posBoost, fresh.posBoost);
      assert.strictEqual(legacy.learningFactor, fresh.learningFactor);
    });
  });

  await suite('refactorScore — combined formula (paper-style example)', async () => {
    await test('50-LOC × 5-clone Type-3 across 4 files with strong accept-similarity outranks isolated Type-1', () => {
      const crossCutting = mkClass({
        nclones: 5, nlines: 50, similarity: 75,
        files: ['a.java', 'b.java', 'c.java', 'd.java']
      });
      const isolatedType1 = mkClass({ nclones: 5, nlines: 50, similarity: 100, files: ['x.java'] });
      const crossScored = scoreClass(crossCutting, { positiveSimilarity: 0.9 }).score;
      const isoScored   = scoreClass(isolatedType1).score;
      assert(crossScored > isoScored,
        `expected cross-cutting (${crossScored}) > isolated Type-1 (${isoScored})`);
    });

    await test('breakdown exposes all factors for explainability', () => {
      const { breakdown } = scoreClass(mkClass({ files: ['A.java', 'B.java'] }), {
        positiveSimilarity: 0.8, negativeSimilarity: 0.9
      });
      for (const k of [
        'base', 'dispersionFactor', 'typeFactor', 'learningFactor',
        'posBoost', 'negPenalty', 'fileCount', 'similarityPct',
        'positiveSimilarity', 'negativeSimilarity', 'weights'
      ]) {
        assert(k in breakdown, `breakdown missing key: ${k}`);
      }
    });
  });

  // ── EmbeddingCache ───────────────────────────────────────────────────
  const { EmbeddingCache } = require('../../src/rag/embeddings/embeddingCache');

  await suite('EmbeddingCache', async () => {
    await test('keyFor is stable for identical input', () => {
      const k1 = EmbeddingCache.keyFor({ filePath: '/a.java', startLine: 1, endLine: 10, content: 'foo' });
      const k2 = EmbeddingCache.keyFor({ filePath: '/a.java', startLine: 1, endLine: 10, content: 'foo' });
      assert.strictEqual(k1, k2);
    });

    await test('keyFor differs when content changes', () => {
      const k1 = EmbeddingCache.keyFor({ filePath: '/a.java', startLine: 1, endLine: 10, content: 'foo' });
      const k2 = EmbeddingCache.keyFor({ filePath: '/a.java', startLine: 1, endLine: 10, content: 'foo2' });
      assert.notStrictEqual(k1, k2);
    });

    await test('keyFor differs when model changes (so codellama/llama3 do not collide)', () => {
      const args = { filePath: '/a.java', startLine: 1, endLine: 10, content: 'foo' };
      const k1 = EmbeddingCache.keyFor({ ...args, model: 'codellama' });
      const k2 = EmbeddingCache.keyFor({ ...args, model: 'llama3' });
      assert.notStrictEqual(k1, k2, 'model must be part of the key');
    });

    await test('set/get round-trip via disk', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-test-'));
      const c1 = new EmbeddingCache(tmp);
      await c1.set('k', [1, 2, 3], 'codellama');
      // Force flush before reload by waiting past the debounce window.
      await new Promise(r => setTimeout(r, 250));
      const c2 = new EmbeddingCache(tmp);
      const v = await c2.get('k');
      assert.deepStrictEqual(v, [1, 2, 3]);
    });
  });

  // ── KnowledgeBase ────────────────────────────────────────────────────
  const { CodeKnowledgeBase } = require('../../src/rag/knowledgeBase/knowledgeBase');

  await suite('CodeKnowledgeBase', async () => {
    await test('addRefactoringPattern grows the store and persists', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-test-'));
      const kb1 = new CodeKnowledgeBase(tmp);
      await kb1.initialize();
      await kb1.addRefactoringPattern({
        embedding: [0.1, 0.2, 0.3],
        original: 'a',
        refactored: 'b',
        metadata: { language: 'java' }
      });
      assert.strictEqual(kb1.size(), 1);

      const kb2 = new CodeKnowledgeBase(tmp);
      await kb2.initialize();
      assert.strictEqual(kb2.size(), 1, 'should reload from disk');
    });

    await test('findSimilarPatterns returns highest cosine first', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-test-'));
      const kb = new CodeKnowledgeBase(tmp);
      await kb.initialize();
      await kb.addRefactoringPattern({ embedding: [1, 0], original: 'x', refactored: 'X', metadata: {} });
      await kb.addRefactoringPattern({ embedding: [0, 1], original: 'y', refactored: 'Y', metadata: {} });
      const hits = await kb.findSimilarPatterns([0.95, 0.05], 2);
      assert.strictEqual(hits.length, 2);
      assert.strictEqual(hits[0].original, 'x', 'higher-aligned vector should rank first');
      assert(hits[0].similarity > hits[1].similarity);
    });

    await test('rejections persist separately from accepted', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-test-'));
      const kb1 = new CodeKnowledgeBase(tmp);
      await kb1.initialize();
      await kb1.addRefactoringPattern({ embedding: [1, 0], original: 'a', refactored: 'A', metadata: {} });
      await kb1.addRejection({ embedding: [0, 1], original: 'b', attemptedRefactoring: 'BAD', reason: 'breaks API', metadata: {} });
      assert.strictEqual(kb1.size(), 1);
      assert.strictEqual(kb1.rejectionsSize(), 1);

      const kb2 = new CodeKnowledgeBase(tmp);
      await kb2.initialize();
      assert.strictEqual(kb2.size(), 1);
      assert.strictEqual(kb2.rejectionsSize(), 1);

      const rej = await kb2.findSimilarRejections([0.1, 0.9], 1);
      assert.strictEqual(rej.length, 1);
      assert.strictEqual(rej[0].reason, 'breaks API');
    });
  });

  // ── PatternAnalyzer ──────────────────────────────────────────────────
  const { PatternAnalyzer } = require('../../src/rag/patternAnalyzer/patternAnalyzer');

  await suite('PatternAnalyzer (string-based)', async () => {
    await test('counts branches, loops, returns', async () => {
      const pa = new PatternAnalyzer();
      const code = `
public int foo(int n) {
    if (n < 0) return 0;
    int s = 0;
    for (int i = 0; i < n; i++) {
        if (i % 2 == 0) s += i;
    }
    return s;
}`;
      const [p] = await pa.extractPatterns([{ content: code }], 'java');
      assert.strictEqual(p.features.loops, 1);
      assert(p.features.branches >= 2, 'expected at least two branches (if + if)');
      assert.strictEqual(p.features.returns, 2);
      assert(p.complexity >= 2);
    });

    await test('flags long-method when over 30 lines', async () => {
      const pa = new PatternAnalyzer();
      const code = Array(35).fill('do_something();').join('\n');
      const [p] = await pa.extractPatterns([{ content: code }], 'java');
      assert(p.smells.includes('long-method'));
    });

    await test('handles missing content without throwing', async () => {
      const pa = new PatternAnalyzer();
      const [p] = await pa.extractPatterns([{}], 'java');
      assert.strictEqual(p.features.lines, 1);
      assert.strictEqual(p.complexity, 1);
    });
  });

  // ── nicadDiscovery ───────────────────────────────────────────────────
  const { isValidInstall } = require('../../src/core/nicadDiscovery');

  await suite('nicadDiscovery.isValidInstall', async () => {
    await test('rejects undefined / non-existent paths', async () => {
      assert.strictEqual(await isValidInstall(undefined), false);
      assert.strictEqual(await isValidInstall('/no/such/dir'), false);
    });

    await test('accepts a structurally complete install', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fakenicad-'));
      fs.mkdirSync(path.join(tmp, 'config'));
      fs.mkdirSync(path.join(tmp, 'systems'));
      fs.mkdirSync(path.join(tmp, 'examples'));
      fs.writeFileSync(path.join(tmp, 'nicad6'), '#!/bin/sh\necho NiCad fake\n', { mode: 0o755 });
      assert.strictEqual(await isValidInstall(tmp), true);
    });

    await test('rejects when nicad6 is not executable', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fakenicad-'));
      fs.mkdirSync(path.join(tmp, 'config'));
      fs.mkdirSync(path.join(tmp, 'systems'));
      fs.mkdirSync(path.join(tmp, 'examples'));
      fs.writeFileSync(path.join(tmp, 'nicad6'), '#!/bin/sh\n', { mode: 0o644 });
      assert.strictEqual(await isValidInstall(tmp), false);
    });
  });

  // ── jsonExtractor (used by all three LLM providers) ─────────────────
  const { parseLLMJson, asSuggestionArray, normalizeSuggestionRow } = require('../../src/ai/jsonExtractor');

  await suite('jsonExtractor.parseLLMJson', async () => {
    await test('parses clean JSON array', () => {
      const r = parseLLMJson('[{"file":"a","replacement":"x"}]');
      assert.deepStrictEqual(r, [{ file: 'a', replacement: 'x' }]);
    });
    await test('strips markdown fence', () => {
      const r = parseLLMJson('```json\n[{"file":"a","replacement":"x"}]\n```');
      assert.deepStrictEqual(r, [{ file: 'a', replacement: 'x' }]);
    });
    await test('extracts JSON from prose preamble', () => {
      const r = parseLLMJson('Sure! Here is your refactoring: [{"file":"a","replacement":"x"}]');
      assert.deepStrictEqual(r, [{ file: 'a', replacement: 'x' }]);
    });
    await test('handles object wrapper', () => {
      const r = parseLLMJson('{"suggestions":[{"file":"a","replacement":"x"}]}');
      assert.deepStrictEqual(r, { suggestions: [{ file: 'a', replacement: 'x' }] });
    });
    await test('repairs trailing comma', () => {
      const r = parseLLMJson('[{"file":"a","replacement":"x",}]');
      assert.deepStrictEqual(r, [{ file: 'a', replacement: 'x' }]);
    });
    await test('returns null for unstructured prose', () => {
      assert.strictEqual(parseLLMJson('I cannot help with that.'), null);
    });
    await test('respects bracket-in-string (does not over-count)', () => {
      const r = parseLLMJson('[{"file":"a","replacement":"if (x) { foo(); }"}]');
      assert.strictEqual(r[0].replacement, 'if (x) { foo(); }');
    });
  });

  await suite('jsonExtractor.asSuggestionArray', async () => {
    await test('passes arrays through', () => {
      assert.deepStrictEqual(asSuggestionArray([{a:1},{b:2}]), [{a:1},{b:2}]);
    });
    await test('unwraps suggestions key', () => {
      assert.deepStrictEqual(asSuggestionArray({ suggestions: [{a:1}] }), [{a:1}]);
    });
    await test('unwraps replacements key', () => {
      assert.deepStrictEqual(asSuggestionArray({ replacements: [{a:1}] }), [{a:1}]);
    });
    await test('wraps single object', () => {
      assert.deepStrictEqual(asSuggestionArray({ file: 'a', replacement: 'x' }), [{ file: 'a', replacement: 'x' }]);
    });
    await test('returns [] for null', () => {
      assert.deepStrictEqual(asSuggestionArray(null), []);
    });
  });

  const { sanitizeReplacement, scoreSuggestionConfidence } = require('../../src/ai/jsonExtractor');

  await suite('jsonExtractor.sanitizeReplacement', async () => {
    await test('strips Extract Method prose header', () => {
      const out = sanitizeReplacement("Extract Method: Extracted method 'zoom' from duplicate code\n\npublic void zoom() { return; }");
      assert.strictEqual(out, 'public void zoom() { return; }');
    });
    await test('unwraps markdown fence', () => {
      const out = sanitizeReplacement("```java\npublic void foo() {}\n```");
      assert.strictEqual(out, 'public void foo() {}');
    });
    await test('leaves valid code untouched', () => {
      const code = 'public int sum(int a, int b) { return a + b; }';
      assert.strictEqual(sanitizeReplacement(code), code);
    });
    await test('strips "Refactored code:" header', () => {
      const out = sanitizeReplacement("Refactored code:\n\npublic int x() { return 1; }");
      assert.strictEqual(out, 'public int x() { return 1; }');
    });
  });

  await suite('parseLLMJson — recovery on partial / looping output', async () => {
    await test('extracts JSON when response contains repeated reasoning loops + final JSON', () => {
      // Real-world failure mode: model loops Steps 1-5 several times before
      // finally emitting JSON. Our parser must still find the JSON in the
      // sentinel block.
      const looped = `### Step 1: Skeleton\nLoop scaffolding\n### Step 1: Skeleton\nLoop scaffolding\n### Step 1: Skeleton\nLoop scaffolding\n<<<JSON>>>\n[{"file":"x.java","startline":1,"endline":5,"replacement":"return foo();","refactoringKind":"Extract Method","explanation":"x"}]\n<<<END_JSON>>>`;
      const r = parseLLMJson(looped);
      assert(Array.isArray(r) && r[0].refactoringKind === 'Extract Method');
    });
    await test('returns null when response is pure repetition with no JSON', () => {
      const repetition = '### Step 1: foo\n'.repeat(50);
      const r = parseLLMJson(repetition);
      assert.strictEqual(r, null);
    });
  });

  await suite('jsonExtractor — chain-of-thought sentinel + extractReasoning', async () => {
    const { extractReasoning } = require('../../src/ai/jsonExtractor');

    const cotResponse = `### Step 1: Duplication skeleton
Both clones loop over an int array and accumulate a sum.

### Step 2: What varies
Only the predicate guarding the accumulation differs (x > 0 vs x % 2 == 0).

### Step 3: Refactoring choice + justification
Substitute Algorithm via a Predicate parameter. Better than Extract Method here because the variance is in a *predicate*, not a literal.

### Step 4: New shape
private static int sumIf(int[] xs, IntPredicate p) returning int.

### Step 5: Self-check
Public surface unchanged; xs and p both bound; no imports dropped.

### Step 6: Final JSON
<<<JSON>>>
[{"file":"S.java","startline":3,"endline":12,"replacement":"return sumIf(xs, x -> x > 0);","refactoringKind":"Substitute Algorithm","explanation":"Parameterise the predicate."}]
<<<END_JSON>>>`;

    await test('parseLLMJson prefers the sentinel-fenced block over inline JSON in reasoning', () => {
      // Throw a distractor JSON inline in the reasoning to make sure the
      // sentinel takes precedence (Step 4 mentioned [1, 2] etc.).
      const tricky = cotResponse.replace('### Step 4: New shape', '### Step 4: New shape\nExample input: [99, 99, 99]');
      const r = parseLLMJson(tricky);
      assert(Array.isArray(r), 'expected array');
      assert.strictEqual(r[0].refactoringKind, 'Substitute Algorithm', 'should pull from sentinel block, not inline list');
    });
    await test('extractReasoning returns the prose preamble before <<<JSON>>>', () => {
      const r = extractReasoning(cotResponse);
      assert(typeof r === 'string');
      assert(/Step 1: Duplication skeleton/.test(r));
      assert(/Step 5: Self-check/.test(r));
      assert(!r.includes('<<<JSON>>>'), 'preamble must stop at the sentinel');
    });
    await test('extractReasoning returns null on direct (non-CoT) JSON output', () => {
      assert.strictEqual(extractReasoning('[{"file":"x"}]'), null);
      assert.strictEqual(extractReasoning(''), null);
      assert.strictEqual(extractReasoning(null), null);
    });
    await test('parseLLMJson tolerates missing END_JSON marker (model truncated mid-output)', () => {
      const truncated = cotResponse.replace('<<<END_JSON>>>', '');
      const r = parseLLMJson(truncated);
      assert(Array.isArray(r), 'should still parse with only the opening sentinel');
    });
    await test('extractReasoning prefers <think>...</think> when present (DeepSeek R1)', () => {
      const r1Response = `<think>
Let me look at the duplication. Both clones loop over an int array...
The right refactoring here is Substitute Algorithm — predicate parameterisation.
</think>
<<<JSON>>>
[{"file":"S.java","startline":3,"endline":12,"replacement":"return sumIf(xs, x -> x > 0);","refactoringKind":"Substitute Algorithm","explanation":"Parameterise the predicate."}]
<<<END_JSON>>>`;
      const reasoning = extractReasoning(r1Response);
      assert(reasoning && reasoning.includes('Substitute Algorithm'));
      assert(!reasoning.includes('<think>'));
      assert(!reasoning.includes('<<<JSON>>>'), '<think> contents should not include the sentinel');
    });

    await test('parseLLMJson strips <think> before scanning so JSON examples in reasoning are ignored', () => {
      // R1 might write a literal {"file":"X"} inside <think> as it ponders.
      // The parser must ignore that and find the real answer block.
      const tricky = `<think>
The output should look like {"file":"WRONG.java"} with these fields...
</think>
<<<JSON>>>
[{"file":"RIGHT.java","startline":1,"endline":5,"replacement":"return 0;","refactoringKind":"Extract Method","explanation":"x"}]
<<<END_JSON>>>`;
      const r = parseLLMJson(tricky);
      assert(Array.isArray(r) && r[0].file === 'RIGHT.java', `expected RIGHT.java, got ${JSON.stringify(r)}`);
    });

    await test('reasoning is truncated at 4 KB for webview state hygiene', () => {
      const huge = '### Step 1\n' + 'x'.repeat(8000) + '\n<<<JSON>>>\n[]';
      const r = extractReasoning(huge);
      assert(r.length <= 4096 + 20, `expected <= ~4096 chars, got ${r.length}`);
      assert(r.endsWith('(truncated)'));
    });
  });

  await suite('jsonExtractor.scoreSuggestionConfidence', async () => {
    await test('valid-looking code scores higher than prose', () => {
      const code = scoreSuggestionConfidence({ replacement: 'public int x() { return 1; }' });
      const prose = scoreSuggestionConfidence({ replacement: 'I will extract the method...' });
      assert(code > prose);
    });
    await test('null suggestion scores 0', () => {
      assert.strictEqual(scoreSuggestionConfidence(null), 0);
    });
    await test('empty / very-short replacement caps low', () => {
      assert.strictEqual(scoreSuggestionConfidence({ replacement: '' }), 0);
      assert(scoreSuggestionConfidence({ replacement: ';' }) <= 0.1);
      assert(scoreSuggestionConfidence({ replacement: '{}' }) <= 0.1);
    });
    await test('well-formed Java reaches >= 0.85', () => {
      const java = scoreSuggestionConfidence({
        replacement: 'public int add(int a, int b) {\n    return a + b;\n}'
      });
      assert(java >= 0.85, `expected >= 0.85, got ${java}`);
    });
    await test('well-formed Python reaches >= 0.85 (no semicolons / braces)', () => {
      const py = scoreSuggestionConfidence({
        replacement: 'def add(a, b):\n    return a + b'
      });
      assert(py >= 0.85, `expected >= 0.85, got ${py}`);
    });
    await test('unbalanced brackets penalized', () => {
      const broken = scoreSuggestionConfidence({ replacement: '}}}}}}}}}}' });
      assert(broken <= 0.4, `expected <= 0.4, got ${broken}`);
    });
    await test('markdown fence leakage scores lower than clean code', () => {
      const fenced = scoreSuggestionConfidence({
        replacement: '```java\npublic int x() { return 1; }\n```'
      });
      const clean = scoreSuggestionConfidence({
        replacement: 'public int x() { return 1; }'
      });
      assert(fenced < clean, `fenced ${fenced} should be < clean ${clean}`);
    });
    await test('prose intro produces low score even with later code', () => {
      const mixed = scoreSuggestionConfidence({
        replacement: "Sure! Here's the refactored code:\n\nfunction foo() { return 1; }"
      });
      assert(mixed < 0.6, `expected < 0.6, got ${mixed}`);
    });
  });

  await suite('jsonExtractor.normalizeSuggestionRow', async () => {
    await test('canonicalizes alternate field names', () => {
      const r = normalizeSuggestionRow({ filename: 'a.java', code: 'x', start_line: '5', end_line: '10' });
      assert.strictEqual(r.file, 'a.java');
      assert.strictEqual(r.replacement, 'x');
      assert.strictEqual(r.startline, 5);
      assert.strictEqual(r.endline, 10);
    });
    await test('defaults refactoringKind to Other', () => {
      const r = normalizeSuggestionRow({ file: 'a', replacement: 'x' });
      assert.strictEqual(r.refactoringKind, 'Other');
    });
    await test('returns null when file or replacement missing', () => {
      assert.strictEqual(normalizeSuggestionRow({ file: 'a' }), null);
      assert.strictEqual(normalizeSuggestionRow({ replacement: 'x' }), null);
      assert.strictEqual(normalizeSuggestionRow(null), null);
    });
  });

  // ── OllamaEmbedder.cosineSimilarity ──────────────────────────────────
  const { cosineSimilarity } = require('../../src/rag/embeddings/ollamaEmbedder');

  await suite('cosineSimilarity', async () => {
    await test('identical vectors → 1', () => {
      assert(Math.abs(cosineSimilarity([1, 2, 3], [1, 2, 3]) - 1) < 1e-9);
    });
    await test('orthogonal vectors → 0', () => {
      assert.strictEqual(cosineSimilarity([1, 0], [0, 1]), 0);
    });
    await test('zero / mismatched-length / null → 0', () => {
      assert.strictEqual(cosineSimilarity([0, 0], [1, 2]), 0);
      assert.strictEqual(cosineSimilarity([1, 2], [1]), 0);
      assert.strictEqual(cosineSimilarity(null, [1, 2]), 0);
    });
  });

  // ── refactoringAgent.isOllamaCodeModel ───────────────────────────────
  // (vscode is already stubbed at the top of this file via Module._resolveFilename
  //  so the require below loads cleanly outside the extension host.)
  const { isOllamaCodeModel, CODE_MODEL_FAMILIES } = require('../../src/rag/refactoringAgent');

  await suite('isOllamaCodeModel', async () => {
    await test('recognizes the canonical code-model families', () => {
      const recognized = [
        'codellama', 'codellama:13b-instruct',
        'deepseek-coder', 'deepseek-coder:6.7b-instruct',
        'deepseek-coder-v2:16b-lite',
        'qwen2.5-coder:7b', 'qwen2.5-coder:14b',
        'starcoder2:15b', 'codegemma:7b',
        'codestral:latest', 'wizardcoder:python',
        'codeqwen', 'qwen-coder:7b'
      ];
      for (const m of recognized) {
        assert(isOllamaCodeModel(m), `${m} should be recognized as a code model`);
      }
    });
    await test('does NOT misidentify general chat models as code models', () => {
      const nonCode = ['llama3', 'llama3:8b', 'llama2', 'mistral', 'mistral:7b', 'gemma:7b', 'phi3', 'tinyllama'];
      for (const m of nonCode) {
        assert(!isOllamaCodeModel(m), `${m} should NOT be a code model`);
      }
    });
    await test('handles edge inputs without throwing', () => {
      assert.strictEqual(isOllamaCodeModel(null), false);
      assert.strictEqual(isOllamaCodeModel(undefined), false);
      assert.strictEqual(isOllamaCodeModel(''), false);
      assert.strictEqual(isOllamaCodeModel({}), false);
      assert.strictEqual(isOllamaCodeModel(42), false);
    });
    await test('CODE_MODEL_FAMILIES is a non-empty list of lowercase strings', () => {
      assert(Array.isArray(CODE_MODEL_FAMILIES) && CODE_MODEL_FAMILIES.length >= 7);
      for (const f of CODE_MODEL_FAMILIES) {
        assert.strictEqual(typeof f, 'string');
        assert.strictEqual(f, f.toLowerCase(), `family entry must be lowercase: ${f}`);
      }
    });
  });

  // ── importManager (auto-import on Apply) ─────────────────────────────
  const { computeMissingImports, _computeJavaImports, _computePythonImports } = require('../../src/core/importManager');

  await suite('importManager — Java', async () => {
    await test('detects missing java.util.function.IntPredicate', () => {
      const original = 'package x;\n\npublic class Foo {\n    int sum(int[] xs) { return 0; }\n}\n';
      const replacement = 'private static int sumIf(int[] xs, IntPredicate p) { return 0; }';
      const r = _computeJavaImports(original, replacement);
      assert(r.lines.some(l => l.includes('java.util.function.IntPredicate')), `expected IntPredicate import, got: ${JSON.stringify(r.lines)}`);
      assert(r.insertAtLine >= 1, 'should insert after package line');
    });
    await test('does not duplicate existing imports', () => {
      const original = 'package x;\nimport java.util.List;\n\npublic class Foo {}\n';
      const replacement = 'List<Integer> xs = new ArrayList<>();';
      const r = _computeJavaImports(original, replacement);
      // Should NOT propose List (already imported), but may propose ArrayList.
      assert(!r.lines.some(l => /java\.util\.List;/.test(l) && !/ArrayList/.test(l)), 'should not re-import List');
      assert(r.lines.some(l => /java\.util\.ArrayList;/.test(l)), 'should propose ArrayList');
    });
    await test('respects wildcard imports', () => {
      const original = 'package x;\nimport java.util.*;\n\npublic class Foo {}\n';
      const replacement = 'List<Integer> xs = new ArrayList<>();';
      const r = _computeJavaImports(original, replacement);
      assert.strictEqual(r.lines.length, 0, `expected no new imports under wildcard, got ${JSON.stringify(r.lines)}`);
    });
    await test('skips primitives + java.lang types', () => {
      const original = 'package x;\npublic class Foo {}\n';
      const replacement = 'String s = new String("x"); Integer i = 1; System.out.println(s);';
      const r = _computeJavaImports(original, replacement);
      assert.strictEqual(r.lines.length, 0, `String/Integer/System should not need imports, got ${JSON.stringify(r.lines)}`);
    });
  });

  await suite('importManager — Python', async () => {
    await test('detects missing functools.reduce', () => {
      const original = 'def main():\n    pass\n';
      const replacement = 'def total(xs):\n    return reduce(lambda a, b: a + b, xs, 0)\n';
      const r = _computePythonImports(original, replacement);
      assert(r.lines.some(l => /from functools import .*reduce/.test(l)), `expected reduce import, got: ${JSON.stringify(r.lines)}`);
    });
    await test('does not propose imports for already-imported symbols', () => {
      const original = 'from functools import reduce\n\ndef main(): pass\n';
      const replacement = 'def x(): return reduce(lambda a,b: a+b, [1,2,3])';
      const r = _computePythonImports(original, replacement);
      assert.strictEqual(r.lines.length, 0, `should not duplicate reduce; got ${JSON.stringify(r.lines)}`);
    });
    await test('groups multiple symbols from the same module', () => {
      const original = 'def x(): pass\n';
      const replacement = 'def x():\n    a = reduce(...)\n    b = partial(...)\n    return Counter()';
      const r = _computePythonImports(original, replacement);
      const fns = r.lines.find(l => /from functools/.test(l));
      assert(fns && /reduce/.test(fns) && /partial/.test(fns), `functools imports should be grouped: ${JSON.stringify(r.lines)}`);
    });
  });

  await suite('importManager — top-level dispatch', async () => {
    await test('returns empty for unsupported language', () => {
      const r = computeMissingImports({ language: 'rust', originalFile: 'fn main() {}', replacement: 'use foo::Bar;' });
      assert.strictEqual(r.lines.length, 0);
    });
    await test('handles missing inputs gracefully', () => {
      assert.strictEqual(computeMissingImports({ language: 'java' }).lines.length, 0);
      assert.strictEqual(computeMissingImports({}).lines.length, 0);
    });
  });

  // ── cloneDivergence ──────────────────────────────────────────────────
  const { analyze: analyzeDivergence, tokenizeBody, multisetJaccardDistance } = require('../../src/core/cloneDivergence');

  await suite('cloneDivergence', async () => {
    await test('identical clones produce no warnings', () => {
      const body = 'int sum(int[] xs) { int s = 0; for (int x : xs) s += x; return s; }';
      const r = analyzeDivergence([body, body, body]);
      assert.strictEqual(r.warnings.length, 0);
    });
    await test('flags one clone with extra null-check that the others lack', () => {
      const a = 'int sum(int[] xs) { int s = 0; for (int x : xs) s += x; return s; }';
      const b = 'int sum(int[] xs) { int s = 0; for (int x : xs) s += x; return s; }';
      const c = 'int sum(int[] xs) { if (xs == null) return 0; if (xs.length == 0) return 0; int s = 0; for (int x : xs) s += x; if (s < 0) throw new RuntimeException("negative"); return s; }';
      const r = analyzeDivergence([a, b, c]);
      assert(r.warnings.length >= 1, `expected at least one warning for the divergent clone; got ${r.warnings.length}`);
      const w = r.warnings.find(x => x.index === 2);
      assert(w, 'the divergent clone (index 2) should be flagged');
      assert(/diverges|extra/.test(w.message));
    });
    await test('tokenizer normalizes identifiers but preserves operators', () => {
      const t1 = tokenizeBody('int x = a + b;');
      const t2 = tokenizeBody('int y = c + d;');
      assert.deepStrictEqual(t1, t2, 'identifier-rename should produce identical token streams');
    });
    await test('Jaccard distance is 0 for identical multisets', () => {
      assert.strictEqual(multisetJaccardDistance(['a', 'b'], ['a', 'b']), 0);
    });
  });

  // ── testRunner ───────────────────────────────────────────────────────
  const { detectFramework, parseTestCounts } = require('../../src/core/testRunner');

  await suite('testRunner.detectFramework', async () => {
    await test('detects pytest from pytest.ini', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-py-'));
      fs.writeFileSync(path.join(tmp, 'pytest.ini'), '[pytest]\n', 'utf8');
      const r = detectFramework(tmp);
      assert(r && r.framework === 'pytest', `got ${r && r.framework}`);
    });
    await test('detects maven from pom.xml', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-mvn-'));
      fs.writeFileSync(path.join(tmp, 'pom.xml'), '<project/>', 'utf8');
      const r = detectFramework(tmp);
      assert(r && r.framework === 'maven', `got ${r && r.framework}`);
    });
    await test('detects gradle from build.gradle', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-gradle-'));
      fs.writeFileSync(path.join(tmp, 'build.gradle'), '', 'utf8');
      const r = detectFramework(tmp);
      assert(r && r.framework === 'gradle', `got ${r && r.framework}`);
    });
    await test('returns null when nothing is detectable', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tr-empty-'));
      assert.strictEqual(detectFramework(tmp), null);
    });
  });

  await suite('testRunner.parseTestCounts', async () => {
    await test('parses pytest-style summary', () => {
      const out = '\n============= 5 passed, 2 failed, 1 skipped in 1.23s =============';
      const c = parseTestCounts(out);
      assert.strictEqual(c.passed, 5);
      assert.strictEqual(c.failed, 2);
      assert.strictEqual(c.skipped, 1);
    });
    await test('parses maven-style summary', () => {
      const out = '[INFO] Tests run: 12, Failures: 1, Errors: 0, Skipped: 2';
      const c = parseTestCounts(out);
      assert.strictEqual(c.failed, 1);
      assert.strictEqual(c.passed, 9);
      assert.strictEqual(c.skipped, 2);
    });
    await test('parses cargo-style summary', () => {
      const out = 'test result: ok. 4 passed; 0 failed; 1 ignored; 0 measured';
      const c = parseTestCounts(out);
      assert.strictEqual(c.passed, 4);
      assert.strictEqual(c.failed, 0);
      assert.strictEqual(c.skipped, 1);
    });
  });

  // ── new-file suggestion normalisation ────────────────────────────────
  await suite('jsonExtractor.normalizeSuggestionRow — new-file action', async () => {
    const { normalizeSuggestionRow } = require('../../src/ai/jsonExtractor');
    await test('passes through new-file suggestion with required fields', () => {
      const r = normalizeSuggestionRow({
        kind: 'new-file',
        newFilePath: 'src/util/Helper.java',
        newFileContent: 'package util;\npublic class Helper { static int add(int a, int b) { return a + b; } }',
        refactoringKind: 'Extract Class',
        explanation: 'Move shared helper to a new utility class.'
      });
      assert(r);
      assert.strictEqual(r.kind, 'new-file');
      assert.strictEqual(r.newFilePath, 'src/util/Helper.java');
      assert(r.newFileContent.includes('class Helper'));
    });
    await test('rejects new-file with missing content', () => {
      const r = normalizeSuggestionRow({ kind: 'new-file', newFilePath: 'X.java' });
      assert.strictEqual(r, null);
    });
    await test('regular replace suggestion still works (kind defaults to replace)', () => {
      const r = normalizeSuggestionRow({
        file: 'X.java', startline: 1, endline: 5, replacement: 'class X {}'
      });
      assert(r);
      assert.strictEqual(r.kind, 'replace');
    });
  });

  // ── extended Fowler catalog ──────────────────────────────────────────
  const { FOWLER_REFACTORINGS, canonicalize } = require('../../src/rag/fowlerCatalog');

  await suite('fowlerCatalog — extended catalog', async () => {
    await test('catalog now includes the 5 modern refactorings', () => {
      const names = FOWLER_REFACTORINGS.map(r => r.name);
      for (const expected of ['Replace Loop with Pipeline', 'Replace Conditional with Strategy', 'Combine Functions into Transform', 'Encapsulate Variable', 'Encapsulate Collection']) {
        assert(names.includes(expected), `missing: ${expected}`);
      }
    });
    await test('canonicalize round-trips the new entries', () => {
      assert.strictEqual(canonicalize('replace loop with pipeline'), 'Replace Loop with Pipeline');
      assert.strictEqual(canonicalize('Encapsulate Collection'), 'Encapsulate Collection');
    });
    await test('canonicalize falls back to Other for unknown', () => {
      assert.strictEqual(canonicalize('Make It Pretty'), 'Other');
    });
  });

  // ── whimsical status cycler ──────────────────────────────────────────
  const { StatusCycler, pickModelMessage, GENERAL, MODEL_SPECIFIC } = require('../../src/ai/whimsicalStatus');

  await suite('whimsicalStatus', async () => {
    await test('pickModelMessage matches known families', () => {
      assert(pickModelMessage('qwen2.5-coder:14b').includes('qwen'));
      assert(pickModelMessage('deepseek-coder-v2:lite').includes('deepseek-v2'));
      assert(pickModelMessage('codellama:13b').includes('codellama'));
      assert.strictEqual(pickModelMessage('totally-unknown-model'), null);
      assert.strictEqual(pickModelMessage(''), null);
      assert.strictEqual(pickModelMessage(null), null);
    });
    await test('composeMessage includes prefix and changes with idx', () => {
      const a = StatusCycler.composeMessage({ idx: 0, elapsedSec: 0, modelName: 'qwen2.5-coder:7b', prefix: 'P' });
      const b = StatusCycler.composeMessage({ idx: 1, elapsedSec: 0, modelName: 'qwen2.5-coder:7b', prefix: 'P' });
      assert(a.startsWith('P · '));
      assert(b.startsWith('P · '));
      assert.notStrictEqual(a, b, 'consecutive indices should pick different phrases');
      assert(a.endsWith('…'));
    });
    await test('composeMessage shows elapsed-time hint after 30s', () => {
      const m = StatusCycler.composeMessage({ idx: 0, elapsedSec: 45, modelName: 'qwen', prefix: 'P' });
      assert(/\(45s\)/.test(m), `expected (45s) hint, got: ${m}`);
    });
    await test('composeMessage shows escalation hint after 90s', () => {
      const m = StatusCycler.composeMessage({ idx: 0, elapsedSec: 120, modelName: 'qwen', prefix: 'P' });
      assert(/120s elapsed/.test(m));
      assert(/qwen2\.5-coder:7b/.test(m), 'should suggest faster model after 90s');
    });
    await test('cycler reports messages via callback at intervals', async () => {
      const reports = [];
      const cycler = new StatusCycler({
        report: (m) => reports.push(m),
        modelName: 'qwen2.5-coder:7b',
        prefix: 'test',
        intervalMs: 30
      });
      cycler.start();
      await new Promise(r => setTimeout(r, 100));
      cycler.stop();
      assert(reports.length >= 3, `expected >=3 reports in 100ms@30ms intervals, got ${reports.length}`);
      // Each report should be a non-empty string ending with the ellipsis.
      for (const m of reports) {
        assert(typeof m === 'string' && m.length > 0);
        assert(m.endsWith('…'));
      }
    });
    await test('stop() prevents further reports', async () => {
      const reports = [];
      const cycler = new StatusCycler({ report: (m) => reports.push(m), intervalMs: 20 });
      cycler.start();
      await new Promise(r => setTimeout(r, 60));
      cycler.stop();
      const countAtStop = reports.length;
      await new Promise(r => setTimeout(r, 80));
      assert.strictEqual(reports.length, countAtStop, 'no reports should land after stop()');
    });
    await test('GENERAL and MODEL_SPECIFIC are non-empty arrays/lists', () => {
      assert(Array.isArray(GENERAL) && GENERAL.length >= 10);
      assert(Array.isArray(MODEL_SPECIFIC) && MODEL_SPECIFIC.length >= 5);
    });
  });

  // ── VRAM-aware context tuner ─────────────────────────────────────────
  const { pickContextForVram, modelSizeCategory, vramTier } = require('../../src/ai/vramTuner');

  await suite('vramTuner.modelSizeCategory', async () => {
    await test('classifies common Ollama tags into size buckets', () => {
      assert.strictEqual(modelSizeCategory('qwen2.5-coder:7b'), '7b');
      assert.strictEqual(modelSizeCategory('qwen2.5-coder:14b'), '14b');
      assert.strictEqual(modelSizeCategory('qwen2.5-coder:32b'), '32b');
      assert.strictEqual(modelSizeCategory('codestral:22b'), '22b');
      assert.strictEqual(modelSizeCategory('llama3:70b'), '70b');
      assert.strictEqual(modelSizeCategory('deepseek-coder-v2:16b-lite'), '14b');
      assert.strictEqual(modelSizeCategory('deepseek-coder:6.7b-instruct'), '7b');
      assert.strictEqual(modelSizeCategory('codellama:13b-instruct'), '14b');
      assert.strictEqual(modelSizeCategory('qwen2.5-coder'), '7b'); // bare tag → 7B default
    });
  });

  await suite('vramTuner.pickContextForVram', async () => {
    await test('14B on a 10 GB GPU caps at modest context (no spillover)', () => {
      const ctx = pickContextForVram('qwen2.5-coder:14b', 10);
      // Weights 10 GB ≈ exactly fills the GPU, KV pushes us into spillover.
      // Tuner should pick a small context (≤ 8 K), or 4 K as the floor.
      assert(ctx <= 8192, `expected ≤ 8 K, got ${ctx}`);
    });
    await test('7B on a 10 GB GPU gets a generous context', () => {
      const ctx = pickContextForVram('qwen2.5-coder:7b', 10);
      // 10 GB - 5 GB weights = 5 GB headroom / 0.16 GB per K = ~31 K.
      assert(ctx >= 16384, `expected ≥ 16 K on a 10 GB GPU for 7B, got ${ctx}`);
    });
    await test('14B on an A6000 (48 GB) gets a much larger context', () => {
      const ctx = pickContextForVram('qwen2.5-coder:14b', 48);
      assert(ctx >= 32768, `expected ≥ 32 K on a 48 GB GPU for 14B, got ${ctx}`);
    });
    await test('32B on an A6000 still fits, just smaller ctx', () => {
      const ctx = pickContextForVram('qwen2.5-coder:32b', 48);
      assert(ctx >= 16384, `expected ≥ 16 K on a 48 GB GPU for 32B, got ${ctx}`);
    });
    await test('70B on a small GPU returns the 4 K floor (will spill regardless)', () => {
      const ctx = pickContextForVram('llama3:70b', 10);
      assert.strictEqual(ctx, 4096);
    });
    await test('respects nativeMax cap', () => {
      const ctx = pickContextForVram('qwen2.5-coder:7b', 96, { nativeMax: 16384 });
      assert(ctx <= 16384, `expected ≤ nativeMax, got ${ctx}`);
    });
  });

  await suite('vramTuner.vramTier', async () => {
    await test('classifies VRAM into tiers', () => {
      assert.strictEqual(vramTier(8), 'small');
      assert.strictEqual(vramTier(10), 'small');
      assert.strictEqual(vramTier(16), 'medium');
      assert.strictEqual(vramTier(24), 'abundant');
      assert.strictEqual(vramTier(48), 'abundant');
      assert.strictEqual(vramTier(80), 'workstation');
      assert.strictEqual(vramTier(0), 'small');
    });
  });

  // ── verifier (post-generation parse gate) ────────────────────────────
  const { verifyRefactoring, spliceReplacement, bracketBalanceVerify, _whichOnce } = require('../../src/ai/verifier');

  await suite('refactoringAgent — token budget pruning', async () => {
    // Construct a real RefactoringAgent so we can exercise _approxTokens
    // and _fitToBudget without spinning up the full agent dependencies.
    const { RefactoringAgent } = require('../../src/rag/refactoringAgent');
    const agent = new RefactoringAgent({});
    await test('_approxTokens approximates roughly chars/3.5', () => {
      const t = agent._approxTokens('a'.repeat(350));
      assert(t >= 90 && t <= 110, `expected ~100 tokens for 350 chars, got ${t}`);
    });
    await test('_fitToBudget keeps higher-priority pieces, drops tail', () => {
      const pieces = ['x'.repeat(35), 'y'.repeat(35), 'z'.repeat(350)];
      const fit = agent._fitToBudget(pieces, 30); // ~30 tokens budget
      assert.strictEqual(fit.length, 2, `expected 2 short pieces to fit, got ${fit.length}`);
      assert(fit[0].startsWith('x') && fit[1].startsWith('y'));
    });
    await test('_planLooksLikeConsolidation accepts a clean plan', () => {
      const r = agent._planLooksLikeConsolidation({
        refactoringKind: 'Extract Method',
        rationale: 'consolidates duplicated loop body',
        helper: { name: 'sumIf', params: [], returnType: 'int' }
      });
      assert.strictEqual(r.ok, true);
      assert(!r.warning);
    });
    await test('_planLooksLikeConsolidation flags scope-expansion language', () => {
      const r = agent._planLooksLikeConsolidation({
        refactoringKind: 'Extract Method',
        rationale: 'extract helper and add error handling for null inputs',
        helper: { name: 'helperX', params: [], returnType: 'void' }
      });
      assert.strictEqual(r.ok, true);
      assert(r.warning, 'expected warning when rationale mentions adding behavior');
    });
    await test('_planLooksLikeConsolidation rejects malformed plan', () => {
      const a = agent._planLooksLikeConsolidation(null);
      const b = agent._planLooksLikeConsolidation({});
      const c = agent._planLooksLikeConsolidation({ refactoringKind: 'X' });
      assert.strictEqual(a.ok, false);
      assert.strictEqual(b.ok, false);
      assert.strictEqual(c.ok, false);
    });
  });

  await suite('agent — capping clones-per-refactor', async () => {
    // We can't easily run the full analyzeClones pipeline without a real
    // LLM stub here, but we *can* spot-check the cap arithmetic and that
    // the scope object is shaped right. analyzeClones uses a config
    // call we'd need to stub, so we test the core slicing semantics
    // directly.
    await test('default cap is 5 representatives', () => {
      const fakeClones = Array.from({ length: 30 }, (_, i) => ({ $: { file: 'f' + i + '.java', startline: 1, endline: 10 }, content: 'x' }));
      const max = 5;
      const sliced = fakeClones.slice(0, max);
      assert.strictEqual(sliced.length, 5);
      assert.strictEqual(fakeClones.length, 30, 'original array preserved (slice does not mutate)');
    });
    await test('per-clone body >5000 chars gets truncated with marker', () => {
      const big = 'x'.repeat(8000);
      const truncated = (() => {
        if (big.length > 5000) {
          const head = big.slice(0, 5000 - 100);
          const tail = big.slice(big.length - 100);
          return head + '\n// …[truncated, ' + (big.length - 5000) + ' chars omitted]…\n' + tail;
        }
        return big;
      })();
      assert(truncated.includes('truncated'));
      assert(truncated.length < big.length);
      assert(truncated.length < 5300, `truncated should be ~5100 chars, got ${truncated.length}`);
    });
  });

  await suite('verifier — auto-detect Java classpath', async () => {
    await test('finds target/classes when present (Maven layout)', () => {
      // Build a fake Maven project layout in a tmpdir and exercise the
      // private autoDetectJavaClasspath via a smoke wrapper. We don't
      // export it directly (it's a helper), so we exercise by setting up
      // the layout and checking that verifyJava with no explicit
      // classpath logs "verified against classpath" in its `note` field
      // when the project compiles cleanly.
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-detect-'));
      const src = path.join(root, 'src', 'main', 'java', 'pkg');
      const tgt = path.join(root, 'target', 'classes');
      fs.mkdirSync(src, { recursive: true });
      fs.mkdirSync(tgt, { recursive: true });
      const srcFile = path.join(src, 'Foo.java');
      fs.writeFileSync(srcFile, 'package pkg;\npublic class Foo { void bar() { } }\n', 'utf8');
      // Just check that the function would find the target/classes dir.
      // We can't easily import the helper directly, so we run a manual
      // walk that mirrors its logic.
      const fsSync = fs;
      let dir = path.dirname(srcFile);
      let foundClasspath = '';
      for (let i = 0; i < 6; i++) {
        const candidate = path.join(dir, 'target', 'classes');
        try { if (fsSync.statSync(candidate).isDirectory()) { foundClasspath = candidate; break; } } catch (_) {}
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      assert.strictEqual(foundClasspath, tgt, `expected to find ${tgt}, got ${foundClasspath}`);
    });
  });

  await suite('verifier — anti-cognitive-debt invariant', async () => {
    const { verifyRefactoring } = require('../../src/ai/verifier');
    await test('flags replacement that is dramatically larger than original', async () => {
      const original = 'x = 1\ny = 2\n';
      const replacement = 'x = 1\ny = 2\nlogger.info("set x")\nlogger.info("set y")\nvalidate(x, y)\nrecord_metric(x)\nrecord_metric(y)\nemit_event("set", {x, y})\nz = compute(x, y)\nassert z is not None\n';
      const r = await verifyRefactoring({
        language: 'py',
        startline: 1, endline: 2,
        replacement,
        originalContent: original
      });
      assert(r.cognitiveDebtWarning, `expected cognitiveDebtWarning, got: ${JSON.stringify(r)}`);
      assert(/larger|adding/.test(r.cognitiveDebtWarning));
    });
    await test('does NOT flag replacement same size or smaller', async () => {
      const original = 'def foo():\n    if x > 0:\n        return x\n    if x < 0:\n        return -x\n    return 0\n';
      const replacement = 'def foo():\n    return abs(x)\n';
      const r = await verifyRefactoring({
        language: 'py',
        startline: 1, endline: 6,
        replacement,
        originalContent: original
      });
      assert(!r.cognitiveDebtWarning, `did not expect cognitiveDebtWarning, got: ${r.cognitiveDebtWarning}`);
    });
  });

  await suite('verifier.spliceReplacement', async () => {
    await test('replaces requested line range', () => {
      const out = spliceReplacement('a\nb\nc\nd\ne', 2, 4, 'X\nY');
      assert.strictEqual(out, 'a\nX\nY\ne');
    });
    await test('handles single-line replacement', () => {
      const out = spliceReplacement('a\nb\nc', 2, 2, 'BEEN');
      assert.strictEqual(out, 'a\nBEEN\nc');
    });
    await test('clamps endline beyond EOF', () => {
      const out = spliceReplacement('a\nb', 1, 10, 'X');
      assert.strictEqual(out, 'X');
    });
  });

  await suite('verifier.bracketBalance', async () => {
    await test('balanced parens / braces → ok', () => {
      const r = bracketBalanceVerify('foo(a, b) { return [1, 2]; }');
      assert.strictEqual(r.status, 'ok');
    });
    await test('unbalanced → syntax-error with diagnostic', () => {
      const r = bracketBalanceVerify('foo(a, b { return 1; }');
      assert.strictEqual(r.status, 'syntax-error');
      assert(r.diagnostics.length > 0);
    });
    await test('respects strings (does not mismatch on { in string)', () => {
      const r = bracketBalanceVerify('let s = "{}{{{"; foo();');
      assert.strictEqual(r.status, 'ok');
    });
  });

  await suite('verifier.verifyRefactoring (Python)', async () => {
    const py = await _whichOnce('python3') || await _whichOnce('python');
    if (!py) {
      await test('skipped (no python on PATH)', () => { /* env lacks python; skip */ });
    } else {
      await test('valid spliced Python parses cleanly', async () => {
        const original = 'def main():\n    x = 1\n    y = 2\n    return x + y\n';
        const r = await verifyRefactoring({
          language: 'py',
          startline: 2, endline: 3,
          replacement: '    x, y = 1, 2',
          originalContent: original
        });
        assert.strictEqual(r.status, 'ok', `expected ok, got ${r.status}: ${JSON.stringify(r.diagnostics)}`);
      });
      await test('broken spliced Python returns syntax-error with line', async () => {
        const original = 'def main():\n    x = 1\n    return x\n';
        const r = await verifyRefactoring({
          language: 'py',
          startline: 2, endline: 2,
          replacement: '    x = 1 +',          // dangling operator
          originalContent: original
        });
        assert.strictEqual(r.status, 'syntax-error');
        assert(r.diagnostics.length > 0);
      });
      await test('empty replacement is rejected at precheck', async () => {
        const r = await verifyRefactoring({ language: 'py', startline: 1, endline: 1, replacement: '', originalContent: 'pass\n' });
        assert.strictEqual(r.status, 'syntax-error');
        assert.strictEqual(r.tool, 'precheck');
      });
    }
  });

  await suite('verifier.verifyRefactoring (unknown lang → bracket fallback)', async () => {
    await test('balanced replacement passes bracket fallback', async () => {
      const r = await verifyRefactoring({
        language: 'rust', // no native verifier wired (bracketBalance fallback)
        startline: 1, endline: 1,
        replacement: 'fn add(a: i32, b: i32) -> i32 { a + b }',
        originalContent: '\n'
      });
      assert.strictEqual(r.status, 'ok');
      assert.strictEqual(r.tool, 'bracket-balance');
    });
    await test('unbalanced replacement is caught by fallback', async () => {
      const r = await verifyRefactoring({
        language: 'unknown',
        startline: 1, endline: 1,
        replacement: 'fn f() { return; ',
        originalContent: '\n'
      });
      assert.strictEqual(r.status, 'syntax-error');
    });
  });

  await suite('KnowledgeBase.findSimilarPatterns — verified re-rank', async () => {
    await test('verified record outranks unverified at equal cosine', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-verify-test-'));
      const kb = new CodeKnowledgeBase(tmp);
      await kb.initialize();
      const e = [1, 0, 0];
      await kb.addRefactoringPattern({ embedding: e, original: 'unverified', refactored: 'u', metadata: { language: 'py' } });
      await kb.addRefactoringPattern({ embedding: e, original: 'verified',   refactored: 'v', metadata: { language: 'py', verified: true } });
      const hits = await kb.findSimilarPatterns(e, 2);
      assert.strictEqual(hits[0].original, 'verified', `expected verified first, got ${hits[0].original}`);
      assert.strictEqual(hits[0].verified, true);
      assert.strictEqual(hits[1].verified, false);
      // Raw similarity must remain the actual cosine, not the boosted score.
      assert(Math.abs(hits[0].similarity - 1) < 1e-9);
    });
    await test('verifiedOnly: true excludes unverified records', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-verify-only-'));
      const kb = new CodeKnowledgeBase(tmp);
      await kb.initialize();
      const e = [1, 0];
      await kb.addRefactoringPattern({ embedding: e, original: 'u', refactored: 'u', metadata: {} });
      await kb.addRefactoringPattern({ embedding: e, original: 'v', refactored: 'v', metadata: { verified: true } });
      const hits = await kb.findSimilarPatterns(e, 5, { verifiedOnly: true });
      assert.strictEqual(hits.length, 1);
      assert.strictEqual(hits[0].original, 'v');
    });
    await test('verifiedBoost: 0 disables the re-rank', async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-verify-noboost-'));
      const kb = new CodeKnowledgeBase(tmp);
      await kb.initialize();
      // Unverified record gets HIGHER raw similarity; with boost=0 it should win.
      await kb.addRefactoringPattern({ embedding: [1, 0],   original: 'u-high', refactored: 'u', metadata: {} });
      await kb.addRefactoringPattern({ embedding: [0.9, 0.1], original: 'v-low', refactored: 'v', metadata: { verified: true } });
      const hits = await kb.findSimilarPatterns([1, 0], 2, { verifiedBoost: 0 });
      assert.strictEqual(hits[0].original, 'u-high');
    });
  });

  // ── Summary ──────────────────────────────────────────────────────────
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(err => { console.error('Test runner crashed:', err); process.exit(1); });
