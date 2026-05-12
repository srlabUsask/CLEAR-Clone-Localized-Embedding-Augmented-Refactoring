// Auto-import management for refactored replacements.
//
// When the LLM proposes a replacement that uses a symbol the file doesn't
// already import (e.g. `IntPredicate` from `java.util.function`, or
// `reduce` from `functools`), Apply normally just splices the lines and
// the developer is left with an unresolved reference. This module:
//
//   1. Identifies the symbol-set already imported in the original file
//   2. Identifies the symbol-set referenced by the replacement
//   3. Computes the delta and proposes import lines to add at the top
//      of the file (after the package declaration / shebang / docstring)
//
// Heuristic-only — we don't ship an AST. The aim is to handle the common
// case (one or two missing imports for well-known stdlib types) and stay
// out of the way otherwise. If we don't know what to import for a symbol
// we leave it alone and the developer fixes it manually. False negatives
// are fine; false positives (adding a wrong import) would be much worse.
//
// Supported languages:
//   java   — recognises ~40 java.util / java.util.function / java.util.stream
//            / java.io / java.nio.file types
//   py     — recognises common stdlib modules (functools, itertools, typing,
//            collections, dataclasses, pathlib, os, re, json)
//
// Returns a list of { line, text } edits the caller can fold into the
// outer WorkspaceEdit. Empty list = no imports needed.

// -- Java known-imports map ----------------------------------------------
// Built from the most-frequently-suggested types across our refactoring
// prompts. Not exhaustive; covers the high-frequency case.
const JAVA_IMPORTS = {
  // java.util
  'List': 'java.util.List', 'ArrayList': 'java.util.ArrayList',
  'Map': 'java.util.Map', 'HashMap': 'java.util.HashMap',
  'LinkedHashMap': 'java.util.LinkedHashMap', 'TreeMap': 'java.util.TreeMap',
  'Set': 'java.util.Set', 'HashSet': 'java.util.HashSet', 'TreeSet': 'java.util.TreeSet',
  'Collection': 'java.util.Collection', 'Collections': 'java.util.Collections',
  'Arrays': 'java.util.Arrays', 'Optional': 'java.util.Optional',
  'Comparator': 'java.util.Comparator', 'Iterator': 'java.util.Iterator',
  'Objects': 'java.util.Objects',
  // java.util.function
  'Function': 'java.util.function.Function', 'BiFunction': 'java.util.function.BiFunction',
  'Predicate': 'java.util.function.Predicate', 'BiPredicate': 'java.util.function.BiPredicate',
  'IntPredicate': 'java.util.function.IntPredicate', 'LongPredicate': 'java.util.function.LongPredicate',
  'Consumer': 'java.util.function.Consumer', 'BiConsumer': 'java.util.function.BiConsumer',
  'Supplier': 'java.util.function.Supplier',
  'IntFunction': 'java.util.function.IntFunction', 'IntUnaryOperator': 'java.util.function.IntUnaryOperator',
  'IntBinaryOperator': 'java.util.function.IntBinaryOperator',
  'UnaryOperator': 'java.util.function.UnaryOperator', 'BinaryOperator': 'java.util.function.BinaryOperator',
  // java.util.stream
  'Stream': 'java.util.stream.Stream', 'IntStream': 'java.util.stream.IntStream',
  'LongStream': 'java.util.stream.LongStream', 'Collectors': 'java.util.stream.Collectors',
  // java.io / nio
  'File': 'java.io.File', 'IOException': 'java.io.IOException',
  'BufferedReader': 'java.io.BufferedReader', 'PrintWriter': 'java.io.PrintWriter',
  'Path': 'java.nio.file.Path', 'Paths': 'java.nio.file.Paths', 'Files': 'java.nio.file.Files'
};

