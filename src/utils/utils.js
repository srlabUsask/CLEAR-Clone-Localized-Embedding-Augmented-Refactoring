// Enhanced Utility Functions
const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const { exec } = require('child_process');
const { promisify } = require('util');

// Constants
const SELECT_DIRECTORY_OPTIONS = {
  canSelectFiles: false,
  canSelectFolders: true,
  canSelectMany: false,
  openLabel: 'Select NiCad Directory',
  title: 'Select NiCad Directory'
};

const COMMANDS = {
  HANDLE_DIR_SELECT: 'handleDirectorySelect',
  HANDLE_DIR_CONTINUE: 'handleDirectoryContinue',
  UPDATE_DIRECTORY: 'handleUpdateDirectory',
  OPEN_FILE: 'openFile',
  HANDLE_RETR_KEY: 'handleRetrieveKey',
  CHAT_GPT: 'chatGpt',
  CHAT_CLAUDE: 'chatClaude',
  CHAT_OLLAMA: 'chatOllama',
  APPLY_REFACTOR: 'applyRefactor',
  UPDATE_PROGRESS: 'updateProgress',
  SHOW_ERROR: 'showError',
  EXPORT_RESULTS: 'exportResults',
  PROVIDE_FEEDBACK: 'provideFeedback',
  ANALYZE_CLONES: 'analyzeClones',
  EXPLAIN_REFACTORING: 'explainRefactoring',
  SHOW_SUGGESTIONS: 'showSuggestions',
  UPDATE_SETTINGS: 'updateSettings',
  SHOW_LOADING: 'showLoading',
  SHOW_EXPLANATION: 'showExplanation'
};

// Enhanced exec function with proper promise handling
const execAsync = promisify(exec);

// Helper functions
const execShell = async (cmd, cwd, timeout = 300000) => {
  try {
    const { stdout, stderr } = await execAsync(cmd, { cwd, timeout });
    return stdout || stderr;
  } catch (error) {
    console.error(`Exec error: ${error.message}`);
    // Add more context to the error
    error.cmd = cmd;
    error.cwd = cwd;
    throw error;
  }
};

const ensureArray = (item) => {
  if (!item) return [];
  return Array.isArray(item) ? item : [item];
};

const escapeHtml = (unsafe) => {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
};

const getCurrentFolder = () => {
  if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
    return vscode.workspace.workspaceFolders[0].uri.fsPath;
  }
  return null;
};

async function goToLine(fileUri, lineNumber, endline) {
  try {
    const document = await vscode.workspace.openTextDocument(fileUri);
    const editor = await vscode.window.showTextDocument(document);
    
    const position = new vscode.Position(lineNumber - 1, 0);
    const endPosition = new vscode.Position(endline - 1, document.lineAt(endline - 1).text.length);
    
    editor.selection = new vscode.Selection(position, endPosition);
    editor.revealRange(
      new vscode.Range(position, endPosition),
      vscode.TextEditorRevealType.InCenter
    );
  } catch (error) {
    console.error('Error opening file:', error);
    vscode.window.showErrorMessage(`Could not open file: ${fileUri.fsPath}`);
    throw error; // Re-throw for better error handling
  }
}

// Enhanced error handling
class ExtensionError extends Error {
  constructor(message, code, context = {}) {
    super(message);
    this.name = 'ExtensionError';
    this.code = code;
    this.context = context;
    Error.captureStackTrace(this, ExtensionError);
  }
  
  toString() {
    return `[${this.code}] ${this.message}`;
  }
}

// Progress tracking
class ProgressTracker {
  constructor(webview) {
    this.webview = webview;
    this.stages = [
      'Preparing workspace',
      'Running NiCad analysis',
      'Parsing results',
      'Generating report'
    ];
    this.currentStage = 0;
  }
  
  nextStage(message) {
    this.currentStage++;
    this.webview.postMessage({
      command: COMMANDS.UPDATE_PROGRESS,
      stage: this.currentStage,
      total: this.stages.length,
      message: message || this.stages[this.currentStage - 1]
    });
  }
  
  update(percentage, message) {
    this.webview.postMessage({
      command: COMMANDS.UPDATE_PROGRESS,
      stage: this.currentStage,
      total: this.stages.length,
      percentage: Math.min(100, Math.max(0, percentage)),
      message: message || this.stages[this.currentStage - 1]
    });
  }
  
  complete(message) {
    this.webview.postMessage({
      command: COMMANDS.UPDATE_PROGRESS,
      stage: this.stages.length,
      total: this.stages.length,
      percentage: 100,
      message: message || 'Completed'
    });
  }
  
