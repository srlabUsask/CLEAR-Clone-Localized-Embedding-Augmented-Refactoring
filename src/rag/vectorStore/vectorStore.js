// Vector store for code clone embeddings.
//
// Composition:
//   - OllamaEmbedder produces vectors via the local Ollama server.
//   - EmbeddingCache memoizes results per workspace, keyed by (path, lines, content sha).
//
// `keyedSnippet` shape: { filePath, startLine, endLine, content }
// Plain string snippets are still supported via getEmbedding(string).

const vscode = require('vscode');
const { OllamaEmbedder, cosineSimilarity } = require('../embeddings/ollamaEmbedder');
const { EmbeddingCache } = require('../embeddings/embeddingCache');

class VectorStore {
  constructor({ workspaceStorageDir = null } = {}) {
    const cfg = vscode.workspace.getConfiguration('nicad');
    const endpoint = cfg.get('ollamaEndpoint', 'http://localhost:11434');
    // Use the dedicated embedding model when set; only fall back to the
    // chat model if the user explicitly cleared the embedding setting.
    // This is what fixed the "scoring takes forever after switching to
    // llama3" bug — running an 8B chat model as an embedder is ~10× slower
    // than nomic-embed-text and produces a different-dimensional vector,
    // which silently breaks every cached cosine.
    const embedModel = cfg.get('ollamaEmbeddingModel', 'nomic-embed-text');
    const chatModel = cfg.get('ollamaModel', 'codellama');
    const model = embedModel || chatModel;
    this.embedder = new OllamaEmbedder({ endpoint, model });
    this.cache = new EmbeddingCache(workspaceStorageDir);
    this.initialized = false;
  }

  async initialize() {
    if (this.initialized) return true;
    const ok = await this.embedder.isAvailable();
    if (!ok) {
      console.warn('Ollama unreachable; embeddings disabled until it is online.');
      return false;
    }
    await this.cache.load();
    this.initialized = true;
    console.log(`Vector store ready (cache size: ${this.cache.size()} entries)`);
    return true;
  }

  /**
   * Embed a snippet. If the snippet has filePath/startLine/endLine, the
   * embedding is cached per-repo. Otherwise it's computed fresh each call.
   */
  async getEmbedding(snippetOrText) {
    if (!this.initialized) await this.initialize();

    if (typeof snippetOrText === 'string') {
      return this.embedder.embed(snippetOrText);
    }
    const { filePath, startLine, endLine, content } = snippetOrText || {};
    if (!content) return null;

    if (filePath && startLine != null && endLine != null) {
      const key = EmbeddingCache.keyFor({ filePath, startLine, endLine, content, model: this.embedder.model });
      const hit = await this.cache.get(key);
      if (hit) return hit;
      const vec = await this.embedder.embed(content);
      if (vec) await this.cache.set(key, vec, this.embedder.model);
      return vec;
    }
    return this.embedder.embed(content);
  }

  async getBatchEmbeddings(snippets) {
    const out = [];
    for (const s of snippets) out.push(await this.getEmbedding(s));
    return out;
  }

  calculateSimilarity(a, b) {
    return cosineSimilarity(a, b);
  }
}

module.exports = { VectorStore };
