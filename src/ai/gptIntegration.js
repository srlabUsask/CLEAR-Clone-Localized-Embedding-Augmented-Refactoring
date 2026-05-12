// OpenAI (GPT) integration. Mirrors the Ollama integration in shape so the
// refactoringAgent can swap providers transparently.
//
//   • Accepts customPrompt — the agent's RAG-augmented prompt flows through
//     intact (the previous version dropped it on the floor because the
//     parameter wasn't declared).
//   • Asks for response_format json_object — OpenAI's structured-output mode
//     forces the response to be valid JSON. The prompt mentions JSON, which
//     is OpenAI's only requirement for json_object mode.
//   • Routes parsing through the shared parseLLMJson helper.
//   • Returns the canonical suggestion array.

const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const { OpenAI } = require('openai');
const { getCurrentFolder } = require('../utils/utils');
const { parseLLMJson, asSuggestionArray, normalizeSuggestionRow, extractReasoning } = require('./jsonExtractor');
const { logRequest, logResponse } = require('./llmTrace');

let openai;
let lastGptResult = null;

async function openAiIntegration(sourcesArray, apiKey, _shouldReplace, customPrompt = null) {
  if (!apiKey) {
    vscode.window.showErrorMessage('OpenAI API key not found. Run the setup wizard or set it in Settings.');
    return null;
  }
  if (!openai) {
    openai = new OpenAI({ apiKey });
  }

  if (!Array.isArray(sourcesArray) || sourcesArray.length === 0) {
    vscode.window.showErrorMessage('No clone sources provided to GPT.');
    return null;
  }

  const workspace = getCurrentFolder();
  const allSnippets = [];

  // Build the snippet list. Prefer pre-attached .content (the agent
  // enriches clones from disk). Fall back to reading from the workspace.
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

  // OpenAI's json_object mode wraps output in an object — so we ask for the
  // suggestions to be the value of a "suggestions" key. The shared
  // asSuggestionArray helper unwraps that on parse.
  const prompt = customPrompt || `You are a code refactoring assistant. Refactor these near-duplicate code snippets to reduce redundancy by applying ONE refactoring from Fowler's catalog (Extract Method, Pull Up Method, Parameterize Method, Form Template Method, Replace Conditional with Polymorphism, Substitute Algorithm, Extract Class, Replace Method with Method Object).

Output a JSON object with a "suggestions" array. No prose outside the JSON.

Schema:
{
  "suggestions": [
    {
      "file": "<file path as given in input>",
      "startline": <integer>,
      "endline": <integer>,
      "replacement": "<new code; use \\n for newlines>",
      "refactoringKind": "<exact name from the catalog above>",
      "explanation": "<one sentence>"
    }
  ]
}

Snippets to refactor:
${formattedSnippets}`;

  const config = vscode.workspace.getConfiguration('nicad');
  const model = config.get('openaiModel', 'gpt-4o-mini');

  // JSON Schema for guaranteed-shape OpenAI structured output.
  // strict:true means the model is constrained at the sampler level to
  // emit only JSON matching this schema — no parsing fragility, no
  // markdown fences, no half-formed responses. Includes an optional
  // top-level `reasoning` field so chain-of-thought content survives
  // the structural constraint (lives inside the JSON instead of as
  // prose preamble).
  const SUGGESTION_SCHEMA = {
    name: 'refactoring_suggestions',
    strict: true,
    schema: {
      type: 'object',
      additionalProperties: false,
      required: ['suggestions'],
      properties: {
        reasoning: {
          type: 'string',
          description: 'Optional short reasoning for the refactor — surfaced in the UI as "Why this refactor". Empty string if none.'
        },
        suggestions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['file', 'startline', 'endline', 'replacement', 'refactoringKind', 'explanation'],
            properties: {
              file: { type: 'string' },
              startline: { type: 'integer', minimum: 1 },
              endline: { type: 'integer', minimum: 1 },
              replacement: { type: 'string', description: 'Drop-in replacement code; use \\n for newlines.' },
              refactoringKind: { type: 'string' },
              explanation: { type: 'string' }
            }
          }
        }
      }
    }
  };

  return await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: 'GPT is analyzing the clones...',
    cancellable: false
  }, async () => {
    let raw;
    try {
      // GPT-4o family supports strict json_schema. GPT-3.5 / older
      // models don't — fall back to the legacy json_object mode for
      // those. Detect by model name.
      const supportsStrictSchema = /^(?:gpt-4o|gpt-4-turbo-2024-04-09|o1|o3|o4)/i.test(model) ||
                                    /^gpt-4\.\d/i.test(model);
      const responseFormat = supportsStrictSchema
        ? { type: 'json_schema', json_schema: SUGGESTION_SCHEMA }
        : { type: 'json_object' };
      // Append a small note to the prompt telling the model to populate
      // the optional `reasoning` field so CoT-style explanations survive
      // the JSON constraint. (Free-form CoT prose preamble can't coexist
      // with strict mode.)
      const augmentedPrompt = supportsStrictSchema
        ? prompt + '\n\nIMPORTANT: emit ONLY a JSON object matching the schema. Put any chain-of-thought reasoning into the optional top-level "reasoning" field (one short paragraph) rather than emitting it as prose. The final code suggestions go into the "suggestions" array.'
        : prompt;

      const traceCtx = logRequest({
        provider: 'openai',
        model,
        endpoint: 'sdk:chat.completions.create',
        options: { temperature: 0.1, max_tokens: 4000, response_format: supportsStrictSchema ? 'json_schema(strict)' : 'json_object' },
        prompt: augmentedPrompt
      });

      const response = await openai.chat.completions.create({
        model,
        messages: [{ role: 'user', content: augmentedPrompt }],
        response_format: responseFormat,
        temperature: 0.1,
        max_tokens: 4000
      });
      raw = response.choices[0].message.content || '';
      logResponse(traceCtx, { raw, usage: response.usage || null });
    } catch (err) {
      vscode.window.showErrorMessage(`OpenAI API Error: ${err.message}`);
      console.error(err);
      return null;
    }

    const parsed = parseLLMJson(raw);
    let suggestions = asSuggestionArray(parsed).map(normalizeSuggestionRow).filter(Boolean);

    if (suggestions.length === 0) {
      console.warn('GPT returned no usable suggestion rows. Raw output:\n', raw);
      vscode.window.showWarningMessage('GPT returned no usable refactoring suggestions. Try again or switch model.');
      return [];
    }

    // Reasoning extraction has two paths now:
    //   - Strict json_schema mode: reasoning lives inside the JSON object
    //     under the optional top-level `reasoning` field. We pluck it
    //     from the parsed object before suggestion-array unwrapping.
    //   - Legacy / non-strict mode: reasoning is prose preamble before
    //     the <<<JSON>>> sentinel; extractReasoning() pulls it out.
    let reasoning = null;
    try {
      const parsedRaw = JSON.parse(raw);
      if (parsedRaw && typeof parsedRaw.reasoning === 'string' && parsedRaw.reasoning.trim()) {
        reasoning = parsedRaw.reasoning;
      }
    } catch (_) { /* not pure JSON; fall through to sentinel extraction */ }
    if (!reasoning) reasoning = extractReasoning(raw);
    if (reasoning) {
      suggestions = suggestions.map(s => ({ ...s, reasoning }));
    }

    lastGptResult = suggestions;
    // Live trace (CLEAR LLM Trace channel) is the single source of
    // truth for what was sent + what came back; no separate per-provider
    // output channel.
    return suggestions;
  });
}

// Apply a parsed suggestion array as a WorkspaceEdit. Kept here for
// backwards compatibility; the modern apply path goes through
// refactoringAssistantProvider.applyRefactoring which handles diff preview.
async function applyGptEdit(parsedReplacements) {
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
  vscode.window.showInformationMessage('Code replaced with GPT refactor.');
}

function getLastGptResult() {
  return lastGptResult;
}

module.exports = { openAiIntegration, applyGptEdit, getLastGptResult };
