# Changelog

All notable changes to the CLEAR extension are documented here.

## [1.0.0] — 2026-05-05

First public release of CLEAR — Clone Learning Enhanced AI Refactoring.

### Added
- NiCad-based clone detection inside VS Code with progress streaming and cancellation.
- Setup wizard: NiCad path, language, granularity, clone type, AI provider (Ollama / OpenAI / Anthropic).
- Default Ollama chat model bumped from `codellama` to `qwen2.5-coder:7b` (current SOTA open-source code model in the 7 B class). Dedicated embedding-model setting `nicad.ollamaEmbeddingModel` defaulting to `nomic-embed-text` keeps the chat and embedding paths decoupled — switching the chat model no longer slows down the scoring step.
- Code-model family heuristic (`isOllamaCodeModel` in `src/rag/refactoringAgent.js`) now recognizes qwen2.5-coder, deepseek-coder-v2, starcoder2, codegemma, codestral, codeqwen, wizardcoder, and the existing codellama/deepseek-coder. Recognized families get a tighter `<instruction>`-wrapped prompt that reduces prose-leakage in the replacement field.
- RAG-augmented refactoring suggestions:
  - Local embeddings via Ollama (`/api/embeddings`).
  - Per-workspace embedding cache (skips recomputation for unchanged clones).
  - Global JSON-backed knowledge base with cosine similarity retrieval.
  - Bidirectional online learning: accepted refactorings inform future suggestions, rejected ones steer them away (negative few-shot).
  - Transparent retrieval — the assistant view shows which past examples (positive and negative) influenced each suggestion.
- Refactor priority ranking: multi-factor multiplicative score
  `Volume × DispersionFactor × TypeFactor × LearningFactor`, where
  `Volume = nlines × (nclones − 1)`, `DispersionFactor` is a continuous
  log-scaled Clone Location Number, `TypeFactor = (similarity/100)^β`
  penalizes Type-3 gappy clones using NiCad's own similarity attribute,
  and `LearningFactor` is the bidirectional online-learning factor that
  boosts clones similar to previously *accepted* refactorings and demotes
  ones similar to previously *rejected* attempts. All weights surfaced as
  `nicad.scoring.*` settings for ablation studies. Per-factor breakdown
  exposed in the score-badge tooltip for explainability.
- Diff preview before Apply (side-by-side Original vs Proposed).
- Java verifier classpath support: new `nicad.verifier.javacClasspath`
  setting plus auto-detection of Maven (`target/classes`) and Gradle
  (`build/classes/java/main`) output dirs by walking up from the file
  being verified. With a classpath, javac can actually resolve
  cross-class references in real projects (JHotDraw etc.) and produce
  meaningful verdicts instead of "cannot find symbol" noise. Verifier
  log lines now also clearly distinguish verified, inconclusive,
  and syntax-error verdicts so users know whether a "javac said no" is a real
  problem or just a missing classpath.
- VRAM-aware Ollama context tuning (`src/ai/vramTuner.js`):
  auto-detects GPU VRAM via `nvidia-smi` and picks the largest
  `num_ctx` whose (model weights + KV cache at FP16) fits in 92% of
  VRAM. Replaces the previous static per-model context defaults.
  Manual override via `nicad.ollamaVramGB`. New per-call log line
  `[ollama] VRAM N GB (tier, source) → num_ctx=X for MODEL` makes the
  decision transparent. Result: a 3080 (10 GB) caps `qwen2.5-coder:14b`
  at safe context and stays on-GPU; an A6000 (48 GB) gets 32-64 K on
  the same model without manual tuning.
- Test execution post-Apply (`nicad.testExecution.enabled`, default
  OFF). Detects pytest / Maven / Gradle / cargo / npm test / ctest from
  workspace markers and runs the suite with a configurable timeout
  (`nicad.testExecution.timeoutSec`, default 120s). On failure, offers
  Undo or Show Output. KB records track `testsPassed` so future
  retrieval can rank test-verified examples above unverified ones.
  Override the auto-detected command via `nicad.testExecution.command`.
- LSP-diagnostics check post-Apply (automatic, no setting). After
  applyEdit, CLEAR snapshots `vscode.languages.getDiagnostics` for the
  edited URIs before + after, waits up to 2.5s for the language server
  (Pylance / redhat.java / clangd) to re-index, and surfaces any new
  error-severity diagnostics with Undo / Show Problems / Keep Anyway.
  Catches semantic mistakes that single-file javac/python -m py_compile
  can't — the LSP knows the full project classpath.
