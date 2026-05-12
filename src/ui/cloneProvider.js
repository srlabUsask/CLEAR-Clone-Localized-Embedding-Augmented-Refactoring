const vscode = require('vscode');
const path = require('path');
const fs = require('fs').promises;
const { handleNiCadExecution, setNiCadDirectory, validateNiCadInstallation, resolveSubjectSystem } = require('../core/nicadIntegration');

class CloneDetectionProvider {
  constructor(context, { refactoringAgent = null } = {}) {
    this.context = context;
    this.extensionUri = context.extensionUri;
    this.webviewView = undefined;
    this.htmlDir = path.join(this.extensionUri.fsPath, 'src', 'ui');
    this.refactoringAgent = refactoringAgent;
  }

  /**
   * Hook used by nicadIntegration to compute the bidirectional learning
   * signal during refactor scoring. Returns
   *   { positive: number, negative: number }
   * where each value is the cosine similarity between the clone's embedded
   * source and the closest record in the corresponding KB store
   * (learned.json / rejected.json), or 0 if anything along the path is
   * unavailable (no agent, no embedder, empty store).
   *
   * The two signals feed into LearningFactor =
   *   (1 + γ⁺·max(0, posSim − τ⁺)) × (1 − γ⁻·max(0, negSim − τ⁻))
   * in refactorScore.js, closing the loop between user feedback and the
   * priority ranking itself (not just the LLM prompt).
   */
  async getRagSignalsFor(cls) {
    const empty = { positive: 0, negative: 0 };
    if (!this.refactoringAgent) return empty;
    try {
      const sources = !cls.source ? [] : (Array.isArray(cls.source) ? cls.source : [cls.source]);
      const first = sources[0];
      if (!first || !first.$ || !first.$.file) return empty;

      const startLine = parseInt(first.$.startline, 10);
      const endLine = parseInt(first.$.endline, 10);
      let content = '';
      try {
        const text = await fs.readFile(first.$.file, 'utf8');
        content = text.split('\n').slice(startLine - 1, endLine).join('\n');
      } catch {
        return empty;
      }
      if (!content) return empty;

      const agent = this.refactoringAgent;
      if (!agent.knowledgeBase) return empty;
      await agent.knowledgeBase.initialize();
      const haveAccepted = agent.knowledgeBase.size() > 0;
      const haveRejected = typeof agent.knowledgeBase.rejectionsSize === 'function'
        && agent.knowledgeBase.rejectionsSize() > 0;
      if (!haveAccepted && !haveRejected) return empty;

      const vec = await agent.vectorStore.getEmbedding({
        filePath: first.$.file, startLine, endLine, content
      });
      if (!vec) return empty;

      const [posHits, negHits] = await Promise.all([
        haveAccepted ? agent.knowledgeBase.findSimilarPatterns(vec, 1) : Promise.resolve([]),
        haveRejected ? agent.knowledgeBase.findSimilarRejections(vec, 1) : Promise.resolve([])
      ]);
      return {
        positive: posHits.length > 0 ? posHits[0].similarity : 0,
        negative: negHits.length > 0 ? negHits[0].similarity : 0
      };
    } catch (err) {
      console.warn('getRagSignalsFor failed:', err.message);
      return empty;
    }
  }

  /**
   * Legacy alias kept for any external caller that might have wired into
   * the older single-signal hook. New code should call getRagSignalsFor.
   */
  async getRagSimilarityFor(cls) {
    const { positive } = await this.getRagSignalsFor(cls);
    return positive;
  }

