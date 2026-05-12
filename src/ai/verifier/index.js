// Post-generation verifier — runs the LLM's proposed replacement through
// the language's native parser/compiler in syntax-only mode and reports
// either a clean parse, a list of structured diagnostics, or "inconclusive"
// when the verifier can't reliably decide (e.g. cross-class references in
// Java that would need the full classpath). The agent uses the verdict to:
//
//   1. Drive a bounded LLM repair loop (re-ask the model with the parse
//      errors fed back; max N repair attempts, configurable).
//   2. Tag suggestions with `verifier.status` so the UI can show a
//      "Won't compile" badge before Apply.
//   3. Mark accepted refactorings as `verified=true` in the KB so the RAG
//      retriever can rank them above unverified ones.
//
// The replacement is spliced INTO a copy of the original file, not parsed
// in isolation — Extract Method outputs are partial fragments that only
// make sense inside their enclosing class/module. A pure snippet check
// would false-positive on every method-body refactor.

const fs = require('fs').promises;
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const COMPILE_TIMEOUT_MS = 5000;

// Cache `which` lookups for the duration of the process — verifiers run
// per-suggestion, often back-to-back during a repair loop, and the lookup
// itself is hundreds of ms on cold caches.
const _compilerCache = new Map();

async function whichOnce(cmd) {
  if (_compilerCache.has(cmd)) return _compilerCache.get(cmd);
  const finder = process.platform === 'win32' ? 'where' : 'which';
  const result = await new Promise((resolve) => {
    let out = '';
    let proc;
    try { proc = spawn(finder, [cmd]); }
    catch (_) { resolve(null); return; }
    proc.stdout && proc.stdout.on('data', (d) => { out += d.toString(); });
    proc.on('error', () => resolve(null));
    proc.on('close', (code) => {
      if (code !== 0) return resolve(null);
      const first = out.split('\n').map(s => s.trim()).find(Boolean);
      resolve(first || null);
    });
  });
  _compilerCache.set(cmd, result);
  return result;
}

function runWithTimeout(cmd, args, opts = {}) {
  const timeout = opts.timeout || COMPILE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let proc;
    try { proc = spawn(cmd, args, { cwd: opts.cwd }); }
    catch (err) { resolve({ code: -1, stdout: '', stderr: err.message, timedOut: false }); return; }
    let stdout = '', stderr = '';
    proc.stdout && proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr && proc.stderr.on('data', (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      resolve({ code: -1, stdout, stderr, timedOut: true });
    }, timeout);
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout, stderr: stderr + '\n' + err.message, timedOut: false });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: false });
    });
  });
}

/**
 * Splice replacement text in place of [startline, endline] (1-indexed,
 * inclusive endline) within originalText. Mirrors the WorkspaceEdit that
 * Apply will perform, so the verifier sees exactly what the developer
 * would commit.
 */
function spliceReplacement(originalText, startline, endline, replacement) {
  const lines = originalText.split('\n');
  const s = Math.max(0, (parseInt(startline, 10) || 1) - 1);
  const e = Math.min(lines.length, parseInt(endline, 10) || s + 1);
  const head = lines.slice(0, s);
  const tail = lines.slice(e);
  const repl = String(replacement || '').split('\n');
  return [...head, ...repl, ...tail].join('\n');
}

async function withTempFile(filename, content, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clear-verify-'));
  const file = path.join(dir, filename);
  try {
    await fs.writeFile(file, content, 'utf8');
    return await fn(file, dir);
  } finally {
    try { await fs.rm(dir, { recursive: true, force: true }); } catch (_) {}
  }
}

// -- Diagnostic parsers -------------------------------------------------

function parsePythonDiagnostics(stderr) {
  const diags = [];
  const re = /File "([^"]+)", line (\d+)([\s\S]*?)(?=(?:\n  File "|\n*$))/g;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    const tail = m[3].trim().split('\n').filter(Boolean);
    diags.push({ line: parseInt(m[2], 10), message: tail[tail.length - 1] || 'syntax error' });
  }
  if (diags.length === 0 && stderr.trim()) {
    diags.push({ line: null, message: stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500) });
  }
  return diags;
}

function parseJavacDiagnostics(stderr) {
  const diags = [];
  const re = /^.*?:(\d+):\s*error:\s*(.*)$/gm;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    diags.push({ line: parseInt(m[1], 10), message: m[2].trim() });
  }
  if (diags.length === 0 && stderr.trim()) {
    diags.push({ line: null, message: stderr.trim().split('\n').slice(0, 3).join(' ').slice(0, 500) });
  }
  return diags;
}

