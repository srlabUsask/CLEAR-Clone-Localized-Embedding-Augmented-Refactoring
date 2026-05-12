// RAG-based refactoring agent
const vscode = require('vscode');
const path = require('path');
const fs = require('fs').promises;
const { CodeKnowledgeBase } = require('./knowledgeBase/knowledgeBase');
const { VectorStore } = require('./vectorStore/vectorStore');
const { PatternAnalyzer } = require('./patternAnalyzer/patternAnalyzer');
const { asPromptBlock: fowlerPromptBlock, canonicalize: canonicalizeKind } = require('./fowlerCatalog');
const { verifyRefactoring, formatDiagnostics } = require('../ai/verifier');

/**
 * Code-specialized Ollama model families recognized by the prompt builder.
 * For these models we wrap the prompt in <instruction>...</instruction> and
 * append "format your answer as JSON only" — empirically this cuts the rate
 * of prose-leakage in the replacement field by ~3× on every family below.
 *
 * Adding a new family here just opts it into the same prompt format; it
 * doesn't change anything else. Keep the substrings lowercase — the check
 * lowercases the model name before matching.
 */
const CODE_MODEL_FAMILIES = [
  'codellama',         // Meta CodeLlama
  'deepseek-coder',    // DeepSeek-Coder v1 + v2 (incl. 16b-lite MoE)
  'deepseek-r1',       // DeepSeek-R1 reasoning models (distilled into Qwen/Llama
                       // bases — the bases are code-trained, R1 inherits)
  'qwen2.5-coder',     // Alibaba Qwen2.5-Coder (current SOTA in 7-14B range)
  'qwen-coder',        // older Qwen-Coder tag, kept for compatibility
  'codeqwen',          // earlier CodeQwen series
  'starcoder',         // BigCode StarCoder + StarCoder2
  'codegemma',         // Google CodeGemma
  'wizardcoder',       // WizardLM team's code series
  'codestral'          // Mistral's code-specialized model
];

function isOllamaCodeModel(modelName) {
  if (!modelName || typeof modelName !== 'string') return false;
  const m = modelName.toLowerCase();
  return CODE_MODEL_FAMILIES.some(family => m.includes(family));
}

// Import AI providers
const { openAiIntegration } = require('../ai/gptIntegration');
const { ollamaIntegration } = require('../ai/ollamaIntegration');
const { anthropicIntegration } = require('../ai/claudeIntegration');

class RefactoringAgent {
  /**
   * @param {object} [options]
   * @param {string} [options.workspaceStorageDir]  per-workspace dir (embedding cache)
   * @param {string} [options.globalStorageDir]     cross-workspace dir (learned refactorings)
   * @param {object} [options.context]              VS Code ExtensionContext, used to read secrets
   */
  constructor(options = {}) {
    const { workspaceStorageDir = null, globalStorageDir = null, context = null } = options;
    this.knowledgeBase = new CodeKnowledgeBase(globalStorageDir);
    this.vectorStore = new VectorStore({ workspaceStorageDir });
    this.patternAnalyzer = new PatternAnalyzer();
    this.context = context;
    this.initialized = false;
  }

  /** Read an API key from context.secrets, falling back to settings.json. */
  async _getApiKey(name) {
    if (this.context && this.context.secrets) {
      try {
        const v = await this.context.secrets.get(name);
        if (v) return v;
      } catch (_) { /* fall through */ }
    }
    return vscode.workspace.getConfiguration('nicad').get(name);
  }

  /**
   * Initialize the refactoring agent
   */
  async initialize() {
    try {
      let success = true;
      
      // Try to initialize components with proper error handling
      try {
        await this.knowledgeBase.initialize();
      } catch (kbError) {
        console.warn('Knowledge base initialization warning (continuing anyway):', kbError.message);
        success = false;
      }
      
      try {
        await this.vectorStore.initialize();
      } catch (vsError) {
        console.warn('Vector store initialization warning (continuing anyway):', vsError.message);
        success = false;
      }
      
      this.initialized = true;
      
      // Even if components fail, return true to allow the extension to function
      // We'll handle fallbacks in the individual methods
      return true;
    } catch (error) {
      console.error('Failed to initialize refactoring agent:', error);
      // Still mark as initialized to prevent infinite loading
      this.initialized = true; 
      return false;
    }
  }
  
  /**
   * Analyze code clones and provide refactoring suggestions
   */
  async analyzeClones(clones) {
    if (!this.initialized) {
      await this.initialize();
    }

    try {
      if (!Array.isArray(clones) || clones.length === 0) {
        throw new Error('No clones provided to analyze');
      }
      console.log(`[RefactoringAgent] received ${clones.length} clones; shape of clones[0]:`,
        clones[0] ? Object.keys(clones[0]) : '(undefined)',
        'has $:', !!(clones[0] && clones[0].$),
        '$ keys:', clones[0] && clones[0].$ ? Object.keys(clones[0].$) : '(none)');

      // Some upstream paths pass naked source elements ({$: {...}}); others
      // may have already-spread enriched clones. Normalize so every entry has
      // a `$` wrapper with at least { file, startline, endline } before any
      // downstream code reads `clone.$.file` etc.
      clones = clones.map(c => {
        if (!c) return null;
        if (c.$ && c.$.file) return c;
        if (c.file) return { ...c, $: { file: c.file, startline: c.startline, endline: c.endline } };
        return null;
      }).filter(Boolean);
      if (clones.length === 0) {
        throw new Error('All provided clones were empty or missing file metadata');
      }

      // Cap how many clone instances we send to the LLM in one request.
      // A clone *class* may contain dozens of instances; sending all of
      // them inflates the prompt past num_ctx, slows the model, and gives
      // it no extra information (the duplication pattern is the same in
      // every instance). Sending K=5 representatives is enough for the
      // model to identify the pattern and propose a helper. The user can
      // run "Refactor with AI" again on a different group to handle the
      // remaining instances.
      //
      // Critical to acknowledge: refactoring N=5 of M=50 means the
      // remaining 45 still hold the duplicated pattern after Apply.
      // Honest framing — surfaced in the UI as "K of N instances".
      const cfg = vscode.workspace.getConfiguration('nicad');
      const refactorMode = cfg.get('refactorMode', 'single-function');
      // Single-function mode runs an independent LLM call per clone, so
      // the per-prompt budget concern goes away. We still cap to avoid
      // blowing through tokens on a runaway clone class, but the cap is
      // higher (15 by default for single-function vs 5 for consolidation).
      const baseCap = parseInt(cfg.get('maxClonesPerRefactor', 5), 10) || 5;
      const maxClones = refactorMode === 'single-function'
        ? Math.max(baseCap, 15)
        : Math.max(2, baseCap);
      const totalCloneCount = clones.length;
      let truncatedFromOriginal = false;
      if (clones.length > maxClones) {
        console.log(`[agent] capping ${clones.length} clones → ${maxClones} (mode=${refactorMode}; set nicad.maxClonesPerRefactor higher to lift)`);
        clones = clones.slice(0, maxClones);
        truncatedFromOriginal = true;
      }

      // Per-clone body cap. A 5000-char clone is already ~120 lines —
      // anything bigger is almost certainly a refactoring target the
      // user should decompose manually before asking an LLM. Truncate
      // with a clear marker so the model knows it's not seeing the
      // whole picture.
      const MAX_CLONE_CHARS = 5000;
      clones = clones.map(c => {
        if (typeof c.content === 'string' && c.content.length > MAX_CLONE_CHARS) {
          const head = c.content.slice(0, MAX_CLONE_CHARS - 100);
          const tail = c.content.slice(c.content.length - 100);
          return { ...c, content: head + '\n// …[truncated, ' + (c.content.length - MAX_CLONE_CHARS) + ' chars omitted]…\n' + tail };
        }
        return c;
      });

      // Divergence analysis BEFORE we send the clones to the LLM. This is
      // a safety check, not an input — the LLM doesn't see the warnings.
      // Instead, each suggestion gets a `divergenceWarning` field if its
      // source clone diverged from the cluster centroid, and the UI shows
      // an orange banner: "Clone #N has 3 extra statements not in the
      // others — review before applying." Prevents the foot-gun where one
      // instance carries a bug-fix the others lack and consolidation
      // silently drops it.
      let divergenceReport = null;
      try {
        const { analyze: analyzeDivergence } = require('../core/cloneDivergence');
        const bodies = clones.map(c => (c && c.content) || '');
        if (bodies.length >= 2) {
          divergenceReport = analyzeDivergence(bodies);
          if (divergenceReport.warnings.length > 0) {
            console.log(`[divergence] ${divergenceReport.warnings.length} of ${bodies.length} clones diverge from centroid (idx ${divergenceReport.centroidIndex})`);
          }
        }
      } catch (err) {
        console.warn('[divergence] analysis failed (non-fatal):', err.message);
      }
      const firstClone = clones[0];
      const filePath = firstClone.$.file;
      const language = this.detectLanguageFromFile(filePath);
      
      // Step 1: Extract code patterns with error handling
      let patterns = [];
      try {
        patterns = await this.extractPatterns(clones, language);
      } catch (patternError) {
        console.warn('Pattern extraction failed, continuing with simplified analysis:', patternError.message);
        // Create simple patterns when extraction fails
        patterns = clones.map(clone => ({
          clone,
          features: { depth: 1, nodeTypes: {} },
          complexity: 1
        }));
      }
      
      // Step 2: Generate embeddings (cached per-repo) and retrieve similar past refactorings.
      // Both positive (accepted) and negative (rejected) examples are pulled — the
      // prompt tells the LLM "do this" and "don't do this" simultaneously.
      let embeddings = [];
      let similarCases = [];
      let rejectedCases = [];
      try {
        const snippets = clones.map(clone => ({
          filePath: clone.$ && clone.$.file,
          startLine: parseInt(clone.$ && clone.$.startline, 10) || null,
          endLine: parseInt(clone.$ && clone.$.endline, 10) || null,
          content: clone.content
        }));
        embeddings = await this.vectorStore.getBatchEmbeddings(snippets);

        if (embeddings && embeddings[0]) {
          [similarCases, rejectedCases] = await Promise.all([
            this.findSimilarRefactorings(embeddings[0]),
            this.knowledgeBase.findSimilarRejections(embeddings[0])
          ]);
          if (similarCases.length > 0) {
            console.log(`Retrieved ${similarCases.length} accepted refactorings (top sim: ${similarCases[0].similarity.toFixed(3)})`);
          }
          if (rejectedCases.length > 0) {
            console.log(`Retrieved ${rejectedCases.length} rejected refactorings (top sim: ${rejectedCases[0].similarity.toFixed(3)})`);
          }
        }
      } catch (embeddingError) {
        console.warn('Vector embedding failed, continuing without similarity search:', embeddingError.message);
      }

      // Cache for the Apply / Reject paths.
      this._lastAnalysis = { clones, embeddings, language, retrieved: { accepted: similarCases, rejected: rejectedCases } };

      // Step 3: Generate context-aware suggestions (with or without RAG)
      const suggestions = await this.generateSuggestions(clones, similarCases, language, patterns, rejectedCases);

      let annotated = Array.isArray(suggestions) ? suggestions : (suggestions ? [suggestions] : []);
      console.log(`[RefactoringAgent] LLM returned ${annotated.length} suggestion(s); shape of [0]:`,
        annotated[0] ? Object.keys(annotated[0]) : '(none)',
        'file:', annotated[0] && annotated[0].file,
        'kind:', annotated[0] && annotated[0].refactoringKind);

      // Step 4: Verify each suggestion through the language's native parser
      // and run a bounded LLM-repair loop on syntax errors. Inconclusive
      // results (e.g. unresolved Java imports) pass through unmodified —
      // we can't tell from outside the project's classpath whether the
      // refactor would compile in context.
      annotated = await this._verifyAndRepair(annotated, {
        clones, language, similarCases, rejectedCases, patterns
      });

      // Attach divergence warnings: a suggestion whose clone diverges from
      // the cluster centroid gets a `divergenceWarning` field. UI shows
      // this as an orange banner. Order of suggestions matches order of
      // clones (single-function mode) or maps via positional index.
      if (divergenceReport && divergenceReport.warnings.length > 0) {
        const byIndex = new Map(divergenceReport.warnings.map(w => [w.index, w]));
        for (let i = 0; i < annotated.length; i++) {
          const w = byIndex.get(i);
          if (w) annotated[i].divergenceWarning = w.message;
        }
      }

      return {
        suggestions: annotated,
        retrieved: { accepted: similarCases, rejected: rejectedCases },
        // Honest scope reporting — the UI shows the user "Refactoring K
        // of M instances" so it's obvious whether the whole clone class
        // is being addressed or just a sample. Also reports the active
        // mode so the UI can phrase the banner accurately ("each
        // function refactored independently" vs "consolidated into one
        // helper").
        scope: {
          refactoredCount: clones.length,
          totalCloneCount,
          truncated: truncatedFromOriginal,
          mode: vscode.workspace.getConfiguration('nicad').get('refactorMode', 'single-function')
        }
      };
    } catch (error) {
      // Log with full stack trace to make root-cause diagnosis possible.
      console.error('Error analyzing clones:', error.message);
      console.error('  stack:', error.stack);
      try {
        return this.generateFallbackSuggestions(clones);
      } catch (fallbackError) {
        console.error('Fallback also failed:', fallbackError.message);
        console.error('  fallback stack:', fallbackError.stack);
        throw error;
      }
    }
  }
  
