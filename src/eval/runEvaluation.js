#!/usr/bin/env node
// NiCad RAG Evaluation Harness
//
// Runs the agent's refactoring pipeline over a directory of clone fixtures
// and emits a JSON report suitable for paper figures. Exercises the same
// code paths VS Code does, but headless — no UI involved.
//
// Each fixture is a JSON file shaped like:
//   {
//     "name": "extract-loop-body",
//     "language": "java",
//     "clones": [
//       { "$": {"file":"a.java","startline":1,"endline":12}, "content": "..." },
//       { "$": {"file":"b.java","startline":1,"endline":12}, "content": "..." }
//     ]
//   }
//
// Usage:
//   node src/eval/runEvaluation.js --fixtures ./tests/eval-fixtures \
//        --out ./eval-results.json [--mode rag|baseline|both]
//
// In `baseline` mode, the knowledge base is bypassed (no retrieval) so the
// LLM gets the same prompt without similarity-retrieved examples. This
// gives the head-to-head numbers a paper needs.

const Module = require('module');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const os = require('os');

// Stub the vscode module so the agent's modules load outside the host.
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (request === 'vscode') return require.resolve(path.join(__dirname, 'fakeVscode.js'));
  return origResolve.call(this, request, parent, ...rest);
};

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : def;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}

async function main() {
  const fixturesDir = arg('fixtures', path.join(__dirname, '..', '..', 'tests', 'eval-fixtures'));
  const outFile = arg('out', path.join(process.cwd(), 'eval-results.json'));
  const mode = arg('mode', 'both'); // rag | baseline | both
  const tmpDir = arg('storage', path.join(os.tmpdir(), `nicad-eval-${Date.now()}`));
  fsSync.mkdirSync(tmpDir, { recursive: true });
  fsSync.mkdirSync(path.join(tmpDir, 'work'), { recursive: true });
  fsSync.mkdirSync(path.join(tmpDir, 'global'), { recursive: true });

  console.log(`Eval mode: ${mode}`);
  console.log(`Fixtures:  ${fixturesDir}`);
  console.log(`Storage:   ${tmpDir}`);
  console.log(`Output:    ${outFile}`);

  const { RefactoringAgent } = require(path.join(__dirname, '..', 'rag', 'refactoringAgent.js'));

  let fixtureFiles = [];
  try {
    fixtureFiles = (await fs.readdir(fixturesDir))
      .filter(f => f.endsWith('.json'))
      .map(f => path.join(fixturesDir, f));
  } catch (err) {
    console.error(`Could not read fixtures dir ${fixturesDir}: ${err.message}`);
    process.exit(1);
  }

  if (fixtureFiles.length === 0) {
    console.error(`No fixtures found in ${fixturesDir}`);
    process.exit(1);
  }

  const results = [];

  for (const file of fixtureFiles) {
    const fixture = JSON.parse(await fs.readFile(file, 'utf8'));
    console.log(`\n[fixture] ${fixture.name || path.basename(file)}`);

    const runOne = async (label, baseline) => {
      const agent = new RefactoringAgent({
        workspaceStorageDir: path.join(tmpDir, 'work', label),
        globalStorageDir: baseline ? path.join(tmpDir, `empty-${Date.now()}`) : path.join(tmpDir, 'global')
      });
      await agent.initialize();
      const t0 = Date.now();
      let outcome;
      try {
        const out = await agent.analyzeClones(fixture.clones);
        outcome = {
          label,
          ok: true,
          ms: Date.now() - t0,
          suggestions: Array.isArray(out) ? out : (out && out.suggestions) || [],
          retrieved: (out && out.retrieved) || { accepted: [], rejected: [] }
        };
      } catch (err) {
        outcome = { label, ok: false, ms: Date.now() - t0, error: err.message };
      }
      return outcome;
    };

    const fixtureResult = { fixture: fixture.name || path.basename(file), runs: {} };

    if (mode === 'rag' || mode === 'both') {
      fixtureResult.runs.rag = await runOne('rag', false);
    }
    if (mode === 'baseline' || mode === 'both') {
      fixtureResult.runs.baseline = await runOne('baseline', true);
    }
    results.push(fixtureResult);
  }

  // Aggregate parse-rate across runs. The agent already attaches
  // verifier metadata to each suggestion before returning, so we just
  // tally `verifier.status` per run.
  const parseRate = (run) => {
    if (!run || !run.ok || !Array.isArray(run.suggestions)) return null;
    const total = run.suggestions.length;
    if (total === 0) return null;
    let ok = 0, syntaxErr = 0, inconclusive = 0, repaired = 0;
    for (const s of run.suggestions) {
      const v = (s && s.verifier) || {};
      if (v.status === 'ok') ok++;
      else if (v.status === 'syntax-error') syntaxErr++;
      else inconclusive++;
      if (v.repairAttempts && v.repairAttempts > 0) repaired++;
    }
    return { total, ok, syntaxErr, inconclusive, repaired, parseRate: ok / total };
  };

  for (const r of results) {
    if (r.runs.rag) r.runs.rag.verifier = parseRate(r.runs.rag);
    if (r.runs.baseline) r.runs.baseline.verifier = parseRate(r.runs.baseline);
  }

  const aggregate = (label) => {
    let totalSugg = 0, totalOk = 0, totalRepaired = 0;
    for (const r of results) {
      const v = r.runs[label] && r.runs[label].verifier;
      if (!v) continue;
      totalSugg += v.total; totalOk += v.ok; totalRepaired += v.repaired;
    }
    return totalSugg > 0 ? { totalSuggestions: totalSugg, parsedOk: totalOk, repaired: totalRepaired, parseRate: totalOk / totalSugg } : null;
  };

  const summary = {
    timestamp: new Date().toISOString(),
    mode,
    fixtureCount: results.length,
    aggregate: {
      rag: aggregate('rag'),
      baseline: aggregate('baseline')
    },
    results
  };
  await fs.writeFile(outFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`\nWrote ${outFile}`);
  console.log(`\nSummary:`);
  for (const r of results) {
    const lines = [];
    if (r.runs.rag) {
      const v = r.runs.rag.verifier;
      const pr = v ? ` parse=${v.ok}/${v.total} (repaired=${v.repaired})` : '';
      lines.push(`rag ok=${r.runs.rag.ok} ms=${r.runs.rag.ms} retrieved=${r.runs.rag.retrieved.accepted.length}+${r.runs.rag.retrieved.rejected.length}${pr}`);
    }
    if (r.runs.baseline) {
      const v = r.runs.baseline.verifier;
      const pr = v ? ` parse=${v.ok}/${v.total} (repaired=${v.repaired})` : '';
      lines.push(`baseline ok=${r.runs.baseline.ok} ms=${r.runs.baseline.ms}${pr}`);
    }
    console.log(`  ${r.fixture}: ${lines.join('  |  ')}`);
  }
  if (summary.aggregate.rag) {
    const a = summary.aggregate.rag;
    console.log(`\nAggregate (rag):      parse-rate ${(a.parseRate*100).toFixed(1)}% (${a.parsedOk}/${a.totalSuggestions}, ${a.repaired} repaired)`);
  }
  if (summary.aggregate.baseline) {
    const a = summary.aggregate.baseline;
    console.log(`Aggregate (baseline): parse-rate ${(a.parseRate*100).toFixed(1)}% (${a.parsedOk}/${a.totalSuggestions}, ${a.repaired} repaired)`);
  }
}

main().catch(err => { console.error('Eval failed:', err); process.exit(1); });
