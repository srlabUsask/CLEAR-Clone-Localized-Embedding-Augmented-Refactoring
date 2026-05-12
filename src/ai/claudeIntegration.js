// Anthropic Claude integration. Mirrors the Ollama and GPT integrations so
// the refactoringAgent can swap providers transparently.
//
// Claude doesn't have an OpenAI-style json_object response_format flag, but
// modern Claude models (3+) follow format instructions reliably when the
// system prompt is direct. We rely on the same shared parseLLMJson +
// asSuggestionArray + normalizeSuggestionRow helpers to handle whatever
// shape comes back.

const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const { getCurrentFolder } = require('../utils/utils');
const { parseLLMJson, asSuggestionArray, normalizeSuggestionRow, extractReasoning } = require('./jsonExtractor');
const { logRequest, logResponse } = require('./llmTrace');

// Load the Anthropic SDK. We declare it in package.json as @anthropic-ai/sdk;
// the require is wrapped just to keep activation soft if the package was ever
// vendored away. No fallback to a non-existent "anthropic" package — that
// path was emitting a confusing error on every extension activation.
let Anthropic = null;
try {
  Anthropic = require('@anthropic-ai/sdk').Anthropic;
} catch (err) {
  console.warn('Anthropic SDK not available — Claude provider disabled. Reason:', err.message);
}

let anthropic;
let lastClaudeResult = null;

/**
 * Find a good split point in a refactoring prompt for prompt-cache use.
 * The agent's prompts have a stable prefix (system instructions, Fowler
 * catalog, refactoring rules) and a volatile suffix (the clones, the
 * "now answer" section). Splitting at the first occurrence of
 * "## CLONES", "## CODE TO REFACTOR", or "## YOUR ANSWER" keeps the
 * stable prefix cacheable across requests in the session.
 *
 * Returns { stable, volatile, cacheable }. cacheable=false means the
 * prompt is too short to benefit from caching (Anthropic requires the
 * cache block be ≥1024 tokens) — caller should send the original
 * prompt as a single user message.
 */
function splitForCaching(prompt) {
  if (typeof prompt !== 'string') return { stable: '', volatile: '', cacheable: false };
  const markers = ['\n## CLONES', '\n## CODE TO REFACTOR', '\n## CLONES TO REFACTOR'];
  let idx = -1;
  for (const m of markers) {
    const i = prompt.indexOf(m);
    if (i > 0 && (idx < 0 || i < idx)) idx = i;
  }
  if (idx < 0) return { stable: '', volatile: prompt, cacheable: false };
  const stable = prompt.slice(0, idx).trimEnd();
  const volatile = prompt.slice(idx).trimStart();
  // Anthropic minimum cacheable block: 1024 tokens for Sonnet/Opus,
  // 2048 for Haiku. We use ~3.5 chars/token as a rough estimate. Below
  // 1024 tokens (≈3500 chars) skip caching — the overhead of a cache
  // miss isn't worth it.
  const approxTokens = Math.ceil(stable.length / 3.5);
  return { stable, volatile, cacheable: approxTokens >= 1024 };
}

