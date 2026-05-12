// Shared live-trace logger for the three LLM providers (Ollama, OpenAI,
// Anthropic). One Output channel, deterministic structured log lines —
// modeled on `curl -v` so an experienced developer can read what went
// out and what came back without playing detective.
//
// Format (one trace per refactoring call):
//
//   ─── 2026-05-06 14:23:17.041 [ollama qwen2.5-coder:14b] REQ #42 ───
//   endpoint: http://localhost:11434/api/chat
//   options:  {"temperature":0.1,"num_ctx":32768,"num_predict":4096,...}
//   prompt:   12,431 chars / ~3,552 tokens
//   ----- begin prompt -----
//   You are a senior java engineer ...
//   ----- end prompt -----
//
//   ─── 2026-05-06 14:23:24.187 [ollama qwen2.5-coder:14b] RES #42 (7.15s) ───
//   tokens:   prompt=3489 completion=412 total=3901
//   verdict:  parsed_ok=true suggestions=1 reasoning_chars=842
//   ----- begin raw response -----
//   ### Step 1: Skeleton ...
//   <<<JSON>>>
//   [{"file":"...","replacement":"..."}]
//   <<<END_JSON>>>
//   ----- end raw response -----
//
// The trace is intended to be the single source of truth for "what did
// the model see, what did it return" debugging — useful both for the
// developer iterating on prompts and for the paper's reproducibility
// section (paste the trace, anyone can audit the generation).

const vscode = require('vscode');

let _channel = null;
let _seq = 0;
let _firstRequestRevealed = false;

function getChannel() {
  if (!_channel) {
    _channel = vscode.window.createOutputChannel('CLEAR LLM Trace');
    // Greet the user so the channel isn't empty on first open. This is
    // the discoverability fix: previously the channel didn't exist
    // until the first refactoring fired, which left users staring at
    // an empty Output dropdown wondering where the logs went.
    _channel.appendLine('CLEAR LLM Trace — every refactoring request and response is logged below.');
    _channel.appendLine(`Started ${ts()}.`);
    _channel.appendLine('');
    _channel.appendLine('Format per request:');
    _channel.appendLine('  ─── REQ #N — provider, model, sampling parameters, full prompt');
    _channel.appendLine('  ─── RES #N — token counts, latency, full raw response');
    _channel.appendLine('');
    _channel.appendLine('Toggle on/off via setting `nicad.llmTrace.enabled`.');
    _channel.appendLine('Auto-focus on each request via `nicad.llmTrace.revealOnRequest`.');
    _channel.appendLine('Open this channel from Output dropdown or Ctrl+Shift+P → CLEAR: Show LLM Trace.');
    _channel.appendLine('');
  }
  return _channel;
}

/**
 * Force the channel to be created (used during extension activation so
 * users see "CLEAR LLM Trace" in the Output dropdown immediately, not
 * only after the first refactoring).
 */
function initialize() { getChannel(); }