function parseGccDiagnostics(stderr) {
  const diags = [];
  const re = /^.*?:(\d+):\d+:\s*error:\s*(.*)$/gm;
  let m;
  while ((m = re.exec(stderr)) !== null) {
    diags.push({ line: parseInt(m[1], 10), message: m[2].trim() });
  }
  if (diags.length === 0 && stderr.trim()) {
    diags.push({ line: null, message: stderr.trim().split('\n').slice(0, 3).join(' ').slice(0, 500) });
  }
  return diags;
}

// -- Per-language verifiers --------------------------------------------

async function verifyPython(splicedText) {
  const py = (await whichOnce('python3')) || (await whichOnce('python'));
  if (!py) return inconclusive('python interpreter not found on PATH', 'python');
  return withTempFile('verify.py', splicedText, async (file) => {
    const r = await runWithTimeout(py, ['-m', 'py_compile', file]);
    if (r.timedOut) return inconclusive('python verifier timed out', 'python');
    if (r.code === 0) return ok('python');
    return { status: 'syntax-error', diagnostics: parsePythonDiagnostics(r.stderr || r.stdout), tool: 'python' };
  });
}

/**
 * Try to discover a Java project classpath automatically by walking up
 * from the file being verified to find typical compiled-output dirs:
 *   Maven   → <root>/target/classes   (and target/test-classes)
 *   Gradle  → <root>/build/classes/java/main  (and .../test)
 *   Ant/IDE → <root>/build  or  <root>/bin  or  <root>/out/production
 * Returns a colon-separated classpath string usable with -classpath, or
 * an empty string if nothing was found. Walks at most 6 levels up.
 */