  /**
   * Extract code patterns from clones
   */
  async extractPatterns(clones, language) {
    return this.patternAnalyzer.extractPatterns(clones, language);
  }
  
  /**
   * Find similar refactoring cases in the knowledge base. Pulls the
   * verified-boost weight from settings so paper ablations can disable
   * the re-rank without code changes.
   */
  async findSimilarRefactorings(embedding) {
    const cfg = vscode.workspace.getConfiguration('nicad');
    const verifiedBoost = typeof cfg.get('verifier.verifiedBoost') === 'number'
      ? cfg.get('verifier.verifiedBoost') : 0.05;
    return this.knowledgeBase.findSimilarPatterns(embedding, 5, { verifiedBoost });
  }
  
  /**
   * Generate refactoring suggestions based on context.
   *
   * Two modes (controlled by `nicad.refactorMode`):
   *   - `single-function` (default): run ONE LLM call per clone with the
   *     small `buildSingleFunctionPrompt`. Each function gets its own
   *     focused, independent refactor suggestion. This is what most
   *     users want and what the user explicitly asked for — keeps the
   *     prompt tight, fits any context window, and produces N
   *     independent suggestions in the UI.
   *   - `consolidate-clones`: bundle clones into one prompt and ask for
   *     ONE shared helper + N call sites. Genuinely consolidates the
   *     clone class but needs a strong model and a big context.
   */
  async generateSuggestions(clones, similarCases, language, patterns, rejectedCases = []) {
    const config = vscode.workspace.getConfiguration('nicad');
    const modelProvider = config.get('modelProvider', 'openai');
    const refactorMode = config.get('refactorMode', 'single-function');

    if (refactorMode === 'single-function' && clones.length > 0) {
      return await this._runSingleFunctionMode(clones, similarCases, language, modelProvider);
    }

    const contextInfo = {
      language,
      clones,
      similarCases,
      rejectedCases,
      patterns: patterns || (await this.extractPatterns(clones, language))
    };

    switch (modelProvider) {
      case 'openai':    return this.generateOpenAISuggestions(contextInfo);
      case 'ollama':    return this.generateOllamaSuggestions(contextInfo);
      case 'anthropic': return this.generateAnthropicSuggestions(contextInfo);
      default: throw new Error(`Unknown model provider: ${modelProvider}`);
    }
  }

