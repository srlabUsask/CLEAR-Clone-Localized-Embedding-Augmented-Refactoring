// Enhanced Extension Entry Point
const vscode = require('vscode');
const path = require('path');
const { CloneDetectionProvider } = require('../ui/cloneProvider');
const { RefactoringAssistantProvider } = require('../ui/refactoringAssistantProvider');
const { RefactoringAgent } = require('../rag/refactoringAgent');
const { CodeKnowledgeBase } = require('../rag/knowledgeBase/knowledgeBase');
const { VectorStore } = require('../rag/vectorStore/vectorStore');
const { ExtensionError, detectProjectType } = require('../utils/utils');
const { setNiCadDirectory, validateNiCadInstallation } = require('./nicadIntegration');

// Debounce function to prevent excessive executions
function debounce(func, wait) {
  let timeout;
  return function executedFunction(...args) {
    const later = () => {
      clearTimeout(timeout);
      func(...args);
    };
    clearTimeout(timeout);
    timeout = setTimeout(later, wait);
  };
}

/**
 * Warm up the configured local-Ollama models by issuing a tiny request
 * to each. After this returns the model weights are loaded in VRAM and
 * subsequent refactoring calls have <1s time-to-first-token instead of
 * the 5-30s cold-load penalty. No-op if the active provider isn't
 * Ollama. Called both at extension activation (when nicad.ollamaAutoWarmup
 * is true) and via the explicit "CLEAR: Warm Up Local Model" command.
 */
async function runOllamaWarmup(opts = {}) {
  const cfg = vscode.workspace.getConfiguration('nicad');
  const provider = cfg.get('modelProvider', 'openai');
  if (provider !== 'ollama') {
    if (opts.explicit) {
      vscode.window.showInformationMessage(`Provider is "${provider}", not ollama — nothing to warm up.`);
    }
    return;
  }
  const endpoint = cfg.get('ollamaEndpoint', 'http://localhost:11434');
  const chatModel = cfg.get('ollamaModel', 'qwen2.5-coder:7b');
  const embedModel = cfg.get('ollamaEmbeddingModel', 'nomic-embed-text');
  const keepAlive = cfg.get('ollamaKeepAlive', '30m') || '30m';
  const fetch = require('node-fetch');

  const warm = async (name, body, path) => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${endpoint}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!r.ok) {
        console.warn(`[warmup] ${name}: HTTP ${r.status}`);
        return null;
      }
      // Drain the response so the request fully completes.
      await r.json().catch(() => null);
      return Date.now() - t0;
    } catch (err) {
      console.warn(`[warmup] ${name}:`, err.message);
      return null;
    }
  };

  const tasks = [];
  // Chat model: 1-token generate keeps the warm-up call cheap.
  tasks.push(warm('chat ' + chatModel, {
    model: chatModel,
    messages: [{ role: 'user', content: 'warm' }],
    stream: false,
    keep_alive: keepAlive,
    options: { num_predict: 1, temperature: 0 }
  }, '/api/chat'));
  if (embedModel) {
    tasks.push(warm('embed ' + embedModel, {
      model: embedModel,
      prompt: 'warm',
      keep_alive: keepAlive
    }, '/api/embeddings'));
  }
  if (opts.explicit) {
    await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification,
      title: `Warming up ${chatModel}${embedModel ? ' + ' + embedModel : ''}…`,
      cancellable: false
    }, async () => {
      const ms = await Promise.all(tasks);
      const total = Math.max(...ms.filter(x => x != null), 0);
      vscode.window.showInformationMessage(
        `Warmed up in ${(total / 1000).toFixed(1)}s. Models stay in VRAM for ${keepAlive}.`
      );
    });
  } else {
    // Background task: don't block activation.
    Promise.all(tasks).then((ms) => {
      const total = Math.max(...ms.filter(x => x != null), 0);
      console.log(`[warmup] background warmup done in ${(total / 1000).toFixed(1)}s; keep_alive=${keepAlive}`);
    });
  }
}