  async resolveWebviewView(webviewView) {
    console.log("resolveWebviewView called");
    this.webviewView = webviewView;
    webviewView.webview.options = { enableScripts: true };
    
    // Check if this is first run
    const isFirstRun = !await this.context.globalState.get('nicadConfigured');
    
    if (isFirstRun) {
      await this.showSetupWizard();
    } else {
      // Normal initialization
      await this.initializeWebview();
    }

    // Handle messages from webview
    webviewView.webview.onDidReceiveMessage(async (message) => {
      try {
        switch (message.command) {
          case 'selectDirectory':
            await this.handleDirectorySelect();
            break;
          case 'validateNicad':
            await this.validateNicadPath(message.path);
            break;
          case 'testOllama':
            await vscode.commands.executeCommand('extension.testOllamaConnection');
            break;
          case 'listOllamaModels':
            await this.listOllamaModels(message.endpoint);
            break;
          case 'validateApiKey':
            await this.validateApiKey(message.provider, message.key);
            break;
          case 'finishSetup':
            await this.saveConfiguration(message.config);
            break;
          case 'handleDetection':
            await this.handleDetection();
            break;
          case 'openFile':
            await this.handleOpenFile(message);
            break;
          case 'sendToRefactoringAssistant':
            await this.sendToRefactoringAssistant(message.sources);
            break;
          case 'openSettings':
            await vscode.commands.executeCommand('workbench.action.openSettings', 'nicad');
            break;
          case 'resetSetup':
            await vscode.commands.executeCommand('extension.resetSetup');
            break;
          case 'resetKnowledgeBase':
            await vscode.commands.executeCommand('extension.resetKnowledgeBase');
            break;
          case 'cancelDetection':
            if (this._currentDetection) this._currentDetection.cancel();
            break;
          case 'chooseSubjectSystem':
            await this.chooseSubjectSystem();
            break;
        }
      } catch (error) {
        console.error(`Error handling message '${message.command}':`, error);
        this.webviewView.webview.postMessage({
          command: 'showError',
          error: error.message
        });
      }
    });
  }

  async showSetupWizard() {
    if (!this.webviewView) return;

    const setupHtmlPath = path.join(this.htmlDir, 'setupWizard.html');
    try {
      const content = await fs.readFile(setupHtmlPath, 'utf8');
      this.webviewView.webview.html = content;
    } catch (error) {
      console.error('Error loading setup wizard:', error);
      throw new Error('Failed to load setup wizard');
    }

    // After the wizard is rendered, try to auto-detect a NiCad install on
    // disk. If we find exactly one, prefill the path. If multiple, show a
    // VS Code QuickPick. Otherwise leave the field empty for manual Browse.
    try {
      const { discoverAll } = require('../core/nicadDiscovery');
      const candidates = await discoverAll();
      if (candidates.length === 1) {
        this.webviewView.webview.postMessage({ command: 'updateNicadPath', path: candidates[0] });
      } else if (candidates.length > 1) {
        const picked = await vscode.window.showQuickPick(candidates, {
          placeHolder: `Found ${candidates.length} NiCad installs — pick one`,
          ignoreFocusOut: true
        });
        if (picked) {
          this.webviewView.webview.postMessage({ command: 'updateNicadPath', path: picked });
        }
      }
    } catch (err) {
      console.warn('NiCad auto-discovery failed (non-fatal):', err.message);
    }
  }

  async handleDirectorySelect() {
    const options = {
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Select NiCad Directory'
    };

    const fileUris = await vscode.window.showOpenDialog(options);
    if (fileUris && fileUris[0]) {
      this.webviewView.webview.postMessage({
        command: 'updateNicadPath',
        path: fileUris[0].fsPath
      });
    }
  }