- Auto-import management on Apply: detects stdlib symbols used in the
  replacement that aren't imported in the file, and adds them to the
  WorkspaceEdit. Covers ~40 java.util/function/stream/io/nio types and
  ~25 Python stdlib symbols (functools, itertools, typing, collections,
  pathlib). Heuristic-only with a curated allow-list — false negatives
  are common, false positives almost never happen.
- Clone divergence detection: pre-LLM token-level Jaccard analysis over
  the clone class to identify instances that diverge from the cluster
  centroid (extra null-checks, missing branches, etc.). Surfaces as a
  per-suggestion warning so the user knows when consolidation may lose
  a bug-fix one clone carries that the others don't.
- Multi-file scope: `kind: "new-file"` suggestion action lets the LLM
  propose a brand-new utility class/module when no existing file is a
  natural home for the helper. Apply path handles WorkspaceEdit.createFile.
- Refactoring catalog expanded with 5 modern entries beyond Fowler 1999:
  Replace Loop with Pipeline (functional pipelines), Replace Conditional
  with Strategy (Kerievsky), Combine Functions into Transform,
  Encapsulate Variable, Encapsulate Collection. Plus the original 8.
- Reproducibility artifact: `Dockerfile` + `scripts/reproduce-eval.sh`
  for ASE Tools track replication. Builds Ubuntu 24.04 + TXL + NiCad 6.2
  + Ollama + auto-pulls qwen2.5-coder:7b and nomic-embed-text on first
  run. The script runs the eval harness in three modes (baseline / rag /
  full) and produces a comparison table.
- Compile verification now defaults to OFF (`nicad.verifier.enabled:
  false`). Verification adds noticeable latency especially with `javac`
  on a real Java project; the developer compile-checks manually. New
  status-bar item **CLEAR Verify: on/off** is clickable to toggle
  live, and a new command `CLEAR: Toggle Compile Verification` does the
  same from the palette. The verifier itself, repair loop, KB
  re-ranking, and per-suggestion badges all remain available — they
  just don't fire unless you opt in.
- DeepSeek R1 (reasoning model) support: `extractReasoning` and
  `parseLLMJson` now recognise `<think>...</think>` blocks as the
  model's native reasoning preamble, surface them as the
  "Why this refactor" panel in the UI, and strip them before JSON
  scanning so reasoning-mentioned `{...}` examples don't pollute
  parsing. Switch Provider quick-pick exposes `deepseek-r1:14b/32b/70b`
  variants. Recognised as a code model so the
  `<instruction>`-wrapped prompt format applies. vramTuner adapted to
  detect `:1.5b/3b/4b/671b` size tags.
- Ollama keep-alive + auto-warmup. New `nicad.ollamaKeepAlive`
  (default `30m`) sets Ollama's keep-alive window, pinning the model
  in VRAM between requests so subsequent refactorings have <1 s
  time-to-first-token instead of 5-30 s cold load. New
  `nicad.ollamaAutoWarmup` (default ON) sends a 1-token no-op to the
  chat + embedding models on extension activation so the first real
  refactoring of a session is already warm. New command
  `CLEAR: Warm Up Local Model` for explicit pre-demo warmup.
- Provider-specific request improvements:
    * Anthropic prompt caching: stable system prompt + Fowler catalog
      tagged `cache_control: ephemeral`. After the first call in a
      5-min window, ~90% of prefix tokens are served from the cache
      at ~10% cost. Cache stats logged per request.
    * OpenAI structured outputs: GPT-4o family now uses
      `response_format: { type: 'json_schema', strict: true }` with a
      schema that includes an optional top-level `reasoning` field.
      Eliminates JSON-parse failures entirely. Falls back to
      `json_object` for older models.
    * Ollama `/api/chat` migration: instruct models now get their
      native instruction template (qwen → ChatML, deepseek →
      `### Instruction:`, etc.) instead of the generic raw-completion
      prompt. Big lift in instruction-following reliability. Old
      `/api/generate` is preserved for true base models.
- Unified live LLM trace. New `CLEAR LLM Trace` Output channel logs
  every request + response across all three providers in
  `curl -v`-style structured format: timestamp, model, sampling
  params, full prompt, full raw response, token counts, latency.
  Single source of truth for prompt iteration, audit trails, and
  paper-reproducibility appendices. Replaces the per-provider
  `Ollama Refactor` / `GPT Refactor` / `Claude Refactor` channels.
  Toggle via `nicad.llmTrace.enabled`. Reveal via
  `CLEAR: Show LLM Trace`.