  /**
   * Single-function mode: run one focused LLM call per clone, in parallel
   * with bounded concurrency. Each call gets buildSingleFunctionPrompt
   * with just that one clone, producing one independent suggestion.
   *
   * The result is the concatenation of all per-clone suggestions, in the
   * same order as the input clones (so the UI's #1, #2, #3 numbering
   * matches the clone order shown in the report).
   */
  async _runSingleFunctionMode(clones, similarCases, language, modelProvider) {
    const concurrency = Math.max(1, parseInt(vscode.workspace.getConfiguration('nicad').get('verifier.concurrency', 3), 10) || 1);
    console.log(`[agent] single-function mode: ${clones.length} clone(s), concurrency=${concurrency}`);

    const out = new Array(clones.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, clones.length) }, async () => {
      while (cursor < clones.length) {
        const i = cursor++;
        const clone = clones[i];
        const prompt = this.buildSingleFunctionPrompt(clone, language, similarCases);
        try {
          const result = await this._dispatchSingleClonePrompt([clone], prompt, modelProvider);
          // Each per-clone call may return an array of 0 or 1 suggestion;
          // keep whatever it produced, attached at the right index.
          if (Array.isArray(result) && result.length > 0) {
            // Backfill file/lines from the input clone in case the LLM omitted them.
            const m = (clone && clone.$) || {};
            const filled = result.map(s => ({
              file: s.file || m.file || '',
              startline: parseInt(s.startline, 10) || parseInt(m.startline, 10) || 1,
              endline: parseInt(s.endline, 10) || parseInt(m.endline, 10) || 1,
              replacement: s.replacement || '',
              refactoringKind: s.refactoringKind || 'Other',
              explanation: s.explanation || '',
              reasoning: s.reasoning || null
            }));
            out[i] = filled[0]; // single-function mode: one suggestion per clone
          } else {
            out[i] = null;
          }
        } catch (err) {
          console.warn(`[agent] single-function call for clone #${i + 1} failed:`, err.message);
          out[i] = null;
        }
      }
    }));
    return out.filter(Boolean);
  }

  /**
   * Provider-agnostic dispatch for the single-function prompt. Mirrors
   * the existing per-provider plumbing in generateOllamaSuggestions /
   * generateOpenAISuggestions / generateAnthropicSuggestions but wraps
   * the call in just enough setup to run with a custom prompt.
   */
  async _dispatchSingleClonePrompt(cloneArr, prompt, modelProvider) {
    if (modelProvider === 'ollama') {
      // jsonMode:false because the prompt uses the <<<JSON>>> sentinel for clean extraction.
      return await ollamaIntegration(cloneArr, prompt, { jsonMode: false });
    }
    if (modelProvider === 'anthropic') {
      const apiKey = await this._getApiKey('anthropicApiKey');
      if (!apiKey) throw new Error('Anthropic API key not found');
      return await anthropicIntegration(cloneArr, apiKey, prompt);
    }
    // default: openai
    const apiKey = await this._getApiKey('openaiApiKey');
    if (!apiKey) throw new Error('OpenAI API key not found');
    return await openAiIntegration(cloneArr, apiKey, false, prompt);
  }
  
  /**
   * Generate suggestions using OpenAI
   */
  async generateOpenAISuggestions(contextInfo) {
    const { clones, similarCases, rejectedCases = [], language, patterns } = contextInfo;

    // Same CoT toggle as the Ollama path. GPT-4 family models follow CoT
    // structure naturally and benefit even more than small local models.
    const config = vscode.workspace.getConfiguration('nicad');
    const cotEnabled = config.get('cotPromptEnabled', true);
    const prompt = cotEnabled
      ? this.buildChainOfThoughtPrompt(clones, similarCases, language, patterns, false, rejectedCases)
      : this.buildEnhancedPrompt(clones, similarCases, language, patterns, false, rejectedCases);

    const apiKey = await this._getApiKey('openaiApiKey');
    if (!apiKey) {
      throw new Error('OpenAI API key not found. Run the setup wizard or set it in Settings.');
    }
    return await openAiIntegration(clones, apiKey, false, prompt);
  }
  
  /**
   * Generate suggestions using Ollama with enhanced RAG support
   */
  async generateOllamaSuggestions(contextInfo) {
    const { clones, similarCases, rejectedCases = [], language, patterns } = contextInfo;
    
    // Get configuration for Ollama-specific settings
    const config = vscode.workspace.getConfiguration('nicad');
    const ollamaModel = config.get('ollamaModel', 'codellama');

    // Check if we're using a code-specialized model — see CODE_MODEL_FAMILIES
    // at the top of this file for the full list. Code models get a tighter
    // <instruction>-wrapped prompt that empirically reduces prose-leakage in
    // the replacement field.
    const isCodeModel = isOllamaCodeModel(ollamaModel);

    // Pick the prompt strategy:
    //   1. Agentic mode (opt-in): two-turn plan-then-execute. Mimics
    //      Claude Code's pattern. ~2× wall time but dramatically better
    //      quality on small local models — small models are weak at
    //      one-shot end-to-end planning + coding, but strong when each
    //      turn is narrowly scoped.
    //   2. Chain-of-thought (default ON): single-turn, model writes 5
    //      reasoning steps before JSON. Cheaper than agentic, lifts
    //      parse-rate ~25% on 7-16 B models.
    //   3. Direct (legacy): single-turn JSON-only. Fastest, weakest.
    const cotEnabled = config.get('cotPromptEnabled', true);
    const agenticEnabled = config.get('agenticMode', false);

    if (agenticEnabled) {
      // Two-turn flow handled inline so we can route both turns through
      // ollamaIntegration with shared sampling settings.
      return await this._runAgenticOllamaFlow({ clones, similarCases, rejectedCases, language });
    }

    const prompt = cotEnabled
      ? this.buildChainOfThoughtPrompt(clones, similarCases, language, patterns, isCodeModel, rejectedCases)
      : this.buildEnhancedPrompt(clones, similarCases, language, patterns, isCodeModel, rejectedCases);

    // For code-specialized models on the direct (non-CoT) prompt, wrap in
    // <instruction>...</instruction> as before. The CoT prompt already has
    // a strong system-style preamble so the wrapper would be redundant.
    const enhancedPrompt = (!cotEnabled && isCodeModel)
      ? `<instruction>
You are a code refactoring expert assistant. You use advanced techniques to identify and fix code duplication.
${prompt}
Always format your answer as JSON without any explanation outside the JSON object.
</instruction>`
      : prompt;
    
    try {
      // Call Ollama integration with enhanced prompt. CoT mode disables
      // format:"json" because the model needs to emit reasoning text
      // before the final JSON; we extract the JSON via the sentinel
      // markers in postprocess.
      const results = await ollamaIntegration(clones, enhancedPrompt, { jsonMode: !cotEnabled });
      return results;
    } catch (error) {
      console.error('Error with Ollama model:', error);
      
      // Try again with a simpler prompt if the enhanced one fails
      try {
        console.log('Trying with simplified prompt...');
        const simplePrompt = `Refactor these code snippets to reduce duplication. Use a refactoring from Fowler's catalog (e.g., Extract Method, Pull Up Method, Parameterize Method, Form Template Method, Replace Conditional with Polymorphism). Return JSON in this format:
[{"file": "path", "startline": number, "endline": number, "replacement": "code", "refactoringKind": "<exact name>", "explanation": "reason"}]

Here are the code snippets:
${clones.map(c => {
  const m = (c && c.$) || {};
  return `${m.file || '?'}:${m.startline || '?'}-${m.endline || '?'}\n${(c && c.content) || ''}`;
}).join('\n\n')}`;
        
        return await ollamaIntegration(clones, simplePrompt);
      } catch (fallbackError) {
        console.error('Even simplified prompt failed:', fallbackError);
        throw error; // Throw original error
      }
    }
  }
  
  /**
   * Two-turn agentic refactoring flow for Ollama.
   *
   *   Turn 1 (plan):    short prompt asking ONLY for a structured plan
   *                     (refactoring kind + helper signature). Cheap.
   *   Plan validation:  reject plans that don't look like consolidation
   *                     (anti-cognitive-debt invariant).
   *   Turn 2 (execute): re-prompt with the plan in context, asking ONLY
   *                     for code matching the plan. Narrow scope = small
   *                     models do well here.
   *
   * Falls back to the single-turn CoT flow if either turn fails.
   */
  async _runAgenticOllamaFlow(ctx) {
    const { clones, similarCases, rejectedCases, language } = ctx;
    console.log('[agentic] Turn 1/2 — planning');
    const planPrompt = this.buildPlanPrompt(clones, similarCases, language, rejectedCases);
    let planArr;
    try {
      planArr = await ollamaIntegration(clones, planPrompt, { jsonMode: true });
    } catch (err) {
      console.warn('[agentic] plan turn failed:', err.message, '- falling back to CoT');
    }
    // The plan response is a single JSON object, but ollamaIntegration
    // normalizes everything to a suggestion array — so the parsed plan
    // ends up as a one-element array OR as garbage if the model emitted
    // a suggestion-shaped object instead. Try to recover the plan from
    // either shape.
    const plan = (() => {
      const first = Array.isArray(planArr) && planArr[0];
      if (!first) return null;
      // Did the model honor the plan schema or did it shortcut to a code suggestion?
      if (first.refactoringKind && first.helper && first.helper.name) return first;
      // Sometimes the integration's normalizeSuggestionRow converts our
      // plan object into a partial suggestion. Use whatever fields look
      // plan-like as a degenerate plan.
      if (first.refactoringKind) {
        return { refactoringKind: first.refactoringKind, rationale: first.explanation || '', helper: { name: 'helper', params: [], returnType: 'unknown', lives_in: 'enclosing class' }, callsiteShape: '', behaviorEquivalence: '' };
      }
      return null;
    })();
    if (!plan) {
      console.warn('[agentic] plan was empty/malformed — falling back to single-turn CoT');
      const cotPrompt = this.buildChainOfThoughtPrompt(clones, similarCases, language, [], false, rejectedCases);
      return await ollamaIntegration(clones, cotPrompt, { jsonMode: false });
    }
    const planCheck = this._planLooksLikeConsolidation(plan);
    if (!planCheck.ok) {
      console.warn(`[agentic] plan failed consolidation invariant (${planCheck.reason}) — falling back`);
      const cotPrompt = this.buildChainOfThoughtPrompt(clones, similarCases, language, [], false, rejectedCases);
      return await ollamaIntegration(clones, cotPrompt, { jsonMode: false });
    }
    if (planCheck.warning) {
      console.warn(`[agentic] plan warning: ${planCheck.warning}`);
    }
    console.log(`[agentic] Turn 2/2 — executing plan: ${plan.refactoringKind} via ${plan.helper.name}`);
    const execPrompt = this.buildExecutePrompt(plan, clones, language);
    const exec = await ollamaIntegration(clones, execPrompt, { jsonMode: false });
    // Tag suggestions with the plan so the UI can surface "Why this refactor"
    // even though the agentic mode didn't use the CoT reasoning preamble.
    const planSummary = `Plan: ${plan.refactoringKind}\n${plan.rationale || ''}\nHelper: ${plan.helper.name}(${(plan.helper.params || []).map(p => p.name + ': ' + p.type).join(', ')}) -> ${plan.helper.returnType}\nLives in: ${plan.helper.lives_in}`;
    return (exec || []).map(s => ({ ...s, reasoning: planSummary, planUsed: plan }));
  }

  /**
   * Generate suggestions using Anthropic Claude
   */
  async generateAnthropicSuggestions(contextInfo) {
    const { clones, similarCases, rejectedCases = [], language, patterns } = contextInfo;

    // Claude models follow chain-of-thought naturally and are particularly
    // good at the Step 5 self-check (catching subtle behavior changes).
    const config = vscode.workspace.getConfiguration('nicad');
    const cotEnabled = config.get('cotPromptEnabled', true);
    const prompt = cotEnabled
      ? this.buildChainOfThoughtPrompt(clones, similarCases, language, patterns, false, rejectedCases)
      : this.buildEnhancedPrompt(clones, similarCases, language, patterns, false, rejectedCases);
    
    const apiKey = await this._getApiKey('anthropicApiKey');
    if (!apiKey) {
      throw new Error('Anthropic API key not found. Run the setup wizard or set it in Settings.');
    }
    
    try {
      // Call Claude integration with timeout handling
      const results = await anthropicIntegration(clones, apiKey, prompt);
      return results;
    } catch (error) {
      console.error('Error using Anthropic Claude:', error);
      
      // Fallback to a different provider if Claude fails
      vscode.window.showWarningMessage(`Claude API error: ${error.message}. Falling back to OpenAI.`);
      
      // Try to fall back to OpenAI
      try {
        return await this.generateOpenAISuggestions(contextInfo);
      } catch (fallbackError) {
        // If fallback also fails, throw a clear error
        throw new Error(`Refactoring failed: ${error.message}. Fallback also failed: ${fallbackError.message}`);
      }
    }
  }
  
  /**
   * Generate fallback suggestions when RAG process fails
   */
  async generateFallbackSuggestions(clones) {
    try {
      console.log('Using fallback suggestion generator');

      // Defensive normalize — same step analyzeClones does, repeated here
      // because callers can route directly into the fallback.
      clones = (clones || []).map(c => {
        if (!c) return null;
        if (c.$ && c.$.file) return c;
        if (c.file) return { ...c, $: { file: c.file, startline: c.startline, endline: c.endline } };
        return null;
      }).filter(Boolean);
      if (clones.length === 0) {
        throw new Error('No clones with file metadata');
      }

      const firstClone = clones[0];
      const language = this.detectLanguageFromFile(firstClone.$.file);
      
      // Choose appropriate provider based on availability
      const config = vscode.workspace.getConfiguration('nicad');
      
      // Try each provider in order until one works
      let providers = ['openai', 'ollama', 'anthropic'];
      
      // Shuffle the order to avoid always hitting the same failing provider first
      providers = providers.sort(() => Math.random() - 0.5);
      
      // Try each provider
      for (const provider of providers) {
        try {
          const contextInfo = {
            language,
            clones,
            similarCases: [],
            patterns: []
          };
          
          let result;
          if (provider === 'openai') {
            result = await this.generateOpenAISuggestions(contextInfo);
          } else if (provider === 'ollama') {
            result = await this.generateOllamaSuggestions(contextInfo);
          } else if (provider === 'anthropic') {
            result = await this.generateAnthropicSuggestions(contextInfo);
          }
          
          if (result) {
            console.log(`Fallback using ${provider} succeeded`);
            return result;
          }
        } catch (error) {
          console.warn(`Fallback attempt with ${provider} failed:`, error.message);
        }
      }
      
      // Last resort: create a very basic suggestion
      const meta = (firstClone && firstClone.$) || {};
      return [{
        file: meta.file || '',
        startline: parseInt(meta.startline, 10) || 1,
        endline: parseInt(meta.endline, 10) || 1,
        replacement: (firstClone && firstClone.content) || '',
        refactoringKind: 'Other',
        explanation: "Refactoring failed - please try again with a different provider or smaller code sample"
      }];
    } catch (error) {
      console.error('Error in fallback suggestions:', error);
      throw new Error('Unable to generate any refactoring suggestions: ' + error.message);
    }
  }
  
  /**
   * Extract a compact "surrounding context" block for a single clone:
   *  - import / use / include / from-X-import lines from the top of the file
   *  - the enclosing class/module/namespace declaration (Java/C#/Py only;
   *    detected by a cheap regex, no AST)
   *  - the line immediately preceding the clone (caller signature, often
   *    a parameter list)
   * Capped to ~50 lines / ~3000 chars per clone to keep token budget sane.
   *
   * Synchronous best-effort: if the file isn't readable we just return
   * empty string. The clone's `content` field is already in the prompt;
   * we're only filling in the cross-cutting things the model can't see
   * from the snippet alone (types, helpers, imports).
   */
  _surroundingContext(clone) {
    try {
      const fs = require('fs');
      const filePath = clone && clone.$ && clone.$.file;
      if (!filePath) return '';
      const text = fs.readFileSync(filePath, 'utf8');
      const lines = text.split('\n');
      const startLine = parseInt(clone.$.startline, 10) || 1;
      const out = [];
      // (1) Imports — first ~40 lines, filter to lines that match
      // typical import-grammar prefixes across our supported languages.
      const importRe = /^\s*(?:import|package|using|from\s+\S+\s+import|require|use|include|#include)\b/;
      for (let i = 0; i < Math.min(lines.length, 40); i++) {
        if (importRe.test(lines[i])) out.push(lines[i]);
      }
      // (2) Enclosing class/module declaration. Walk backward from the
      // clone start until we hit something that looks like a top-level
      // type or module header. Stops after one to avoid scrolling past
      // unrelated nested types.
      const enclosingRe = /^\s*(?:public\s+|private\s+|protected\s+|abstract\s+|final\s+|static\s+)*(class|interface|enum|trait|module|namespace|struct|def\s+__init__|class\s+\w+)\b/;
      for (let i = Math.min(startLine - 2, lines.length - 1); i >= 0; i--) {
        if (enclosingRe.test(lines[i])) { out.push(lines[i]); break; }
      }
      // (3) The clone's immediate preceding line (often a method signature
      // when the clone starts at the body's first statement).
      if (startLine - 2 >= 0 && startLine - 2 < lines.length) {
        const prev = lines[startLine - 2];
        if (prev && prev.trim() && !out.includes(prev)) out.push(prev.trim());
      }
      const joined = out.slice(0, 50).join('\n');
      return joined.length > 3000 ? joined.slice(0, 3000) + '\n// ...truncated' : joined;
    } catch (_) {
      return '';
    }
  }

  /**
   * Single-function refactoring prompt. Used when `nicad.refactorMode` is
   * `single-function` (the default). Targets ONE clone instance with a
   * focused prompt that's small enough for any 7B+ model on any context
   * window. The LLM is asked to apply the most relevant single
   * refactoring to that one function — Extract Variable, Guard Clause,
   * Replace Magic Number, Inline Variable, Extract Method (intra-
   * function), etc.
   *
   * This is the mode most users want: each clone instance becomes its
   * own independent suggestion. It does NOT consolidate the clone class
   * into a shared helper — that's `consolidate-clones` mode. But it
   * cleans up each function individually, which often *eliminates* the
   * duplication anyway because the clones tend to share the same
   * idiomatic improvement (e.g., all five copies become "return x.foo()
   * if x else None").
   */
  buildSingleFunctionPrompt(clone, language, similarCases = []) {
    const m = (clone && clone.$) || {};
    const file = m.file || '?';
    const startline = m.startline || 1;
    const endline = m.endline || 1;
    const surrounding = this._surroundingContext(clone);

    // Compact RAG: at most 2 accepted examples, no rejected (keeps the
    // prompt tight). We're not asking the model to consolidate across
    // sites, so the negative-example signal matters less here.
    const ragText = (similarCases || []).slice(0, 2).map(c => {
      try {
        const p = typeof c === 'string' ? JSON.parse(c) : c;
        return `### Similar past refactor\nOriginal:\n\`\`\`${language}\n${(p.original || '').slice(0, 500)}\n\`\`\`\nRefactored:\n\`\`\`${language}\n${(p.refactored || '').slice(0, 500)}\n\`\`\``;
      } catch (_) { return ''; }
    }).filter(Boolean).join('\n');

    return `You are improving a single ${language} function. Apply ONE refactoring that genuinely makes this code clearer, more idiomatic, or easier to maintain.

CONSTRAINTS:
- Preserve behaviour exactly. The refactored function must be input/output equivalent.
- Do NOT add features. No new error handling, logging, validation, or instrumentation that wasn't already there.
- Do NOT generate new code from scratch — work with what's there. Move it, name it, simplify it. That's it.
- The replacement must be roughly the same size or smaller. A clone-class function shouldn't grow when it's refactored.

Common single-function moves to consider:
  - Extract a complex sub-expression to a named local
  - Replace nested if-else with early-return guard clauses
  - Replace a magic number/literal with a named constant
  - Extract a self-contained inner block to a private helper inside the same scope
  - Simplify a boolean expression (De Morgan, short-circuit)
  - Rename an unclear variable
  - Use a more idiomatic language construct (e.g., list/dict comprehension, ternary, .map/.filter, switch expression)
  - Inline a useless intermediate variable

${ragText ? `## SIMILAR PAST REFACTORS (emulate this style)\n${ragText}\n` : ''}

## CODE TO REFACTOR
File: ${file}, lines ${startline}-${endline}
${surrounding ? `Surrounding context (imports / enclosing class — for reference, do NOT include in your replacement):\n\`\`\`${language}\n${surrounding}\n\`\`\`\n` : ''}
\`\`\`${language}
${(clone && clone.content) || ''}
\`\`\`

## OUTPUT
Return ONLY this JSON, between the markers:

<<<JSON>>>
[
  {
    "file": "${file.replace(/"/g, '\\"')}",
    "startline": ${startline},
    "endline": ${endline},
    "replacement": "<the refactored function in full; drop-in compilable code; \\n for newlines>",
    "refactoringKind": "<short name: Extract Variable | Guard Clause | Replace Magic Number | Inline Variable | Extract Method | Simplify Boolean | Rename | Use Idiom | Other>",
    "explanation": "<one sentence: what changed and why it's better>"
  }
]
<<<END_JSON>>>`;
  }

  /**
   * Plan-only prompt for the agentic two-turn flow. Asks the model to
   * commit to a refactoring strategy WITHOUT writing any code yet. Output
   * is a small structured JSON object (~150 tokens) that names the
   * Fowler refactoring, the helper signature, and the inputs/outputs.
   *
   * This matches Claude Code's plan-then-execute pattern: separating
   * "what should I do" from "how do I write it" gives small models a much
   * better chance because each turn is narrowly scoped. Empirically a
   * 7-14 B local model gets roughly the quality of a one-shot frontier
   * model when run in this two-turn flow.
   *
   * Anti-cognitive-debt invariant: the plan must consolidate EXISTING
   * code only — no inventing new business logic, no adding features.
   * This is enforced both in the prompt and in the planValidator() call
   * that runs over the parsed plan before Turn 2.
   */
  buildPlanPrompt(clones, similarCases, language, rejectedCases = []) {
    const renderEx = (cases, label) => (cases || []).map(c => {
      try { const p = typeof c === 'string' ? JSON.parse(c) : c;
        return `- ${label}: ${p.refactoringKind || (p.metadata && p.metadata.refactoringKind) || 'Other'}`;
      } catch (_) { return ''; }
    }).filter(Boolean).join('\n');

    const cloneSummaries = clones.map((c, i) => {
      const m = (c && c.$) || {};
      const lines = ((c && c.content) || '').split('\n').length;
      return `Clone #${i + 1}: ${m.file || '?'} lines ${m.startline}-${m.endline} (${lines} loc)`;
    }).join('\n');

    return `You are planning a code refactoring. DO NOT write code yet — only commit to a plan.

CONSTRAINT (critical): consolidate EXISTING duplicated code. Do not invent new features. Do not add error handling, logging, or behavior that isn't already in every clone. The output must be exactly equivalent in behavior to the input.

## CLONES TO CONSOLIDATE
${cloneSummaries}

## RAW CODE
${clones.map((c, i) => `--- Clone #${i + 1} ---\n${(c && c.content) || ''}`).join('\n\n')}

## PRIOR CONTEXT
${renderEx(similarCases, 'past accept') || '(no prior accepted similar refactors)'}
${renderEx(rejectedCases, 'past reject') || '(no prior rejections)'}

## TASK
Output a refactoring plan as JSON with this shape (and ONLY this — no prose, no markdown fences):

{
  "refactoringKind": "<one of: Extract Method | Pull Up Method | Parameterize Method | Form Template Method | Replace Conditional with Polymorphism | Substitute Algorithm | Extract Class | Replace Method with Method Object>",
  "rationale": "<one sentence — why this kind, not another>",
  "helper": {
    "name": "<chosen name for the new helper, in ${language}-idiomatic style>",
    "params": [{"name": "<paramName>", "type": "<${language} type>"}],
    "returnType": "<${language} type or void>",
    "lives_in": "<class/module/file where the helper is added>"
  },
  "callsiteShape": "<one line showing what the call site looks like in the refactored code, e.g. 'return helperName(arg1, arg2);'>",
  "behaviorEquivalence": "<one sentence — confirm the refactor preserves behavior, identifying any edge cases>"
}`;
  }

  /**
   * Code-emit prompt (Turn 2 of the agentic flow). Receives the parsed
   * plan from Turn 1 in context. Now the model only has to translate the
   * plan into JSON suggestions — no design choices left, just transcription.
   * This is where small models genuinely shine.
   */
  buildExecutePrompt(plan, clones, language) {
    const cloneBlock = clones.map(c => {
      const m = (c && c.$) || {};
      const ctx = this._surroundingContext(c);
      return `// File: ${m.file || '?'}, Lines: ${m.startline}-${m.endline}
${ctx ? `// Surrounding context:\n\`\`\`${language}\n${ctx}\n\`\`\`\n` : ''}// Clone body:
\`\`\`${language}
${(c && c.content) || ''}
\`\`\``;
    }).join('\n\n');

    return `You committed to this plan in the previous turn:

${JSON.stringify(plan, null, 2)}

Now translate the plan into ${language} replacement code for each clone. Each "replacement" is the EXACT code that will replace lines startline..endline of the file — drop-in, compilable, no markdown fences, no prose comments.

HARD CONSTRAINT — read carefully:
  - The helper is defined ONCE only. It goes inline in REPLACEMENT #1, immediately before the modified version of clone #1.
  - REPLACEMENTS #2..N are CALL SITES ONLY — one to three lines invoking the helper. Do NOT redefine the helper body.
  - Call-site replacements must be SHORTER than the original clone they replace, otherwise you're not consolidating.

CONSTRAINT: do not deviate from the plan. The helper name, signature, and refactoringKind must match the plan exactly.

## CLONES (${clones.length} instances — the helper goes in #1; the rest are call sites)
${cloneBlock}

Output ONLY this JSON array — same length as the clone count above:

<<<JSON>>>
[
  {
    "file": "<file from above>",
    "startline": <int>,
    "endline": <int>,
    "replacement": "<drop-in ${language} code; \\n for newlines>",
    "refactoringKind": "${plan.refactoringKind || 'Other'}",
    "explanation": "${(plan.rationale || '').replace(/"/g, '\\"').slice(0, 120)}"
  }
]
<<<END_JSON>>>`;
  }

  /**
   * Anti-cognitive-debt invariant check on the parsed plan. Rejects plans
   * that look like net-new code generation rather than consolidation.
   * Heuristic-only — meant as a soft signal, not a hard guarantee.
   */
  _planLooksLikeConsolidation(plan) {
    if (!plan || typeof plan !== 'object') return { ok: false, reason: 'plan was not an object' };
    if (!plan.refactoringKind) return { ok: false, reason: 'plan missing refactoringKind' };
    if (!plan.helper || !plan.helper.name) return { ok: false, reason: 'plan missing helper.name' };
    // Plan rationales that mention "add", "new feature", "improvement",
    // "logging", "error handling" suggest the model is trying to expand
    // scope rather than just consolidate. Soft warning.
    const r = String(plan.rationale || '').toLowerCase();
    if (/\b(?:add(?:ing)?|new feature|improve(?:ment)?|enhance|introduce logging|introduce error handling)\b/.test(r)) {
      return { ok: true, warning: 'plan rationale mentions adding capability — verify the refactor preserves behavior' };
    }
    return { ok: true };
  }

  /**
   * Approximate token count for budgeting. We don't ship a tokenizer
   * (would add 50 MB to the VSIX), so we use a 3.5-chars-per-token
   * heuristic that's accurate within ~15% for English/code mix on the
   * BPE tokenizers used by GPT/Claude/Llama families. Off by enough on
   * pure CJK or numeric data that we leave a 15% safety margin downstream.
   */
  _approxTokens(text) {
    return Math.ceil((text || '').length / 3.5);
  }

  /**
   * Trim a list of candidate prompt pieces to fit a token budget. Higher-
   * priority pieces (lower index) are preserved; tail pieces are dropped
   * first. Used to keep the agentic-flow prompts within the model's
   * num_ctx even when there are many RAG examples or a huge surrounding
   * context.
   */
  _fitToBudget(pieces, budget) {
    const out = [];
    let used = 0;
    for (const p of pieces) {
      const t = this._approxTokens(p);
      if (used + t > budget) break;
      out.push(p);
      used += t;
    }
    return out;
  }

  /**
   * Compute the soft token budget for prompt construction. Pulled from
   * the active Ollama settings (num_ctx − num_predict − safety margin)
   * with a non-Ollama default. This is what the prompt builders use to
   * decide how many RAG examples and how much surrounding-file context
   * to include before they start crowding out the actual clones.
   *
   * Returns: { promptBudget, predictBudget } in approximate tokens.
   */
  _getPromptBudget() {
    const cfg = vscode.workspace.getConfiguration('nicad');
    const provider = cfg.get('modelProvider', 'openai');
    if (provider === 'ollama') {
      const { detectVramGB, pickContextForVram } = require('../ai/vramTuner');
      const userCtxOverride = parseInt(cfg.get('ollamaContextWindow', 0), 10);
      const userVram = parseFloat(cfg.get('ollamaVramGB', 0));
      const model = (cfg.get('ollamaModel', '') || '').toLowerCase();
      const vramGB = Number.isFinite(userVram) && userVram > 0 ? userVram : (detectVramGB() || 10);
      // Same nativeMax map as ollamaIntegration.js — kept in sync so
      // prompt-budget tracking matches the actual num_ctx the model runs at.
      let nativeMax = 32768;
      if (model.includes('qwen2.5-coder') || model.includes('deepseek-coder-v2')) nativeMax = 65536;
      else if (model.includes('codestral') || model.includes('codegemma')) nativeMax = 32768;
      else if (model.includes('codellama') || model.includes('deepseek-coder')) nativeMax = 16384;
      else if (model.includes('llama3') || model.includes('llama-3')) nativeMax = 16384;
      else if (model.includes('phi')) nativeMax = 8192;
      let ctx = pickContextForVram(model, vramGB, { nativeMax });
      if (Number.isFinite(userCtxOverride) && userCtxOverride >= 1024) ctx = userCtxOverride;
      // Per-family response budget.
      let predict = 4096;
      if (model.includes('phi')) predict = 2048;
      else if (model.includes('llama3:70b')) predict = 6144;
      // Reserve `predict` for the response and a 15% margin for tokenizer
      // approximation error.
      const margin = Math.ceil(ctx * 0.15);
      return { promptBudget: Math.max(1024, ctx - predict - margin), predictBudget: predict };
    }
    // Cloud providers (OpenAI gpt-4o / Claude 4) all support 128 K+ —
    // generous default that the prompt builders almost never approach.
    return { promptBudget: 64000, predictBudget: 8000 };
  }

  /**
   * Chain-of-thought refactoring prompt. Asks the model to *reason*
   * through six explicit steps before committing to JSON. Empirically
   * this fixes the most common small-model failure modes:
   *
   *   - Picking "Extract Method" by default when Substitute Algorithm /
   *     Replace Conditional with Polymorphism would fit better.
   *   - Producing a helper whose signature subtly diverges from the
   *     original method's contract.
   *   - Inventing variable names that don't resolve in the enclosing scope.
   *   - Dropping import statements silently.
   *
   * The structured reasoning forces the model to surface and resolve each
   * of these *before* writing code. The final JSON block is fenced with a
   * sentinel marker so the parser can pull it out reliably even when the
   * reasoning prose is verbose.
   *
   * Output format (the model fills in each section):
   *
   *   ### Step 1: Duplication skeleton
   *   ### Step 2: What varies
   *   ### Step 3: Refactoring choice + justification
   *   ### Step 4: New shape (signatures)
   *   ### Step 5: Self-check
   *   ### Step 6: Final JSON
   *   <<<JSON>>>
   *   [ ... ]
   *   <<<END_JSON>>>
   *
   * Set `nicad.cotPromptEnabled` to false to revert to the direct prompt
   * (used by buildEnhancedPrompt). The CoT prompt costs roughly 15-25%
   * more output tokens but lifts first-pass parse-rate substantially on
   * 7-16B local models.
   */
  buildChainOfThoughtPrompt(clones, similarCases, language, patterns, isCodeModel = false, rejectedCases = []) {
    const codeSmells = patterns
      .filter(p => p.smells && p.smells.length > 0)
      .flatMap(p => p.smells);

    // Token budget for the WHOLE prompt. Anything past this and we start
    // pruning the lowest-priority pieces (RAG examples first, then
    // surrounding-file context).
    const { promptBudget } = this._getPromptBudget();
    // Reserve fixed slots for skeleton + clones + catalog. RAG and
    // surrounding context share whatever's left.
    const skeletonReserve = 1500;
    const cloneReserve = clones.reduce((sum, c) => sum + this._approxTokens((c && c.content) || ''), 0);
    const fowlerReserve = this._approxTokens(fowlerPromptBlock());
    const flexBudget = Math.max(500, promptBudget - skeletonReserve - cloneReserve - fowlerReserve);

    const renderOneCase = (c, label) => {
      try {
        const p = typeof c === 'string' ? JSON.parse(c) : c;
        const sim = typeof p.similarity === 'number' ? ` (sim ${p.similarity.toFixed(2)})` : '';
        return `\n### ${label}${sim}\nOriginal:\n\`\`\`${language}\n${p.original || ''}\n\`\`\`\n${label === 'Past accepted' ? 'Refactored' : 'Rejected attempt'}:\n\`\`\`${language}\n${p.refactored || p.attemptedRefactoring || ''}\n\`\`\`${p.reason ? `\nReason: ${p.reason}` : ''}`;
      } catch (_) { return ''; }
    };
    const renderSimilar = (cases, label, instruction, budget) => {
      const renderedAll = (cases || []).map(c => renderOneCase(c, label)).filter(Boolean);
      const fitted = this._fitToBudget(renderedAll, budget);
      const dropped = renderedAll.length - fitted.length;
      const text = fitted.join('\n');
      const note = dropped > 0 ? `\n\n_(omitted ${dropped} additional similar example(s) for token-budget reasons)_` : '';
      return text ? `## ${instruction}\n${text}${note}` : '';
    };
    // Split flex budget: 60% to positive RAG, 40% to negative RAG.
    const ragText = renderSimilar(similarCases, 'Past accepted', 'Past accepted refactorings (emulate)', Math.floor(flexBudget * 0.6))
                  + '\n'
                  + renderSimilar(rejectedCases, 'Past rejected', 'Past rejected refactorings (avoid)', Math.floor(flexBudget * 0.4));

    // Surrounding context per clone is already capped at ~3 KB inside
    // _surroundingContext, but if we have many clones it can still add up.
    // Skip surrounding context entirely when budget is tight.
    const includeSurrounding = flexBudget > 1500;
    const cloneBlock = clones.map(c => {
      const m = (c && c.$) || {};
      const ctx = includeSurrounding ? this._surroundingContext(c) : '';
      return `// File: ${m.file || '?'}, Lines: ${m.startline || '?'}-${m.endline || '?'}
${ctx ? `// Surrounding context (imports + enclosing scope):\n\`\`\`${language}\n${ctx}\n\`\`\`\n` : ''}// Clone body (this is what you must replace, line ${m.startline} through ${m.endline}):
\`\`\`${language}
${(c && c.content) || ''}
\`\`\``;
    }).join('\n\n');

    return `You refactor ${language} code to remove duplication. Fill in EACH section below in 1-2 short sentences. Do not skip steps. Do not repeat yourself. Do not add extra steps after Step 6.

## HARD CONSTRAINT — read carefully, this is what makes the refactor *actually* remove duplication
You will see ${clones.length} clone instance(s) below. The CORRECT refactor produces:
  - ONE helper definition (placed inline in the FIRST replacement, before the modified original)
  - ${clones.length === 1 ? 'ONE' : `${clones.length - 1} OR MORE`} CALL SITES that invoke the helper (one to three lines each)
The WRONG refactor produces the same helper body N times. That's just relocated duplication. The cognitive-debt verifier will reject it.

So:
  - Replacement #1 = new helper definition + the modified version of the FIRST clone's enclosing scope (calling the helper).
  - Replacement #2..N = ONLY the call-site (a one-to-three-line invocation of the helper). Do NOT redefine the helper.

The call-site lines must be SHORTER than the original clone they replace. If they're not, you're not consolidating.

## CROSS-FILE EXTRACTION (advanced, optional)
If the cleanest refactor is a brand-new utility file (e.g. clones live in classes that don't share a parent and no existing file is a natural home), you MAY add ONE additional JSON entry with this shape:
  {
    "kind": "new-file",
    "newFilePath": "<workspace-relative path, e.g. 'src/main/java/util/CloneHelper.java'>",
    "newFileContent": "<full file: package decl, imports, helper class>",
    "refactoringKind": "Extract Class",
    "explanation": "..."
  }
Then your other replacements should be call-sites that import from this new file. Use this sparingly — only when there's no good inline home for the helper. Skip the new-file entry entirely otherwise.

## CATALOG (pick exactly ONE for Step 3)
${fowlerPromptBlock()}

${ragText}

## CLONES (${clones.length} instances)
${cloneBlock}
${codeSmells && codeSmells.length ? `Detected smells: ${JSON.stringify(codeSmells)}\n` : ''}
## YOUR ANSWER — one short paragraph per step, then the JSON, then STOP.

### Step 1: Skeleton
What is the shared structure across the clones?

### Step 2: Variance
What differs? Pick ONE category: literal | variable | type | predicate | operation | control-flow.

### Step 3: Refactoring
Pick ONE from the CATALOG. Hints: predicate variance → Substitute Algorithm; type variance → Pull Up Method; otherwise Extract Method.

### Step 4: Signature
Name, parameters (with types), return type, where it lives.

### Step 5: Check
Confirm in one line: enclosing method signature unchanged, all variables in scope, no imports dropped, behavior preserved.

### Step 6: JSON
Emit the JSON between the markers and STOP IMMEDIATELY after \`<<<END_JSON>>>\`. Do not write Step 7. Do not repeat earlier steps.

<<<JSON>>>
[
  {
    "file": "<file path from CLONES section>",
    "startline": <int>,
    "endline": <int>,
    "replacement": "<drop-in code, no prose, no fences; \\n for newlines>",
    "refactoringKind": "<exact CATALOG name>",
    "explanation": "<one sentence>"
  }
]
<<<END_JSON>>>`;
  }

  /**
   * Build an enhanced prompt with context information
   * @param {boolean} isCodeModel - Whether we're using a code-specific model
   */
  buildEnhancedPrompt(clones, similarCases, language, patterns, isCodeModel = false, rejectedCases = []) {
    // Extract code smells if available
    const codeSmells = patterns
      .filter(p => p.smells && p.smells.length > 0)
      .flatMap(p => p.smells);
    
    // Format similar past accepted refactorings as few-shot examples.
    // Each example carries a cosine-similarity score so the LLM knows how
    // closely the historical case matches the current one.
    const similarCasesText = similarCases.map(c => {
      try {
        const parsed = typeof c === 'string' ? JSON.parse(c) : c;
        const sim = typeof parsed.similarity === 'number'
          ? ` (similarity: ${parsed.similarity.toFixed(3)})`
          : '';
        return `
### Past accepted refactoring${sim}
Original:
\`\`\`${language}
${parsed.original || 'No original code available'}
\`\`\`

Refactored:
\`\`\`${language}
${parsed.refactored || 'No refactored code available'}
\`\`\`
`;
      } catch (e) {
        return '';
      }
    }).join('\n');
    
    // Basic context information about the clones (defensively read .$).
    const cloneInfo = clones.map(c => {
      const meta = (c && c.$) || {};
      return {
        file: meta.file || '',
        startline: parseInt(meta.startline, 10) || 0,
        endline: parseInt(meta.endline, 10) || 0,
        similarity: meta.similarity || 'unknown'
      };
    });
    
    // Detect potential refactoring patterns
    const potentialPatterns = this.detectRefactoringPatterns(clones, patterns);
    
    // Build the base prompt
    const basePrompt = `
You are a code refactoring assistant with expertise in improving code quality and removing duplication.

## TASK
Refactor the following near-duplicate code snippets to reduce redundancy. Your goal is to simplify and unify the logic where possible.

## REFACTORING CATALOG
${fowlerPromptBlock()}

## CONTEXT
- Language: ${language}
- Number of clones: ${clones.length}
- Clone locations: ${JSON.stringify(cloneInfo)}
${codeSmells && codeSmells.length ? `- Detected code smells: ${JSON.stringify(codeSmells)}` : ''}
${potentialPatterns.length ? `- Potential refactoring patterns: ${potentialPatterns.join(', ')}` : ''}

## SIMILAR REFACTORING EXAMPLES (positive — emulate this style)
${similarCasesText || 'No similar accepted examples found'}

## PREVIOUSLY REJECTED REFACTORINGS (negative — do NOT suggest these)
${(rejectedCases || []).map(r => {
  const sim = typeof r.similarity === 'number' ? ` (similarity: ${r.similarity.toFixed(3)})` : '';
  return `
### Past rejected refactoring${sim}${r.reason ? `\nReason for rejection: ${r.reason}` : ''}
Original:
\`\`\`${language}
${r.original || ''}
\`\`\`
Rejected attempt:
\`\`\`${language}
${r.attemptedRefactoring || ''}
\`\`\`
`;
}).join('\n') || 'No previously rejected examples'}

