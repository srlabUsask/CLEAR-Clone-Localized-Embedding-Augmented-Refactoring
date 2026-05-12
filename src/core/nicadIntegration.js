const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');
const xml2js = require('xml2js');
const { generateCloneReport } = require('./htmlGenerator');
const { spawn } = require('child_process');

const execAsync = promisify(exec);
let nicadDirectory = '';

// Serialize NiCad runs across the whole extension. NiCad rewrites files in
// `examples/<workspace>_<granularity>-clones/` and locks them; running two
// NiCads concurrently on the same workspace can deadlock or produce corrupt
// XML. Both the manual Detect-Clones button and the save-triggered JIT
// detector go through `handleNiCadExecution`, so this single mutex covers
// both call sites.
let _inFlightDetection = null;

function isDetectionInFlight() {
  return _inFlightDetection !== null;
}

function setNiCadDirectory(dir) {
  nicadDirectory = dir;
}

/**
 * Resolve the directory NiCad should scan ("subject system") for the
 * current invocation. Resolution order:
 *
 *   1. Explicit override via the `nicad.subjectSystemPath` setting (if it
 *      exists on disk).
 *   2. The workspace folder containing the active editor's file (handles
 *      multi-root workspaces sensibly).
 *   3. The first workspace folder (single-root case).
 *
 * Returns null if no usable path can be found.
 */
async function resolveSubjectSystem() {
  const cfg = vscode.workspace.getConfiguration('nicad');
  const override = (cfg.get('subjectSystemPath') || '').trim();
  if (override) {
    try {
      const stat = await fs.stat(override);
      if (stat.isDirectory()) return override;
    } catch (_) { /* fall through */ }
  }

  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) return null;

  if (folders.length === 1) return folders[0].uri.fsPath;

  // Multi-root: prefer the workspace folder that contains the active editor.
  const active = vscode.window.activeTextEditor;
  if (active && active.document.uri.scheme === 'file') {
    const owning = vscode.workspace.getWorkspaceFolder(active.document.uri);
    if (owning) return owning.uri.fsPath;
  }
  // Otherwise default to the first.
  return folders[0].uri.fsPath;
}

/**
 * NiCad's `Extract` script uses `find <system> -type f` without `-L`, so it
 * does not follow symlinks — staging the subject via a symlink yields zero
 * source files. Instead we let NiCad write to its default location
 * (`<dirname(system)>/<basename(system)>_<gran>-<rename>-clones/`) and then
 * remove those artifacts after we've parsed the XML, unless the developer
 * has set `nicad.keepOutputArtifacts` to true.
 *
 * Returns the artifact directories and log file we may need to clean up.
 */
function nicadOutputArtifacts(realSubject) {
  const parent = path.dirname(realSubject);
  const base = path.basename(realSubject);
  // Standard NiCad output dir patterns. We don't know the rename type ahead
  // of time (depends on the chosen clone-type config), so we list all four.
  const candidateDirs = [
    'functions-clones', 'functions-blind-clones', 'functions-consistent-clones',
    'blocks-clones', 'blocks-blind-clones', 'blocks-consistent-clones',
    'classes-clones', 'classes-blind-clones', 'classes-consistent-clones'
  ].map(suffix => path.join(parent, `${base}_${suffix}`));
  return { parent, base, candidateDirs };
}

async function cleanupNicadArtifacts(realSubject) {
  const { parent, base, candidateDirs } = nicadOutputArtifacts(realSubject);
  // Remove output dirs.
  for (const d of candidateDirs) {
    try { await fs.rm(d, { recursive: true, force: true }); } catch (_) {}
  }
  // Remove timestamped log files (`<base>_<gran>-clones-YYYY-MM-DD-HH:MM:SS.log`).
  try {
    const entries = await fs.readdir(parent);
    for (const e of entries) {
      if (e.startsWith(`${base}_`) && e.endsWith('.log')) {
        try { await fs.rm(path.join(parent, e), { force: true }); } catch (_) {}
      }
    }
  } catch (_) { /* parent unreadable — give up silently */ }
}