  /**
   * Query the local Ollama server for installed models. The wizard uses the
   * result to populate the model picker with what's actually pulled, instead
   * of a hardcoded list. Errors are reported back to the webview so it can
   * show "Ollama not running — please start it" guidance.
   */
  async listOllamaModels(endpoint = 'http://localhost:11434') {
    try {
      const fetch = require('node-fetch');
      const res = await fetch(`${endpoint.replace(/\/$/, '')}/api/tags`, { method: 'GET', timeout: 4000 });
      if (!res.ok) {
        this.webviewView.webview.postMessage({
          command: 'ollamaModelsResult',
          ok: false,
          error: `Ollama returned ${res.status} ${res.statusText}. Make sure 'ollama serve' is running.`
        });
        return;
      }
      const data = await res.json();
      const models = (data.models || []).map(m => m.name).sort();
      this.webviewView.webview.postMessage({
        command: 'ollamaModelsResult',
        ok: true,
        models,
        endpoint
      });
    } catch (err) {
      this.webviewView.webview.postMessage({
        command: 'ollamaModelsResult',
        ok: false,
        error: `Could not reach Ollama at ${endpoint}: ${err.message}. Install Ollama from https://ollama.com and run 'ollama serve'.`
      });
    }
  }

  /**
   * Hit the provider's API with a tiny, free probe to confirm the key works
   * before persisting it. We don't run a full chat — just the cheapest API
   * call available (model list / health) authenticated with the key.
   */
  async validateApiKey(provider, key) {
    const fetch = require('node-fetch');
    let ok = false, message = '';
    try {
      if (provider === 'openai') {
        const res = await fetch('https://api.openai.com/v1/models', {
          headers: { Authorization: `Bearer ${key}` }, timeout: 8000
        });
        ok = res.ok;
        message = ok ? 'OpenAI key works.' : `OpenAI rejected the key (${res.status}).`;
      } else if (provider === 'anthropic') {
        // Anthropic doesn't offer an unauthenticated key-check endpoint; the
        // /v1/models endpoint requires a key and returns 200 if it's valid.
        const res = await fetch('https://api.anthropic.com/v1/models', {
          headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, timeout: 8000
        });
        ok = res.ok;
        message = ok ? 'Anthropic key works.' : `Anthropic rejected the key (${res.status}).`;
      } else {
        message = `Unknown provider ${provider}`;
      }
    } catch (err) {
      message = `Could not reach ${provider}: ${err.message}`;
    }
    this.webviewView.webview.postMessage({
      command: 'apiKeyValidationResult', provider, ok, message
    });
  }

  async validateNicadPath(path) {
    try {
      await validateNiCadInstallation(path);
      this.webviewView.webview.postMessage({
        command: 'validationResult',
        success: true
      });
    } catch (error) {
      this.webviewView.webview.postMessage({
        command: 'validationResult',
        success: false,
        error: error.message
      });
    }
  }

  async saveConfiguration(config) {
    try {
      await this.context.globalState.update('nicadDirectory', config.nicadPath);
      setNiCadDirectory(config.nicadPath);

      const settings = vscode.workspace.getConfiguration('nicad');
      await settings.update('language', config.language, true);
      await settings.update('granularity', config.granularity, true);
      if (config.cloneType) {
        await settings.update('config', config.cloneType, true);
      }

      const providers = [];
      if (config.enableOllama) {
        if (config.ollamaModel) await settings.update('ollamaModel', config.ollamaModel, true);
        providers.push('ollama');
      }
      if (config.enableGPT) {
        if (config.gptKey) await this.context.secrets.store('openaiApiKey', config.gptKey);
        providers.push('openai');
      }
      if (config.enableClaude) {
        if (config.claudeKey) await this.context.secrets.store('anthropicApiKey', config.claudeKey);
        providers.push('anthropic');
      }
      if (providers.length > 0) {
        await settings.update('modelProvider', providers[0], true);
      }

      await this.context.globalState.update('nicadConfigured', true);

      vscode.window.showInformationMessage('CLEAR configured successfully!');
      await this.showMainView();
    } catch (error) {
      vscode.window.showErrorMessage(`Error saving configuration: ${error.message}`);
      throw error;
    }
  }

