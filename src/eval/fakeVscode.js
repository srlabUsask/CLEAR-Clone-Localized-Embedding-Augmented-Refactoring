// Minimal vscode stub for headless eval. Just enough surface that the
// refactoring agent's modules load without throwing.
module.exports = {
  workspace: {
    workspaceFolders: [],
    getConfiguration: () => ({ get: (k, def) => def, update: async () => {} }),
    fs: { stat: async () => { throw new Error('not implemented in eval stub'); } }
  },
  window: {
    showInformationMessage: () => {},
    showWarningMessage: () => {},
    showErrorMessage: (m) => console.error('[vscode.window.showErrorMessage]', m),
    withProgress: (_opts, fn) => fn({ report: () => {} }),
    createOutputChannel: (name) => ({
      append: (s) => process.stdout.write(s),
      appendLine: (s) => console.log(`[${name}]`, s),
      show: () => {},
      hide: () => {},
      dispose: () => {},
      clear: () => {}
    })
  },
  Uri: { file: (p) => ({ fsPath: p }) },
  extensions: { getExtension: () => null },
  ProgressLocation: { Notification: 1 }
};
