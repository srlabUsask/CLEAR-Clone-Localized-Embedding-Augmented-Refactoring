// Just-in-Time Clone Detection.
//
// On save, run NiCad against the workspace (cached re-runs are ~1s on
// medium repos), filter the result to clone classes that contain the saved
// file, and surface them as VS Code diagnostics — the developer gets
// squigglies in the editor and a Refactor-with-AI quick fix without ever
// leaving the file they're working in.
//
// Flow:
//   onDidSaveTextDocument
//      → debounce
//      → handleNiCadExecution (silent — no webview re-render)
//      → for each clone class containing the saved file:
//          create a Diagnostic at the (startline, endline) range
//          attach the source clone array as Diagnostic.code so the
//          CodeActionProvider can route Apply directly to the agent.
//      → status bar update

const vscode = require('vscode');

class JitDetector {
  /**
   * @param {object} ctx
   * @param {object} ctx.context              VS Code ExtensionContext
   * @param {object} ctx.cloneProvider        provider with handleDetection
   * @param {string} [ctx.commandId]          command id to invoke on quick-fix; defaults to 'extension.sendToRefactoringAssistant'
   */
  constructor({ context, cloneProvider, commandId = 'extension.sendToRefactoringAssistant' }) {
    this.context = context;
    this.cloneProvider = cloneProvider;
    this.commandId = commandId;
    this.diagnostics = vscode.languages.createDiagnosticCollection('nicad-clones');
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    this.statusBar.tooltip = 'CLEAR — just-in-time clone count for the active file';
    this.cloneIndex = new Map(); // filePath → array of {range, sources, classid, score}
    this._debounceTimer = null;
    this._inFlight = false;

    context.subscriptions.push(this.diagnostics, this.statusBar);
  }

