// Embedding provider backed by a locally running Ollama server.
// Uses POST /api/embeddings — the same model that produces refactoring
// suggestions can also produce embeddings, so no extra pull is required.
// Replaces the previous @xenova/transformers / HuggingFace path which was
// blocked on the user's network and required a heavy ONNX download.

const fetch = require('node-fetch');

class OllamaEmbedder {
  constructor({ endpoint = 'http://localhost:11434', model = 'codellama' } = {}) {
    this.endpoint = endpoint.replace(/\/$/, '');
    this.model = model;
    this.dimension = null; // discovered on first successful call
    this._available = null; // tri-state: null=unknown, true=ok, false=failed
  }

  async isAvailable() {
    if (this._available !== null) return this._available;
    try {
      const res = await fetch(`${this.endpoint}/api/tags`, { method: 'GET' });
      this._available = res.ok;
    } catch {
      this._available = false;
    }
    return this._available;
  }

  async embed(text) {
    if (!text) return null;
    if (!(await this.isAvailable())) return null;
    try {
      const res = await fetch(`${this.endpoint}/api/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: this.model, prompt: text })
      });
      if (!res.ok) {
        console.warn(`Ollama embed ${this.model} returned ${res.status}`);
        return null;
      }
      const data = await res.json();
      if (!Array.isArray(data.embedding)) return null;
      if (this.dimension === null) this.dimension = data.embedding.length;
      return data.embedding;
    } catch (err) {
      console.warn(`Ollama embed failed: ${err.message}`);
      return null;
    }
  }

  async embedBatch(texts) {
    const out = [];
    for (const t of texts) out.push(await this.embed(t));
    return out;
  }
}

function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

module.exports = { OllamaEmbedder, cosineSimilarity };