async function validateNiCadBinary(directory, provider) {
  try {
    const stats = await fs.stat(path.join(directory, 'nicad6'));
    if (!(stats.mode & 0o111)) {
      const msg = 'nicad6 is not executable. Please run: chmod +x ' + path.join(directory, 'nicad6');
      provider.webviewView.webview.postMessage({ command: 'log', text: msg });
      throw new Error(msg);
    }
    return true;
  } catch (error) {
    throw new Error('Could not verify nicad6 executable: ' + error.message);
  }
}

// Validate NiCad installation and required files
async function validateNiCadInstallation(directory) {
  const requiredFiles = ['nicad6', 'config', 'systems', 'examples'];
  
  for (const file of requiredFiles) {
    try {
      await fs.access(path.join(directory, file));
    } catch (error) {
      throw new Error(`Invalid NiCad installation: Missing ${file} in ${directory}. Please verify your NiCad installation.`);
    }
  }
  
  // Verify nicad6 is executable
  try {
    const stats = await fs.stat(path.join(directory, 'nicad6'));
    if (!(stats.mode & 0o111)) { // Check if executable
      throw new Error(`nicad6 is not executable. Please run: chmod +x ${path.join(directory, 'nicad6')}`);
    }
  } catch (error) {
    throw new Error(`Could not verify nicad6 executable: ${error.message}`);
  }
  
  return true;
}

// Add this function to map clone types to thresholds
function getThresholdForCloneType(cloneType) {
  if (cloneType.includes('type1')) return '0.00';
  if (cloneType.includes('type2')) return '0.00';
  return '0.30'; // Default for type3 and others
}

async function handleNiCadExecution(provider) {
  // Refuse overlapping calls. NiCad rewrites files in its output directory
  // and locks them; running two NiCad processes concurrently on the same
  // workspace can deadlock or produce corrupt XML — that's the root cause
  // of "Detect Clones gets stuck after Apply" (the JIT detector and the
  // manual button were both spawning NiCad).
  //
  // Rather than queue, we tell the second caller "already in progress".
  // The first run finishes naturally and renders to its own webview; the
  // second caller's webview shows a friendly message and they can re-click.
  if (_inFlightDetection) {
    if (provider && provider.updateWebview) {
      provider.updateWebview(`<!DOCTYPE html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
        <style>body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:16px;} .hint{color:var(--vscode-descriptionForeground);font-size:12px;}</style>
      </head><body>
        <h2>Detection already in progress</h2>
        <p>NiCad is currently running on this workspace.</p>
        <p class="hint">When it finishes, click <b>Detect Clones</b> again to start a fresh run.</p>
      </body></html>`);
    }
    if (vscode.window && vscode.window.showInformationMessage) {
      vscode.window.showInformationMessage('A clone-detection run is already in progress. Try again when it finishes.');
    }
    return null;
  }

  _inFlightDetection = (async () => {
    try {
      return await _runNiCadOnce(provider);
    } finally {
      _inFlightDetection = null;
    }
  })();
  return _inFlightDetection;
}

