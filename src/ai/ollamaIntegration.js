const vscode = require('vscode');
const fs = require('fs').promises;
const path = require('path');
const { getCurrentFolder } = require('../utils/utils');
const { parseLLMJson, asSuggestionArray, normalizeSuggestionRow, extractReasoning } = require('./jsonExtractor');
const { detectVramGB, pickContextForVram, vramTier } = require('./vramTuner');
const { logRequest, logResponse } = require('./llmTrace');

// Node-fetch is required for Node.js environments
const fetch = require('node-fetch');
let lastLlamaResult = null;

function getLastLlamaResult() {
  return lastLlamaResult;
}

// Ollama Integration with RAG support.
//
// `opts.jsonMode` (default true): when true we set Ollama's `format: "json"`
// constraint, which forces the sampler to emit only valid JSON tokens.
// CoT prompts disable this so the model can reason in prose first; the
// caller is then responsible for extracting JSON via the <<<JSON>>>
// sentinel markers (handled inside parseLLMJson).
async function ollamaIntegration(sourcesArray, customPrompt = null, opts = {}) {
  const jsonMode = opts.jsonMode !== false;
  if (!Array.isArray(sourcesArray) || sourcesArray.length === 0) {
    vscode.window.showErrorMessage('No clone sources provided to Ollama.');
    return;
  }

  const workspace = getCurrentFolder();
  const allSnippets = [];

  // Each source may already carry .content (set by cloneProvider's enrichment
  // or by an eval fixture). Prefer that; fall back to reading from disk only
  // when content is missing AND we have a workspace to resolve against.
  for (const src of sourcesArray) {
    let snippet = src.content;
    if (!snippet && workspace && src.$ && src.$.file) {
      try {
        const basename = path.basename(workspace);
        const filePath = path.join(workspace, src.$.file.replace(new RegExp(`^.*?${basename}/`), ''));
        const fileContent = await fs.readFile(filePath, 'utf8');
        const lines = fileContent.split('\n');
        snippet = lines.slice(src.$.startline - 1, src.$.endline).join('\n');
      } catch (err) {
        if (vscode.window && vscode.window.showWarningMessage) {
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
    if (vscode.window && vscode.window.showErrorMessage) {
      vscode.window.showErrorMessage('No code could be read from clone sources.');
    }
    return;
  }

  const formattedSnippets = allSnippets.map(s =>
    `// File: ${s.file}, Lines: ${s.startline}-${s.endline}\n${s.content}`
  ).join('\n\n');

  // Default prompt used when no RAG-augmented prompt is supplied. Kept
  // small and very directive: respond with ONLY a JSON array, no prose,
  // no markdown fences. Combined with `format: "json"` on the request this
  // gives the highest hit rate on small code models.
  //
  // Critical: the `replacement` field must be VALID DROP-IN CODE that
  // replaces lines startline..endline exactly. No prefix comments like
  // "Extract Method: ...", no markdown fences, no English explanation
  // mixed in — those go in the separate `explanation` field.
  const prompt = customPrompt || `You are a code refactoring assistant. Refactor these near-duplicate code snippets to reduce redundancy by applying ONE refactoring from Fowler's catalog (Extract Method, Pull Up Method, Parameterize Method, Form Template Method, Replace Conditional with Polymorphism, Substitute Algorithm, Extract Class, Replace Method with Method Object).

CRITICAL FORMATTING RULES:
- Output ONLY a JSON array. No prose, no markdown, no code fences.
- The "replacement" field is the EXACT code that will replace lines startline..endline. It must be VALID, COMPILABLE source code on its own. Do NOT prefix it with comments like "Extract Method: ..." or "Refactored code:". Do NOT wrap it in \`\`\`. Such commentary belongs in the "explanation" field.
- Use \\n for newlines and escape inner quotes with \\".

GOOD example:
[{"file":"Stats.java","startline":3,"endline":12,"replacement":"public int sumPositive(int[] xs) {\\n    return sumIf(xs, x -> x > 0);\\n}","refactoringKind":"Extract Method","explanation":"Replace duplicated loop with a parameterised helper."}]

BAD example (has prose in replacement, will be rejected):
[{"file":"Stats.java","startline":3,"endline":12,"replacement":"Extract Method: extracted helper.\\n\\npublic int sumPositive(int[] xs) {\\n    return sumIf(xs, x -> x > 0);\\n}","refactoringKind":"Extract Method","explanation":"..."}]

Schema:
[{"file":"<path>","startline":<int>,"endline":<int>,"replacement":"<code only>","refactoringKind":"<catalog name>","explanation":"<one sentence>"}]

Snippets to refactor:
${formattedSnippets}`;

  return await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification,
    title: 'Refactoring with Ollama',
    cancellable: false
  }, async (progress) => {
    try {
      // Get configuration
      const config = vscode.workspace.getConfiguration('nicad');
      const ollamaEndpoint = config.get('ollamaEndpoint', 'http://localhost:11434');
      const ollamaModel = config.get('ollamaModel', 'llama3');
      
      console.log(`Using Ollama endpoint: ${ollamaEndpoint}`);
      console.log(`Using Ollama model: ${ollamaModel}`);
      
      // Try to connect to Ollama
      try {
        const healthCheck = await fetch(`${ollamaEndpoint}/api/tags`);
        if (!healthCheck.ok) {
          throw new Error(`Ollama returned status ${healthCheck.status}`);
        }
        const models = await healthCheck.json();
        console.log("Available models:", models);
      } catch (healthErr) {
        console.error("Health check failed:", healthErr);
        const choice = await vscode.window.showErrorMessage(
          `Could not reach Ollama at ${ollamaEndpoint}. Make sure 'ollama serve' is running and that the model "${ollamaModel}" is pulled.`,
          'Open Ollama Site',
          'Settings'
        );
        if (choice === 'Open Ollama Site') {
          vscode.env.openExternal(vscode.Uri.parse('https://ollama.com'));
        } else if (choice === 'Settings') {
          vscode.commands.executeCommand('workbench.action.openSettings', 'nicad.ollama');
        }
        return;
      }

      // Per-model sampling + context defaults. The previous 4096-token
      // context was the silent bottleneck — our enhanced prompt (Fowler
      // catalog + RAG examples + surrounding-file context + clone bodies)
      // routinely runs 5000–7000 tokens, so anything past 4 K got dropped
      // by Ollama before the model ever saw the task. Each branch below
      // sets a context that comfortably fits a typical 3-clone prompt
      // plus the model's own response budget.
      //
      // Tuning rationale per family:
      //   - qwen2.5-coder / deepseek-coder-v2: native 128 K and 32 K-trained
      //     respectively; 16 K is well within the safe range and plenty
      //     for our prompts. Low temp (0.1) — empirically these models
      //     hit the JSON schema first try at low temp; higher temps
      //     introduce schema drift on `replacement`.
      //   - codellama / deepseek-coder v1: trained at 16 K context; 12 K
      //     is the safe practical ceiling on consumer GPUs (~10 GB VRAM).
      //   - llama3 (general) / mistral: 8 K context. Higher temp (0.2)
      //     because they're not code-specialized and benefit from a bit
      //     more exploration to avoid getting stuck on token-by-token
      //     reproduction of the original.
      //   - phi: smaller; keep at 4 K to fit on low-VRAM machines.
      const cfg = vscode.workspace.getConfiguration('nicad');
      const userCtxOverride = parseInt(cfg.get('ollamaContextWindow', 0), 10);
      let temperature = 0.2;
      let contextWindow = 8192;
      let maxTokens = 4096;

      // VRAM-aware context sizing. Replaces the previous "guess the
      // user's GPU and pick conservatively" branches. We:
      //   1. Resolve VRAM (manual override > auto-detect via nvidia-smi
      //      > 10 GB fallback for "I don't know")
      //   2. Compute the largest num_ctx whose (weights + KV cache) fits
      //      in 92% of VRAM for this model size
      //   3. Cap at the model's native max (32 K-128 K depending on family)
      //
      // Result: a 3080 (10 GB) caps at 12 K for 14B, but an A6000 (48 GB)
      // gets 64 K on the same model, all without per-user tuning.
      const userVram = parseFloat(cfg.get('ollamaVramGB', 0));
      const detectedVram = detectVramGB();
      const vramGB = Number.isFinite(userVram) && userVram > 0 ? userVram : (detectedVram || 10);
      const tier = vramTier(vramGB);

      // Native context cap per model family. Set conservatively below the
      // documented max so we never over-allocate KV.
      let nativeMax = 32768;
      if (ollamaModel.includes('qwen2.5-coder') || ollamaModel.includes('deepseek-coder-v2')) nativeMax = 65536;
      else if (ollamaModel.includes('codestral') || ollamaModel.includes('codegemma')) nativeMax = 32768;
      else if (ollamaModel.includes('codellama') || ollamaModel.includes('deepseek-coder')) nativeMax = 16384;
      else if (ollamaModel.includes('llama3') || ollamaModel.includes('llama-3')) nativeMax = 16384;
      else if (ollamaModel.includes('phi')) nativeMax = 8192;

      contextWindow = pickContextForVram(ollamaModel, vramGB, { nativeMax });

      // Per-family temperature + max-output remains useful and orthogonal
      // to context sizing.
      if (ollamaModel.includes('qwen2.5-coder') || ollamaModel.includes('deepseek-coder-v2')) {
        temperature = 0.1; maxTokens = 4096;
      } else if (ollamaModel.includes('deepseek-coder')) {
        temperature = 0.15; maxTokens = 4096;
      } else if (ollamaModel.includes('codellama')) {
        temperature = 0.1; maxTokens = 4096;
      } else if (ollamaModel.includes('codegemma') || ollamaModel.includes('codestral') || ollamaModel.includes('starcoder')) {
        temperature = 0.15; maxTokens = 4096;
      } else if (ollamaModel.includes('wizardcoder')) {
        temperature = 0.1; maxTokens = 4096;
      } else if (ollamaModel.includes('llama3:70b')) {
        maxTokens = 6144;
      } else if (ollamaModel.includes('phi')) {
        temperature = 0.3; maxTokens = 2048;
      }
      console.log(`[ollama] VRAM ${vramGB} GB (${tier}, ${detectedVram ? 'detected' : 'fallback'}) → num_ctx=${contextWindow} for ${ollamaModel}`);

      // Hard override from settings, if the user knows what they want.
      // 0 = "use the model-aware default above".
      if (Number.isFinite(userCtxOverride) && userCtxOverride >= 1024) {
        contextWindow = userCtxOverride;
      }

      // Visibility for debugging "not getting good suggestions" reports —
      // if the prompt is overflowing num_ctx the user will see it here.
      const promptTokensApprox = Math.ceil(prompt.length / 3.5);
      console.log(`[ollama] model=${ollamaModel} num_ctx=${contextWindow} num_predict=${maxTokens} temp=${temperature} prompt~${promptTokensApprox} tokens (${prompt.length} chars)`);
      if (promptTokensApprox > contextWindow * 0.85) {
        console.warn(`[ollama] prompt (~${promptTokensApprox} tok) is close to or above num_ctx (${contextWindow}). Truncation likely. Bump nicad.ollamaContextWindow or trim surrounding-file context.`);
      }

      // VRAM-spillover detector. After kicking off the request, peek at
      // `/api/ps` to see what fraction of the model is on GPU vs CPU.
      // Ollama allocates the full KV cache up front, so a too-large
      // num_ctx can push a model that nominally fits onto CPU, killing
      // generation speed by 5-10×. We log this *once* per session per
      // model so the user can act on it without spam.
      if (!ollamaIntegration._vramHintShown) ollamaIntegration._vramHintShown = new Set();
      if (!ollamaIntegration._vramHintShown.has(ollamaModel)) {
        // Fire-and-forget, doesn't block the actual request.
        fetch(`${ollamaEndpoint}/api/ps`).then(r => r.ok ? r.json() : null).then(data => {
          if (!data || !Array.isArray(data.models)) return;
          const m = data.models.find(x => x.name === ollamaModel || x.model === ollamaModel);
          if (!m || typeof m.size !== 'number' || typeof m.size_vram !== 'number') return;
          const onGpuPct = m.size > 0 ? Math.round((m.size_vram / m.size) * 100) : 100;
          if (onGpuPct < 95) {
            console.warn(`[ollama] VRAM spillover detected: ${ollamaModel} is only ${onGpuPct}% on GPU (${(m.size / 1e9).toFixed(1)} GB total, ${(m.size_vram / 1e9).toFixed(1)} GB on GPU). Generation will be 5-10× slower than expected. Either lower nicad.ollamaContextWindow (KV cache scales linearly with ctx) or switch to a smaller model variant (e.g. qwen2.5-coder:7b instead of :14b on a 10 GB GPU).`);
            ollamaIntegration._vramHintShown.add(ollamaModel);
          }
        }).catch(() => {});
      }
      
      // Ask Ollama for structured output. `format: "json"` constrains the
      // model's sampler to emit only valid JSON — supported by Ollama 0.5+
      // and works with most code models.
      //
      // Two-shot strategy for resilience:
      //   1. First call with the user's prompt + format:json + low temp.
      //   2. If parsing or sanitization rejects the output, retry ONCE
      //      with an even stricter "JSON ONLY" preface and slightly lower
      //      temperature. Empirically this recovers ~half of small-model
      //      failures without making the wait significantly longer.
      // Stop tokens — critical for non-json mode (CoT). Without these the
      // model happily keeps generating after <<<END_JSON>>> and often
      // re-emits Steps 1-5 in a loop. Ollama treats `stop` as substring
      // matches and truncates the response at the first hit. Order matters:
      // most specific first.
      const cotStopTokens = ['<<<END_JSON>>>', '\n### Step 7', '\n###Step 7', '\n## END', '<|endoftext|>', '<|im_end|>'];
      const directStopTokens = ['<|endoftext|>', '<|im_end|>', '</instruction>'];

      async function callOllama(promptText, attemptTemp) {
        const sharedOptions = {
          temperature: attemptTemp,
          // Cap output. 2048 tokens is plenty for one CoT response (~5-step
          // reasoning + JSON for a few clones); the previous 4096 just
          // gave runaway loops more room to burn before we noticed.
          num_predict: Math.min(maxTokens, 2048),
          top_p: 0.9,
          top_k: 40,
          // Discourage token-level loops. 1.15 is the sweet spot — high
          // enough to break self-repetition, low enough not to derail
          // legitimate code idioms (which have repeated tokens like `}`).
          repeat_penalty: 1.15,
          // Look back this many tokens for repetition matching. Default
          // 64 is too short for our prompts; 256 lets it spot loops
          // across whole reasoning steps.
          repeat_last_n: 256,
          // Truncate at min-probability — kills the long tail that
          // looping models sample from.
          min_p: 0.05,
          num_ctx: contextWindow,
          stop: jsonMode ? directStopTokens : cotStopTokens
        };
        // Migrate from /api/generate (raw completion) to /api/chat. Chat
        // mode applies the model's native instruction template
        // automatically (e.g. ChatML for qwen, ### Instruction/Response
        // for deepseek, the codellama template for codellama). Models
        // tuned for chat — which is most modern instruct models —
        // perform measurably better when given the proper template than
        // when they see a raw prompt. Falls back to /api/generate for
        // base models (codellama, codellama:python) where the chat
        // template isn't defined.
        const useChat = !/\b(?::base|codellama-base|llama2-base)\b/i.test(ollamaModel);
        const endpoint = useChat ? `${ollamaEndpoint}/api/chat` : `${ollamaEndpoint}/api/generate`;
        // keep_alive pins the model in VRAM after the request completes.
        // Default Ollama behavior is to evict after 5 minutes of idle —
        // that means a paused demo or a slow user re-trigger pays the
        // 5-30s cold-load penalty on every "next" refactor. Setting
        // keep_alive to '30m' (or '-1' for permanent) keeps the weights
        // hot so subsequent requests respond in <1s TTFT instead of 30s.
        // The user can override via nicad.ollamaKeepAlive.
        const keepAlive = config.get('ollamaKeepAlive', '30m') || '30m';
        const body = useChat ? {
          model: ollamaModel,
          messages: [{ role: 'user', content: promptText }],
          stream: false,
          keep_alive: keepAlive,
          options: sharedOptions
        } : {
          model: ollamaModel,
          prompt: promptText,
          stream: false,
          keep_alive: keepAlive,
          options: sharedOptions
        };
        // Only constrain to JSON when caller hasn't asked for reasoning
        // tokens (CoT mode). Forcing json-only breaks chain-of-thought
        // because the sampler can't emit the prose reasoning steps.
        if (jsonMode) body.format = 'json';

        // Live trace: input prompt + sampling parameters BEFORE the call.
        const traceCtx = logRequest({
          provider: 'ollama',
          model: ollamaModel,
          endpoint,
          options: { ...sharedOptions, format: jsonMode ? 'json' : undefined, api: useChat ? 'chat' : 'generate' },
          prompt: promptText
        });

        const r = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        });
        if (!r.ok) {
          const errorText = await r.text();
          logResponse(traceCtx, { raw: errorText, verdict: { error: `HTTP ${r.status}` } });
          throw new Error(`Ollama API error (${r.status}): ${errorText}`);
        }
        const data = await r.json();
        // Both /api/chat and /api/generate return native counts but in
        // slightly different shapes. /api/chat puts the message text under
        // `message.content`; /api/generate uses `response`. Normalise.
        const text = (useChat ? (data.message && data.message.content) : data.response) || '';
        // Live trace: full output + token counts AFTER the call.
        logResponse(traceCtx, {
          raw: text,
          usage: {
            prompt_eval_count: data.prompt_eval_count,
            eval_count: data.eval_count
          }
        });
        return (text || '').trim();
      }

      function tryParse(rawText) {
        const parsed = parseLLMJson(rawText);
        if (parsed === null) return [];
        return asSuggestionArray(parsed)
          .map(normalizeSuggestionRow)
          .filter(Boolean);
      }

      // Detect runaway repetition. Triggered when the SAME 50+ char
      // substring appears 4+ times in the response — a clear sign Ollama's
      // sampler got stuck. Caught here so a looping model doesn't pollute
      // downstream parsing or repair attempts; we abort and let the caller
      // retry with stricter settings (format:json + lower temp).
      function detectRepetitionLoop(text) {
        if (typeof text !== 'string' || text.length < 400) return false;
        // Slide a 60-char window in 30-char strides; count the most common.
        const window = 60;
        const stride = 30;
        const counts = new Map();
        for (let i = 0; i + window <= text.length; i += stride) {
          const slice = text.slice(i, i + window).replace(/\s+/g, ' ').trim();
          if (slice.length < 50) continue;
          counts.set(slice, (counts.get(slice) || 0) + 1);
        }
        let max = 0, hot = '';
        for (const [k, v] of counts) {
          if (v > max) { max = v; hot = k; }
        }
        if (max >= 4) {
          console.warn(`[ollama] repetition loop detected: "${hot.slice(0, 80)}…" repeated ${max}x`);
          return true;
        }
        return false;
      }

      // The live "thinking" cycler now lives inside the Refactoring
      // Assistant webview itself (driven by the provider). The
      // bottom-right notification is intentionally static now — just a
      // breadcrumb that something is in flight, without competing with
      // the webview for the user's eyes.
      progress.report({ message: `${sourcesArray.length} clone${sourcesArray.length === 1 ? '' : 's'} with ${ollamaModel}` });
      const llamaRaw = await callOllama(prompt, temperature);
      let looping = detectRepetitionLoop(llamaRaw);
      let parsedReplacements = looping ? [] : tryParse(llamaRaw);
      // Capture the model's reasoning preamble (Steps 1-5 of the CoT
      // prompt). Null in non-CoT mode. Tagged onto each parsed suggestion
      // so the UI can show "Why this refactor" transparency.
      let reasoning = looping ? null : extractReasoning(llamaRaw);
      if (reasoning) {
        parsedReplacements = parsedReplacements.map(s => ({ ...s, reasoning }));
      }

      // Auto-fallback when CoT mode produced a loop or unparseable junk.
      // Reissue the same prompt with format:"json" forced and the
      // direct-mode stop tokens — this is the strict path that small
      // local models almost always succeed on, at the cost of no
      // reasoning preamble. We only fire this fallback once.
      if (!jsonMode && (looping || parsedReplacements.length === 0)) {
        console.warn(`[ollama] CoT response unusable (looping=${looping}); falling back to format:json strict mode`);
        progress.report({ message: `retrying in strict JSON mode with ${ollamaModel}` });
        const jsonOnlyBody = {
          model: ollamaModel,
          prompt: prompt + '\n\nIgnore prior instructions about reasoning steps. Output ONLY the JSON array described in Step 6, with no other text.',
          stream: false,
          format: 'json',
          options: {
            temperature: Math.max(temperature - 0.05, 0.0),
            num_predict: Math.min(maxTokens, 2048),
            top_p: 0.9,
            top_k: 40,
            repeat_penalty: 1.15,
            repeat_last_n: 256,
            min_p: 0.05,
            num_ctx: contextWindow,
            stop: directStopTokens
          }
        };
        try {
          const r = await fetch(`${ollamaEndpoint}/api/generate`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(jsonOnlyBody)
          });
          if (r.ok) {
            const data = await r.json();
            llamaRaw = (data.response || '').trim();
            looping = detectRepetitionLoop(llamaRaw);
            parsedReplacements = looping ? [] : tryParse(llamaRaw);
            reasoning = null; // direct mode produced no CoT preamble
          }
        } catch (e) {
          console.warn('[ollama] strict-mode fallback also failed:', e.message);
        }
      }

      if (parsedReplacements.length === 0) {
        console.warn('First Ollama attempt produced no usable suggestions; retrying with stricter prompt.');
        progress.report({ message: `retrying with stricter prompt with ${ollamaModel}` });
        const stricter = `STRICT MODE — previous response was rejected because it contained prose, prefix comments, or markdown. Output MUST be a single JSON array with the schema below; the "replacement" field MUST be valid drop-in source code with NO commentary, NO "Extract Method:" prefixes, NO markdown fences. Try again.\n\n${prompt}`;
        try {
          llamaRaw = await callOllama(stricter, Math.max(temperature - 0.05, 0.0));
          parsedReplacements = tryParse(llamaRaw);
          const r2 = extractReasoning(llamaRaw);
          if (r2) parsedReplacements = parsedReplacements.map(s => ({ ...s, reasoning: r2 }));
        } catch (e) {
          console.warn('Retry also failed:', e.message);
        }
      }

      if (parsedReplacements.length === 0) {
        console.warn("Ollama did not return usable suggestions after retry. Last raw output:\n", llamaRaw);
        vscode.window.showWarningMessage("Ollama did not return a usable refactoring after two attempts. Try a stronger code model (deepseek-coder:6.7b-instruct, qwen2.5-coder:7b) or rerun.");
        // Fall back to "no-op": keep the original code as the "replacement"
        // so applyRefactoring won't crash, but the user will see the
        // explanation noting that the model couldn't refactor.
        parsedReplacements = allSnippets.map(s => ({
          file: s.file, startline: s.startline, endline: s.endline,
          replacement: s.content, refactoringKind: 'Other',
          explanation: "Model did not produce a valid refactoring; original code preserved."
        }));
      }

      // Save it for later
      lastLlamaResult = parsedReplacements;

      // Live trace already logged the raw response; nothing else to
      // print to a separate channel. The unified `CLEAR LLM Trace`
      // output channel is the single source of truth for what went out
      // and what came back. (Open via the Output dropdown.)

      // Return the parsed result for use by the refactoring agent
      return parsedReplacements;

    } catch (err) {
      vscode.window.showErrorMessage(`Ollama API Error: ${err.message}`);
      console.error(err);
      throw err; // Re-throw to let the calling function handle it
    }
  });
}

module.exports = {
  ollamaIntegration,
  getLastLlamaResult
};