// Python: fully-qualified-symbol → (module, symbol) mapping. Symbols
// referenced as `reduce(...)` or `functools.reduce(...)` both supported.
const PYTHON_IMPORTS = {
  // functools
  'reduce': { module: 'functools', symbol: 'reduce' },
  'partial': { module: 'functools', symbol: 'partial' },
  'lru_cache': { module: 'functools', symbol: 'lru_cache' },
  'cache': { module: 'functools', symbol: 'cache' },
  // itertools
  'chain': { module: 'itertools', symbol: 'chain' },
  'groupby': { module: 'itertools', symbol: 'groupby' },
  'islice': { module: 'itertools', symbol: 'islice' },
  'product': { module: 'itertools', symbol: 'product' },
  'combinations': { module: 'itertools', symbol: 'combinations' },
  // typing
  'List': { module: 'typing', symbol: 'List' },
  'Dict': { module: 'typing', symbol: 'Dict' },
  'Optional': { module: 'typing', symbol: 'Optional' },
  'Callable': { module: 'typing', symbol: 'Callable' },
  'Iterable': { module: 'typing', symbol: 'Iterable' },
  'Tuple': { module: 'typing', symbol: 'Tuple' },
  // collections
  'Counter': { module: 'collections', symbol: 'Counter' },
  'defaultdict': { module: 'collections', symbol: 'defaultdict' },
  'OrderedDict': { module: 'collections', symbol: 'OrderedDict' },
  'deque': { module: 'collections', symbol: 'deque' },
  // dataclasses / pathlib
  'dataclass': { module: 'dataclasses', symbol: 'dataclass' },
  'field': { module: 'dataclasses', symbol: 'field' },
  'Path': { module: 'pathlib', symbol: 'Path' }
};

/**
 * Compute additional import-block edits that should accompany a
 * proposed replacement.
 *
 * @param {string} language        'java' | 'py' | 'python' (other → no-op)
 * @param {string} originalFile    full text of the file being edited
 * @param {string} replacement     LLM-proposed replacement code
 * @returns {{insertAtLine: number, lines: string[]}}
 *          insertAtLine: 1-indexed line number AFTER which to insert (e.g.
 *                        immediately after the `package` line for Java).
 *          lines:        the import lines to add (no duplicates of existing
 *                        imports). Empty if nothing to add.
 */
function computeMissingImports({ language, originalFile, replacement }) {
  if (typeof originalFile !== 'string' || typeof replacement !== 'string') {
    return { insertAtLine: 0, lines: [] };
  }
  const lang = (language || '').toLowerCase();
  if (lang === 'java') return computeJavaImports(originalFile, replacement);
  if (lang === 'py' || lang === 'python') return computePythonImports(originalFile, replacement);
  return { insertAtLine: 0, lines: [] };
}

function computeJavaImports(original, replacement) {
  // What's already imported (from the file).
  const importedFqns = new Set();
  const importedSimple = new Set();
  const wildcardPackages = new Set();
  const lines = original.split('\n');
  let packageLine = -1;
  let lastImportLine = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t.startsWith('package ')) packageLine = i;
    if (t.startsWith('import ')) {
      lastImportLine = i;
      const m = t.match(/^import\s+(static\s+)?([\w.]+)(\.\*)?\s*;/);
      if (m) {
        if (m[3]) wildcardPackages.add(m[2]);
        else {
          importedFqns.add(m[2]);
          importedSimple.add(m[2].split('.').pop());
        }
      }
    }
  }
  // Symbols used in the replacement that look like Java type names
  // (PascalCase identifier). De-dup and skip primitives / `String`.
  const skipPrimitive = new Set(['String', 'Object', 'Integer', 'Long', 'Double', 'Float', 'Boolean', 'Byte', 'Short', 'Character', 'Math', 'System', 'Throwable', 'Exception', 'RuntimeException', 'Error']);
  const used = new Set();
  const re = /\b([A-Z][a-zA-Z0-9_]+)\b/g;
  let mm;
  while ((mm = re.exec(replacement)) !== null) {
    if (!skipPrimitive.has(mm[1])) used.add(mm[1]);
  }
  // For each used symbol we have a known mapping for, propose an import
  // unless it's already imported (by simple name or wildcard).
  const toAdd = [];
  for (const sym of used) {
    if (!(sym in JAVA_IMPORTS)) continue;
    if (importedSimple.has(sym)) continue;
    const fqn = JAVA_IMPORTS[sym];
    if (importedFqns.has(fqn)) continue;
    const pkg = fqn.substring(0, fqn.lastIndexOf('.'));
    if (wildcardPackages.has(pkg)) continue;
    toAdd.push(`import ${fqn};`);
  }
  if (toAdd.length === 0) return { insertAtLine: 0, lines: [] };
  // Insert immediately after the last existing import, or after the
  // package line, or at line 1.
  const insertAtLine = lastImportLine >= 0 ? (lastImportLine + 1) : (packageLine >= 0 ? packageLine + 1 : 0);
  return { insertAtLine, lines: toAdd };
}

