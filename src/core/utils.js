const vscode = require('vscode');
const { exec } = require('child_process');
const path = require('path');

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
  APPLY_REFACTOR: 'applyRefactor'
};

// Helper functions
const execShell = (cmd, cwd) => {
  return new Promise((resolve, reject) => {
    exec(cmd, { cwd }, (error, stdout, stderr) => {
      if (error) {
        console.error(`exec error: ${error}`);
        reject(error);
        return;
      }
      resolve(stdout || stderr);
    });
  });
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
  }
}

module.exports = {
  SELECT_DIRECTORY_OPTIONS,
  COMMANDS,
  execShell,
  ensureArray,
  escapeHtml,
  getCurrentFolder,
  goToLine
};