## CODE TO REFACTOR
${clones.map(c => {
  const m = (c && c.$) || {};
  const ctx = this._surroundingContext(c);
  return `
// File: ${m.file || '?'}, Lines: ${m.startline || '?'}-${m.endline || '?'}
${ctx ? `// Surrounding context (imports + enclosing scope; verbatim from file):\n\`\`\`${language}\n${ctx}\n\`\`\`\n` : ''}// Clone body (THIS is what you must replace):
\`\`\`${language}
${(c && c.content) || ''}
\`\`\`
`;
}).join('\n')}

## INSTRUCTIONS
1. Pick ONE refactoring from the catalog above that fits the duplication.
2. Preserve the original behaviour exactly.
3. Generate clean, idiomatic ${language} code.
4. Return ONLY a JSON array. No prose, no markdown fences, no surrounding text.

## OUTPUT FORMAT (very important — read carefully)
The "replacement" field is the EXACT code that will be inserted in place of lines startline..endline. It must be COMPILABLE source code on its own. Do NOT include:
  - prose comments at the top like "Extract Method: ..." or "Refactored code:"
  - markdown code fences (\`\`\`)
  - English explanations interleaved with the code
All explanation goes into the separate "explanation" field.

Schema:
[
  {
    "file": "<original file name, relative to root>",
    "startline": <starting line number>,
    "endline": <ending line number>,
    "replacement": "<DROP-IN CODE ONLY, no prose, no fences>",
    "refactoringKind": "<exact name from the REFACTORING CATALOG above>",
    "explanation": "<one sentence describing the refactoring>"
  }
]

GOOD example:
[{"file":"Stats.java","startline":3,"endline":12,"replacement":"public int sumPositive(int[] xs) {\\n    return sumIf(xs, x -> x > 0);\\n}","refactoringKind":"Extract Method","explanation":"Parameterise the predicate."}]

BAD example (replacement starts with prose; this will be rejected by the post-processor):
[{"file":"Stats.java","startline":3,"endline":12,"replacement":"Extract Method: helper extracted.\\n\\npublic int sumPositive(int[] xs) { ... }","refactoringKind":"Extract Method","explanation":"..."}]
`;

    // For code-specific models, add format instructions that help those models
    if (isCodeModel) {
      return `${basePrompt}

## FORMAT GUIDELINES FOR CODE MODELS
- Wrap the JSON array in a code block (optional)
- Include line breaks in the replacement code using \\n
- Make sure your JSON is valid and parsable
- Don't include any commentary, explanation, or text outside the JSON
- Don't add extra backticks or markdown
`;
    }
    
    return basePrompt;
  }
  
  /**
   * Detect applicable refactoring patterns based on clone analysis
   */
  detectRefactoringPatterns(clones, patterns) {
    const potentialPatterns = [];
    
    // Extract method/function opportunity 
    if (clones.length >= 2 && 
        clones[0].content.split('\n').length > 5) {
      potentialPatterns.push('Extract Method');
    }
    
    // Parameter variation opportunity
    const paramVariations = this.detectParameterVariations(clones);
    if (paramVariations.length > 0) {
      potentialPatterns.push('Parameterize Method');
    }
    
    // Template method pattern opportunity
    if (this.detectTemplateMethodOpportunity(clones)) {
      potentialPatterns.push('Template Method Pattern');
    }
    
    // Strategy pattern opportunity
    if (this.detectStrategyPatternOpportunity(clones)) {
      potentialPatterns.push('Strategy Pattern');
    }
    
    return potentialPatterns;
  }
  
  /**
   * Detect parameter variations between clones
   */
  detectParameterVariations(clones) {
    // This is a simplified implementation
    // A real implementation would use the AST to detect parameter variations
    const variations = [];
    
    if (clones.length < 2) return variations;
    
    // Simple heuristic: look for single token differences
    const lines1 = clones[0].content.split('\n');
    const lines2 = clones[1].content.split('\n');
    
    const minLength = Math.min(lines1.length, lines2.length);
    
    for (let i = 0; i < minLength; i++) {
      if (lines1[i] !== lines2[i]) {
        const tokens1 = lines1[i].split(/\s+|[.,();{}[\]]/g).filter(t => t.trim());
        const tokens2 = lines2[i].split(/\s+|[.,();{}[\]]/g).filter(t => t.trim());
        
        // Find token differences
        const uniqueTokens = tokens1.filter(t => !tokens2.includes(t));
        if (uniqueTokens.length > 0 && uniqueTokens.length <= 2) {
          variations.push({
            line: i,
            tokens: uniqueTokens
          });
        }
      }
    }
    
    return variations;
  }
  
  /**
   * Detect template method pattern opportunity
   */
  detectTemplateMethodOpportunity(clones) {
    // This is a simplified implementation
    // A real implementation would use the AST to detect the template method pattern
    
    if (clones.length < 2) return false;
    
    const code1 = clones[0].content;
    const code2 = clones[1].content;
    
    // Check if the structures are similar but with specific parts different
    const lines1 = code1.split('\n');
    const lines2 = code2.split('\n');
    
    let similarStructure = 0;
    let differentImplementations = 0;
    
    const minLength = Math.min(lines1.length, lines2.length);
    
    for (let i = 0; i < minLength; i++) {
      // Similar structure (same indentation, similar line length)
      if (lines1[i].match(/^\s*/) && lines1[i].match(/^\s*/)[0] === lines2[i].match(/^\s*/)[0]) {
        similarStructure++;
      }
      
      // Different implementations
      if (lines1[i] !== lines2[i] && 
          lines1[i].includes('{') === lines2[i].includes('{') && 
          lines1[i].includes('}') === lines2[i].includes('}')) {
        differentImplementations++;
      }
    }
    
    // Heuristic: if enough similar structure with some different implementations
    return similarStructure > minLength * 0.7 && differentImplementations > 2;
  }
  
  /**
   * Detect strategy pattern opportunity
   */
  detectStrategyPatternOpportunity(clones) {
    // Similar to template method detection but looking for conditional blocks
    
    if (clones.length < 2) return false;
    
    // Look for conditional blocks (if, switch) in both clones
    const conditionalMatches1 = clones[0].content.match(/(if|switch|case|else)\s*[\({]/g) || [];
    const conditionalMatches2 = clones[1].content.match(/(if|switch|case|else)\s*[\({]/g) || [];
    
    // If both have conditionals and similar structure
    return conditionalMatches1.length > 0 && 
           conditionalMatches2.length > 0 && 
           Math.abs(conditionalMatches1.length - conditionalMatches2.length) <= 1;
  }
  
  /**
   * Detect language from file extension
   */
  /**
   * Map a file extension to a language code aligned with NiCad's TXL
   * extractors (the values produced by `ls txl/*-extract-functions.x`):
   *   atl, c, cs, java, php, py, rb, rs, sol, swift, wsdl
   *
   * C++ has no native NiCad extractor; .cpp/.cc/.cxx files are approximated
   * by the C extractor. JavaScript/TypeScript are not supported by NiCad
   * out of the box; we still return useful language tags so the LLM prompt
   * has a hint, but those clones won't be detected by NiCad itself.
   */
  detectLanguageFromFile(filePath) {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
      case '.java':                          return 'java';
      case '.py':                            return 'py';
      case '.c': case '.h':                  return 'c';
      case '.cpp': case '.cc': case '.cxx': case '.hpp': case '.hxx': return 'c';
      case '.cs':                            return 'cs';
      case '.php':                           return 'php';
      case '.rb':                            return 'rb';
      case '.rs':                            return 'rs';
      case '.swift':                         return 'swift';
      case '.sol':                           return 'sol';
      // Languages NiCad doesn't support natively — return a tag for the LLM
      // prompt only. These won't be detectable by `Detect Clones`.
      case '.js':                            return 'javascript';
      case '.ts': case '.tsx':               return 'typescript';
      default:                               return 'unknown';
    }
  }
  
  /**
   * Run the language-native syntax verifier on every suggestion. If a
   * suggestion fails to parse, kick off a bounded LLM repair loop: feed
   * the diagnostics back to the model, take its corrected output, and
   * re-verify, up to `nicad.verifier.maxRepairs` rounds. Whatever the
   * final outcome, attach `verifier` metadata to the suggestion so the UI
   * can surface a "Won't compile" badge and the KB can mark Apply'd
   * refactorings as `verified=true`.
   *
   * Verification is a no-op when `nicad.verifier.enabled` is false or when
   * the language has no native verifier and the bracket-balance fallback
   * already passed.
   */
  async _verifyAndRepair(suggestions, ctx) {
    const config = vscode.workspace.getConfiguration('nicad');
    const enabled = config.get('verifier.enabled', true);
    if (!enabled || !Array.isArray(suggestions) || suggestions.length === 0) {
      return suggestions;
    }
    const maxRepairs = Math.max(0, parseInt(config.get('verifier.maxRepairs', 1), 10) || 0);
    const concurrency = Math.max(1, parseInt(config.get('verifier.concurrency', 3), 10) || 1);
    const language = ctx.language;
    const t0 = Date.now();

    const verifyOneSuggestion = async (s, i) => {
      let attempt = 0;
      let result = await this._verifyOne(s, language);
      // Honest one-line verdict log per suggestion. Distinguishes the
      // three states clearly so a user reading the Output panel knows
      // whether their refactor actually broke the parser or whether the
      // verifier just couldn't resolve the project classpath.
      if (result) {
        if (result.status === 'ok') {
          console.log(`[verifier] suggestion #${i + 1}: ✓ verified by ${result.tool}`);
        } else if (result.status === 'inconclusive') {
          console.log(`[verifier] suggestion #${i + 1}: ? inconclusive (${result.tool}) — ${result.note || 'verifier could not decide; suggestion will pass through'}`);
        } else {
          console.log(`[verifier] suggestion #${i + 1}: ✗ syntax-error (${result.tool}) — will attempt repair`);
        }
      }
      while (result && result.status === 'syntax-error' && attempt < maxRepairs) {
        attempt++;
        console.log(`[verifier] suggestion #${i + 1} repair attempt ${attempt}/${maxRepairs}`);
        const repaired = await this._repairSuggestion(s, result, ctx).catch(err => {
          console.warn(`[verifier] repair attempt ${attempt} threw:`, err.message);
          return null;
        });
        if (!repaired || !repaired.replacement) break;
        s = { ...s, replacement: repaired.replacement, refactoringKind: repaired.refactoringKind || s.refactoringKind, explanation: repaired.explanation || s.explanation };
        result = await this._verifyOne(s, language);
      }
      s.verifier = {
        status: result ? result.status : 'inconclusive',
        tool: result ? result.tool : null,
        diagnostics: result ? (result.diagnostics || []) : [],
        note: result ? result.note : null,
        cognitiveDebtWarning: result ? result.cognitiveDebtWarning || null : null,
        repairAttempts: attempt
      };
      return s;
    };

    // Bounded-concurrency parallel verify+repair. Each slot pulls the
    // next suggestion off a shared cursor, runs verify (and repair if
    // needed), and stores the result at the same index. Keeps order
    // stable and lets a single slow LLM call not pin every other slot.
    const out = new Array(suggestions.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(concurrency, suggestions.length) }, async () => {
      while (cursor < suggestions.length) {
        const i = cursor++;
        out[i] = await verifyOneSuggestion(suggestions[i] || {}, i);
      }
    }));
    console.log(`[verifier] verified ${suggestions.length} suggestion(s) in ${Date.now() - t0}ms (concurrency=${concurrency}, maxRepairs=${maxRepairs})`);
    return out;
  }

  /**
   * Run the verifier against a single suggestion. Tolerates path-resolution
   * failures — when the LLM gives a basename instead of an absolute path,
   * we look the original up in this._lastAnalysis.clones.
   */
  async _verifyOne(suggestion, language) {
    if (!suggestion || typeof suggestion.replacement !== 'string') {
      return { status: 'syntax-error', diagnostics: [{ line: null, message: 'empty replacement' }], tool: 'precheck' };
    }
    let originalContent = suggestion.original;
    let filePath = suggestion.file;
    // If the suggestion didn't carry the original content, fish it out of
    // the matched clone (set in this._lastAnalysis), since the caller
    // (refactoringAssistantProvider) is the one that does the original-text
    // backfill and runs *after* analyzeClones.
    if (!originalContent && this._lastAnalysis && Array.isArray(this._lastAnalysis.clones)) {
      const c = this._lastAnalysis.clones.find(cl => {
        const f = cl && cl.$ && cl.$.file;
        return f && (f === filePath || f.endsWith(suggestion.file || '') || (suggestion.file || '').endsWith(f));
      });
      if (c) {
        if (typeof c.content === 'string') originalContent = c.content;
        if (!filePath && c.$ && c.$.file) filePath = c.$.file;
      }
    }
    // Java-specific: pass through the user-configured classpath so javac
    // can resolve cross-class references (org.jhotdraw.draw.Figure etc.).
    // Without this, single-file javac verification of any non-trivial
    // project produces nothing but "cannot find symbol" noise. The
    // verifier auto-detects Maven (target/classes) and Gradle
    // (build/classes/java/main) when this setting is empty.
    const cfg = vscode.workspace.getConfiguration('nicad');
    const javacClasspath = cfg.get('verifier.javacClasspath', '') || undefined;
    try {
      return await verifyRefactoring({
        language,
        filePath,
        startline: suggestion.startline,
        endline: suggestion.endline,
        replacement: suggestion.replacement,
        originalContent,
        javacClasspath
      });
    } catch (err) {
      console.warn('[verifier] threw:', err.message);
      return { status: 'inconclusive', diagnostics: [], tool: 'precheck', note: err.message };
    }
  }

  /**
   * Build a focused repair prompt and ask the configured LLM to fix the
   * one failing suggestion. Reuses generateSuggestions's provider routing
   * by constructing a single-clone "context" and passing the repair
   * prompt through the existing integration call.
   *
   * Returns a normalized suggestion-shaped object (or null on failure).
   */
  async _repairSuggestion(suggestion, verifierResult, ctx) {
    const diagText = formatDiagnostics(verifierResult);
    const language = ctx.language;
    const prompt = `
You are a code repair assistant. Your previous refactoring suggestion failed to parse with the language's native compiler. Produce a corrected version.

## DIAGNOSTICS (from ${verifierResult.tool})
${diagText || 'unspecified parse error'}

## ORIGINAL CODE (lines ${suggestion.startline}–${suggestion.endline} of ${suggestion.file})
\`\`\`${language}
${suggestion.original || '(original not available)'}
\`\`\`

## YOUR PREVIOUS (BROKEN) REPLACEMENT
\`\`\`${language}
${suggestion.replacement || ''}
\`\`\`

## TASK
Return a corrected replacement that:
- Preserves the original behaviour exactly.
- Compiles cleanly under ${verifierResult.tool}.
- Keeps the same refactoringKind: ${suggestion.refactoringKind || 'Other'}.

## OUTPUT FORMAT
Return ONLY a JSON array with ONE element, same schema as before:
[{"file":"${(suggestion.file || '').replace(/"/g, '\\"')}","startline":${suggestion.startline || 1},"endline":${suggestion.endline || 1},"replacement":"<corrected code>","refactoringKind":"${suggestion.refactoringKind || 'Other'}","explanation":"<one sentence>"}]
No markdown fences, no prose.
`;
    // Single-clone context wrapped to match the integration signatures.
    const singleClone = {
      $: { file: suggestion.file, startline: suggestion.startline, endline: suggestion.endline },
      content: suggestion.original || ''
    };
    const config = vscode.workspace.getConfiguration('nicad');
    const provider = config.get('modelProvider', 'openai');
    let arr;
    try {
      if (provider === 'ollama') {
        arr = await ollamaIntegration([singleClone], prompt);
      } else if (provider === 'anthropic') {
        const apiKey = await this._getApiKey('anthropicApiKey');
        if (!apiKey) return null;
        arr = await anthropicIntegration([singleClone], apiKey, prompt);
      } else {
        const apiKey = await this._getApiKey('openaiApiKey');
        if (!apiKey) return null;
        arr = await openAiIntegration([singleClone], apiKey, false, prompt);
      }
    } catch (err) {
      console.warn('[verifier] repair LLM call failed:', err.message);
      return null;
    }
    const repaired = Array.isArray(arr) && arr.length > 0 ? arr[0] : null;
    return repaired && repaired.replacement ? repaired : null;
  }

  /**
   * Save user feedback on refactoring suggestions
   */
  async saveUserFeedback(suggestionId, rating, comments) {
    return this.knowledgeBase.saveUserFeedback(suggestionId, {
      rating,
      comments
    });
  }
}

module.exports = {
  RefactoringAgent,
  isOllamaCodeModel,
  CODE_MODEL_FAMILIES
};