function autoDetectJavaClasspath(filePath) {
  if (!filePath) return '';
  const fsSync = require('fs');
  const candidatesPerLevel = [
    'target/classes', 'target/test-classes',
    'build/classes/java/main', 'build/classes/java/test',
    'build/classes', 'build', 'bin',
    'out/production/classes', 'out/test/classes'
  ];
  let dir = path.dirname(filePath);
  const found = [];
  for (let i = 0; i < 6; i++) {
    for (const c of candidatesPerLevel) {
      const candidate = path.join(dir, c);
      try {
        if (fsSync.statSync(candidate).isDirectory()) found.push(candidate);
      } catch (_) {}
    }
    if (found.length > 0) break;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return found.join(path.delimiter);
}

async function verifyJava(splicedText, originalFilePath, opts = {}) {
  const javac = await whichOnce('javac');
  if (!javac) return inconclusive('javac not found on PATH', 'javac');
  // Java requires filename to match the public class. Reuse the original
  // basename — if our splice broke the class declaration the compiler will
  // complain, which is exactly what we want to catch.
  const baseName = originalFilePath ? path.basename(originalFilePath) : 'Verify.java';

  // Build classpath. Caller-supplied wins; otherwise auto-detect by
  // walking up from the original file. With a real classpath javac can
  // resolve cross-class references and missing-symbol noise drops away,
  // so verification actually means something for the user's project.
  let classpath = opts.classpath || '';
  if (!classpath && originalFilePath) {
    classpath = autoDetectJavaClasspath(originalFilePath);
  }

  return withTempFile(baseName, splicedText, async (file, dir) => {
    const args = ['-implicit:none', '-proc:none', '-d', dir];
    if (classpath) args.push('-classpath', classpath);
    args.push(file);
    const r = await runWithTimeout(javac, args);
    if (r.timedOut) return inconclusive('javac timed out', 'javac');
    if (r.code === 0) return { ...ok('javac'), note: classpath ? `verified against classpath: ${classpath.split(path.delimiter).length} entries` : 'verified standalone (no classpath)' };
    const diags = parseJavacDiagnostics(r.stderr || r.stdout);
    // Even with a classpath, single-file verification can still report
    // "cannot find symbol" for things like generic-type erasure, generated
    // sources, or modules not on the classpath. Lenient detection (any
    // missing-symbol → inconclusive) prevents these from triggering
    // unnecessary LLM repairs. With a successfully-detected classpath,
    // tighten this: if MOST errors are real (not missing-ref), treat as
    // syntax-error so the user gets actual compile-error feedback.
    const isMissingRefDiag = (d) => /cannot find symbol|package [^ ]+ does not exist|class .+ is public, should be declared|file does not contain class|cannot access [A-Z]/.test(d.message);
    const strictJava = process.env.CLEAR_JAVA_STRICT === '1';
    const missingRefCount = diags.filter(isMissingRefDiag).length;
    const isInconclusive = strictJava
      ? diags.length > 0 && diags.every(isMissingRefDiag)
      : (classpath
          ? missingRefCount === diags.length // with classpath: be strict — only inconclusive if 100% missing-refs
          : diags.some(isMissingRefDiag));    // without classpath: lenient — any missing-ref → inconclusive
    if (isInconclusive) {
      const note = classpath
        ? `unresolved references despite classpath (${diags.length} diag(s)) — likely missing dependencies`
        : 'unresolved references — set nicad.verifier.javacClasspath or compile the project (mvn compile / gradle build) for real verification';
      return { status: 'inconclusive', diagnostics: diags, tool: 'javac', note };
    }
    return { status: 'syntax-error', diagnostics: diags, tool: 'javac' };
  });
}

async function verifyC(splicedText, isCpp = false) {
  const compiler = isCpp
    ? ((await whichOnce('g++')) || (await whichOnce('clang++')))
    : ((await whichOnce('gcc')) || (await whichOnce('clang')));
  if (!compiler) return inconclusive(`${isCpp ? 'C++' : 'C'} compiler not found on PATH`, isCpp ? 'g++' : 'gcc');
  const ext = isCpp ? '.cpp' : '.c';
  return withTempFile('verify' + ext, splicedText, async (file) => {
    const r = await runWithTimeout(compiler, ['-fsyntax-only', '-w', file]);
    if (r.timedOut) return inconclusive('C/C++ verifier timed out', path.basename(compiler));
    if (r.code === 0) return ok(path.basename(compiler));
    const diags = parseGccDiagnostics(r.stderr);
    const onlyMissingHeaders = diags.length > 0 && diags.every(d =>
      /No such file or directory|undeclared|unknown type name|implicit declaration/.test(d.message));
    if (onlyMissingHeaders) return { status: 'inconclusive', diagnostics: diags, tool: path.basename(compiler), note: 'unresolved includes — likely needs project headers' };
    return { status: 'syntax-error', diagnostics: diags, tool: path.basename(compiler) };
  });
}

async function verifyRuby(splicedText) {
  const ruby = await whichOnce('ruby');
  if (!ruby) return inconclusive('ruby not found on PATH', 'ruby');
  return withTempFile('verify.rb', splicedText, async (file) => {
    const r = await runWithTimeout(ruby, ['-c', file]);
    if (r.timedOut) return inconclusive('ruby verifier timed out', 'ruby');
    if (r.code === 0) return ok('ruby');
    const diags = (r.stderr || r.stdout).split('\n').filter(l => /:\d+:/.test(l)).map(l => {
      const m = l.match(/:(\d+):\s*(.*)$/);
      return m ? { line: parseInt(m[1], 10), message: m[2].trim() } : null;
    }).filter(Boolean);
    return { status: 'syntax-error', diagnostics: diags, tool: 'ruby' };
  });
}

async function verifyPhp(splicedText) {
  const php = await whichOnce('php');
  if (!php) return inconclusive('php not found on PATH', 'php');
  return withTempFile('verify.php', splicedText, async (file) => {
    const r = await runWithTimeout(php, ['-l', file]);
    if (r.timedOut) return inconclusive('php verifier timed out', 'php');
    if (r.code === 0) return ok('php');
    const diags = (r.stderr || r.stdout).split('\n').filter(l => /on line \d+/.test(l)).map(l => {
      const m = l.match(/on line (\d+)/);
      return { line: m ? parseInt(m[1], 10) : null, message: l.trim() };
    });
    return { status: 'syntax-error', diagnostics: diags, tool: 'php' };
  });
}

// -- Bracket-balance fallback ------------------------------------------

function bracketBalanceVerify(text) {
  const openers = { '(': ')', '[': ']', '{': '}' };
  const closers = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let inString = null, escape = false, line = 1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') line++;
    if (escape) { escape = false; continue; }
    if (inString) {
      if (c === '\\') { escape = true; continue; }
      if (c === inString) inString = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { inString = c; continue; }
    if (c in openers) { stack.push({ char: c, line }); continue; }
    if (c in closers) {
      if (stack.length === 0 || stack[stack.length - 1].char !== closers[c]) {
        return { status: 'syntax-error', diagnostics: [{ line, message: `unmatched ${c}` }], tool: 'bracket-balance' };
      }
      stack.pop();
    }
  }
  if (stack.length > 0) {
    return { status: 'syntax-error', diagnostics: stack.map(s => ({ line: s.line, message: `unclosed ${s.char}` })), tool: 'bracket-balance' };
  }
  return { status: 'ok', diagnostics: [], tool: 'bracket-balance' };
}

// -- Helpers -----------------------------------------------------------

function ok(tool) { return { status: 'ok', diagnostics: [], tool }; }
function inconclusive(note, tool) { return { status: 'inconclusive', diagnostics: [], tool, note }; }

/**
 * Anti-cognitive-debt invariant: a refactoring of clones is supposed to
 * REDUCE total source size by consolidating duplicated code, not balloon
 * it. If the replacement is significantly larger than the original
 * (>1.5×), the model has likely "improved" the code rather than just
 * removed duplication — adding error handling, logging, type
 * annotations, etc. that weren't in the original. We surface this as a
 * separate diagnostic the UI can show as a soft warning without rejecting
 * the suggestion outright.
 *
 * Returns null when no concern; otherwise an array of one diagnostic.
 */
function checkConsolidationInvariant(originalText, replacementText) {
  if (typeof originalText !== 'string' || typeof replacementText !== 'string') return null;
  if (originalText.trim().length === 0) return null;
  const origLines = originalText.split('\n').filter(l => l.trim()).length;
  const replLines = replacementText.split('\n').filter(l => l.trim()).length;
  if (origLines === 0) return null;
  const ratio = replLines / origLines;
  if (ratio > 1.5 && replLines - origLines > 5) {
    return [{
      line: null,
      message: `replacement is ${replLines} non-blank lines vs original ${origLines} (${ratio.toFixed(1)}×). A clone-consolidation refactor should make code smaller or roughly equal, not larger. Verify the model is not adding new behavior.`
    }];
  }
  return null;
}

/**
 * Verify a single proposed refactoring.
 *
 * @param {object} params
 * @param {string} params.language       NiCad/extension language tag (java, py, c, cs, ...)
 * @param {string} params.filePath       absolute path to original file (read for splicing if originalContent omitted)
 * @param {number} params.startline      1-indexed
 * @param {number} params.endline        1-indexed inclusive
 * @param {string} params.replacement    LLM-proposed code
 * @param {string} [params.originalContent]  if already in memory, skip the disk read
 * @returns {Promise<{status:'ok'|'syntax-error'|'inconclusive', diagnostics:Array, tool:string, note?:string, splicedText?:string}>}
 */
async function verifyRefactoring(params) {
  const { language, filePath, startline, endline, replacement, originalContent, javacClasspath } = params || {};
  if (!replacement || typeof replacement !== 'string') {
    return { status: 'syntax-error', diagnostics: [{ line: null, message: 'replacement is empty' }], tool: 'precheck' };
  }

  let original = originalContent;
  if (typeof original !== 'string') {
    if (!filePath) return inconclusive('no file content available for splice verification', 'precheck');
    try { original = await fs.readFile(filePath, 'utf8'); }
    catch (err) { return inconclusive(`could not read ${filePath}: ${err.message}`, 'precheck'); }
  }

  const spliced = spliceReplacement(original, startline, endline, replacement);

  let result;
  switch ((language || '').toLowerCase()) {
    case 'py':
    case 'python':
      result = await verifyPython(spliced); break;
    case 'java':
      result = await verifyJava(spliced, filePath, { classpath: javacClasspath }); break;
    case 'c':
      result = await verifyC(spliced, /\.(?:cpp|cc|cxx|hpp|hxx)$/i.test(filePath || '')); break;
    case 'rb':
    case 'ruby':
      result = await verifyRuby(spliced); break;
    case 'php':
      result = await verifyPhp(spliced); break;
    default:
      // No native verifier for this language — fall back to a structural
      // bracket-balance check on the *replacement only* (not the spliced
      // file, since unrelated bracket structure shouldn't reflect on the
      // suggestion).
      result = bracketBalanceVerify(replacement);
      if (result.status === 'ok') result.note = `no native verifier for ${language}; bracket-balance only`;
      break;
  }
  result.splicedText = spliced;

  // Anti-cognitive-debt check: orthogonal to the parser verdict, so we
  // attach it as a separate field rather than mutating .status. The UI
  // shows it as a soft "expanded code" warning; it does NOT trigger the
  // repair loop (the suggestion still parses cleanly, it's just
  // suspicious).
  //
  // Splice gave us the exact original source; the replacement is the
  // proposed new content. Compare line counts.
  const originalSlice = (() => {
    if (typeof original !== 'string') return '';
    const lines = original.split('\n');
    const s = Math.max(0, (parseInt(startline, 10) || 1) - 1);
    const e = Math.min(lines.length, parseInt(endline, 10) || s + 1);
    return lines.slice(s, e).join('\n');
  })();
  const cognitiveDebt = checkConsolidationInvariant(originalSlice, replacement);
  if (cognitiveDebt) result.cognitiveDebtWarning = cognitiveDebt[0].message;

  return result;
}

/**
 * Format diagnostics into a compact human-readable string suitable for
 * stuffing into a repair prompt or surfacing in the UI tooltip.
 */
function formatDiagnostics(result) {
  if (!result || !Array.isArray(result.diagnostics) || result.diagnostics.length === 0) {
    return result && result.note ? result.note : '';
  }
  return result.diagnostics
    .slice(0, 5)
    .map(d => d.line ? `line ${d.line}: ${d.message}` : d.message)
    .join('\n');
}

// Expose internals for unit tests.
module.exports = {
  verifyRefactoring,
  formatDiagnostics,
  spliceReplacement,
  bracketBalanceVerify,
  _whichOnce: whichOnce,
  _resetCache: () => _compilerCache.clear()
};