async function anthropicIntegration(sourcesArray, apiKey, customPrompt = null) {
  if (!Anthropic) {
    vscode.window.showErrorMessage('Anthropic SDK is not available. Run `npm install @anthropic-ai/sdk` and reload.');
    return null;
  }
  if (!apiKey) {
    vscode.window.showErrorMessage('Anthropic API key not found. Run the setup wizard or set it in Settings.');
    return null;
  }
  if (!anthropic) {
    try {
      anthropic = new Anthropic({ apiKey });
    } catch (error) {
      vscode.window.showErrorMessage(`Could not initialize Claude client: ${error.message}`);
      return null;
    }
  }

  if (!Array.isArray(sourcesArray) || sourcesArray.length === 0) {
    vscode.window.showErrorMessage('No clone sources provided to Claude.');
    return null;
  }

  const workspace = getCurrentFolder();
  const allSnippets = [];

  for (const src of sourcesArray) {
    let snippet = src.content;
    if (!snippet && workspace && src.$ && src.$.file) {
      try {
        const basename = path.basename(workspace);
        const filePath = path.join(workspace, src.$.file.replace(new RegExp(`^.*?${basename}/`), ''));
        const fileContent = await fs.readFile(filePath, 'utf8');
        const lines = fileContent.split('\n');
        snippet = lines.slice(src.$.startline - 1, src.$.endline).join('\n');
      } catch (_) {
        if (vscode.window?.showWarningMessage) {
          vscode.window.showWarningMessage(`Could not read: ${src.$.file}`);
        }
      }
    }
    if (snippet) {
      allSnippets.push({
        file: src.$ && src.$.file,
        startline: src.$ ? parseInt(src.$.startline, 10) : null,
        endline: src.$ ? parseInt(src.$.endline, 10) : null,
        content: snippet
      });
    }
  }

  if (allSnippets.length === 0) {
    vscode.window.showErrorMessage('No code could be read from clone sources.');
    return null;
  }

  const formattedSnippets = allSnippets.map(s =>
    `// File: ${s.file}, Lines: ${s.startline}-${s.endline}\n${s.content}`
  ).join('\n\n');

  const prompt = customPrompt || `You are a code refactoring assistant. Refactor these near-duplicate code snippets to reduce redundancy by applying ONE refactoring from Fowler's catalog (Extract Method, Pull Up Method, Parameterize Method, Form Template Method, Replace Conditional with Polymorphism, Substitute Algorithm, Extract Class, Replace Method with Method Object).

Output ONLY a JSON array. No prose, no markdown, no code fences.

Schema:
[
  {
    "file": "<file path as given in input>",
    "startline": <integer>,
    "endline": <integer>,
    "replacement": "<new code; use \\n for newlines, escape inner quotes with \\">,
    "refactoringKind": "<exact name from the catalog above>",
    "explanation": "<one sentence>"
  }
]

Snippets to refactor:
${formattedSnippets}`;

  const config = vscode.workspace.getConfiguration('nicad');
  let model = config.get('anthropicModel', 'claude-sonnet-4-6');
  // Anthropic retired claude-3-opus-20240229 and claude-3-haiku-20240307 on
  // 2026-01-05; users with these saved get a 404 without this fallback.
  // Map them to a current model in the same tier and warn once per session
  // rather than failing the request.
  const RETIRED = {
    'claude-3-opus-20240229':  'claude-opus-4-7',
    'claude-3-haiku-20240307': 'claude-haiku-4-5-20251001'
  };
  if (RETIRED[model]) {
    const replacement = RETIRED[model];
    vscode.window.showWarningMessage(
      `Anthropic deprecated ${model} on 2026-01-05. CLEAR is using ${replacement} for this request — please update nicad.anthropicModel in your settings to silence this warning.`
    );
    console.warn(`[CLEAR] mapping retired Anthropic model ${model} → ${replacement}`);
    model = replacement;
  }
  const timeout = (config.get('timeout', 300) || 300) * 1000;

  // Split the incoming prompt into a stable prefix (system instructions
  // + Fowler refactoring catalog) and a volatile suffix (the specific
  // clones to refactor + the answer instructions). The prefix is the
  // SAME across every refactoring request in the session, which is
  // exactly what Anthropic's prompt cache wants. Tagging it
  // `cache_control: ephemeral` produces a 5-min server-side cache; on
  // hit, the prefix tokens cost ~10% of a fresh prompt.
  //
  // Split point: we look for the first "## CLONES" / "## CODE TO REFACTOR"
  // header — that's where the per-call content begins in every prompt
  // template the agent generates (CoT, single-function, agentic-execute).
  // If we can't find a split point or the prefix is shorter than
  // Anthropic's 1024-token minimum, we fall back to a single uncached
  // user message (no caching, but still works).
  const { stable, volatile, cacheable } = splitForCaching(prompt);

  return await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: 'Claude is analyzing the clones...',
    cancellable: false
  }, async () => {
    let raw;
    let usage = null;
    try {
      // Build the message structure. When cacheable, the system param
      // carries the stable prefix as a single block with cache_control;
      // the user content is just the volatile per-request piece. When
      // not cacheable, fall back to the legacy single-block user message.
      const requestBody = {
        model,
        max_tokens: 4000,
        stream: false
      };
      if (cacheable) {
        requestBody.system = [
          { type: 'text', text: stable, cache_control: { type: 'ephemeral' } }
        ];
        requestBody.messages = [{ role: 'user', content: volatile }];
      } else {
        requestBody.messages = [{ role: 'user', content: prompt }];
      }
      const traceCtx = logRequest({
        provider: 'anthropic',
        model,
        endpoint: 'sdk:messages.create',
        options: { max_tokens: 4000, cacheable, system_block_chars: cacheable ? stable.length : 0 },
        prompt
      });

      const apiPromise = anthropic.messages.create(requestBody);
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`Claude request timed out after ${timeout / 1000} seconds`)), timeout)
      );
      const response = await Promise.race([apiPromise, timeoutPromise]);
      raw = response.content?.[0]?.text || '';
      usage = response.usage || null;
      logResponse(traceCtx, { raw, usage });
    } catch (err) {
      vscode.window.showErrorMessage(`Anthropic API Error: ${err.message}`);
      console.error(err);
      return null;
    }

    const parsed = parseLLMJson(raw);
    let suggestions = asSuggestionArray(parsed).map(normalizeSuggestionRow).filter(Boolean);

    if (suggestions.length === 0) {
      console.warn('Claude returned no usable suggestion rows. Raw output:\n', raw);
      vscode.window.showWarningMessage('Claude returned no usable refactoring suggestions. Try again or switch model.');
      return [];
    }

    // Pull the chain-of-thought reasoning preamble (Steps 1-5) so the UI
    // can render it under "Why this refactor". Null in non-CoT mode.
    const reasoning = extractReasoning(raw);
    if (reasoning) {
      suggestions = suggestions.map(s => ({ ...s, reasoning }));
    }

    lastClaudeResult = suggestions;
    // Live trace channel (CLEAR LLM Trace) is the single source of
    // truth for what was sent + what came back, including cache stats.
    return suggestions;
  });
}

async function applyClaudeEdit(parsedReplacements) {
  const workspace = getCurrentFolder();
  const edit = new vscode.WorkspaceEdit();
  for (const r of parsedReplacements) {
    if (!r || !r.file || !r.replacement) continue;
    const basename = path.basename(workspace);
    const filePath = path.join(workspace, r.file.replace(new RegExp(`^.*?${basename}/`), ''));
    const uri = vscode.Uri.file(filePath);
    const start = new vscode.Position((parseInt(r.startline, 10) || 1) - 1, 0);
    const end = new vscode.Position(parseInt(r.endline, 10) || 1, 0);
    const newText = r.replacement.replace(/\\n/g, '\n');
    edit.replace(uri, new vscode.Range(start, end), newText);
  }
  await vscode.workspace.applyEdit(edit);
  vscode.window.showInformationMessage('Code replaced with Claude refactor.');
}

function getLastClaudeResult() {
  return lastClaudeResult;
}

module.exports = { anthropicIntegration, applyClaudeEdit, getLastClaudeResult };
