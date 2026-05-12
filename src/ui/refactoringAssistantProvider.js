// Refactoring Assistant UI Provider
const vscode = require('vscode');
const path = require('path');
const fs = require('fs').promises;
const { getCurrentFolder, COMMANDS, ProgressTracker, ERROR_MESSAGES } = require('../utils/utils');
const { RefactoringAgent } = require('../rag/refactoringAgent');

class RefactoringAssistantProvider {
  constructor(context, { workspaceStorageDir = null, globalStorageDir = null, refactoringAgent = null } = {}) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    this.webviewView = undefined;
    this.loadingTimeout = null;
    this._isLoading = false;
    this._operationStartTime = 0;
    this.MAX_LOADING_TIME = 120000;
    this.LOADING_CHECK_INTERVAL = 5000;
    // Reuse the shared agent so cloneProvider's scoring and our suggestions
    // hit the same knowledge base (and the same per-repo embedding cache).
    this.refactoringAgent = refactoringAgent || new RefactoringAgent({ workspaceStorageDir, globalStorageDir });
    this.lastSuggestions = null;
  }

  /**
   * Called when the webview is first initialized
   */
  async resolveWebviewView(webviewView) {
    this.webviewView = webviewView;
    webviewView.webview.options = { enableScripts: true };

    // Set initial content
    await this.setInitialContent();

    // Handle messages from webview
    webviewView.webview.onDidReceiveMessage(async (message) => {
      try {
        switch (message.command) {
          case COMMANDS.ANALYZE_CLONES:
            await this.startLoading('Analyzing clones...');
            await this.analyzeClones(message.clones);
            await this.stopLoading();
            break;

          case 'applyRefactor':
            await this.applyByIndex(message.index);
            break;

          case 'rejectRefactor':
            await this.rejectByIndex(message.index, message.reason || '');
            break;

          case 'cancelAnalysis':
            this.cancelAnalysis();
            break;

          case COMMANDS.APPLY_REFACTOR:
            await this.startLoading('Applying refactoring...');
            await this.applyRefactoring(message.suggestion);
            await this.stopLoading();
            break;
          
          case COMMANDS.PROVIDE_FEEDBACK:
            await this.saveFeedback(message.suggestionId, message.rating, message.comments);
            break;
            
          case COMMANDS.EXPLAIN_REFACTORING:
            await this.explainRefactoring(message.suggestion);
            break;
            
          case COMMANDS.UPDATE_SETTINGS:
            await this.updateSettings(message.settings);
            break;
            
          case COMMANDS.SHOW_LOADING:
            await this.startLoading(message.message || 'Processing...');
            break;
            
          case 'testOllamaConnection':
            // Run the test Ollama connection command
            await vscode.commands.executeCommand('extension.testOllamaConnection');
            break;
        }
      } catch (error) {
        console.error('Error handling message:', error);
        await this.handleError(error);
      }
    });

    // Initialize RAG components with safer method
    await this.initializeRAG();
  }

  /**
   * Start loading state with watchdog
   */
  async startLoading(message = 'Processing...') {
    if (this._isLoading) {
      // Already loading, reset the timer
      this.resetLoadingTimer();
      return;
    }

    this._isLoading = true;
    this._operationStartTime = Date.now();
    
    if (this.webviewView) {
      this.webviewView.webview.postMessage({
        command: 'showLoading',
        message
      });
    }

    // Start the watchdog timer
    this.startLoadingWatchdog();
  }

  /**
   * Stop loading state and cleanup
   */
  async stopLoading() {
    this._isLoading = false;
    this.clearLoadingWatchdog();
    
    if (this.webviewView) {
      this.webviewView.webview.postMessage({
        command: 'hideLoading'
      });
    }
  }

  /**
   * Start the loading watchdog timer
   */
  startLoadingWatchdog() {
    this.clearLoadingWatchdog(); // Clear any existing timer
    
    this.loadingTimeout = setInterval(() => {
      if (this._isLoading) {
        const elapsedTime = Date.now() - this._operationStartTime;
        
        if (elapsedTime > this.MAX_LOADING_TIME) {
          this.handleLoadingTimeout();
        }
      }
    }, this.LOADING_CHECK_INTERVAL);
  }

  /**
   * Clear the loading watchdog timer
   */
  clearLoadingWatchdog() {
    if (this.loadingTimeout) {
      clearInterval(this.loadingTimeout);
      this.loadingTimeout = null;
    }
  }

  /**
   * Reset the loading timer
   */
  resetLoadingTimer() {
    this._operationStartTime = Date.now();
  }

  /**
   * Handle loading timeout
   */
  async handleLoadingTimeout() {
    console.warn('Operation timed out');
    
    // Reset state
    await this.stopLoading();
    
    if (this.webviewView) {
      this.webviewView.webview.postMessage({
        command: 'showError',
        message: 'Operation timed out. Please try again.'
      });
    }
  }

  /**
   * Handle errors in a user-friendly way
   */
  async handleError(error) {
    console.error('Operation error:', error);
    
    // Reset loading state
    await this.stopLoading();
    
    if (this.webviewView) {
      this.webviewView.webview.postMessage({
        command: 'showError',
        message: `Error: ${error.message}`
      });
    }
  }

  /**
   * Set initial webview content
   */
  async setInitialContent() {
    if (!this.webviewView) return;
    this.webviewView.webview.html = this._renderHtml();
  }

  _renderHtml() {
    return `<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <style>
    body { padding: 16px; font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); }
    h2, h3 { margin: 0 0 8px 0; }
    .section { margin-bottom: 18px; }
    .section-title { font-weight: 600; font-size: 13px; color: var(--vscode-descriptionForeground); text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 6px; }
    pre, code { font-family: var(--vscode-editor-font-family); font-size: 12px; }
    pre { background: var(--vscode-textBlockQuote-background); border: 1px solid var(--vscode-panel-border); padding: 8px; overflow: auto; max-height: 200px; margin: 4px 0; white-space: pre; }
    .diff { display: flex; gap: 8px; }
    .diff > div { flex: 1; min-width: 0; }
    .diff h4 { font-size: 11px; font-weight: 600; margin: 0 0 4px 0; color: var(--vscode-descriptionForeground); }
    .diff pre { max-height: 280px; }
    .diff .removed { background: var(--vscode-diffEditor-removedTextBackground, rgba(255,0,0,0.18)); }
    .diff .added { background: var(--vscode-diffEditor-insertedTextBackground, rgba(0,255,0,0.18)); }
    .button-row { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 14px; cursor: pointer; border-radius: 2px; font-size: 13px; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.danger { background: var(--vscode-errorForeground); color: var(--vscode-editor-background); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .badge { display: inline-block; padding: 1px 7px; border-radius: 9px; font-size: 11px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); margin-left: 6px; }
    .badge.boost { background: var(--vscode-charts-yellow, #d4a017); color: var(--vscode-editor-background); }
    .badge.warn { background: var(--vscode-charts-red, #c44); color: white; }
    .retrieved-item { border-left: 3px solid var(--vscode-textLink-foreground); padding-left: 10px; margin-bottom: 8px; }
    .retrieved-item.rejected { border-left-color: var(--vscode-charts-red, #c44); }
    .retrieved-item details summary { cursor: pointer; color: var(--vscode-textLink-foreground); }
    .meta { font-size: 11px; color: var(--vscode-descriptionForeground); margin-top: 2px; }
    .loading {
      display: none; text-align: center; margin: 36px 12px; padding: 24px 16px;
      border: 1px solid var(--vscode-panel-border); border-radius: 6px;
      background: var(--vscode-textBlockQuote-background);
      color: var(--vscode-foreground);
    }
    .loading-scope {
      font-size: 11px; opacity: 0.65; margin-bottom: 14px;
      font-family: var(--vscode-editor-font-family);
    }
    .loading-phrase {
      font-size: 17px; font-style: italic; min-height: 1.4em;
      letter-spacing: 0.3px; transition: opacity .25s;
    }
    .loading-phrase.fading { opacity: 0.15; }
    .loading-phrase::after {
      content: ''; display: inline-block; width: 1ch;
      animation: dot-pulse 1.4s steps(4, end) infinite;
    }
    @keyframes dot-pulse {
      0%   { content: ''; }
      25%  { content: '.'; }
      50%  { content: '..'; }
      75%  { content: '...'; }
      100% { content: ''; }
    }
    .loading-meta {
      font-size: 12px; margin-top: 12px; opacity: 0.55;
      font-variant-numeric: tabular-nums;
      font-family: var(--vscode-editor-font-family);
    }
    .loading-meta strong { font-weight: 600; opacity: 0.85; }
    .loading button { margin-top: 16px; }
    .error { color: var(--vscode-errorForeground); margin: 10px 0; padding: 10px; border: 1px solid var(--vscode-errorForeground); display: none; }
    .empty { color: var(--vscode-descriptionForeground); font-style: italic; }
    textarea { width: 100%; box-sizing: border-box; min-height: 60px; background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px; font-family: var(--vscode-editor-font-family); font-size: 12px; }
  </style>
</head>
<body>
  <h2>Refactoring Assistant</h2>
  <div id="empty" class="empty">Select clones from the Clone Detector and click <b>Solve with AI</b> to get refactoring suggestions here.</div>
  <div id="loading" class="loading">
    <div id="loadingScope" class="loading-scope"></div>
    <div id="loadingPhrase" class="loading-phrase">starting up</div>
    <div id="loadingMeta" class="loading-meta"><span id="loadingElapsed">00:00</span></div>
    <button id="cancelAnalysisBtn" class="secondary">Cancel</button>
  </div>
  <div id="error" class="error"></div>
  <div id="content" style="display:none;"></div>

  <script>
    const vscode = acquireVsCodeApi();
    let state = { suggestions: [], retrieved: { accepted: [], rejected: [] }, idx: 0, rejectMode: false };

    document.getElementById('cancelAnalysisBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'cancelAnalysis' });
    });

    function escapeHtml(s) {
      return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
    }

    // Compute a simple line-level diff for side-by-side rendering. We don't
    // ship an LCS implementation — for refactor previews the right semantic
    // unit is "this line is gone / this line is new" and a per-line diff is
    // good enough. Lines present in both are unmarked, lines only in one side
    // are highlighted. Fast and dependency-free.
    function diffLines(a, b) {
      const la = (a || '').split('\\n');
      const lb = (b || '').split('\\n');
      const setA = new Set(la), setB = new Set(lb);
      return {
        left: la.map(l => ({ text: l, marked: !setB.has(l) })),
        right: lb.map(l => ({ text: l, marked: !setA.has(l) }))
      };
    }

    function renderRetrieved(retrieved) {
      const accepted = (retrieved.accepted || []).slice(0, 3);
      const rejected = (retrieved.rejected || []).slice(0, 3);
      if (accepted.length === 0 && rejected.length === 0) {
        return '<div class="empty">No similar past refactorings retrieved (knowledge base is empty or this clone is novel).</div>';
      }
      let html = '';
      const kindBadge = (k) => k ? ' <span class="badge" title="Fowler refactoring catalog">' + escapeHtml(k) + '</span>' : '';
      if (accepted.length > 0) {
        html += '<div class="section-title">Retrieved positive examples (steered toward)</div>';
        for (const a of accepted) {
          const k = a.metadata && a.metadata.refactoringKind;
          html += '<div class="retrieved-item">' +
            '<details><summary>Accepted refactoring' + (typeof a.similarity==='number'?' <span class="badge boost">sim ' + a.similarity.toFixed(2) + '</span>':'') + kindBadge(k) + '</summary>' +
            '<div class="meta">Language: ' + escapeHtml(a.metadata?.language || '?') + '</div>' +
            '<pre>' + escapeHtml(a.original || '') + '</pre>' +
            '<div class="meta">→ refactored to:</div>' +
            '<pre>' + escapeHtml(a.refactored || '') + '</pre>' +
            '</details></div>';
        }
      }
      if (rejected.length > 0) {
        html += '<div class="section-title" style="margin-top:10px;">Retrieved negative examples (steered away from)</div>';
        for (const r of rejected) {
          const k = r.metadata && r.metadata.refactoringKind;
          html += '<div class="retrieved-item rejected">' +
            '<details><summary>Rejected attempt' + (typeof r.similarity==='number'?' <span class="badge warn">sim ' + r.similarity.toFixed(2) + '</span>':'') + kindBadge(k) + '</summary>' +
            (r.reason ? '<div class="meta">Reason: ' + escapeHtml(r.reason) + '</div>' : '') +
            '<pre>' + escapeHtml(r.original || '') + '</pre>' +
            '<div class="meta">Rejected attempt:</div>' +
            '<pre>' + escapeHtml(r.attemptedRefactoring || '') + '</pre>' +
            '</details></div>';
        }
      }
      return html;
    }

    function renderSuggestion(idx) {
      const s = state.suggestions[idx];
      if (!s) return '<div class="empty">No suggestion at index ' + idx + '</div>';
      const diff = diffLines(s.original || '', s.replacement || '');
      const renderPane = (lines) => lines.map(l => {
        const cls = l.marked ? (l === lines[0] ? '' : '') : '';
        return '<span class="' + (l.marked ? (lines === diff.left ? 'removed' : 'added') : '') + '">' + escapeHtml(l.text) + '</span>';
      }).join('\\n');

      const counter = '<span class="badge">#' + (idx + 1) + ' of ' + state.suggestions.length + '</span>';
      const kind = s.refactoringKind ? '<span class="badge boost" title="Fowler refactoring catalog">' + escapeHtml(s.refactoringKind) + '</span>' : '';
      const conf = (typeof s.confidence === 'number')
        ? '<span class="badge" style="background:' + (s.confidence < 0.4 ? 'var(--vscode-charts-red, #c44)' : 'var(--vscode-badge-background)') + ';" title="Heuristic confidence in the suggestion (0.0 = looks like prose, 1.0 = looks like clean code)">conf ' + s.confidence.toFixed(2) + '</span>'
        : '';
      // Verifier badge — surfaces the language-native parser's verdict.
      // ok → green Verified; syntax-error → red Won't compile (with first
      // diagnostic in tooltip); inconclusive → grey Unverified (typically
      // means the verifier couldn't resolve cross-file refs).
      let verifierBadge = '';
      let verifierWarning = '';
      if (s.verifier && s.verifier.status) {
        const v = s.verifier;
        const diagText = (v.diagnostics || []).slice(0, 5)
          .map(d => d.line ? 'line ' + d.line + ': ' + d.message : d.message)
          .join(' | ');
        const tooltip = (v.tool ? v.tool + ': ' : '') + (diagText || v.note || '(no detail)');
        if (v.status === 'ok') {
          verifierBadge = '<span class="badge" style="background:var(--vscode-charts-green, #2a7a2a); color:#fff;" title="' + escapeHtml(tooltip) + '">verified by ' + escapeHtml(v.tool || 'verifier') + '</span>';
        } else if (v.status === 'syntax-error') {
          verifierBadge = '<span class="badge" style="background:var(--vscode-charts-red, #c44); color:#fff;" title="' + escapeHtml(tooltip) + '">won\\'t compile' + (v.repairAttempts ? ' (after ' + v.repairAttempts + ' repair' + (v.repairAttempts > 1 ? 's' : '') + ')' : '') + '</span>';
          verifierWarning = '<div class="error" style="display:block;margin-top:6px;">' + escapeHtml(v.tool || 'verifier') + ' rejected this replacement: ' + escapeHtml(diagText || 'parse error') + '</div>';
        } else if (v.status === 'inconclusive') {
          verifierBadge = '<span class="badge" title="' + escapeHtml(tooltip) + '">' + escapeHtml(v.tool || 'verifier') + ' inconclusive</span>';
        }
      }
      // Anti-cognitive-debt warning: model expanded code instead of consolidating.
      const debtWarning = (s.verifier && s.verifier.cognitiveDebtWarning)
        ? '<div class="error" style="display:block;margin-top:6px;background:var(--vscode-charts-orange, #c87f24); color:#fff;">Cognitive-debt risk: ' + escapeHtml(s.verifier.cognitiveDebtWarning) + '</div>'
        : '';
      // Clone-class divergence warning: this instance differs from the
      // cluster centroid (might have a bug-fix the others lack, etc.).
      const divergenceWarning = s.divergenceWarning
        ? '<div class="error" style="display:block;margin-top:6px;background:var(--vscode-charts-purple, #b94fc8); color:#fff;">Clone divergence: ' + escapeHtml(s.divergenceWarning) + '</div>'
        : '';
      const warning = s.warning ? '<div class="error" style="display:block;margin-top:6px;">Warning: ' + escapeHtml(s.warning) + '</div>' : '';
      // Chain-of-thought "Why this refactor" block — collapsed by default
      // so the diff stays the visual focus, but the reasoning is one click
      // away. Renders the Step headings as bold, body lines as plain text.
      let reasoningBlock = '';
      if (s.reasoning) {
        const formatted = escapeHtml(s.reasoning).replace(/^### (.+)$/gm, '<strong>$1</strong>');
        reasoningBlock =
          '<details style="margin:8px 0; padding:6px 10px; border:1px solid var(--vscode-panel-border); border-radius:4px;">' +
            '<summary style="cursor:pointer; user-select:none; font-weight:600;">Why this refactor (model reasoning)</summary>' +
            '<pre style="white-space:pre-wrap; margin:8px 0 0 0; font-size:12px; color:var(--vscode-descriptionForeground);">' + formatted + '</pre>' +
          '</details>';
      }
      return '<div class="section-title">Suggestion ' + counter + ' ' + kind + ' ' + conf + ' ' + verifierBadge + '</div>' +
        (s.explanation ? '<p>' + escapeHtml(s.explanation) + '</p>' : '') +
        '<div class="meta">' + escapeHtml(s.file || '') + ' (lines ' + (s.startline||'?') + '–' + (s.endline||'?') + ')</div>' +
        verifierWarning +
        debtWarning +
        divergenceWarning +
        warning +
        reasoningBlock +
        '<div class="diff">' +
          '<div><h4>Original</h4><pre>' + renderPane(diff.left) + '</pre></div>' +
          '<div><h4>Proposed</h4><pre>' + renderPane(diff.right) + '</pre></div>' +
        '</div>' +
        '<div class="button-row">' +
          (state.suggestions.length > 1 ? '<button class="secondary" id="prevBtn"' + (idx===0?' disabled':'') + '>‹ Prev</button>' : '') +
          (state.suggestions.length > 1 ? '<button class="secondary" id="nextBtn"' + (idx===state.suggestions.length-1?' disabled':'') + '>Next ›</button>' : '') +
          '<button id="applyBtn">Apply Refactor</button>' +
          '<button class="danger" id="rejectBtn">Reject</button>' +
        '</div>' +
        '<div id="rejectReason" style="display:none; margin-top:10px;">' +
          '<label class="meta">Why is this not a good refactoring? (optional, helps the system learn):</label>' +
          '<textarea id="reasonText" placeholder="e.g., changes behavior, breaks API, harder to read"></textarea>' +
          '<div class="button-row"><button id="confirmRejectBtn" class="danger">Confirm Reject</button><button id="cancelRejectBtn" class="secondary">Cancel</button></div>' +
        '</div>';
    }

    function render() {
      const c = document.getElementById('content');
      if (!state.suggestions.length) { document.getElementById('empty').style.display = 'block'; c.style.display = 'none'; return; }
      document.getElementById('empty').style.display = 'none';
      c.style.display = 'block';
      // Honest scope banner. Phrases differently per mode:
      //   single-function:    each suggestion is INDEPENDENT (no shared helper)
      //   consolidate-clones: suggestions form one helper + N call sites
      // Plus a "K of N" warning when the input was truncated.
      let scopeBanner = '';
      if (state.scope) {
        const mode = state.scope.mode || 'single-function';
        const refK = state.scope.refactoredCount || state.suggestions.length;
        const total = state.scope.totalCloneCount || refK;
        const modeLabel = mode === 'consolidate-clones'
          ? 'Consolidation mode: producing one shared helper plus call-sites.'
          : 'Single-function mode: each instance refactored independently.';
        if (state.scope.truncated) {
          scopeBanner =
            '<div class="error" style="display:block;margin-bottom:10px;background:var(--vscode-charts-blue, #2a78c4); color:#fff;">' +
              '<div><strong>' + modeLabel + '</strong></div>' +
              '<div style="margin-top:4px;">Refactoring <strong>' + refK + ' of ' + total + '</strong> clone instances. ' +
              'Run "Refactor with AI" again to handle the remaining ' + (total - refK) + ', or raise <code>nicad.maxClonesPerRefactor</code> in Settings.</div>' +
            '</div>';
        } else {
          scopeBanner =
            '<div class="meta" style="margin-bottom:8px;">' +
              modeLabel + ' &nbsp;·&nbsp; ' + refK + ' instance' + (refK === 1 ? '' : 's') + '.' +
            '</div>';
        }
      }
      c.innerHTML =
        scopeBanner +
        '<div class="section">' + renderSuggestion(state.idx) + '</div>' +
        '<div class="section">' +
          '<div class="section-title">Why this suggestion (RAG transparency)</div>' +
          renderRetrieved(state.retrieved) +
        '</div>';

      // Wire buttons
      const prev = document.getElementById('prevBtn');
      if (prev) prev.addEventListener('click', () => { state.idx = Math.max(0, state.idx - 1); render(); });
      const next = document.getElementById('nextBtn');
      if (next) next.addEventListener('click', () => { state.idx = Math.min(state.suggestions.length - 1, state.idx + 1); render(); });
      document.getElementById('applyBtn').addEventListener('click', () => {
        vscode.postMessage({ command: 'applyRefactor', index: state.idx });
      });
      document.getElementById('rejectBtn').addEventListener('click', () => {
        document.getElementById('rejectReason').style.display = 'block';
      });
      document.getElementById('cancelRejectBtn').addEventListener('click', () => {
        document.getElementById('rejectReason').style.display = 'none';
      });
      document.getElementById('confirmRejectBtn').addEventListener('click', () => {
        const reason = document.getElementById('reasonText').value;
        vscode.postMessage({ command: 'rejectRefactor', index: state.idx, reason });
      });
    }

    window.addEventListener('message', event => {
      const m = event.data;
      switch (m.command) {
        case 'showLoading':
          document.getElementById('loading').style.display = 'block';
          // The cycler will overwrite this on its first tick; we set
          // a sensible initial phrase here so the box isn't blank.
          document.getElementById('loadingPhrase').textContent = m.message || 'starting up';
          document.getElementById('loadingScope').textContent = m.scope || '';
          document.getElementById('loadingElapsed').textContent = '00:00';
          document.getElementById('error').style.display = 'none';
          document.getElementById('empty').style.display = 'none';
          document.getElementById('content').style.display = 'none';
          break;
        case 'hideLoading':
          document.getElementById('loading').style.display = 'none';
          break;
        case 'cycleStatus': {
          // Status cycler tick from the provider. Phrase fades out, then
          // back in with the new text — keeps the eye engaged without
          // being jumpy. Scope and elapsed are simple text swaps.
          const phraseEl = document.getElementById('loadingPhrase');
          if (phraseEl) {
            phraseEl.classList.add('fading');
            setTimeout(() => {
              phraseEl.textContent = m.phrase || '';
              phraseEl.classList.remove('fading');
            }, 200);
          }
          if (typeof m.scope === 'string') {
            document.getElementById('loadingScope').textContent = m.scope;
          }
          if (typeof m.elapsedSec === 'number') {
            const mm = String(Math.floor(m.elapsedSec / 60)).padStart(2, '0');
            const ss = String(m.elapsedSec % 60).padStart(2, '0');
            document.getElementById('loadingElapsed').textContent = mm + ':' + ss;
          }
          break;
        }
        case 'showError':
          document.getElementById('error').textContent = m.message || m.error || 'Error';
          document.getElementById('error').style.display = 'block';
          document.getElementById('loading').style.display = 'none';
          break;
        case 'showSuggestions':
          state.suggestions = (m.suggestions || []).map(s => ({
            file: s.file,
            startline: s.startline, endline: s.endline,
            original: s.original || '',
            replacement: (s.replacement || '').replace(/\\\\n/g, '\\n'),
            refactoringKind: s.refactoringKind || '',
            explanation: s.explanation || '',
            confidence: typeof s.confidence === 'number' ? s.confidence : null,
            warning: s.warning || null,
            verifier: s.verifier || null,
            reasoning: typeof s.reasoning === 'string' ? s.reasoning : null,
            divergenceWarning: typeof s.divergenceWarning === 'string' ? s.divergenceWarning : null
          }));
          state.scope = m.scope || null;
          state.retrieved = m.retrieved || { accepted: [], rejected: [] };
          state.idx = 0;
          document.getElementById('loading').style.display = 'none';
          render();
          break;
        case 'refactoringApplied':
          document.getElementById('error').style.display = 'none';
          const statLine = m.stat ? '<div class="meta" style="margin-top:6px;">' + escapeHtml(m.stat) + '</div>' : '';
          document.getElementById('content').innerHTML =
            '<div class="empty">Refactoring applied. The editor has jumped to the change — review and save.</div>'
            + statLine;
          break;
        case 'refactoringRejected':
          document.getElementById('error').style.display = 'none';
          document.getElementById('content').innerHTML = '<div class="empty">Rejection recorded. The system will steer away from similar suggestions next time.</div>';
          break;
      }
    });
  </script>
</body>
</html>`;
  }

  /**
   * Set the HTML content of the webview
   */
  async setHtmlContent(fileName) {
    try {
      const htmlPath = path.join(this.extensionUri.fsPath, fileName);
      const content = await fs.readFile(htmlPath, 'utf8');
      if (this.webviewView) this.webviewView.webview.html = content;
    } catch (error) {
      console.error(`Error loading ${fileName}:`, error);
      if (this.webviewView) {
        this.webviewView.webview.html = `
          <h2>Error Loading UI</h2>
          <p>Could not load ${fileName}: ${error.message}</p>
        `;
      }
    }
  }
  
  /**
   * Analyze code clones using the RAG agent
   */
  async analyzeClones(clones) {
    if (!this.webviewView) return;

    this._analysisCancelled = false;

    // Create progress tracker
    const progress = new ProgressTracker(this.webviewView.webview);
    progress.nextStage('Analyzing code clones...');
    
    try {
      if (!Array.isArray(clones) || clones.length === 0) {
        throw new Error('No clones provided for analysis');
      }
      
      // Analysis-wide watchdog. The timeout scales with the number of
      // clones and the configured repair budget — verify+repair runs in
      // parallel (concurrency = nicad.verifier.concurrency, default 3),
      // so the wall time is roughly:
      //
      //   (clones / concurrency) × (1 generation + maxRepairs repairs) × per-call latency
      //
      // For local Ollama on a 3080 each call is ~3-8s; for cloud APIs ~5-15s.
      // We use a generous 30s per parallel slot of work plus a 60s base
      // floor for setup (NiCad + embeddings + retrieval). Bounded at 600s
      // total so a runaway model can't pin the UI indefinitely.
      const cfg = vscode.workspace.getConfiguration('nicad');
      const verifierConcurrency = Math.max(1, parseInt(cfg.get('verifier.concurrency', 3), 10) || 3);
      const verifierMaxRepairs = Math.max(0, parseInt(cfg.get('verifier.maxRepairs', 1), 10) || 0);
      const cloneCount = clones.length;
      const parallelSlots = Math.ceil(cloneCount / verifierConcurrency);

      // Per-slot time budget — the dominant cost of a refactoring is
      // generation, which is per-token compute that scales with model
      // size. A 7B model on an A6000 produces ~150 tok/s; a 32B model
      // ~35 tok/s; a 70B reasoning model ~12 tok/s with long <think>
      // blocks. The previous flat 30s/slot was tuned for 7B-class
      // models and silently times out on bigger ones.
      const watchdogProvider = cfg.get('modelProvider', 'openai');
      const modelTag = watchdogProvider === 'ollama'
        ? cfg.get('ollamaModel', '').toLowerCase()
        : (watchdogProvider === 'anthropic' ? cfg.get('anthropicModel', '').toLowerCase() : '');
      // Detect rough model class from the tag and scale per-slot accordingly.
      let perSlotSec = 30; // default for 7B-class chat or any cloud API
      if (watchdogProvider === 'ollama') {
        if (/deepseek-r1.*:7[0-9]b|deepseek-r1.*:1[0-9][0-9]b/.test(modelTag)) {
          perSlotSec = 180;        // R1-70B: 100+ s of reasoning + answer
        } else if (/deepseek-r1/.test(modelTag)) {
          perSlotSec = 90;         // R1-14B / R1-32B: 30-60s of thinking
        } else if (/:7[0-9]b/.test(modelTag)) {
          perSlotSec = 120;        // generic 70B
        } else if (/:3[0-9]b|:2[0-9]b|22b|24b/.test(modelTag)) {
          perSlotSec = 90;         // 22-32B class (qwen2.5-coder:32b, codestral:22b)
        } else if (/:1[3-9]b|14b|13b/.test(modelTag)) {
          perSlotSec = 50;         // 13-16B class
        } else {
          perSlotSec = 25;         // 7B-9B class — fast on A6000
        }
      }
      // Allow explicit override.
      const userOverride = parseInt(cfg.get('analysisTimeoutSec', 0), 10);
      const dynamicTimeoutMs = userOverride > 0
        ? Math.min(600_000, userOverride * 1000)
        : Math.min(900_000, 60_000 + parallelSlots * (1 + verifierMaxRepairs) * perSlotSec * 1000);
      console.log(`[analysis] watchdog timeout = ${dynamicTimeoutMs / 1000}s (clones=${cloneCount}, concurrency=${verifierConcurrency}, repairs=${verifierMaxRepairs}, model=${modelTag || watchdogProvider}, per-slot=${perSlotSec}s${userOverride > 0 ? ', user-override' : ''})`);
      let timeoutHandler = null;
      const timeoutPromise = new Promise((_, reject) => {
        timeoutHandler = setTimeout(() => {
          reject(new Error(
            `Analysis timed out after ${dynamicTimeoutMs / 1000}s. ` +
            `Options: (1) raise nicad.analysisTimeoutSec, ` +
            `(2) drop nicad.verifier.maxRepairs to 0, ` +
            `(3) switch to a faster model (qwen2.5-coder:7b or :14b) — large models like ${modelTag} take ${perSlotSec}s/slot, ` +
            `(4) check the CLEAR LLM Trace output channel to see if the model is actually generating (Ctrl+Shift+P → "CLEAR: Show LLM Trace").`
          ));
        }, dynamicTimeoutMs);
      });
      
      // Update progress
      progress.update(20, 'Extracting code patterns...');

      // Reset lastSuggestions before starting new analysis
      this.lastSuggestions = null;

      // Whimsical-status cycler driving the webview's loading panel
      // directly. Each tick sends a `cycleStatus` postMessage with the
      // next phrase + elapsed seconds; the webview script fades the
      // phrase in/out, so the user gets a live "thinking" indicator
      // right inside the Refactoring Assistant view (rather than just
      // a static "Processing…" or a side-bar notification).
      const { StatusCycler } = require('../ai/whimsicalStatus');
      const provider = cfg.get('modelProvider', 'openai');
      const modelName = provider === 'ollama'
        ? cfg.get('ollamaModel', '')
        : (provider === 'anthropic' ? cfg.get('anthropicModel', 'claude') : 'gpt-4');
      const cyclerScope = `${clones.length} clone${clones.length === 1 ? '' : 's'} · ${modelName}`;
      // Initial frame so the panel doesn't sit on stale text from a
      // previous run while the first cycler tick is queued.
      this.webviewView.webview.postMessage({
        command: 'cycleStatus',
        phrase: 'starting up',
        scope: cyclerScope,
        elapsedSec: 0
      });
      const cycleStart = Date.now();
      const webviewCycler = new StatusCycler({
        report: (msg) => {
          // The composed message looks like "scope · phrase (Ns)…".
          // We post the raw phrase + elapsed instead of the composed
          // string so the webview can format them in their own places
          // (scope above, phrase center, elapsed below).
          const elapsedSec = Math.floor((Date.now() - cycleStart) / 1000);
          // Strip prefix and trailing ellipsis to recover just the
          // phrase, since the webview owns the visual styling.
          const phraseOnly = msg
            .replace(new RegExp('^' + cyclerScope.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&') + '\\s·\\s'), '')
            .replace(/…$/, '')
            .replace(/\s\(\d+s\)\s*$/, '')
            .replace(/\s—\s\d+s elapsed.*$/, '');
          this.webviewView.webview.postMessage({
            command: 'cycleStatus',
            phrase: phraseOnly,
            scope: cyclerScope,
            elapsedSec
          });
        },
        modelName,
        prefix: cyclerScope
      });
      webviewCycler.start();

      // Process the clones with timeout
      const analysisPromise = this.refactoringAgent.analyzeClones(clones);
      let result;
      try {
        result = await Promise.race([analysisPromise, timeoutPromise]);
      } finally {
        webviewCycler.stop();
      }

      if (timeoutHandler) clearTimeout(timeoutHandler);
      if (this._analysisCancelled) {
        progress.error('Analysis cancelled');
        return null;
      }

      // analyzeClones may return either { suggestions, retrieved } (new) or
      // a bare array (legacy fallback path). Normalise.
      const suggestions = Array.isArray(result) ? result : (result && result.suggestions) || [];
      const retrieved = (result && result.retrieved) || { accepted: [], rejected: [] };
      const scope = (result && result.scope) || null;

      if (!suggestions.length) {
        throw new Error('No valid refactoring suggestions were generated');
      }

      // Pair each suggestion with its corresponding clone source so the UI
      // can render a real diff. Critically, we ALWAYS backfill file /
      // startline / endline from the matching clone when the LLM omits or
      // mangles them — the LLM's response is unreliable but the input
      // clones are ground truth. Match strategy:
      //   1. If suggestion.file matches a clone by tail+startline, use that.
      //   2. Otherwise, fall back to clones[i] (positional match).
      //   3. Otherwise, fall back to clones[0].
      // This guarantees every enriched suggestion has a usable file/range
      // so the Apply path can build a WorkspaceEdit.
      const { scoreSuggestionConfidence } = require('../ai/jsonExtractor');
      const last = this.refactoringAgent && this.refactoringAgent._lastAnalysis;
      const lastClones = (last && Array.isArray(last.clones)) ? last.clones : [];
      const enriched = suggestions.map((s, sIdx) => {
        try {
          if (!s || typeof s !== 'object') s = {};
          const sFile = typeof s.file === 'string' ? s.file : '';
          const sFileTail = sFile.replace(/^.*\//, '');
          const sStart = parseInt(s.startline, 10);

          // Strategy 1: tail+startline match
          let idx = lastClones.findIndex(c => {
            if (!c || !c.$ || typeof c.$.file !== 'string') return false;
            if (!sFile || !sFileTail) return false;
            return c.$.file.endsWith(sFileTail) && parseInt(c.$.startline, 10) === sStart;
          });
          // Strategy 2: positional
          if (idx < 0 && lastClones[sIdx]) idx = sIdx;
          // Strategy 3: first clone
          if (idx < 0 && lastClones.length > 0) idx = 0;

          const matched = idx >= 0 ? lastClones[idx] : null;
          const matchedMeta = (matched && matched.$) || {};
          const original = matched ? (matched.content || '') : '';

          // Confidence boost: if the proposed replacement is identical to
          // the original, that's a no-op and we lower the score so the UI
          // warns the developer it's not actually refactored.
          const baseConfidence = scoreSuggestionConfidence(s);
          const looksUnchanged = !!s.replacement && original && s.replacement.trim() === original.trim();
          const confidence = looksUnchanged ? Math.min(baseConfidence, 0.2) : baseConfidence;

          return {
            // Backfill from the matched clone whenever the LLM left a field empty.
            file: sFile || matchedMeta.file || '',
            startline: parseInt(s.startline, 10) || parseInt(matchedMeta.startline, 10) || 1,
            endline: parseInt(s.endline, 10) || parseInt(matchedMeta.endline, 10) || 1,
            replacement: s.replacement || '',
            refactoringKind: s.refactoringKind || 'Other',
            explanation: s.explanation || '',
            confidence,
            warning: looksUnchanged
              ? "Proposed code is identical to the original — the model did not actually refactor."
              : (baseConfidence < 0.4 ? "Low-confidence suggestion: review carefully before applying." : null),
            verifier: s.verifier || null,
            // CoT reasoning (Steps 1-5 of the chain-of-thought prompt).
            // Null when CoT mode is off or the response was direct JSON.
            reasoning: typeof s.reasoning === 'string' ? s.reasoning : null,
            // Clone-class divergence warning: this clone instance differs
            // significantly from the centroid of the class. Set when the
            // divergence analyzer flags it; null otherwise.
            divergenceWarning: typeof s.divergenceWarning === 'string' ? s.divergenceWarning : null,
            original
          };
        } catch (e) {
          console.warn(`Could not enrich suggestion #${sIdx}: ${e.message}`);
          return { ...(s || {}), original: '' };
        }
      });

      this.lastSuggestions = enriched;
      this.lastRetrieved = retrieved;

      progress.update(80, 'Rendering preview...');

      this.webviewView.webview.postMessage({
        command: 'showSuggestions',
        suggestions: enriched,
        retrieved,
        scope
      });
      
      progress.complete('Analysis complete');
      
      // Clear loading state and watchdog
      this._isLoading = false;
      if (this._watchdogTimer) {
        clearTimeout(this._watchdogTimer);
        this._watchdogTimer = null;
      }
      
      return suggestions;
    } catch (error) {
      console.error('Error analyzing clones:', error);
      progress.error(`Error analyzing clones: ${error.message}`);
      
      // Reset state
      this.lastSuggestions = null;
      this._isLoading = false;
      if (this._watchdogTimer) {
        clearTimeout(this._watchdogTimer);
        this._watchdogTimer = null;
      }
      
      // Send error to webview
      this.webviewView?.webview.postMessage({
        command: 'showError',
        message: error.message
      });
      
      // Reset UI progress
      this.webviewView?.webview.postMessage({
        command: 'updateProgress',
        percentage: 0,
        message: 'Ready'
      });
      
      throw error;
    }
  }
  
  /**
   * Apply a refactoring suggestion
   */
  async applyRefactoring(suggestion) {
    // Reset error state
    if (this.webviewView) {
      this.webviewView.webview.postMessage({
        command: 'hideError'
      });
    }

    try {
      if (!suggestion) {
        if (!this.lastSuggestions || this.lastSuggestions.length === 0) {
          throw new Error('No refactoring suggestion available');
        }
        suggestion = this.lastSuggestions;
      }

      // Show progress while applying changes
      return await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Applying refactoring changes...",
        cancellable: false
      }, async (progress) => {
        try {
          progress.report({ message: "Preparing workspace edit..." });

          const workspace = getCurrentFolder();
          const edit = new vscode.WorkspaceEdit();

          // Handle array of edits or single edit. Strategy: ALWAYS use the
          // matched clone's `$.file` (the absolute path NiCad reported) as
          // ground truth — the LLM's `file` field is unreliable (it may be
          // just a basename, a relative path, or wrong entirely). The LLM
          // is only good for the line range and replacement content.
          const rawSuggestions = Array.isArray(suggestion) ? suggestion : [suggestion];
          const last = this.refactoringAgent && this.refactoringAgent._lastAnalysis;
          const lastClones = (last && Array.isArray(last.clones)) ? last.clones : [];
          let suggestions = rawSuggestions.map((s, i) => {
            const safe = (s && typeof s === 'object') ? s : {};
            // Multi-file new-file suggestion: pass through unchanged. We
            // resolve `file` to a full path under the workspace root in
            // the apply loop below.
            if (safe.kind === 'new-file' && safe.newFilePath && safe.newFileContent) {
              return {
                kind: 'new-file',
                file: safe.newFilePath,
                newFilePath: safe.newFilePath,
                newFileContent: safe.newFileContent
              };
            }
            const matched = lastClones[i] || lastClones[0] || null;
            const m = (matched && matched.$) || {};
            // Always prefer the clone's actual filesystem path. Fall back
            // to the LLM's file only when no clone is available.
            return {
              kind: 'replace',
              file: m.file || safe.file || '',
              startline: parseInt(m.startline, 10) || parseInt(safe.startline, 10) || 1,
              endline: parseInt(m.endline, 10) || parseInt(safe.endline, 10) || 1,
              replacement: safe.replacement || ''
            };
          }).filter(s => {
            if (s.kind === 'new-file') return s.newFilePath && s.newFileContent;
            return s.file && s.replacement;
          });

          if (suggestions.length === 0) {
            throw new Error('No applyable suggestions: every entry was missing file or replacement.');
          }
          // NOTE on multi-clone duplication: if the clone class has N>1
          // instances and we receive only one suggestion, we apply it to the
          // single targeted location. Naively propagating the same
          // `replacement` to every instance would create duplicate symbols
          // (two methods with the same name) for refactorings like Extract
          // Method. Proper multi-instance refactoring requires a richer
          // schema (helper insertion + N call-site replaces) — TODO. For
          // now the developer applies per instance and re-runs detection.

          // Auto-import bookkeeping: when the same file gets multiple edits
          // we only want to add a given import once (and we want it inserted
          // at the original position, not after a previous splice shifted
          // line numbers).
          const importsAddedPerFile = new Map(); // uri.fsPath → Set<importLine>

          for (const s of suggestions) {
            progress.report({ message: `Processing changes for ${path.basename(s.file)}...` });

            // New-file suggestion: resolve newFilePath under the workspace
            // root, schedule a createFile + insert. Skip the in-place
            // edit logic and the auto-import logic (since the file
            // doesn't exist yet, we trust the LLM's file content as the
            // complete source).
            if (s.kind === 'new-file') {
              const absPath = path.isAbsolute(s.newFilePath)
                ? s.newFilePath
                : path.join(workspace || '', s.newFilePath);
              const newUri = vscode.Uri.file(absPath);
              edit.createFile(newUri, { ignoreIfExists: false, overwrite: false });
              edit.insert(newUri, new vscode.Position(0, 0), s.newFileContent.replace(/\\n/g, '\n'));
              console.log(`[apply] creating new file: ${absPath}`);
              continue;
            }

            // Resolve to a real file path. Try in order:
            //   1. If s.file is already an absolute path that exists, use it.
            //   2. If s.file is relative to the workspace, join and check.
            //   3. Otherwise, search the workspace for a file with that basename.
            const filePath = await this._resolveSuggestionFile(s.file, workspace);
            if (!filePath) {
              throw new Error(`Could not locate ${s.file} in the workspace.`);
            }
            const uri = vscode.Uri.file(filePath);

            // Create the edit with bounds checking
            const document = await vscode.workspace.openTextDocument(uri);
            const start = new vscode.Position(Math.min(s.startline - 1, document.lineCount - 1), 0);
            const end = new vscode.Position(Math.min(s.endline, document.lineCount), 0);
            const newText = s.replacement.replace(/\\n/g, '\n');

            edit.replace(uri, new vscode.Range(start, end), newText);

            // Auto-import management. If the replacement uses a symbol
            // that's not currently imported in the file, queue an import
            // insertion at the top of the file. Heuristic-only — we rely on
            // a curated allow-list of stdlib types per language and silently
            // skip anything we don't recognise, which means false negatives
            // are common but false positives (wrong import) almost never
            // happen.
            try {
              const { computeMissingImports } = require('../core/importManager');
              const lang = this._inferLanguage(filePath);
              if (lang) {
                const original = document.getText();
                const { insertAtLine, lines: newImports } = computeMissingImports({
                  language: lang,
                  originalFile: original,
                  replacement: newText
                });
                if (newImports.length > 0) {
                  if (!importsAddedPerFile.has(filePath)) importsAddedPerFile.set(filePath, new Set());
                  const seen = importsAddedPerFile.get(filePath);
                  const fresh = newImports.filter(line => !seen.has(line));
                  fresh.forEach(line => seen.add(line));
                  if (fresh.length > 0) {
                    const insertPos = new vscode.Position(insertAtLine, 0);
                    edit.insert(uri, insertPos, fresh.join('\n') + '\n');
                    console.log(`[apply] adding ${fresh.length} import(s) to ${path.basename(filePath)}: ${fresh.join(', ')}`);
                  }
                }
              }
            } catch (importErr) {
              // Non-fatal: importManager is best-effort. Log and continue.
              console.warn('[apply] auto-import failed:', importErr.message);
            }
          }
          
          progress.report({ message: "Applying changes..." });

          // LSP-diagnostics probe: snapshot pre-edit error counts on every
          // URI we're about to touch. Post-Apply we wait for the language
          // server to re-index, snapshot again, and surface any net-new
          // errors. This catches semantic mistakes that single-file
          // `javac -fsyntax-only` can't (e.g. a missing import resolved
          // by the project classpath, a type mismatch, a wrong overload).
          // No auto-rollback — the LSP can transiently report errors
          // during indexing, so we surface a warning the user can act on.
          const editedUris = [];
          for (const s of suggestions) {
            try {
              if (s.kind === 'new-file') continue;
              const fp = await this._resolveSuggestionFile(s.file, workspace);
              if (fp) editedUris.push(vscode.Uri.file(fp));
            } catch (_) {}
          }
          const { beginLspProbe } = require('../core/lspDiagnostics');
          const lspProbe = await beginLspProbe(editedUris);

          // Apply the edit
          const success = await vscode.workspace.applyEdit(edit);
          
          if (success) {
            // Compute a line-savings stat: how many lines were eliminated by
            // the refactoring? sum(new - old) per edit; positive numbers mean
            // we GREW the file, negative means we SHRANK it.
            let linesAdded = 0;
            let linesRemoved = 0;
            for (const s of suggestions) {
              const oldLineCount = (s.endline - s.startline) + 1;
              const newLineCount = String(s.replacement).split('\n').length;
              linesRemoved += oldLineCount;
              linesAdded += newLineCount;
            }
            const net = linesAdded - linesRemoved;
            const stat = net <= 0
              ? `Saved ${-net} line${-net === 1 ? '' : 's'} across ${suggestions.length} edit${suggestions.length === 1 ? '' : 's'}`
              : `Refactoring grew the file by ${net} line${net === 1 ? '' : 's'} (${suggestions.length} edit${suggestions.length === 1 ? '' : 's'})`;
            vscode.window.showInformationMessage(`Refactoring applied. ${stat}.`);

            // Reveal the change: open the first edited file at the start of
            // the replaced range so the developer can immediately see it.
            try {
              const first = suggestions[0];
              if (first && first.file) {
                const filePath = await this._resolveSuggestionFile(first.file, getCurrentFolder());
                if (filePath) {
                  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
                  const editor = await vscode.window.showTextDocument(doc, { preview: false });
                  const pos = new vscode.Position(Math.max(first.startline - 1, 0), 0);
                  editor.selection = new vscode.Selection(pos, pos);
                  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
                }
              }
            } catch (revealErr) {
              console.warn('Could not reveal applied change:', revealErr.message);
            }

            // LSP-diagnostics check. Wait for the language server to
            // re-index, then compare error counts pre/post. If new errors
            // appeared, surface a warning — but don't auto-rollback (LSP
            // can transiently report errors during indexing). The user
            // keeps the choice via the Undo button on the warning toast.
            try {
              progress.update(82, 'Asking the language server about the new code...');
              const lspDiff = await lspProbe.finish({ timeoutMs: 2500 });
              if (lspDiff.newErrorCount > 0) {
                console.warn(`[lsp] ${lspDiff.newErrorCount} new error(s) after Apply across ${lspDiff.regressedFiles.length} file(s)`);
                const sample = lspDiff.regressedFiles[0];
                const firstMsg = sample && sample.newErrors[0] ? sample.newErrors[0].message.slice(0, 120) : '';
                const choice = await vscode.window.showWarningMessage(
                  `Language server reports ${lspDiff.newErrorCount} new error(s) after Apply. Example: "${firstMsg}". The refactor may need adjustment.`,
                  'Undo (Ctrl+Z)',
                  'Show Problems',
                  'Keep Anyway'
                );
                if (choice === 'Undo (Ctrl+Z)') {
                  await vscode.commands.executeCommand('undo');
                  // Don't run tests on a reverted change.
                  if (this.webviewView) {
                    this.webviewView.webview.postMessage({
                      command: 'refactoringApplied',
                      success: false,
                      stat: `Rolled back: LSP reported ${lspDiff.newErrorCount} new error(s).`
                    });
                  }
                  return false;
                } else if (choice === 'Show Problems') {
                  await vscode.commands.executeCommand('workbench.actions.view.problems');
                }
              } else if (lspDiff.resolvedErrorCount > 0) {
                console.log(`[lsp] refactor resolved ${lspDiff.resolvedErrorCount} pre-existing error(s) — bonus`);
              }
            } catch (lspErr) {
              console.warn('[lsp] probe failed (non-fatal):', lspErr.message);
            }

            // Test execution post-Apply. Refactoring's load-bearing claim
            // is behaviour preservation; the strongest practical check is
            // running the project's existing tests. Detect framework, run
            // with timeout, surface verdict. On failure, offer Undo
            // (VS Code's WorkspaceEdit is in the standard undo stack so
            // a single Ctrl+Z reverts the entire splice + import block).
            const cfg = vscode.workspace.getConfiguration('nicad');
            const testEnabled = cfg.get('testExecution.enabled', false);
            let testVerdict = null;
            if (testEnabled) {
              try {
                progress.update(85, 'Running tests post-Apply...');
                const { runWorkspaceTests } = require('../core/testRunner');
                const customCmd = cfg.get('testExecution.command', '') || '';
                const timeoutSec = parseInt(cfg.get('testExecution.timeoutSec', 120), 10) || 120;
                let runOpts = { workspaceDir: getCurrentFolder(), timeoutMs: timeoutSec * 1000 };
                if (customCmd) {
                  const parts = customCmd.split(/\s+/);
                  runOpts.command = parts[0];
                  runOpts.args = parts.slice(1);
                }
                testVerdict = await runWorkspaceTests(runOpts);
                console.log('[testRunner] verdict:', JSON.stringify({
                  ok: testVerdict.ok,
                  framework: testVerdict.framework,
                  passed: testVerdict.passed,
                  failed: testVerdict.failed,
                  durationMs: testVerdict.durationMs
                }));
                if (testVerdict.ok) {
                  vscode.window.showInformationMessage(
                    `Tests passed (${testVerdict.framework}): ${testVerdict.passed} passing in ${(testVerdict.durationMs / 1000).toFixed(1)}s`
                  );
                } else if (!testVerdict.framework) {
                  // No detection succeeded — log only, don't alarm the user.
                  console.log('[testRunner] no framework detected, skipping post-Apply tests:', testVerdict.reason);
                } else {
                  // Tests failed (or framework couldn't run). Offer rollback.
                  const choice = await vscode.window.showWarningMessage(
                    `Post-Apply tests FAILED (${testVerdict.framework}): ${testVerdict.failed || '?'} failing of ${testVerdict.passed + testVerdict.failed} in ${(testVerdict.durationMs / 1000).toFixed(1)}s. The refactor may have changed behaviour.`,
                    'Undo (Ctrl+Z)',
                    'Show Output',
                    'Keep Anyway'
                  );
                  if (choice === 'Undo (Ctrl+Z)') {
                    await vscode.commands.executeCommand('undo');
                  } else if (choice === 'Show Output') {
                    const ch = vscode.window.createOutputChannel('CLEAR Test Failures');
                    ch.appendLine(testVerdict.output || '(no output captured)');
                    ch.show();
                  }
                }
              } catch (testErr) {
                console.warn('[testRunner] threw:', testErr.message);
              }
            }

            // Learning hook: persist the accepted refactoring(s) so future
            // similar clones can use them as few-shot examples. Tag with
            // testVerdict so the KB knows which accepts survived tests
            // and which were "applied anyway despite test failures".
            try {
              await this._recordAcceptedRefactorings(suggestions, { testVerdict });
            } catch (learnErr) {
              console.warn('Could not record accepted refactoring for learning:', learnErr.message);
            }

            if (this.webviewView) {
              this.webviewView.webview.postMessage({
                command: 'refactoringApplied',
                success: true,
                stat,
                testVerdict
              });
            }
          } else {
            throw new Error('Failed to apply refactoring changes');
          }
          
          return success;
        } catch (error) {
          console.error('Error applying edits:', error);
          // Update webview with error
          if (this.webviewView) {
            this.webviewView.webview.postMessage({
              command: 'showError',
              message: `Error applying changes: ${error.message}`
            });
          }
          throw error;
        }
      });
    } catch (error) {
      console.error('Error applying refactoring:', error);
      vscode.window.showErrorMessage(`Error applying refactoring: ${error.message}`);
      
      // Update webview with error
      if (this.webviewView) {
        this.webviewView.webview.postMessage({
          command: 'showError',
          message: error.message
        });
      }
      
      throw error;
    }
  }
  
  /**
   * Mark the in-flight analysis as cancelled. The Promise.race in
   * analyzeClones already times out at 60s; cancellation flips a flag the
   * promise checks at boundaries so the UI returns control immediately
   * without waiting for the LLM stream to drain.
   */
  cancelAnalysis() {
    if (this._analysisCancelled) return;
    this._analysisCancelled = true;
    if (this.webviewView) {
      this.webviewView.webview.postMessage({ command: 'showError', message: 'Analysis cancelled.' });
      this.webviewView.webview.postMessage({ command: 'hideLoading' });
    }
    this._isLoading = false;
    if (this._watchdogTimer) { clearTimeout(this._watchdogTimer); this._watchdogTimer = null; }
  }

  /**
   * Resolve a suggestion's `file` field to a real filesystem path, since the
   * LLM may emit basenames, relative paths, or absolute paths interchangeably.
   * Strategy:
   *   1. If absolute and exists → return it.
   *   2. If relative under the workspace and exists → return the join.
   *   3. Otherwise, walk the workspace looking for a file with that basename.
   *      Returns the first match (we don't disambiguate when there are
   *      multiple files with the same name — uncommon for clone refactorings).
   * Returns null if nothing matches.
   */
  /**
   * Map a file path's extension to a NiCad-style language tag for
   * verifier / importManager / language-aware features. Returns null
   * for extensions we don't have specific handling for.
   */
  _inferLanguage(filePath) {
    if (!filePath) return null;
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.java') return 'java';
    if (ext === '.py') return 'py';
    if (ext === '.c' || ext === '.h') return 'c';
    if (['.cpp', '.cc', '.cxx', '.hpp'].includes(ext)) return 'c';
    if (ext === '.cs') return 'cs';
    if (ext === '.rb') return 'rb';
    if (ext === '.php') return 'php';
    return null;
  }

  async _resolveSuggestionFile(rawFile, workspace) {
    if (!rawFile) return null;
    // 1) Absolute path that exists.
    if (path.isAbsolute(rawFile)) {
      try { await vscode.workspace.fs.stat(vscode.Uri.file(rawFile)); return rawFile; }
      catch { /* fall through */ }
    }
    // 2) Relative to workspace.
    if (workspace) {
      const direct = path.join(workspace, rawFile);
      try { await vscode.workspace.fs.stat(vscode.Uri.file(direct)); return direct; }
      catch { /* fall through */ }
    }
    // 3) Workspace-wide basename search via the VS Code file API.
    const baseName = path.basename(rawFile);
    if (!baseName) return null;
    try {
      const matches = await vscode.workspace.findFiles(`**/${baseName}`, '**/node_modules/**', 5);
      if (matches && matches.length > 0) return matches[0].fsPath;
    } catch { /* ignore */ }
    return null;
  }

  /**
   * Apply a single suggestion by its index in the current preview.
   */
  async applyByIndex(index) {
    if (!this.lastSuggestions || !this.lastSuggestions[index]) {
      vscode.window.showWarningMessage('No suggestion at that index.');
      return;
    }
    return this.applyRefactoring(this.lastSuggestions[index]);
  }

  /**
   * Reject a single suggestion by its index in the current preview.
   * Records the rejection in the knowledge base as a negative example so
   * future similar clones can be steered away from this kind of refactoring.
   */
  async rejectByIndex(index, reason = '') {
    const s = this.lastSuggestions && this.lastSuggestions[index];
    if (!s) {
      vscode.window.showWarningMessage('No suggestion at that index.');
      return;
    }
    const agent = this.refactoringAgent;
    const last = agent && agent._lastAnalysis;
    if (!last) {
      vscode.window.showWarningMessage('Lost context for rejection — please re-run Solve with AI first.');
      return;
    }
    try {
      const idx = last.clones.findIndex(c => c.$
        && c.$.file && s.file
        && c.$.file.endsWith((s.file || '').replace(/^.*\//, ''))
        && parseInt(c.$.startline, 10) === parseInt(s.startline, 10));
      const embedding = idx >= 0 ? last.embeddings[idx] : null;
      const original = idx >= 0 ? last.clones[idx].content : null;
      if (!embedding || !original) {
        vscode.window.showWarningMessage('Could not capture rejection (no embedding for this clone).');
        return;
      }
      const { canonicalize } = require('../rag/fowlerCatalog');
      const refactoringKind = canonicalize(s.refactoringKind);
      await agent.knowledgeBase.addRejection({
        embedding,
        original,
        attemptedRefactoring: (s.replacement || '').replace(/\\n/g, '\n'),
        reason,
        metadata: {
          language: last.language || 'unknown',
          source: s.file,
          startline: parseInt(s.startline, 10),
          endline: parseInt(s.endline, 10),
          refactoringKind
        }
      });
      console.log(`Knowledge base learned 1 rejection; total rejected: ${agent.knowledgeBase.rejectionsSize()}`);
      if (this.webviewView) {
        this.webviewView.webview.postMessage({ command: 'refactoringRejected' });
      }
      vscode.window.showInformationMessage('Rejection recorded.');
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to record rejection: ${err.message}`);
    }
  }

  /**
   * Record an accepted refactoring into the global knowledge base, so that
   * future Solve-with-AI calls on similar clones can use it as a few-shot
   * example. Each accepted suggestion is matched back to its source clone
   * (by file + line range) to retrieve the pre-computed embedding from the
   * agent's `_lastAnalysis` cache. If no embedding is available, the entry
   * is skipped — without a vector we have no way to retrieve it later.
   */
  async _recordAcceptedRefactorings(suggestions, opts = {}) {
    const agent = this.refactoringAgent;
    const last = agent && agent._lastAnalysis;
    if (!last || !Array.isArray(last.clones) || !Array.isArray(last.embeddings)) return;
    const testVerdict = opts.testVerdict || null;

    let saved = 0;
    for (const s of suggestions) {
      if (!s || !s.replacement) continue;
      const idx = last.clones.findIndex(c => c.$
        && c.$.file && s.file && c.$.file.endsWith(s.file.replace(/^.*\//, ''))
        && parseInt(c.$.startline, 10) === parseInt(s.startline, 10));
      const embedding = idx >= 0 ? last.embeddings[idx] : null;
      const original = idx >= 0 ? last.clones[idx].content : null;
      if (!embedding || !original) continue;

      const { canonicalize } = require('../rag/fowlerCatalog');
      const refactoringKind = canonicalize(s.refactoringKind);
      // Mark `verified` based on what the verifier said before Apply.
      // 'ok' → trusted exemplar; 'inconclusive' → unverified but not bad
      // (e.g. unresolved Java imports); 'syntax-error' should never reach
      // here because Apply applied it anyway, but record honestly so the
      // retriever can still down-rank if it does.
      const v = (s.verifier && s.verifier.status) || 'inconclusive';
      const verified = v === 'ok';
      await agent.knowledgeBase.addRefactoringPattern({
        embedding,
        original,
        refactored: (s.replacement || '').replace(/\\n/g, '\n'),
        metadata: {
          language: last.language || 'unknown',
          source: s.file,
          startline: parseInt(s.startline, 10),
          endline: parseInt(s.endline, 10),
          refactoringKind,
          explanation: s.explanation || '',
          verified,
          verifierStatus: v,
          verifierTool: s.verifier && s.verifier.tool || null,
          // Test-execution provenance: did the post-Apply test run pass?
          // null when test execution was disabled, false when it ran but
          // failed (and the user chose to keep the change), true when
          // tests passed. Useful for separately weighting "verified by
          // tests" KB records during retrieval.
          testsPassed: testVerdict ? !!testVerdict.ok : null,
          testFramework: testVerdict ? testVerdict.framework : null
        }
      });
      saved += 1;
    }
    if (saved > 0) {
      console.log(`Knowledge base learned ${saved} new pattern(s); total: ${agent.knowledgeBase.size()}`);
    }
  }

  /**
   * Save user feedback on a suggestion
   */
  async saveFeedback(suggestionId, rating, comments) {
    try {
      const result = await this.refactoringAgent.saveUserFeedback(suggestionId, rating, comments);
      
      if (result) {
        this.webviewView.webview.postMessage({
          command: 'feedbackSaved',
          success: true
        });
        
        vscode.window.showInformationMessage('Thank you for your feedback!');
      } else {
        throw new Error('Failed to save feedback');
      }
      
      return result;
    } catch (error) {
      console.error('Error saving feedback:', error);
      this.webviewView.webview.postMessage({
        command: 'feedbackSaved',
        success: false,
        error: error.message
      });
      throw error;
    }
  }
  
  /**
   * Explain a refactoring suggestion
   */
  async explainRefactoring(suggestion) {
    try {
      if (!suggestion) {
        throw new Error('No suggestion provided for explanation');
      }
      
      // Get explanation from the suggestion or generate one
      const explanation = suggestion.explanation || 
        'This refactoring aims to eliminate code duplication by consolidating similar functionality.';
      
      // Show in webview
      this.webviewView.webview.postMessage({
        command: 'showExplanation',
        suggestion: suggestion,
        explanation: explanation
      });
      
      return explanation;
    } catch (error) {
      console.error('Error explaining refactoring:', error);
      throw error;
    }
  }
  
  /**
   * Update refactoring settings
   */
  async updateSettings(settings) {
    try {
      if (!settings) return;
      
      const config = vscode.workspace.getConfiguration('nicad');
      
      if (settings.modelProvider) {
        await config.update('modelProvider', settings.modelProvider, true);
      }
      
      if (settings.ragEnabled !== undefined) {
        await config.update('ragEnabled', settings.ragEnabled, true);
      }
      
      // Handle Ollama-specific settings
      if (settings.ollamaModel) {
        await config.update('ollamaModel', settings.ollamaModel, true);
      }
      
      return true;
    } catch (error) {
      console.error('Error updating settings:', error);
      throw error;
    }
  }
  
  /**
   * Show loading state in the webview
   */
  showLoading(message = 'Analyzing...') {
    if (this.webviewView) {
      this.webviewView.webview.postMessage({
        command: COMMANDS.UPDATE_PROGRESS,
        percentage: 10,
        message
      });
    }
  }

  /**
   * Initialize RAG components safely
   */
  async initializeRAG() {
    try {
      await this.refactoringAgent.initialize();
      return true;
    } catch (error) {
      console.error('Error initializing refactoring agent:', error);
      return false;
    }
  }
  
  /**
   * Reset UI when in a stuck state (infinite loading)
   */
  resetStuckUI() {
    if (!this.webviewView) return;
    
    // Reset UI to initial state
    this.webviewView.webview.postMessage({
      command: 'resetUI',
      message: 'Refactoring process was reset due to timeout'
    });
    
    // Also send basic status update
    this.webviewView.webview.postMessage({
      command: COMMANDS.UPDATE_PROGRESS,
      percentage: 0,
      message: 'Ready'
    });
    
    // Log the reset
    console.log('Refactoring assistant UI was reset due to possible stuck state');
  }
  
  /**
   * Setup loading watchdog to prevent infinite loading state
   */
  setupLoadingWatchdog() {
    // Only setup once
    if (this._watchdogTimer) {
      clearTimeout(this._watchdogTimer);
    }
    
    // Reset the timer
    this._watchdogStartTime = Date.now();
    
    // Set a watchdog timer that checks for stuck state
    this._watchdogTimer = setInterval(() => {
      // If we've been "loading" for more than 2 minutes, something's wrong
      if (this._isLoading && Date.now() - this._watchdogStartTime > 120000) {
        // Reset the UI
        this.resetStuckUI();
        
        // Reset loading state
        this._isLoading = false;
        clearInterval(this._watchdogTimer);
        this._watchdogTimer = null;
      }
    }, 10000); // Check every 10 seconds
  }
}

module.exports = { RefactoringAssistantProvider };
