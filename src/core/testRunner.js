// Post-Apply test execution.
//
// Refactoring's load-bearing claim is *behaviour preservation*: the
// refactored code must do exactly what the original did. Compile
// verification gives partial confidence (the code parses); running the
// project's existing tests gives the strongest practical signal we can
// produce — if the tests passed before and pass after, the refactoring
// preserved behaviour at least to the test suite's resolution.
//
// This module:
//   1. Auto-detects the test framework from workspace markers
//      (pom.xml/build.gradle for JUnit; pytest.ini/conftest.py/pyproject
//      for pytest; CMakeLists for ctest; Cargo.toml for cargo test;
//      package.json with a "test" script for whatever node test runner)
//   2. Runs the test command in a child process with a configurable
//      timeout (default 120 s — short enough not to wedge the demo,
//      long enough for typical impacted-test runs)
//   3. Parses the result into a normalised verdict {ok, passed, failed,
//      skipped, durationMs, output}
//   4. Returns the verdict so the UI can show a banner and offer to
//      undo the WorkspaceEdit on failure
//
// Important: we do NOT try to be clever about "impacted tests" via
// dependency analysis. That requires a build-system-aware impact engine
// that doesn't exist for most setups. We just run the full test suite
// (capped by timeout). Users who want finer-grain control can configure
// a custom command via `nicad.testExecution.command`.

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Detect the test framework + default test command for a workspace.
 * Inspects standard project markers; returns the first match. Returns
 * null when nothing is detected — caller should treat that as "no test
 * gate available".
 *
 * @param {string} workspaceDir
 * @returns {{ framework: string, command: string, args: string[], cwd: string } | null}
 */
function detectFramework(workspaceDir) {
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return null;
  const exists = (p) => { try { return fs.existsSync(path.join(workspaceDir, p)); } catch { return false; } };

  // Maven / Java
  if (exists('pom.xml')) {
    return { framework: 'maven', command: 'mvn', args: ['-q', '-Dtest', 'test', '-DfailIfNoTests=false'], cwd: workspaceDir };
  }
  // Gradle / Java/Kotlin
  if (exists('build.gradle') || exists('build.gradle.kts')) {
    const gradlew = path.join(workspaceDir, exists('gradlew') ? 'gradlew' : '');
    return { framework: 'gradle', command: exists('gradlew') ? gradlew : 'gradle', args: ['test', '--quiet'], cwd: workspaceDir };
  }
  // pytest / Python
  if (exists('pytest.ini') || exists('pyproject.toml') || exists('setup.cfg') || exists('conftest.py')) {
    return { framework: 'pytest', command: 'pytest', args: ['-q', '--tb=short'], cwd: workspaceDir };
  }
  // Bare Python tests dir
  if (exists('tests') && (exists('tests/__init__.py') || exists('test_'))) {
    return { framework: 'pytest', command: 'pytest', args: ['-q', '--tb=short', 'tests'], cwd: workspaceDir };
  }
  // Cargo / Rust
  if (exists('Cargo.toml')) {
    return { framework: 'cargo', command: 'cargo', args: ['test', '--quiet'], cwd: workspaceDir };
  }
  // Node / npm test
  if (exists('package.json')) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(workspaceDir, 'package.json'), 'utf8'));
      if (pkg.scripts && typeof pkg.scripts.test === 'string' && !/^echo /.test(pkg.scripts.test)) {
        return { framework: 'npm', command: 'npm', args: ['test', '--silent'], cwd: workspaceDir };
      }
    } catch (_) {}
  }
  // CMake / ctest
  if (exists('CMakeLists.txt') && exists('build')) {
    return { framework: 'ctest', command: 'ctest', args: ['--output-on-failure'], cwd: path.join(workspaceDir, 'build') };
  }
  return null;
}

/**
 * Spawn the test runner with a hard timeout. Returns a normalised
 * verdict. Never throws — wraps spawn errors into the verdict.
 */