  async showMainView() {
    if (!this.webviewView) return;
    try {
      const mainHtmlPath = path.join(this.htmlDir, 'mainView.html');
      const content = await fs.readFile(mainHtmlPath, 'utf8');
      this.webviewView.webview.html = content;

      const settings = vscode.workspace.getConfiguration('nicad');
      const nicadPath = await this.context.globalState.get('nicadDirectory');
      const subject = await resolveSubjectSystem();
      const override = (settings.get('subjectSystemPath') || '').trim();
      this.webviewView.webview.postMessage({
        command: 'updateStatus',
        subjectSystem: subject ? (override ? `${subject}  [override]` : subject) : '(no workspace open)',
        nicadPath: nicadPath || '(not set)',
        language: settings.get('language', 'java'),
        granularity: settings.get('granularity', 'functions'),
        cloneType: settings.get('config', 'default-report'),
        aiProvider: settings.get('modelProvider', 'openai') === 'ollama'
          ? `ollama (${settings.get('ollamaModel', 'codellama')})`
          : settings.get('modelProvider', 'openai')
      });
    } catch (error) {
      console.error('Error loading main view:', error);
      this.webviewView.webview.html = `<h2>Error loading main view</h2><pre>${error.message}</pre>`;
    }
  }

  /**
   * Let the developer pick a folder to use as the subject system. Saves it
   * to nicad.subjectSystemPath. Pass empty input to clear the override.
   */
  async chooseSubjectSystem() {
    const settings = vscode.workspace.getConfiguration('nicad');
    const current = settings.get('subjectSystemPath', '');
    const action = await vscode.window.showQuickPick(
      [
        { label: 'Browse for a folder…', description: 'Pick a directory NiCad should scan' },
        { label: 'Clear override', description: current ? `Currently: ${current}` : 'Currently: (using workspace folder)' }
      ],
      { placeHolder: 'Subject system override' }
    );
    if (!action) return;
    if (action.label === 'Clear override') {
      await settings.update('subjectSystemPath', '', vscode.ConfigurationTarget.Workspace);
      vscode.window.showInformationMessage('Subject system reset to the workspace folder.');
      await this.showMainView();
      return;
    }
    const picked = await vscode.window.showOpenDialog({
      canSelectFiles: false,
      canSelectFolders: true,
      canSelectMany: false,
      openLabel: 'Use as subject system',
      defaultUri: current ? vscode.Uri.file(current) : (vscode.workspace.workspaceFolders?.[0]?.uri)
    });
    if (!picked || !picked[0]) return;
    await settings.update('subjectSystemPath', picked[0].fsPath, vscode.ConfigurationTarget.Workspace);
    vscode.window.showInformationMessage(`Subject system set to: ${picked[0].fsPath}`);
    await this.showMainView();
  }

  async initializeWebview() {
    await this.showMainView();
  }

  handleDirectoryContinue(directory, message) {
    if (!directory) {
      vscode.window.showErrorMessage('No directory selected');
      return;
    }
    
    setNiCadDirectory(directory);
    
    // Save model provider settings
    const config = vscode.workspace.getConfiguration('nicad');
    config.update('modelProvider', message.modelProvider, true);
    config.update('language', message.language, true);
    config.update('granularity', message.granularity, true);
    config.update('config', message.cloneType, true);
    
    if (message.modelProvider === 'ollama') {
      config.update('ollamaEndpoint', message.ollamaEndpoint, true);
      config.update('ollamaModel', message.ollamaModel, true);
    }
    
    vscode.window.showInformationMessage(`Directory selected: ${directory}`);
    
    // Load the loading HTML using the remembered directory
    try {
      const loadingHtmlPath = this.htmlDir ? 
        path.join(this.htmlDir, 'loading.html') : 
        path.join(this.extensionUri.fsPath, '..', 'loading.html');
        
      fs.readFile(loadingHtmlPath, 'utf8').then(content => {
        if (this.webviewView) {
          this.webviewView.webview.html = content;
        }
      });
    } catch (error) {
      console.error("Error loading loading.html:", error);
      if (this.webviewView) {
        this.webviewView.webview.html = `<h2>Loading...</h2>`;
      }
    }
    
    // Trigger detection
    this.handleDetection();
  }