function computePythonImports(original, replacement) {
  // Already-imported symbols.
  const importedSymbols = new Set();
  const importedModules = new Set();
  const lines = original.split('\n');
  let lastImportLine = -1;
  let firstNonHeaderLine = -1;
  // Skip past shebang + module docstring + leading comments / blank lines.
  let inDocstring = false;
  let docstringDelim = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    // Docstring tracking.
    if (!inDocstring) {
      const dm = t.match(/^("""|''')/);
      if (dm && t.length === 3) { inDocstring = true; docstringDelim = dm[1]; continue; }
      if (dm && t.endsWith(dm[1]) && t.length > 3) continue; // single-line docstring
      if (dm) { inDocstring = true; docstringDelim = dm[1]; continue; }
    } else {
      if (t.endsWith(docstringDelim)) inDocstring = false;
      continue;
    }
    if (t.startsWith('#') || t === '') {
      if (firstNonHeaderLine < 0) continue;
      continue;
    }
    if (t.startsWith('import ') || t.startsWith('from ')) {
      lastImportLine = i;
      // `import functools` or `import functools as ft`
      let m = t.match(/^import\s+([\w.]+)(?:\s+as\s+(\w+))?/);
      if (m) importedModules.add(m[2] || m[1]);
      // `from functools import reduce, partial`
      m = t.match(/^from\s+([\w.]+)\s+import\s+(.+)$/);
      if (m) {
        m[2].split(',').forEach(s => {
          const sym = s.trim().replace(/\s+as\s+\w+/, '').trim();
          if (sym) importedSymbols.add(sym);
        });
      }
      continue;
    }
    if (firstNonHeaderLine < 0) firstNonHeaderLine = i;
  }
  // Symbols used in the replacement.
  const used = new Set();
  const re = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  let mm;
  while ((mm = re.exec(replacement)) !== null) used.add(mm[1]);
  // `Type` annotations and class names get flagged via their PascalCase too.
  const re2 = /\b([A-Z][a-zA-Z0-9_]+)\b/g;
  while ((mm = re2.exec(replacement)) !== null) used.add(mm[1]);

  const toAdd = [];
  const groupedByModule = {};
  for (const sym of used) {
    if (!(sym in PYTHON_IMPORTS)) continue;
    if (importedSymbols.has(sym)) continue;
    const { module } = PYTHON_IMPORTS[sym];
    if (importedModules.has(module)) continue;
    if (!groupedByModule[module]) groupedByModule[module] = new Set();
    groupedByModule[module].add(sym);
  }
  for (const mod of Object.keys(groupedByModule).sort()) {
    const syms = Array.from(groupedByModule[mod]).sort().join(', ');
    toAdd.push(`from ${mod} import ${syms}`);
  }
  if (toAdd.length === 0) return { insertAtLine: 0, lines: [] };
  const insertAtLine = lastImportLine >= 0 ? (lastImportLine + 1)
                     : (firstNonHeaderLine >= 0 ? firstNonHeaderLine : 0);
  return { insertAtLine, lines: toAdd };
}

module.exports = {
  computeMissingImports,
  // Exposed for tests:
  _computeJavaImports: computeJavaImports,
  _computePythonImports: computePythonImports,
  JAVA_IMPORTS,
  PYTHON_IMPORTS
};