function runTests({ command, args, cwd, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = '', stderr = '';
    let proc;
    try {
      proc = spawn(command, args, { cwd, env });
    } catch (err) {
      resolve({
        ok: false, framework: null, exitCode: -1, timedOut: false,
        durationMs: Date.now() - startedAt,
        output: `Failed to spawn ${command}: ${err.message}`,
        passed: 0, failed: 0, skipped: 0
      });
      return;
    }
    proc.stdout && proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.stderr && proc.stderr.on('data', (d) => { stderr += d.toString(); });
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
    }, timeoutMs);
    let timedOut = false;
    proc.on('error', (err) => {
      clearTimeout(killTimer);
      resolve({
        ok: false, framework: null, exitCode: -1, timedOut: false,
        durationMs: Date.now() - startedAt,
        output: `${err.message}\n${stderr || stdout}`.slice(0, 4000),
        passed: 0, failed: 0, skipped: 0
      });
    });
    proc.on('close', (code, signal) => {
      clearTimeout(killTimer);
      timedOut = signal === 'SIGKILL';
      const fullOutput = (stdout + '\n' + stderr).trim();
      const counts = parseTestCounts(fullOutput);
      resolve({
        ok: code === 0 && !timedOut,
        exitCode: typeof code === 'number' ? code : -1,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: fullOutput.slice(-4000), // keep tail of output (where the failures usually are)
        passed: counts.passed,
        failed: counts.failed,
        skipped: counts.skipped
      });
    });
  });
}

/**
 * Best-effort parser for "N passed, M failed" style summary lines.
 * Recognises pytest, cargo, mvn, gradle, npm, ctest patterns.
 */
function parseTestCounts(output) {
  const out = { passed: 0, failed: 0, skipped: 0 };
  if (!output) return out;
  // pytest:  "============= 5 passed, 2 failed, 1 skipped in 1.23s ============="
  let m = output.match(/(\d+)\s+passed/i);   if (m) out.passed = parseInt(m[1], 10);
  m = output.match(/(\d+)\s+failed/i);       if (m) out.failed = parseInt(m[1], 10);
  m = output.match(/(\d+)\s+skipped/i);      if (m) out.skipped = parseInt(m[1], 10);
  // mvn / gradle JUnit: "Tests run: 12, Failures: 1, Errors: 0, Skipped: 2"
  m = output.match(/Tests\s+run:\s*(\d+).*?Failures:\s*(\d+).*?Errors:\s*(\d+).*?Skipped:\s*(\d+)/is);
  if (m) {
    const tot = parseInt(m[1], 10), fail = parseInt(m[2], 10), err = parseInt(m[3], 10), skip = parseInt(m[4], 10);
    out.failed = fail + err;
    out.skipped = skip;
    out.passed = Math.max(0, tot - fail - err - skip);
  }
  // cargo: "test result: ok. 12 passed; 0 failed; 0 ignored;"
  m = output.match(/test result:.*?(\d+)\s+passed.*?(\d+)\s+failed.*?(\d+)\s+ignored/i);
  if (m) {
    out.passed = parseInt(m[1], 10);
    out.failed = parseInt(m[2], 10);
    out.skipped = parseInt(m[3], 10);
  }
  return out;
}

/**
 * Top-level entry. Detect framework, run, return verdict.
 *
 * @param {object} opts
 * @param {string} opts.workspaceDir
 * @param {string} [opts.command]      override command (e.g. from nicad.testExecution.command)
 * @param {string[]} [opts.args]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{
 *   ok: boolean, framework: string|null, exitCode: number, timedOut: boolean,
 *   durationMs: number, output: string,
 *   passed: number, failed: number, skipped: number,
 *   reason?: string
 * }>}
 */
async function runWorkspaceTests(opts = {}) {
  const { workspaceDir, command, args, timeoutMs = DEFAULT_TIMEOUT_MS } = opts;
  let framework = null;
  let runCommand, runArgs, cwd;

  if (command) {
    // User-supplied override. Split on whitespace for simple cases.
    runCommand = command;
    runArgs = args || [];
    cwd = workspaceDir;
    framework = 'custom';
  } else {
    const detected = detectFramework(workspaceDir);
    if (!detected) {
      return {
        ok: false, framework: null, exitCode: -1, timedOut: false,
        durationMs: 0, output: '',
        passed: 0, failed: 0, skipped: 0,
        reason: 'No supported test framework detected in workspace (pom.xml, build.gradle, pytest config, Cargo.toml, package.json, CMakeLists.txt)'
      };
    }
    framework = detected.framework;
    runCommand = detected.command;
    runArgs = detected.args;
    cwd = detected.cwd;
  }

  const verdict = await runTests({ command: runCommand, args: runArgs, cwd, timeoutMs });
  return { ...verdict, framework, reason: verdict.timedOut ? `timed out after ${timeoutMs / 1000}s` : (verdict.ok ? null : `exit ${verdict.exitCode}`) };
}

module.exports = {
  runWorkspaceTests,
  detectFramework,
  parseTestCounts,
  // Exposed for tests:
  _runTests: runTests
};