async function checkFirstRun(context) {
  const isFirstRun = !await context.globalState.get('nicadConfigured');
  if (isFirstRun) {
    console.log('First run detected, will show setup wizard');
    return true;
  }
  return false;
}

async function validateAndInitializeEnvironment(context) {
  const nicadDir = await context.globalState.get("nicadDirectory");
  
  if (nicadDir) {
    try {
      await validateNiCadInstallation(nicadDir);
      console.log('NiCad installation validated successfully');
      return true;
    } catch (error) {
      console.warn('NiCad validation failed:', error);
      vscode.window.showWarningMessage(`NiCad validation failed: ${error.message}`);
      return false;
    }
  }
  return false;
}

/**
 * Extension activation
 */
async function activate(context) {
  try {
    console.log('Activating CLEAR extension');

    // Initialize core components.
    //   storageUri       — per-workspace dir (embedding cache lives here)
    //   globalStorageUri — cross-workspace dir (learned refactorings live here)
    // Both can be undefined if the workspace has no storage path; fall back to ~/.clear/.
    const os = require('os');
    const workspaceStorageDir = (context.storageUri && context.storageUri.fsPath)
      || `${os.homedir()}/.clear/workspace-${path.basename(process.cwd())}`;
    const globalStorageDir = (context.globalStorageUri && context.globalStorageUri.fsPath)
      || `${os.homedir()}/.clear/global`;

    const refactoringAgent = new RefactoringAgent({ workspaceStorageDir, globalStorageDir, context });
    const provider = new CloneDetectionProvider(context, { refactoringAgent });
    const refactoringAssistantProvider = new RefactoringAssistantProvider(context, { workspaceStorageDir, globalStorageDir, refactoringAgent });
    
    // Check for first run
    const isFirstRun = await checkFirstRun(context);

    // Sync NiCad directory from globalState into nicadIntegration's module state
    const persistedNicadDir = await context.globalState.get('nicadDirectory');
    if (persistedNicadDir) {
      setNiCadDirectory(persistedNicadDir);
    }
    
    // Create extension state for tracking
    const extensionState = {
      initialized: false,
      ragInitialized: false,
      lastDetection: null,
      lastRefactoring: null,
      isFirstRun
    };
    
    // Initialize RAG components if enabled
    const config = vscode.workspace.getConfiguration('nicad');
    if (config.get('ragEnabled', true)) {
      vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: "Initializing AI components...",
        cancellable: false
      }, async (progress) => {
        try {
          await refactoringAgent.initialize();
          extensionState.ragInitialized = true;
          console.log('RAG components initialized successfully');
        } catch (error) {
          console.error('Error initializing RAG components:', error);
          vscode.window.showWarningMessage('AI components initialization failed. Some features may not work properly.');
        }
      });
    }
    
    // (JIT save-triggered detection is wired in jitDetection.js, registered below.)

    // Register commands
    context.subscriptions.push(
      vscode.window.registerWebviewViewProvider('CloneDetector', provider),
      vscode.window.registerWebviewViewProvider('RefactoringAssistant', refactoringAssistantProvider),
      
      // Add this command for testing Ollama connection
      vscode.commands.registerCommand('extension.testOllamaConnection', async () => {
        try {
          const config = vscode.workspace.getConfiguration('nicad');
          const endpoint = config.get('ollamaEndpoint', 'http://localhost:11434');
          
          vscode.window.showInformationMessage(`Testing connection to Ollama at ${endpoint}...`);
          
          const fetch = require('node-fetch');
          const response = await fetch(`${endpoint}/api/tags`);
          
          if (response.ok) {
            const data = await response.json();
            const modelCount = data.models?.length || 0;
            
            if (modelCount > 0) {
              const modelNames = data.models.map(m => m.name).join(', ');
              vscode.window.showInformationMessage(
                `Connection successful! Found ${modelCount} models: ${modelNames.slice(0, 100)}${modelNames.length > 100 ? '...' : ''}`
              );
              
              // Update UI if refactoring assistant is open
              if (refactoringAssistantProvider.webviewView) {
                refactoringAssistantProvider.webviewView.webview.postMessage({
                  command: 'ollamaConnectionStatus',
                  success: true,
                  modelCount: modelCount,
                  models: data.models.map(m => m.name)
                });
              }
            } else {
              vscode.window.showWarningMessage(`Connection successful, but no models found. Please install models using 'ollama pull model_name'`);
            }
          } else {
            vscode.window.showErrorMessage(`Connection failed: ${response.status} ${response.statusText}`);
            
            if (refactoringAssistantProvider.webviewView) {
              refactoringAssistantProvider.webviewView.webview.postMessage({
                command: 'ollamaConnectionStatus',
                success: false,
                error: `${response.status} ${response.statusText}`
              });
            }
          }
        } catch (error) {
          vscode.window.showErrorMessage(`Connection error: ${error.message}`);
          
          if (refactoringAssistantProvider.webviewView) {
            refactoringAssistantProvider.webviewView.webview.postMessage({
              command: 'ollamaConnectionStatus',
              success: false,
              error: error.message
            });
          }
        }
      }),
      
      vscode.commands.registerCommand('extension.openCloneDetector', () => {
        vscode.window.showInformationMessage('Clone detective opened!');
      }),

      vscode.commands.registerCommand('extension.resetSetup', async () => {
        await context.globalState.update('nicadConfigured', false);
        await context.globalState.update('nicadDirectory', undefined);
        vscode.window.showInformationMessage('CLEAR setup reset. Reopen the CLEAR view to re-run the wizard.');
        if (provider.webviewView) {
          await provider.showSetupWizard();
        }
      }),

      vscode.commands.registerCommand('extension.switchAIProvider', async () => {
        // Demo-friendly provider switcher: pick provider, then a sensible
        // default model for that provider. Stores both in user settings
        // immediately. The provider status bar item updates live.
        const provider = await vscode.window.showQuickPick(
          [
            { label: 'Anthropic', value: 'anthropic', description: 'Claude — best refactoring quality, fastest path to a clean demo (needs API key)' },
            { label: 'OpenAI',    value: 'openai',    description: 'GPT-4o family (needs API key)' },
            { label: 'Ollama',    value: 'ollama',    description: 'Local models — free, requires local Ollama server + a code model pulled' }
          ],
          { placeHolder: 'Select AI provider for refactoring suggestions' }
        );
        if (!provider) return;
        const cfg = vscode.workspace.getConfiguration('nicad');
        await cfg.update('modelProvider', provider.value, vscode.ConfigurationTarget.Global);

        // Suggest a model within the chosen provider so the user lands
        // on a sensible default without diving into Settings.
        let modelKey, modelOptions, currentModel;
        if (provider.value === 'anthropic') {
          modelKey = 'anthropicModel';
          currentModel = cfg.get(modelKey, 'claude-sonnet-4-6');
          modelOptions = [
            { label: 'claude-sonnet-4-6', description: 'recommended default — best quality/latency balance' },
            { label: 'claude-opus-4-7',   description: 'highest quality, slower + more expensive' },
            { label: 'claude-haiku-4-5-20251001', description: 'fastest, lower cost' }
          ];
        } else if (provider.value === 'openai') {
          modelKey = 'openaiModel';
          currentModel = cfg.get(modelKey, 'gpt-4o');
          modelOptions = [
            { label: 'gpt-4o',      description: 'recommended default' },
            { label: 'gpt-4o-mini', description: 'cheaper, faster, weaker' },
            { label: 'gpt-4-turbo', description: 'previous generation' }
          ];
        } else {
          modelKey = 'ollamaModel';
          currentModel = cfg.get(modelKey, 'qwen2.5-coder:7b');
          // Surface A6000-class options alongside the smaller picks.
          // On a 10 GB GPU the 32B/22B models will spill — the VRAM tuner
          // will drop num_ctx accordingly, but speed will suffer. The
          // descriptions hint at the speed/quality tradeoff so users can
          // pick the right one for their hardware.
          modelOptions = [
            { label: 'qwen2.5-coder:7b',     description: '5 GB · ~150 tok/s on A6000 · recommended for speed' },
            { label: 'qwen2.5-coder:14b',    description: '9 GB · ~80 tok/s on A6000 · balanced quality + speed' },
            { label: 'qwen2.5-coder:32b',    description: '19 GB · ~35 tok/s on A6000 · highest open-code quality' },
            { label: 'deepseek-r1:14b',      description: '9 GB · reasoning model · slow but thinks before answering · ~30s/refactor' },
            { label: 'deepseek-r1:32b',      description: '19 GB · reasoning model · best for hard refactorings · ~45s/refactor' },
            { label: 'deepseek-r1:70b',      description: '40 GB · reasoning model · just fits on A6000 · slowest but smartest' },
            { label: 'codestral:22b',        description: '13 GB · ~45 tok/s on A6000 · Mistral code model' },
            { label: 'deepseek-coder-v2:lite', description: '9 GB · MoE 16B/2.4B-active · fast even at 32K context' },
            { label: 'codellama:13b-instruct', description: '8 GB · older but well-tested baseline' }
          ];
        }
        const model = await vscode.window.showQuickPick(
          modelOptions,
          { placeHolder: `Pick a ${provider.label} model (current: ${currentModel})` }
        );
        if (model) {
          await cfg.update(modelKey, model.label, vscode.ConfigurationTarget.Global);
        }
        vscode.window.showInformationMessage(
          `CLEAR: switched to ${provider.label}${model ? ' (' + model.label + ')' : ''}.` +
          (provider.value !== 'ollama' ? ' Run "CLEAR: Set ' + provider.label + ' API Key" if you haven\'t already.' : '')
        );
      }),

      vscode.commands.registerCommand('extension.setAnthropicApiKey', async () => {
        const key = await vscode.window.showInputBox({
          prompt: 'Paste your Anthropic API key (starts with sk-ant-…). Stored securely in VS Code SecretStorage.',
          password: true,
          ignoreFocusOut: true,
          placeHolder: 'sk-ant-…'
        });
        if (!key) return;
        if (!key.startsWith('sk-ant-')) {
          const proceed = await vscode.window.showWarningMessage(
            'That doesn\'t look like an Anthropic key (expected sk-ant-… prefix). Save anyway?',
            'Save', 'Cancel'
          );
          if (proceed !== 'Save') return;
        }
        await context.secrets.store('anthropicApiKey', key.trim());
        vscode.window.showInformationMessage('Anthropic API key saved to VS Code SecretStorage.');
      }),

      vscode.commands.registerCommand('extension.setOpenAIApiKey', async () => {
        const key = await vscode.window.showInputBox({
          prompt: 'Paste your OpenAI API key (starts with sk-…). Stored securely in VS Code SecretStorage.',
          password: true,
          ignoreFocusOut: true,
          placeHolder: 'sk-…'
        });
        if (!key) return;
        await context.secrets.store('openaiApiKey', key.trim());
        vscode.window.showInformationMessage('OpenAI API key saved to VS Code SecretStorage.');
      }),

      vscode.commands.registerCommand('extension.warmupLocalModel', async () => {
        // Force-load the configured chat + embedding models into VRAM
        // by sending a minimal request to each. Ollama serves the
        // request normally, but with num_predict=1 the response is
        // quasi-instant and the model stays loaded for the full
        // keep_alive window after. Useful right before a demo so the
        // first real refactoring is warm.
        await runOllamaWarmup({ explicit: true });
      }),

      vscode.commands.registerCommand('extension.showLlmTrace', () => {
        // Reveals the unified CLEAR LLM Trace output channel — every
        // request + response across all three providers logged in one
        // place, with timestamps, sampling parameters, token counts.
        const { reveal } = require('../ai/llmTrace');
        reveal();
      }),

      vscode.commands.registerCommand('extension.toggleVerifier', async () => {
        const cfg = vscode.workspace.getConfiguration('nicad');
        const current = cfg.get('verifier.enabled', false);
        await cfg.update('verifier.enabled', !current, vscode.ConfigurationTarget.Global);
        const next = !current;
        vscode.window.showInformationMessage(
          `Compile verification ${next ? 'ON' : 'OFF'}.` +
          (next
            ? ' Suggestions will be parsed (and possibly repaired) before reaching the assistant view.'
            : ' Suggestions go straight to the assistant view; you compile-check manually.')
        );
        // The status bar item listens for config changes and updates
        // itself; nothing else to do here.
      }),

      vscode.commands.registerCommand('extension.resetKnowledgeBase', async () => {
        const choice = await vscode.window.showWarningMessage(
          'Clear all learned refactoring patterns? This cannot be undone.',
          { modal: true },
          'Clear'
        );
        if (choice !== 'Clear') return;
        try {
          const fsp = require('fs').promises;
          const learnedFile = require('path').join(globalStorageDir, 'learned.json');
          await fsp.writeFile(learnedFile, '[]', 'utf8');
          if (refactoringAgent.knowledgeBase) {
            refactoringAgent.knowledgeBase.records = [];
          }
          vscode.window.showInformationMessage('Knowledge base cleared.');
        } catch (err) {
          vscode.window.showErrorMessage(`Failed to clear knowledge base: ${err.message}`);
        }
      }),
      
      vscode.commands.registerCommand('extension.detectClones', async () => {
        try {
          const results = await provider.handleDetection();
          extensionState.lastDetection = new Date();
          vscode.window.showInformationMessage('Clone detection completed successfully');
          return results;
        } catch (error) {
          vscode.window.showErrorMessage(`Error detecting clones: ${error.message}`);
          throw error;
        }
      }),
      
      vscode.commands.registerCommand('extension.refactorClones', async (clones) => {
        try {
          if (!extensionState.ragInitialized) {
            await refactoringAgent.initialize();
            extensionState.ragInitialized = true;
          }
          
          const suggestions = await refactoringAgent.analyzeClones(clones || provider.getLastDetectedClones());
          extensionState.lastRefactoring = new Date();
          return suggestions;
        } catch (error) {
          vscode.window.showErrorMessage(`Error refactoring clones: ${error.message}`);
          throw error;
        }
      }),
      
      vscode.commands.registerCommand('extension.explainRefactoring', async (refactoring) => {
        try {
          // Display explanation in webview
          provider.showRefactoringExplanation(refactoring);
        } catch (error) {
          vscode.window.showErrorMessage(`Error explaining refactoring: ${error.message}`);
        }
      }),
      
      // Add command to provide feedback on refactoring
      vscode.commands.registerCommand('extension.provideFeedback', async (suggestionId, rating, comments) => {
        try {
          if (!extensionState.ragInitialized) {
            await refactoringAgent.initialize();
          }
          
          await refactoringAgent.saveUserFeedback(suggestionId, rating, comments);
          vscode.window.showInformationMessage('Thank you for your feedback!');
        } catch (error) {
          vscode.window.showErrorMessage(`Error saving feedback: ${error.message}`);
        }
      }),
      
      // Integration with other tools/extensions
      vscode.commands.registerCommand('extension.exportResults', async (format) => {
        try {
          await provider.exportResults(format || 'json');
        } catch (error) {
          vscode.window.showErrorMessage(`Error exporting results: ${error.message}`);
        }
      }),
      
      // Connect Clone Detector with Refactoring Assistant
      vscode.commands.registerCommand('extension.sendToRefactoringAssistant', async (clones) => {
        try {
          // Focus refactoring assistant view
          await vscode.commands.executeCommand('RefactoringAssistant.focus');
          
          // Send clones to the refactoring assistant for analysis
          if (refactoringAssistantProvider.webviewView) {
            // Show loading state immediately
            refactoringAssistantProvider.webviewView.webview.postMessage({
              command: 'showLoading',
              message: 'Analyzing clones...'
            });
            
            // Analyze clones directly without setTimeout
            try {
              await refactoringAssistantProvider.analyzeClones(clones);
            } catch (error) {
              // Print message and stack as separate plain strings so the
              // dev-tools console shows the full trace, not a collapsed
              // error-object summary.
              console.error('Error analyzing clones:', error && error.message);
              console.error('  stack:\n', error && error.stack);
              refactoringAssistantProvider.webviewView.webview.postMessage({
                command: 'analysisError',
                error: error.message
              });
              vscode.window.showErrorMessage(`Error analyzing clones: ${error.message}`);
            }
          } else {
            vscode.window.showErrorMessage('Refactoring Assistant view is not available');
          }
        } catch (error) {
          vscode.window.showErrorMessage(`Error sending to Refactoring Assistant: ${error.message}`);
        }
      }),
      
      // (Save-triggered JIT detection is wired below via JitDetector;
      // see [src/core/jitDetection.js].)
    );

    // Just-in-time clone detection: on save, run NiCad and surface clones
    // that include the saved file as inline diagnostics + status-bar count.
    const { JitDetector } = require('./jitDetection');
    const jitDetector = new JitDetector({ context, cloneProvider: provider });
    jitDetector.start();

    // Verifier toggle status bar item — clickable on/off indicator.
    // High priority numbers ensure the items aren't pushed off the
    // visible status bar by other extensions. Items show as soon as
    // activate() runs (now triggered by onStartupFinished); no need to
    // open the CLEAR panel first.
    const verifierStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1000);
    verifierStatus.command = 'extension.toggleVerifier';
    const refreshVerifierStatus = () => {
      const enabled = vscode.workspace.getConfiguration('nicad').get('verifier.enabled', false);
      verifierStatus.text = `$(${enabled ? 'check' : 'circle-slash'}) CLEAR Verify: ${enabled ? 'on' : 'off'}`;
      verifierStatus.tooltip = enabled
        ? 'Compile verification is ON — refactoring suggestions are parsed and possibly repaired before reaching the assistant view. Click to turn OFF for faster generation.'
        : 'Compile verification is OFF — refactoring suggestions go straight to the assistant view. Click to turn ON; see CLEAR Output for parse-rate diagnostics.';
      verifierStatus.show();
    };
    refreshVerifierStatus();

    // Provider status bar item — clickable to switch
    // (runs extension.switchAIProvider). High priority so VS Code keeps
    // it visible even when other extensions push for status-bar real
    // estate. Sits to the LEFT of the verifier toggle (lower priority
    // number = right of higher; we want provider to the left so it reads
    // naturally: provider · verifier).
    const providerStatus = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 1001);
    providerStatus.command = 'extension.switchAIProvider';
    const refreshProviderStatus = () => {
      const c = vscode.workspace.getConfiguration('nicad');
      const p = c.get('modelProvider', 'ollama');
      const model =
        p === 'anthropic' ? c.get('anthropicModel', 'claude-sonnet-4-6')
        : p === 'openai'  ? c.get('openaiModel', 'gpt-4o')
        :                    c.get('ollamaModel', 'qwen2.5-coder:7b');
      providerStatus.text = `$(symbol-namespace) CLEAR: ${p} (${model})`;
      providerStatus.tooltip = `Active AI provider for refactoring. Click to switch (or pick a different model). For demos, Anthropic produces noticeably better refactorings than local Ollama.`;
      providerStatus.show();
    };
    refreshProviderStatus();

    context.subscriptions.push(
      verifierStatus,
      providerStatus,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('nicad.verifier.enabled')) refreshVerifierStatus();
        if (
          e.affectsConfiguration('nicad.modelProvider') ||
          e.affectsConfiguration('nicad.anthropicModel') ||
          e.affectsConfiguration('nicad.openaiModel') ||
          e.affectsConfiguration('nicad.ollamaModel')
        ) refreshProviderStatus();
      })
    );
    
    // Setup telemetry if enabled
    if (config.get('telemetry', true)) {
      setupTelemetry(context);
    }
    
    // Force-create the LLM trace channel at activation so it appears in
    // the Output dropdown right away, not only after the first
    // refactoring. Includes a banner explaining the format. Cheap (one
    // string append); discoverability win is large.
    try {
      const { initialize: initLlmTrace } = require('../ai/llmTrace');
      initLlmTrace();
    } catch (_) {}

    // Run validation on NiCad installation
    validateEnvironment(context);

    // Auto-warmup the local Ollama model in the background. By the time
    // the user clicks Detect Clones → Refactor with AI, the chat +
    // embedding models are loaded in VRAM and the first refactoring has
    // sub-second TTFT instead of paying the 5-30s cold-load tax. This
    // is the single biggest perceived-speed win on local-LLM setups —
    // most "Anthropic feels faster than Ollama" reports actually come
    // down to first-call cold loads, not steady-state throughput.
    if (config.get('ollamaAutoWarmup', true)) {
      runOllamaWarmup().catch(err => console.warn('[warmup] failed:', err.message));
    }

    console.log('CLEAR extension activated successfully');
    extensionState.initialized = true;
    
  } catch (error) {
    console.error('Error activating CLEAR extension:', error);
    vscode.window.showErrorMessage(`Extension activation error: ${error.message}`);
  }
}

