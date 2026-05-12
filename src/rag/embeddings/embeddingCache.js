// Per-workspace embedding cache. Avoids recomputing embeddings for clones
// that haven't changed since the last detection run on this repo.
//
// Storage: <context.storageUri>/embeddings.json (workspace-scoped — VS Code
// gives each workspace its own dir and persists it across sessions).
//
// Key: sha256(filepath + ':' + startline + '-' + endline + ':' + contentSha + ':' + model)
// — file location alone is not enough; the content hash protects against
// edits that move a clone or change its body, and including the model name
// keeps codellama and llama3 entries distinct (they produce
// different-dimensional vectors; mixing them silently zeros every cosine).
//
// Stored as a flat object { [key]: { vec, model, ts } }. We write through on
// each set() call; the file stays small (a few hundred KB even for large
// repos) so flush latency isn't an issue.

const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

class EmbeddingCache {
  constructor(storageDir) {
    this.storageDir = storageDir;
    this.file = storageDir ? path.join(storageDir, 'embeddings.json') : null;
    this.entries = {};
    this.loaded = false;
    this._writeTimer = null;
  }

  static keyFor({ filePath, startLine, endLine, content, model }) {
    const contentSha = crypto.createHash('sha256').update(content || '').digest('hex').slice(0, 16);
    // Model is mixed into the key so swaps invalidate cleanly. Empty/
    // legacy entries (written before this change) live at a key with
    // ":none" suffix and are still readable but never collide with new
    // model-tagged entries.
    const m = model || 'none';
    return crypto.createHash('sha256')
      .update(`${filePath}:${startLine}-${endLine}:${contentSha}:${m}`)
      .digest('hex');
  }

  async load() {
    if (this.loaded || !this.file) { this.loaded = true; return; }
    try {
      await fs.mkdir(this.storageDir, { recursive: true });
      const data = await fs.readFile(this.file, 'utf8');
      this.entries = JSON.parse(data);
    } catch (err) {
      // File missing or corrupt — start fresh.
      this.entries = {};
    }
    this.loaded = true;
  }

  async get(key) {
    if (!this.loaded) await this.load();
    const e = this.entries[key];
    return e ? e.vec : null;
  }

  async set(key, vec, model) {
    if (!this.loaded) await this.load();
    this.entries[key] = { vec, model, ts: Date.now() };
    this._scheduleWrite();
  }

  size() {
    return Object.keys(this.entries).length;
  }

  _scheduleWrite() {
    // Coalesce many set()s in a row into one write. 200ms is short enough
    // for fast detection runs but avoids thrashing during a batch.
    if (this._writeTimer) clearTimeout(this._writeTimer);
    this._writeTimer = setTimeout(() => this._flush(), 200);
  }

  async _flush() {
    if (!this.file) return;
    try {
      await fs.writeFile(this.file, JSON.stringify(this.entries), 'utf8');
    } catch (err) {
      console.warn(`EmbeddingCache flush failed: ${err.message}`);
    }
  }
}

module.exports = { EmbeddingCache };
