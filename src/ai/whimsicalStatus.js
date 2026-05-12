// Whimsical-status cycler — keeps the user company while Ollama is
// thinking. Local LLMs can take 10-90 seconds per refactor and a static
// progress message ("Ollama is analyzing the clones…") leaves the user
// wondering if anything's happening. Cycling fresh phrases every couple
// of seconds is a small thing that makes a big UX difference, and
// elapsed-time hints (after 30s, 60s, 90s) help the user decide
// whether to wait or bail.
//
// Pulls phrases from three pools so the parade doesn't repeat too fast:
//
//   GENERAL    — refactoring-themed (most of the rotation)
//   WHIMSICAL  — Claude-Code-style ("puzzling", "vibing")
//   MODEL      — model-specific quips, sprinkled in occasionally
//
// Designed to be *encouraging-but-honest*: when a 14B model on a small
// GPU is going to take 60s, we say so explicitly rather than pretending
// it's about to finish.

const GENERAL = [
  'reasoning through the duplication',
  'examining clone patterns',
  'piecing the helper together',
  'drafting replacement code',
  'weighing Fowler refactorings',
  'zeroing in on what varies',
  'analyzing clone structure',
  'building the helper signature',
  'measuring the variance',
  'gears turning',
  'polishing the diff',
  'testing the hypothesis',
  'consulting the catalog',
  'sketching the refactor',
  'composing the call sites'
];

const WHIMSICAL = [
  'puzzling',
  'vibing',
  'ruminating',
  'meditating on the code',
  'deep-thinking',
  'cooking up something good',
  'outsmarting the duplication',
  'divining',
  'spelunking through the parse tree',
  'contemplating'
];

// Model-specific flavor — fired roughly every 4th tick when the model
// matches one of these patterns.
const MODEL_SPECIFIC = [
  { match: /deepseek-coder-v2/i, msg: 'deepseek-v2 is diving deep' },
  { match: /deepseek/i,           msg: 'deepseek is contemplating' },
  { match: /qwen/i,               msg: 'qwen is consulting the catalog' },
  { match: /codellama/i,          msg: 'codellama is unbinding the duplication' },
  { match: /llama/i,              msg: 'the llama is processing' },
  { match: /codestral/i,          msg: 'codestral is aligning constellations' },
  { match: /codegemma/i,          msg: 'codegemma is faceting the helper' },
  { match: /starcoder/i,          msg: 'starcoder is mapping the syntax' },
  { match: /mistral/i,            msg: 'mistral is whispering' }
];

function pickModelMessage(modelName) {
  if (!modelName) return null;
  for (const m of MODEL_SPECIFIC) {
    if (m.match.test(modelName)) return m.msg;
  }
  return null;
}

/**
 * StatusCycler — drives any progress callback (vscode.window.withProgress
 * or the webview ProgressTracker) with rotating messages until stopped.
 *
 * Usage:
 *   const cycler = new StatusCycler({
 *     report: (msg) => progress.report({ message: msg }),
 *     modelName: 'qwen2.5-coder:14b',
 *     prefix: 'Refactoring 5 clones with qwen2.5-coder:14b'
 *   });
 *   cycler.start();
 *   try { ...await long task... }
 *   finally { cycler.stop(); }
 */
class StatusCycler {
  constructor({ report, modelName, prefix = '', intervalMs = 2500 }) {
    if (typeof report !== 'function') throw new Error('StatusCycler requires a `report` callback');
    this.report = report;
    this.modelName = modelName || '';
    this.prefix = prefix;
    this.intervalMs = intervalMs;
    this.idx = 0;
    this.startTime = 0;
    this.timer = null;
    this.modelMessage = pickModelMessage(this.modelName);
    this._lastMessage = '';
  }

  start() {
    this.startTime = Date.now();
    this._tick(); // immediate first message so the user doesn't sit on the static title
    this.timer = setInterval(() => this._tick(), this.intervalMs);
  }

  stop(finalMessage) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (finalMessage) this.report(finalMessage);
  }

  /** Pure helper for tests — picks the message that *would* be reported at this index/elapsed. */
  static composeMessage({ idx, elapsedSec, modelName, prefix }) {
    const modelMessage = pickModelMessage(modelName);
    let phrase;
    if (modelMessage && idx > 0 && idx % 4 === 0) {
      phrase = modelMessage;
    } else if (idx % 7 === 3) {
      phrase = WHIMSICAL[Math.floor(idx / 2) % WHIMSICAL.length];
    } else {
      phrase = GENERAL[idx % GENERAL.length];
    }
    let suffix = '';
    if (elapsedSec > 90) {
      suffix = ` — ${elapsedSec}s elapsed; consider qwen2.5-coder:7b for faster local refactors`;
    } else if (elapsedSec > 30) {
      suffix = ` (${elapsedSec}s)`;
    }
    return prefix
      ? `${prefix} · ${phrase}${suffix}…`
      : `${phrase}${suffix}…`;
  }

  _tick() {
    const elapsedSec = Math.floor((Date.now() - this.startTime) / 1000);
    const message = StatusCycler.composeMessage({
      idx: this.idx,
      elapsedSec,
      modelName: this.modelName,
      prefix: this.prefix
    });
    this.idx++;
    this._lastMessage = message;
    try { this.report(message); } catch (_) { /* progress callback may throw if disposed; swallow */ }
  }
}

module.exports = {
  StatusCycler,
  GENERAL,
  WHIMSICAL,
  MODEL_SPECIFIC,
  pickModelMessage
};