  error(message) {
    this.webview.postMessage({
      command: COMMANDS.SHOW_ERROR,
      message: message
    });
  }
}

// (detectFileLanguage was removed — RefactoringAgent.detectLanguageFromFile
// is the single source of truth and returns NiCad-compatible language codes
// `{atl,c,cs,java,php,py,rb,rs,sol,swift,wsdl}`.)

// Project type detection
async function detectProjectType() {
  const workspace = getCurrentFolder();
  if (!workspace) return null;
  
  try {
    // Look for package.json
    try {
      const packageJsonPath = path.join(workspace, 'package.json');
      const packageJsonContent = await fs.readFile(packageJsonPath, 'utf8');
      const packageJson = JSON.parse(packageJsonContent);
      
      if (packageJson.dependencies?.react) return 'react';
      if (packageJson.dependencies?.['@angular/core']) return 'angular';
      if (packageJson.dependencies?.vue) return 'vue';
      if (packageJson.dependencies?.express) return 'node';
      if (packageJson.dependencies?.next) return 'nextjs';
      
      return 'javascript';
    } catch (e) {
      // No package.json or error reading it
    }
    
    // Look for pom.xml
    try {
      const pomPath = path.join(workspace, 'pom.xml');
      await fs.access(pomPath);
      return 'java-maven';
    } catch (e) {
      // No pom.xml
    }
    
    // Look for build.gradle
    try {
      const gradlePath = path.join(workspace, 'build.gradle');
      await fs.access(gradlePath);
      return 'java-gradle';
    } catch (e) {
      // No build.gradle
    }
    
    // Look for requirements.txt / pyproject.toml / setup.py
    for (const f of ['requirements.txt', 'pyproject.toml', 'setup.py']) {
      try {
        await fs.access(path.join(workspace, f));
        return 'python';
      } catch (e) { /* try next */ }
    }

    // Look for C / C++ build files (Makefile, CMakeLists.txt, *.c/*.cpp).
    // NiCad's C extractor handles C and approximates C++.
    for (const f of ['CMakeLists.txt', 'Makefile', 'configure.ac', 'configure']) {
      try {
        await fs.access(path.join(workspace, f));
        return 'c';
      } catch (e) { /* try next */ }
    }

    return null;
  } catch (error) {
    console.error('Error detecting project type:', error);
    return null;
  }
}

// General error messages
const ERROR_MESSAGES = {
  NICAD_NOT_FOUND: "NiCad installation not found. Please verify the installation path.",
  XML_PARSE_ERROR: "Unable to parse clone detection results. Try running detection again.",
  WORKSPACE_ERROR: "No workspace is currently open. Please open a project folder.",
  API_KEY_MISSING: "API key is missing. Please provide a valid API key in the settings.",
  TIMEOUT_ERROR: "Clone detection timed out. Try increasing the timeout in settings or analyzing a smaller codebase.",
  FILE_NOT_FOUND: "File not found. The file may have been moved or deleted.",
  UNSUPPORTED_LANGUAGE: "This language is not supported by NiCad."
};

/**
 * Generate a unique ID for refactoring suggestions
 */
function generateSuggestionId() {
  return `suggestion-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

/**
 * Format code diffs for visualization
 */
function formatCodeDiff(original, refactored) {
  // This is a simple implementation that could be enhanced with a proper diff algorithm
  return {
    original,
    refactored,
    changes: countDifferences(original, refactored)
  };
}

/**
 * Count the differences between two code snippets
 */
function countDifferences(str1, str2) {
  const lines1 = str1.split('\n');
  const lines2 = str2.split('\n');
  
  let added = 0;
  let removed = 0;
  let modified = 0;
  
  // Very simple diff count
  if (lines1.length > lines2.length) {
    removed = lines1.length - lines2.length;
  } else if (lines2.length > lines1.length) {
    added = lines2.length - lines1.length;
  }
  
  const minLength = Math.min(lines1.length, lines2.length);
  for (let i = 0; i < minLength; i++) {
    if (lines1[i] !== lines2[i]) {
      modified++;
    }
  }
  
  return { added, removed, modified };
}

module.exports = {
  SELECT_DIRECTORY_OPTIONS,
  COMMANDS,
  execAsync,
  execShell,
  ensureArray,
  escapeHtml,
  getCurrentFolder,
  goToLine,
  ExtensionError,
  ProgressTracker,
  detectProjectType,
  ERROR_MESSAGES,
  generateSuggestionId,
  formatCodeDiff,
  countDifferences
};