/**
 * Validate the environment and NiCad installation
 */
async function validateEnvironment(context) {
  const config = vscode.workspace.getConfiguration('nicad');
  const nicadDir = await context.globalState.get("nicadDirectory");
  
  if (nicadDir) {
    // Filesystem-only validation. NiCad's `nicad6` shell script does
    // `./scripts/NiCadPair` (relative path), so spawning it from any cwd
    // other than the install dir blows up — and there's no `--version`
    // flag anyway. validateNiCadInstallation() checks structure, the
    // executable bit on nicad6, and the presence of config/, systems/,
    // examples/, which is sufficient for a startup sanity check.
    try {
      await validateNiCadInstallation(nicadDir);
      console.log(`NiCad installation validated at ${nicadDir}`);
    } catch (error) {
      console.warn('NiCad validation failed:', error.message);
      vscode.window.showWarningMessage(`NiCad validation error: ${error.message}`);
    }
  }
  
  // Try to detect project type for auto-configuration
  try {
    const projectType = await detectProjectType();
    if (projectType && !context.workspaceState.get('projectTypeDetected')) {
      context.workspaceState.update('projectTypeDetected', true);
      context.workspaceState.update('detectedProjectType', projectType);
      
      console.log('Project type detected:', projectType);
      
      // Map detected project type to a NiCad language code (atl/c/cs/java/
      // php/py/rb/rs/sol/swift/wsdl). JS/TS projects have no NiCad extractor
      // so we don't auto-set them — the user can still pick one if they
      // expect to detect clones in non-JS portions of the workspace.
      let suggestedLanguage = null;
      switch (projectType) {
        case 'java-maven':
        case 'java-gradle':
          suggestedLanguage = 'java';
          break;
        case 'python':
          suggestedLanguage = 'py';
          break;
        case 'c':
          suggestedLanguage = 'c';
          break;
        // node/react/etc → no NiCad extractor; leave language unset.
      }

      if (suggestedLanguage) {
        const current = config.get('language');
        // Only override if the user hasn't already picked a language.
        if (!current || current === 'java' /* default */) {
          await config.update('language', suggestedLanguage, true);
          vscode.window.showInformationMessage(
            `Detected ${projectType} project. NiCad language set to: ${suggestedLanguage}`
          );
        }
      }
    }
  } catch (error) {
    console.error('Error detecting project type:', error);
  }
}

/**
 * Setup anonymous telemetry
 */
function setupTelemetry(context) {
  // This is a placeholder for telemetry implementation
  console.log('Telemetry enabled');
}

/**
 * Extension deactivation
 */
function deactivate() {
  // Clean up resources
  console.log('CLEAR extension deactivated');
}

module.exports = { activate, deactivate };