function ts() {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

function approxTokens(text) {
  return Math.ceil((text || '').length / 3.5);
}

/**
 * Begin a request trace. Returns a context object the caller passes back
 * to `logResponse` so per-call state (sequence number, start time) stays
 * consistent.
 *
 * @param {object} args
 * @param {string} args.provider     'ollama' | 'openai' | 'anthropic'
 * @param {string} args.model
 * @param {string} args.endpoint     URL or 'sdk'
 * @param {object} args.options      sampling parameters (temperature, num_ctx, etc.)
 * @param {string} args.prompt       full prompt text being sent
 * @param {boolean} [args.show]      reveal the channel after logging (default: respect setting)
 */
function logRequest({ provider, model, endpoint, options, prompt, show }) {
  const cfg = vscode.workspace.getConfiguration('nicad');
  if (!cfg.get('llmTrace.enabled', true)) return { seq: -1 };
  const ch = getChannel();
  const seq = ++_seq;
  const startTime = Date.now();
  ch.appendLine('');
  ch.appendLine(`─── ${ts()} [${provider} ${model}] REQ #${seq} ───`);
  ch.appendLine(`endpoint: ${endpoint || '(SDK)'}`);
  if (options && Object.keys(options).length > 0) {
    ch.appendLine(`options:  ${JSON.stringify(options)}`);
  }
  const charCount = (prompt || '').length;
  ch.appendLine(`prompt:   ${charCount.toLocaleString()} chars / ~${approxTokens(prompt).toLocaleString()} tokens`);
  ch.appendLine('----- begin prompt -----');
  ch.appendLine(prompt || '');
  ch.appendLine('----- end prompt -----');
  // Auto-reveal on the first request of a session so users discover the
  // channel without having to know it exists. Subsequent requests
  // respect `nicad.llmTrace.revealOnRequest` (default off — non-intrusive).
  if (!_firstRequestRevealed) {
    ch.show(true);
    _firstRequestRevealed = true;
  } else if (cfg.get('llmTrace.revealOnRequest', false)) {
    ch.show(true);
  }
  return { seq, startTime, channel: ch };
}

/**
 * End a request trace. `ctx` is the value returned by logRequest. Logs
 * the response body, token usage if available, and a short verdict line
 * derived from the caller (parsed OK? how many suggestions? etc.).
 *
 * @param {object} ctx               from logRequest
 * @param {object} args
 * @param {string} args.raw          raw response text
 * @param {object} [args.usage]      token usage from the API ({ input_tokens, output_tokens, ... })
 * @param {object} [args.verdict]    caller-supplied summary: { parsedOk, suggestionCount, reasoningChars, error }
 */
function logResponse(ctx, { raw, usage, verdict }) {
  if (!ctx || ctx.seq < 0) return;
  const ch = ctx.channel || getChannel();
  const dt = ((Date.now() - ctx.startTime) / 1000).toFixed(2);
  ch.appendLine('');
  ch.appendLine(`─── ${ts()} [seq #${ctx.seq}] RES (${dt}s) ───`);
  if (usage && Object.keys(usage).length > 0) {
    const parts = [];
    // Anthropic
    if (usage.input_tokens != null) parts.push(`input=${usage.input_tokens}`);
    if (usage.output_tokens != null) parts.push(`output=${usage.output_tokens}`);
    if (usage.cache_creation_input_tokens) parts.push(`cache_created=${usage.cache_creation_input_tokens}`);
    if (usage.cache_read_input_tokens) parts.push(`cache_read=${usage.cache_read_input_tokens}`);
    // OpenAI
    if (usage.prompt_tokens != null) parts.push(`prompt=${usage.prompt_tokens}`);
    if (usage.completion_tokens != null) parts.push(`completion=${usage.completion_tokens}`);
    if (usage.total_tokens != null) parts.push(`total=${usage.total_tokens}`);
    // Ollama
    if (usage.prompt_eval_count != null) parts.push(`prompt_eval=${usage.prompt_eval_count}`);
    if (usage.eval_count != null) parts.push(`eval=${usage.eval_count}`);
    if (parts.length > 0) ch.appendLine(`tokens:   ${parts.join(' ')}`);
  }
  if (verdict) {
    const v = [
      `parsed_ok=${verdict.parsedOk === false ? 'false' : 'true'}`,
      `suggestions=${verdict.suggestionCount || 0}`
    ];
    if (verdict.reasoningChars != null) v.push(`reasoning_chars=${verdict.reasoningChars}`);
    if (verdict.error) v.push(`error=${JSON.stringify(verdict.error).slice(0, 200)}`);
    ch.appendLine(`verdict:  ${v.join(' ')}`);
  }
  const charCount = (raw || '').length;
  ch.appendLine(`response: ${charCount.toLocaleString()} chars`);
  ch.appendLine('----- begin raw response -----');
  ch.appendLine(raw || '');
  ch.appendLine('----- end raw response -----');
}

/** Reveal the channel manually (e.g. from a "Show LLM Trace" command). */
function reveal() { getChannel().show(true); }

module.exports = { logRequest, logResponse, reveal, initialize };