- Two refactoring modes via `nicad.refactorMode` (default
  `single-function`): each clone is refactored INDEPENDENTLY in its own
  small focused LLM call rather than being bundled into one big prompt
  for cross-site consolidation. Eliminates prompt-truncation issues on
  small local models and matches the way Copilot/Claude Code work for
  per-function refactoring. The previous consolidation behaviour is
  preserved as `consolidate-clones` for users with frontier models.
  Single-function mode lifts the per-pass clone cap to 15 (vs 5 in
  consolidation mode) since each call is independent. UI banner now
  reports which mode is active.
- Cap clone instances per refactoring request at
  `nicad.maxClonesPerRefactor` (default 5). Clone classes routinely
  have dozens of instances; sending all of them inflates the prompt
  past `num_ctx` without giving the model new information. The
  Refactoring Assistant view now shows "Refactoring K of N instances"
  so the user knows when more passes are needed. Per-clone body cap of
  5000 chars (truncated with a marker) prevents pathological clones
  from blowing the budget on their own.
- One-helper-N-call-sites prompt schema: prompts now explicitly
  instruct the model to put the helper definition inline in
  replacement #1, with replacements #2..N as short call sites only.
  The cognitive-debt verifier rejects suggestions that re-emit the
  helper body across multiple replacements (which would just relocate
  the duplication). Eliminates the most common LLM failure mode where
  every clone gets the same big body.
- Two-turn agentic refactoring flow (`nicad.agenticMode`, default OFF):
  Turn 1 asks the LLM only for a structured plan (refactoring kind +
  helper signature). The plan is validated against an
  anti-cognitive-debt invariant (must consolidate, not introduce new
  behavior). Turn 2 asks the LLM to translate the plan into code.
  Mimics Claude Code's plan-then-execute pattern; on 7-14 B local
  models this typically lifts quality to roughly that of a single-shot
  frontier-model call. Costs ~2× wall time per refactoring.
- Token-budget intelligence: the prompt builders now count tokens and
  dynamically prune lower-priority pieces (RAG examples, then
  surrounding-file context) to fit within the model's effective num_ctx
  minus a 15% safety margin. Eliminates the silent left-truncation that
  Ollama performs when a prompt exceeds num_ctx.
- Per-model context windows pushed to native-safe values: 32 K for
  qwen2.5-coder + deepseek-coder-v2 (was 16 K), 16 K for codellama /
  starcoder / codegemma / codestral / llama3 / mistral (was 8-12 K).
- Anti-cognitive-debt verifier invariant: flags suggestions whose
  replacement is more than 1.5× the original size as a soft
  `Cognitive-debt risk` UI warning. A clone-consolidation refactor
  should never balloon code; this catches the model when it tries to
  sneak in error handling, logging, or features that weren't in the
  original.
- Chain-of-thought refactoring prompts (`nicad.cotPromptEnabled`,
  default ON): the LLM writes 5 short reasoning steps (duplication
  skeleton, what varies, refactoring choice + justification, helper
  signature, self-check) before committing to JSON. Reasoning is
  captured and surfaced in the Refactoring Assistant view as a
  collapsed "Why this refactor" block for full transparency. Final
  JSON is wrapped in `<<<JSON>>>...<<<END_JSON>>>` sentinels for clean
  extraction even when the reasoning prose contains other JSON-looking
  fragments. Wired through Ollama, OpenAI, and Anthropic providers.
  Empirically lifts first-pass parse-rate ~25% on 7-16B local models.
- Compile-verified refactoring suggestions: every LLM-proposed
  replacement is spliced into the original file and run through the
  language-native parser (`python -m py_compile`, `javac
  -implicit:none`, `gcc -fsyntax-only`, `ruby -c`, `php -l`, with a
  string-aware bracket-balance fallback for languages without a native
  compiler on PATH). Syntax errors trigger a bounded LLM repair loop
  (`nicad.verifier.maxRepairs`, default 1) that feeds the diagnostics
  back to the model. Suggestions reach the UI with a verified / won't-compile / inconclusive badge and a
  diagnostic tooltip; Apply tags the KB record as `verified` so the
  retriever can re-rank verified examples above unverified ones
  (`nicad.verifier.verifiedBoost`, default 0.05). Eval harness now
  reports per-fixture and aggregate parse-rate.
- Surrounding-file context (imports, enclosing class/module, immediate
  preceding signature) is now spliced into the LLM prompt for each
  clone — the model sees the cross-cutting things the snippet alone
  doesn't reveal (types, helpers, package).
- Just-in-time clone detection on file save: inline diagnostics, status-bar count, "Refactor with AI" Quick Fix.
- Headless evaluation harness (`npm run eval`) with `rag` / `baseline` / `both` modes for head-to-head comparison.
- Commands: Detect Code Clones, Refactor Selected Clones, Send to Refactoring Assistant, Test Ollama Connection, Reset Setup Wizard, Clear Learned Refactoring Patterns.