  async handleDetection() {
    const nicadDir = await this.context.globalState.get("nicadDirectory");
    if (!nicadDir) {
      vscode.window.showWarningMessage('NiCad is not configured. Click "Reset Setup" to run the wizard.');
      return;
    }
    setNiCadDirectory(nicadDir);

    if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
      vscode.window.showErrorMessage('Open a workspace folder to detect clones.');
      return;
    }

    // Auto-save dirty editors. NiCad reads source files from disk; if the
    // user just applied a refactoring and didn't save, detection would run
    // against stale code and produce confusing results.
    try {
      const dirtyEditors = vscode.workspace.textDocuments.filter(d => d.isDirty && d.uri.scheme === 'file');
      if (dirtyEditors.length > 0) {
        console.log(`Saving ${dirtyEditors.length} dirty editor(s) before detection`);
        await Promise.all(dirtyEditors.map(d => d.save()));
      }
    } catch (saveErr) {
      console.warn('Could not auto-save before detection:', saveErr.message);
    }

    console.log("Starting clone detection...");
    return await handleNiCadExecution(this);
  }

  /**
   * NiCad's XML <source> elements only carry {file, startline, endline} metadata.
   * The RAG agent and LLM prompts expect each clone to carry its actual source code
   * as `.content`. Read each file slice from disk and attach it.
   */
  async enrichClonesWithSource(clones) {
    const out = [];
    for (const clone of clones) {
      const meta = clone.$ || {};
      const filePath = meta.file;
      const startLine = parseInt(meta.startline, 10) || 1;
      const endLine = parseInt(meta.endline, 10) || startLine;
      let content = clone.content;
      if (!content && filePath) {
        try {
          const text = await fs.readFile(filePath, 'utf8');
          const lines = text.split('\n');
          content = lines.slice(startLine - 1, endLine).join('\n');
        } catch (err) {
          console.warn(`Could not read clone source ${filePath}: ${err.message}`);
          content = '';
        }
      }
      out.push({ ...clone, content: content || '' });
    }
    return out;
  }

  async handleOpenFile(message) {
    const { file, line, endline } = message;
    if (!file) return;
    
    try {
      const fileUri = vscode.Uri.file(file);
      const document = await vscode.workspace.openTextDocument(fileUri);
      const editor = await vscode.window.showTextDocument(document);
      
      if (line) {
        const position = new vscode.Position(line - 1, 0);
        const endPosition = endline ? 
          new vscode.Position(endline - 1, 0) : 
          position;
        
        editor.selection = new vscode.Selection(position, endPosition);
        editor.revealRange(
          new vscode.Range(position, endPosition),
          vscode.TextEditorRevealType.InCenter
        );
      }
    } catch (error) {
      console.error('Error opening file:', error);
      vscode.window.showErrorMessage(`Could not open file: ${file}`);
    }
  }

  updateWebview(html) {
    if (this.webviewView) {
      this.webviewView.webview.html = html;
    }
  }

  /**
   * Save detected clones for later use
   */
  getLastDetectedClones() {
    return this.lastDetectedClones || [];
  }
  
  /**
   * Send selected clones to the Refactoring Assistant
   */
  async sendToRefactoringAssistant(sources) {
    try {
      if (!Array.isArray(sources) || sources.length === 0) {
        vscode.window.showWarningMessage('No clones selected to send to Refactoring Assistant.');
        return;
      }

      const enriched = await this.enrichClonesWithSource(sources);
      this.lastDetectedClones = enriched;

      vscode.window.showInformationMessage('Sending clones to Refactoring Assistant...');

      await vscode.commands.executeCommand('extension.sendToRefactoringAssistant', enriched);

    } catch (error) {
      console.error('Error sending to Refactoring Assistant:', error);
      vscode.window.showErrorMessage(`Error sending to Refactoring Assistant: ${error.message}`);
    }
  }
}

module.exports = { CloneDetectionProvider };