  start() {
    this.context.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument((doc) => this.onSave(doc)),
      vscode.window.onDidChangeActiveTextEditor((ed) => this.refreshStatusBar(ed && ed.document)),
      vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, this._codeActionProvider(), {
        providedCodeActionKinds: [vscode.CodeActionKind.QuickFix, vscode.CodeActionKind.Refactor]
      })
    );
    this.refreshStatusBar(vscode.window.activeTextEditor && vscode.window.activeTextEditor.document);
  }

  onSave(doc) {
    if (!doc) return;
    const cfg = vscode.workspace.getConfiguration('nicad');
    if (!cfg.get('detectOnSave', true)) return;
    if (!cfg.get('jitMode', true)) return;

    const wait = Math.max(200, cfg.get('jitDebounceMs', 1500));
    if (this._debounceTimer) clearTimeout(this._debounceTimer);
    this._debounceTimer = setTimeout(() => {
      // Skip if a manual detection is in flight — they share the same
      // NiCad output dir and racing on it deadlocks the run.
      const { isDetectionInFlight } = require('./nicadIntegration');
      if (isDetectionInFlight()) {
        console.log('[JIT] Skipping save-triggered detection: manual run in flight.');
        return;
      }
      this._runDetection(doc);
    }, wait);
  }

  async _runDetection(savedDoc) {
    if (this._inFlight) return;
    this._inFlight = true;
    this.statusBar.text = '$(sync~spin) CLEAR: scanning…';
    this.statusBar.show();
    try {
      // Reuse the provider's handleDetection. It silently no-ops if NiCad
      // is not configured. We hijack it by passing a phantom provider that
      // captures the parsed XML rather than rendering the report HTML.
      const captured = await this._runHeadless();
      if (captured) {
        this._index(captured);
        this._publishDiagnostics();
      }
    } catch (err) {
      console.warn('JIT detection failed:', err.message);
    } finally {
      this._inFlight = false;
      this.refreshStatusBar(savedDoc);
    }
  }

  /**
   * Run NiCad once and return parsed clone classes, without writing to any
   * webview. Reuses handleNiCadExecution by passing a silent provider stub
   * whose only job is to capture the parsed result via updateWebview.
   */
  async _runHeadless() {
    const { handleNiCadExecution, isDetectionInFlight } = require('./nicadIntegration');

    // Don't try to run if a manual detection is already underway —
    // handleNiCadExecution will refuse it anyway, but bailing here saves
    // the round trip and avoids confusing log noise.
    if (isDetectionInFlight()) return null;

    const silentProvider = {
      webviewView: { webview: { postMessage: () => {} } },
      updateWebview: () => {},
      getRagSimilarityFor: this.cloneProvider && this.cloneProvider.getRagSimilarityFor
        ? this.cloneProvider.getRagSimilarityFor.bind(this.cloneProvider)
        : null
    };

    // Run NiCad and grab the parsed clone classes from the return value
    // directly. We MUST NOT re-read XML from disk afterwards — the integration's
    // `cleanupNicadArtifacts()` step deletes those output dirs (so they don't
    // pollute the developer's project). That cleanup races with disk re-reads
    // and used to produce a silent JIT no-op (status bar stuck on "scanning",
    // diagnostics never refreshed).
    let runResult = null;
    try {
      runResult = await handleNiCadExecution(silentProvider);
    } catch (err) {
      console.warn('JIT NiCad run failed:', err.message);
      return null;
    }
    if (!runResult || !Array.isArray(runResult.classes)) return null;
    return runResult.classes;
  }

  /**
   * Build the per-file index of clone occurrences from parsed clone classes.
   */
  _index(classes) {
    this.cloneIndex.clear();
    for (const cls of classes) {
      const sources = !cls.source ? [] : (Array.isArray(cls.source) ? cls.source : [cls.source]);
      for (const src of sources) {
        if (!src || !src.$ || !src.$.file) continue;
        const file = src.$.file;
        const startLine = parseInt(src.$.startline, 10);
        const endLine = parseInt(src.$.endline, 10);
        if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) continue;

        const entry = {
          range: new vscode.Range(
            new vscode.Position(Math.max(startLine - 1, 0), 0),
            new vscode.Position(Math.max(endLine - 1, 0), 0)
          ),
          startLine, endLine,
          classid: cls.$ && cls.$.classid,
          nclones: parseInt(cls.$ && cls.$.nclones, 10) || sources.length,
          nlines: parseInt(cls.$ && cls.$.nlines, 10) || (endLine - startLine + 1),
          sources, // entire array — needed for the Refactor-with-AI quick fix
          score: cls._score
        };
        if (!this.cloneIndex.has(file)) this.cloneIndex.set(file, []);
        this.cloneIndex.get(file).push(entry);
      }
    }
  }

  _publishDiagnostics() {
    this.diagnostics.clear();
    for (const [file, entries] of this.cloneIndex.entries()) {
      const uri = vscode.Uri.file(file);
      const diags = entries.map(e => {
        const msg = `Clone class ${e.classid}: this code is duplicated in ${e.nclones - 1} other location(s) (${e.nlines} lines)`;
        const d = new vscode.Diagnostic(e.range, msg, vscode.DiagnosticSeverity.Information);
        d.source = 'CLEAR';
        // Stash the source array on the diagnostic so the CodeActionProvider
        // can route the quick-fix straight to the refactoring agent without
        // re-querying NiCad.
        d.code = { value: `clone-class-${e.classid}`, target: vscode.Uri.parse('https://www.cs.queensu.ca/home/cordy/pub/downloads/nicad/') };
        d._cloneSources = e.sources;
        return d;
      });
      this.diagnostics.set(uri, diags);
    }
  }

  refreshStatusBar(doc) {
    if (!doc || !doc.uri || doc.uri.scheme !== 'file') {
      this.statusBar.hide();
      return;
    }
    const entries = this.cloneIndex.get(doc.uri.fsPath) || [];
    if (entries.length === 0) {
      this.statusBar.text = '$(check) CLEAR: no clones';
    } else {
      this.statusBar.text = `$(warning) CLEAR: ${entries.length} clone${entries.length > 1 ? 's' : ''} in this file`;
    }
    this.statusBar.show();
  }

  /**
   * CodeActionProvider that, for each NiCad-sourced diagnostic in the
   * requested range, exposes a "Refactor this clone with AI" quick fix.
   * Clicking it runs the existing extension.sendToRefactoringAssistant
   * command, which opens the diff preview with retrieved RAG context.
   */
  _codeActionProvider() {
    const self = this;
    return {
      provideCodeActions(document, range, context) {
        const actions = [];
        for (const diag of context.diagnostics) {
          if (diag.source !== 'CLEAR' || !diag._cloneSources) continue;
          const action = new vscode.CodeAction(
            'Refactor this clone with AI',
            vscode.CodeActionKind.QuickFix
          );
          action.command = {
            title: 'Refactor this clone with AI',
            command: self.commandId,
            arguments: [diag._cloneSources]
          };
          action.diagnostics = [diag];
          action.isPreferred = true;
          actions.push(action);
        }
        return actions;
      }
    };
  }
}

module.exports = { JitDetector };