async function _runNiCadOnce(provider) {
  let runningProcess = null;
  provider._currentDetection = {
    cancel: () => { if (runningProcess) try { runningProcess.kill('SIGTERM'); } catch (_) {} }
  };

  provider.updateWebview(`
    <!DOCTYPE html><html><head>
      <meta charset="UTF-8">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
      <style>
        body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 12px; }
        .progress-bar { width: 100%; height: 8px; background: var(--vscode-input-background); border-radius: 4px; margin: 16px 0; overflow: hidden; }
        .progress-bar > div { height: 100%; background: var(--vscode-progressBar-background); width: 10%; transition: width 0.3s; }
        pre { height: 220px; overflow: auto; background: var(--vscode-textBlockQuote-background); color: var(--vscode-foreground); padding: 8px; font-size: 12px; font-family: var(--vscode-editor-font-family); }
        button { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); border: none; padding: 6px 14px; cursor: pointer; border-radius: 2px; }
        button:hover { background: var(--vscode-button-secondaryHoverBackground); }
      </style>
    </head><body>
      <h2>Analyzing Code for Clones</h2>
      <p>NiCad is analyzing your code. This may take a few moments...</p>
      <div class="progress-bar"><div id="progress"></div></div>
      <button id="cancelBtn">Cancel</button>
      <pre id="log"></pre>
      <script>
        const vscode = acquireVsCodeApi();
        let progress = 10;
        const interval = setInterval(() => {
          if (progress < 90) {
            progress += 2;
            document.getElementById('progress').style.width = progress + '%';
          }
        }, 500);
        document.getElementById('cancelBtn').addEventListener('click', () => {
          vscode.postMessage({ command: 'cancelDetection' });
          document.getElementById('cancelBtn').textContent = 'Cancelling...';
          document.getElementById('cancelBtn').disabled = true;
        });
        window.addEventListener('message', event => {
          const m = event.data;
          if (m.command === 'log') {
            const el = document.getElementById('log');
            el.textContent += m.text + '\\n';
            el.scrollTop = el.scrollHeight;
          }
        });
      </script>
    </body></html>
  `);

  let realSubject = null;
  try {
    if (!nicadDirectory) {
      throw new Error('NiCad directory not configured. Run the setup wizard or set it in Settings.');
    }
    provider.webviewView.webview.postMessage({
      command: 'log',
      text: `Using NiCad installation at: ${nicadDirectory}`
    });

    try {
      await validateNiCadInstallation(nicadDirectory);
    } catch (error) {
      throw new Error(`NiCad validation failed at ${nicadDirectory}: ${error.message}`);
    }
    
    // Resolve the subject system (the directory NiCad scans). Handles
    // multi-root workspaces and the optional nicad.subjectSystemPath override.
    realSubject = await resolveSubjectSystem();
    if (!realSubject) {
      throw new Error("No workspace folder open. Either open a folder or set nicad.subjectSystemPath in Settings.");
    }
    // NiCad writes its artifacts as siblings of `realSubject` (its `find`
    // command doesn't follow symlinks, so we cannot stage cleanly). We let
    // it run there and tidy up after parsing — see cleanupNicadArtifacts.
    const workspaceDir = realSubject;

    const config = vscode.workspace.getConfiguration('nicad');
    const language = config.get('language', 'java');
    const granularity = config.get('granularity', 'functions');
    const cloneType = config.get('config', 'default-report');

    provider.webviewView.webview.postMessage({
      command: 'log',
      text: `Subject: ${realSubject}`
    });
    provider.webviewView.webview.postMessage({
      command: 'log',
      text: `Running NiCad: ${language}, ${granularity}, ${cloneType}`
    });

    const nicadCmd = path.join(nicadDirectory, 'nicad6');
    const commandString = `${nicadCmd} ${granularity} ${language} "${workspaceDir}" ${cloneType}`;
    provider.webviewView.webview.postMessage({
      command: 'log',
      text: `Command: ${commandString}`
    });

    const runPromise = new Promise((resolve, reject) => {
      const nicadProcess = spawn(nicadCmd, [granularity, language, workspaceDir, cloneType], {
        cwd: nicadDirectory
      });
      runningProcess = nicadProcess;
      
      let stdoutData = '';
      let stderrData = '';
      
      // Event handling for stdout, stderr, etc. (keep your existing code)
      nicadProcess.stdout.on('data', (data) => {
        stdoutData += data.toString();
        const lines = data.toString().split('\n');
        lines.forEach(line => {
          if (line.trim()) {
            provider.webviewView.webview.postMessage({
              command: 'log',
              text: `NiCad: ${line.trim()}`
            });
          }
        });
      });
      
      nicadProcess.stderr.on('data', (data) => {
        const text = data.toString();
        stderrData += text;
        text.split('\n').forEach(line => {
          if (line.trim()) {
            provider.webviewView.webview.postMessage({
              command: 'log',
              text: `NiCad[stderr]: ${line.trim()}`
            });
          }
        });
      });

      const timeout = setTimeout(() => {
        nicadProcess.kill();
        reject(new Error('NiCad execution timed out after 300 seconds'));
      }, 300000);

      let progressCounter = 0;
      const progressInterval = setInterval(() => {
        progressCounter++;
        provider.webviewView.webview.postMessage({
          command: 'log',
          text: `Still processing... (${progressCounter * 5}s elapsed)`
        });
      }, 5000);

      nicadProcess.on('error', (err) => {
        clearTimeout(timeout);
        clearInterval(progressInterval);
        provider.webviewView.webview.postMessage({
          command: 'log',
          text: `Spawn error: ${err.message}`
        });
        reject(new Error(`Failed to launch NiCad: ${err.message}`));
      });

      nicadProcess.on('close', async (code) => {
        clearTimeout(timeout);
        clearInterval(progressInterval);
        
        if (code !== 0) {
          reject(new Error(`NiCad process exited with code ${code}: ${stderrData}`));
          return;
        }
        
        try {
          // Resolve the output XML. Strategy:
          //   1. Parse "Results in <dir>" from NiCad's stdout — the canonical source.
          //   2. Inside that directory, prefer *-classes.xml (clone classes), then *-classes-withsource.xml,
          //      then any *.xml.
          //   3. Fall back to legacy hard-coded patterns for older NiCad layouts.
          const outputDir = path.basename(workspaceDir);
          const threshold = getThresholdForCloneType(cloneType);
          let xmlFilePath = null;

          // (1) Parse "Results in" line from NiCad stdout
          const resultsLine = stdoutData.split('\n').find(l => l.trim().startsWith('Results in'));
          if (resultsLine) {
            const reportedDir = resultsLine.replace(/^.*Results in\s+/, '').trim().replace(/\/$/, '');
            provider.webviewView.webview.postMessage({
              command: 'log',
              text: `NiCad reports results in: ${reportedDir}`
            });
            try {
              const entries = await fs.readdir(reportedDir);
              const xmls = entries.filter(f => f.endsWith('.xml'));
              const classesXml = xmls.find(f => f.includes('-classes.xml') && !f.includes('withsource'))
                || xmls.find(f => f.includes('-classes-withsource.xml'))
                || xmls[0];
              if (classesXml) xmlFilePath = path.join(reportedDir, classesXml);
            } catch (err) {
              provider.webviewView.webview.postMessage({
                command: 'log',
                text: `Could not read results dir ${reportedDir}: ${err.message}`
              });
            }
          }

          // (2) Legacy hard-coded patterns as fallback
          if (!xmlFilePath) {
            const legacyPaths = [
              path.join(nicadDirectory, 'examples', `${outputDir}_${granularity}-clones`, `${outputDir}_${granularity}-clones-${threshold}-classes.xml`),
              path.join(nicadDirectory, 'examples', `${outputDir}_${granularity}-clones`, `${outputDir}_${granularity}-clones-${threshold}.xml`),
              path.join(nicadDirectory, 'examples', `${outputDir}_${granularity}-clones`, `${outputDir}_${granularity}-clones-${threshold}-classes-withsource.xml`),
              path.join(nicadDirectory, `${outputDir}_${granularity}_${cloneType}.xml`),
              path.join(workspaceDir, `${outputDir}_${granularity}_${cloneType}.xml`),
              path.join(nicadDirectory, 'systems', `${outputDir}_${granularity}_${cloneType}.xml`)
            ];
            for (const p of legacyPaths) {
              try { await fs.access(p); xmlFilePath = p; break; } catch (_) {}
            }
          }

          if (!xmlFilePath) {
            reject(new Error(`NiCad output XML not found. NiCad stdout did not mention a "Results in" path, and no fallback pattern matched.`));
            return;
          }

          provider.webviewView.webview.postMessage({
            command: 'log',
            text: `Loading clones from: ${xmlFilePath}`
          });

          // Read and parse the XML file with improved handling
          let xmlContent = await fs.readFile(xmlFilePath, 'utf-8');
          
          // Fix XML if it contains withsource fragments 
          if (xmlFilePath.includes('withsource')) {
            // Check if it's a withsource file (which often has unescaped code)
            // Simple pre-processing to fix common XML issues
            xmlContent = xmlContent
              .replace(/<!\[CDATA\[/g, '') // Remove CDATA start 
              .replace(/\]\]>/g, '')       // Remove CDATA end
              .replace(/<(?!\/?(source|clone|class|clones|systeminfo|cloneinfo|runinfo)[\s>])/g, '&lt;') // Escape < in source code
              .replace(/(?<!\?)>/g, '&gt;'); // Escape > in source code
          }
          
          // Parse XML with a more lenient parser
          const parser = new xml2js.Parser({
            explicitArray: false,
            normalizeTags: false,
            explicitRoot: true
          });
          
          let result;
          try {
            result = await parser.parseStringPromise(xmlContent);
          } catch (parseError) {
            provider.webviewView.webview.postMessage({
              command: 'log',
              text: `Error parsing XML: ${parseError.message}. Trying simplified version...`
            });
            
            // Try again with an even more basic approach if it fails
            // Try to find a non-withsource version
            const simpleXmlPath = xmlFilePath.replace('-withsource', '');
            try {
              await fs.access(simpleXmlPath);
              xmlContent = await fs.readFile(simpleXmlPath, 'utf-8');
              result = await parser.parseStringPromise(xmlContent);
            } catch (err) {
              throw parseError; // If that fails, throw the original error
            }
          }
          
          if (!result.clones) {
            reject(new Error("Unexpected XML format: Missing clones element"));
            return;
          }
          
          // Check if we have classes or clone elements (different NiCad versions use different formats)
          const cloneElements = result.clones.class || result.clones.clone;
          
          if (!cloneElements) {
            reject(new Error("Unexpected XML format: No clone classes found"));
            return;
          }
          
          const classes = Array.isArray(cloneElements) ? cloneElements : [cloneElements];

          provider.webviewView.webview.postMessage({
            command: 'log',
            text: `Found ${classes.length} clone classes. Scoring and ranking...`
          });

          // Compute refactor priority score for each class. The provider
          // may expose getRagSignalsFor(cls) → { positive, negative } for
          // the bidirectional online-learning factor; if not available we
          // fall back to volume × dispersion × type with no learning term.
          // Weights come from VS Code settings under nicad.scoring.* so
          // the formula can be ablated for paper experiments without
          // touching code.
          const { scoreClass, DEFAULT_WEIGHTS } = require('./refactorScore');
          const cfg = vscode.workspace.getConfiguration('nicad.scoring');
          const num = (key, fallback) => {
            const v = cfg.get(key);
            return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
          };
          const weights = {
            dispersionWeight:     num('dispersionWeight',     DEFAULT_WEIGHTS.dispersionWeight),
            dispersionCap:        num('dispersionCap',        DEFAULT_WEIGHTS.dispersionCap),
            typePenaltyExp:       num('typePenaltyExp',       DEFAULT_WEIGHTS.typePenaltyExp),
            posLearningWeight:    num('posLearningWeight',    DEFAULT_WEIGHTS.posLearningWeight),
            posLearningThreshold: num('posLearningThreshold', DEFAULT_WEIGHTS.posLearningThreshold),
            negLearningWeight:    num('negLearningWeight',    DEFAULT_WEIGHTS.negLearningWeight),
            negLearningThreshold: num('negLearningThreshold', DEFAULT_WEIGHTS.negLearningThreshold)
          };

          let signalLookup = null;
          if (typeof provider.getRagSignalsFor === 'function') {
            signalLookup = provider.getRagSignalsFor.bind(provider);
          } else if (typeof provider.getRagSimilarityFor === 'function') {
            const legacy = provider.getRagSimilarityFor.bind(provider);
            signalLookup = async (c) => ({ positive: await legacy(c), negative: 0 });
          }

          // Run signal lookups (Ollama embedding + KB cosine) with bounded
          // concurrency so a 50-class report doesn't serialize 50 round
          // trips to localhost:11434, and apply a per-class timeout so a
          // stalled embedder can't pin the scoring step. On timeout the
          // class scores with neutral (0, 0) signals — same outcome as if
          // the user had no KB yet.
          const SIGNAL_CONCURRENCY = 4;
          const SIGNAL_TIMEOUT_MS = 4000;
          const lookupWithTimeout = async (cls) => {
            if (!signalLookup) return { positive: 0, negative: 0 };
            try {
              return await Promise.race([
                signalLookup(cls),
                new Promise((_, reject) => setTimeout(() => reject(new Error('signal timeout')), SIGNAL_TIMEOUT_MS))
              ]);
            } catch (err) {
              if (err && err.message === 'signal timeout') {
                console.warn(`[scoring] RAG signal timed out for class ${cls.$ && cls.$.classid}; falling back to neutral signals`);
              } else {
                console.warn(`[scoring] RAG signal failed for class ${cls.$ && cls.$.classid}: ${err.message}`);
              }
              return { positive: 0, negative: 0 };
            }
          };

          let cursor = 0;
          const t0 = Date.now();
          await Promise.all(Array.from({ length: SIGNAL_CONCURRENCY }, async () => {
            while (cursor < classes.length) {
              const i = cursor++;
              const cls = classes[i];
              const sig = await lookupWithTimeout(cls);
              const { score, breakdown } = scoreClass(cls, {
                positiveSimilarity: sig.positive,
                negativeSimilarity: sig.negative,
                weights
              });
              cls._score = score;
              cls._scoreBreakdown = breakdown;
            }
          }));
          console.log(`[scoring] scored ${classes.length} classes in ${Date.now() - t0}ms (concurrency=${SIGNAL_CONCURRENCY})`);
          classes.sort((a, b) => (b._score || 0) - (a._score || 0));

          provider.webviewView.webview.postMessage({
            command: 'log',
            text: `Top class score: ${(classes[0] && classes[0]._score) || 0}. Generating report...`
          });

          const reportHtml = generateCloneReport(classes);
          provider.updateWebview(reportHtml);
          // Return both the raw xml2js tree and the scored class list. The
          // JIT detector consumes `classes` directly because its run is
          // followed by cleanupNicadArtifacts() which deletes the XML on
          // disk; re-reading from disk would race the cleanup and produce
          // a silent no-op (no diagnostics, status-bar stuck on "scanning").
          resolve({ raw: result, classes });
        } catch (error) {
          reject(error);
        }
      });
    });

    // After the run completes (success OR failure), remove NiCad's sibling
    // output dirs and timestamped logs so they don't pollute the developer's
    // workspace parent directory, unless the user has opted in to keeping
    // them via `nicad.keepOutputArtifacts`.
    return await runPromise.finally(async () => {
      const keep = vscode.workspace.getConfiguration('nicad').get('keepOutputArtifacts', false);
      if (!keep) {
        try { await cleanupNicadArtifacts(realSubject); } catch (_) {}
      }
    });
  } catch (error) {
    console.error("NiCad execution error:", error);
    const msg = (error && error.message) || String(error);
    // Map common low-level errors to actionable guidance.
    let suggestion = 'Open Settings → search "nicad" to verify configuration, or run "NiCad: Reset Setup Wizard" from the Command Palette.';
    if (/ENOENT/i.test(msg) || /not configured/i.test(msg)) {
      suggestion = 'NiCad does not appear to be installed at the configured path. Run "NiCad: Reset Setup Wizard" and pick a valid install.';
    } else if (/timed out/i.test(msg)) {
      suggestion = 'The detector ran past the configured timeout. Try a smaller workspace, or increase nicad.timeout in Settings.';
    } else if (/output XML not found/i.test(msg)) {
      suggestion = 'NiCad finished but produced no XML in its expected output directory. Check that the language and granularity in Settings match your code.';
    } else if (/exited with code/i.test(msg)) {
      suggestion = 'NiCad exited with a non-zero status. Check the log panel above for stderr output, and confirm TXL is on your PATH.';
    }
    provider.updateWebview(`
      <!DOCTYPE html><html><head>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
        <style>
          body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 16px; }
          h2 { margin-top: 0; }
          .error-box { background: var(--vscode-textBlockQuote-background); border-left: 3px solid var(--vscode-errorForeground); padding: 10px 12px; margin: 10px 0; }
          details { margin-top: 12px; }
          summary { cursor: pointer; color: var(--vscode-descriptionForeground); }
          pre { background: var(--vscode-textBlockQuote-background); padding: 8px; overflow: auto; max-height: 160px; font-size: 11px; font-family: var(--vscode-editor-font-family); }
        </style>
      </head><body>
        <h2>Could not detect clones</h2>
        <div class="error-box"><b>${escapeForHtml(msg)}</b></div>
        <p>${escapeForHtml(suggestion)}</p>
        <details><summary>Technical details</summary><pre>${escapeForHtml(error.stack || msg)}</pre></details>
      </body></html>
    `);
    throw error;
  } finally {
    // Belt-and-braces cleanup. If we threw before runPromise was constructed
    // (and its .finally never ran), clean up here. Idempotent — fs.rm with
    // force:true doesn't error on missing files.
    const keep = vscode.workspace.getConfiguration('nicad').get('keepOutputArtifacts', false);
    if (!keep && realSubject) {
      try { await cleanupNicadArtifacts(realSubject); } catch (_) {}
    }
  }
}

function escapeForHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

module.exports = {
  handleNiCadExecution,
  setNiCadDirectory,
  validateNiCadInstallation,
  isDetectionInFlight,
  resolveSubjectSystem
};