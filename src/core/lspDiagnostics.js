// LSP-diagnostics check, run post-Apply.
//
// Single-file `javac` / `python -m py_compile` are weak for Java/Python
// projects with cross-file references — they report "cannot find symbol"
// for any external type. The actual VS Code window is already running a
// proper language server (redhat.java, Pylance, clangd, etc.) that knows
// the full project classpath / type system, and that LSP exposes its
// diagnostics via vscode.languages.getDiagnostics(uri).
//
// This module:
//   1. Records pre-Apply diagnostics for every URI we're about to edit
//      (so we can compare deltas, not absolute counts — files often
//      have pre-existing warnings/errors unrelated to our refactor)
//   2. Waits a short window (default 1.5s) post-Apply for the LSP to
//      re-index the changed files and emit fresh diagnostics
//   3. Compares pre vs post — anything new with severity ERROR is
//      surfaced as "the LSP says your refactor introduced N error(s)"
//
// We don't roll back automatically — the LSP diagnostic might be a
// false positive (transient indexing state) and the cost of an
// unwanted Undo is high. Instead we surface a warning the user can
// act on (or ignore).

const vscode = require('vscode');

/**
 * Snapshot diagnostics for a set of URIs. Returns a Map<fsPath, Diagnostic[]>
 * filtered to error-severity only (we don't care about warnings/info for
 * regression detection — those are usually pre-existing).
 */
function snapshotErrors(uris) {
  const snap = new Map();
  for (const uri of uris) {
    const diags = vscode.languages.getDiagnostics(uri).filter(d => d.severity === vscode.DiagnosticSeverity.Error);
    snap.set(uri.fsPath, diags.map(d => ({
      message: d.message,
      line: d.range && d.range.start ? d.range.start.line : null,
      source: d.source || null,
      code: typeof d.code === 'object' ? (d.code.value || '') : (d.code || '')
    })));
  }
  return snap;
}

/**
 * Compare pre and post snapshots. Returns a summary of new errors
 * introduced after the Apply.
 *
 * @returns {{
 *   newErrorCount: number,
 *   resolvedErrorCount: number,
 *   regressedFiles: Array<{ file: string, newErrors: Array<{line, message, source, code}> }>
 * }}
 */
function diffSnapshots(pre, post) {
  let newErrorCount = 0, resolvedErrorCount = 0;
  const regressedFiles = [];
  const allFiles = new Set([...pre.keys(), ...post.keys()]);
  for (const file of allFiles) {
    const before = pre.get(file) || [];
    const after = post.get(file) || [];
    // Use a coarse fingerprint per error: line + message head — line numbers
    // shift on splice, but the LSP usually reports on the new range, so
    // line+message is a reasonable identity key.
    const key = (d) => `${d.line ?? '?'}::${(d.message || '').slice(0, 80)}`;
    const beforeKeys = new Set(before.map(key));
    const afterKeys = new Set(after.map(key));
    const newOnes = after.filter(d => !beforeKeys.has(key(d)));
    const resolved = before.filter(d => !afterKeys.has(key(d)));
    if (newOnes.length > 0) {
      regressedFiles.push({ file, newErrors: newOnes });
    }
    newErrorCount += newOnes.length;
    resolvedErrorCount += resolved.length;
  }
  return { newErrorCount, resolvedErrorCount, regressedFiles };
}

/**
 * Wait for the language server to settle. The LSP processes textDocument/
 * didChange events asynchronously; immediately after applyEdit there's
 * usually a 200-1000ms window before fresh diagnostics arrive. We poll
 * vscode.languages.onDidChangeDiagnostics with a hard upper bound.
 *
 * @param {vscode.Uri[]} uris   files we just edited; we wait until each
 *                              one has fired at least one diagnostics-
 *                              changed event, or the timeout expires.
 * @param {number} timeoutMs    default 2000
 */
function waitForLspSettle(uris, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const watched = new Set(uris.map(u => u.fsPath));
    const seen = new Set();
    const sub = vscode.languages.onDidChangeDiagnostics((e) => {
      for (const u of e.uris) {
        if (watched.has(u.fsPath)) {
          seen.add(u.fsPath);
          if (seen.size >= watched.size) { cleanup(); resolve(); }
        }
      }
    });
    const timer = setTimeout(() => { cleanup(); resolve(); }, timeoutMs);
    const cleanup = () => { sub.dispose(); clearTimeout(timer); };
  });
}

/**
 * High-level helper for the Apply path. Snapshot pre, await caller's
 * applyEdit, settle, snapshot post, return diff.
 *
 * Usage:
 *   const probe = await beginLspProbe(uris);
 *   await vscode.workspace.applyEdit(edit);
 *   const diff = await probe.finish();   // { newErrorCount, regressedFiles, ... }
 */
async function beginLspProbe(uris) {
  const before = snapshotErrors(uris);
  return {
    finish: async (opts = {}) => {
      await waitForLspSettle(uris, opts.timeoutMs || 2000);
      const after = snapshotErrors(uris);
      return diffSnapshots(before, after);
    }
  };
}

module.exports = {
  beginLspProbe,
  snapshotErrors,
  diffSnapshots,
  waitForLspSettle
};
