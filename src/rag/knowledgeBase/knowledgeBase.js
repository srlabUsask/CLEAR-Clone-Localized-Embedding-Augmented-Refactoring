// RAG Knowledge Base — JSON-backed brute-force cosine store.
//
// Why not Chroma? At demo scale (low thousands of vectors) brute-force cosine
// over a flat file is faster end-to-end than spinning up a Chroma server,
// easier to inspect for the paper artifact, and has no external dependency.
//
// Storage: <globalStorageDir>/learned.json — one file across all workspaces
// so refactoring patterns learned in one repo carry over to others.
//
// Schema per record:
//   { id, embedding, original, refactored, metadata: {language, source, ts, ratings[]} }
//
// On apply-refactoring, the agent calls addRefactoringPattern() with the
// accepted suggestion. On the next refactoring request, findSimilarPatterns()
// returns top-K nearest by cosine; those are injected into the prompt as
// few-shot examples.

const fs = require('fs').promises;
const path = require('path');
const { cosineSimilarity } = require('../embeddings/ollamaEmbedder');

class CodeKnowledgeBase {
  constructor(storageDir) {
    this.storageDir = storageDir;
    this.file = storageDir ? path.join(storageDir, 'learned.json') : null;
    this.rejectionFile = storageDir ? path.join(storageDir, 'rejected.json') : null;
    this.records = [];
    this.rejections = [];
    this.initialized = false;
  }

  async initialize() {
    if (this.initialized) return true;
    try {
      if (this.storageDir) {
        await fs.mkdir(this.storageDir, { recursive: true });
        try { this.records = JSON.parse(await fs.readFile(this.file, 'utf8')); }
        catch { this.records = []; }
        try { this.rejections = JSON.parse(await fs.readFile(this.rejectionFile, 'utf8')); }
        catch { this.rejections = []; }
      }
      this.initialized = true;
      console.log(`Knowledge base initialized (${this.records.length} accepted, ${this.rejections.length} rejected)`);
      return true;
    } catch (error) {
      console.error('Failed to initialize knowledge base:', error.message);
      return false;
    }
  }

  /**
   * Add an accepted refactoring to the knowledge base.
   *   pattern: { embedding: float[], original: string, refactored: string, metadata: object }
   */
  async addRefactoringPattern(pattern) {
    if (!this.initialized) await this.initialize();
    const { embedding, original, refactored, metadata = {} } = pattern;
    if (!embedding || !original || !refactored) {
      console.warn('addRefactoringPattern: missing required fields');
      return false;
    }
    const record = {
      id: metadata.id || `pat-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      embedding,
      original,
      refactored,
      metadata: {
        timestamp: new Date().toISOString(),
        ratings: [],
        ...metadata
      }
    };
    this.records.push(record);
    await this._flush();
    return record.id;
  }

  /**
   * Top-K cosine similarity search. Records that were `verified` at Apply
   * time (i.e. the language-native compiler accepted the spliced refactor)
   * get a small additive boost so they outrank equally-similar unverified
   * records. The rawSimilarity is preserved on the result so the UI can
   * display the actual cosine score, not the boosted one.
   *
   * Set verifiedBoost to 0 (or pass {verifiedOnly: true}) to ablate.
   */
  async findSimilarPatterns(queryEmbedding, limit = 5, opts = {}) {
    if (!this.initialized) await this.initialize();
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) return [];
    if (this.records.length === 0) return [];

    const verifiedBoost = typeof opts.verifiedBoost === 'number' ? opts.verifiedBoost : 0.05;
    const verifiedOnly = !!opts.verifiedOnly;

    const eligible = verifiedOnly
      ? this.records.filter(r => r.metadata && r.metadata.verified === true)
      : this.records;
    if (eligible.length === 0) return [];

    const scored = eligible.map(r => {
      const raw = cosineSimilarity(queryEmbedding, r.embedding);
      const isVerified = !!(r.metadata && r.metadata.verified === true);
      return { record: r, similarity: raw, rerank: raw + (isVerified ? verifiedBoost : 0), verified: isVerified };
    });
    scored.sort((a, b) => b.rerank - a.rerank);

    return scored.slice(0, limit).map(({ record, similarity, verified }) => ({
      original: record.original,
      refactored: record.refactored,
      metadata: record.metadata,
      similarity,
      verified
    }));
  }

  async saveUserFeedback(suggestionId, feedback) {
    if (!this.initialized) await this.initialize();
    const rec = this.records.find(r => r.id === suggestionId);
    if (!rec) return false;
    rec.metadata.ratings = rec.metadata.ratings || [];
    rec.metadata.ratings.push({ ...feedback, timestamp: new Date().toISOString() });
    const ratings = rec.metadata.ratings;
    rec.metadata.averageRating =
      ratings.reduce((s, r) => s + (r.rating || 0), 0) / ratings.length;
    await this._flush();
    return true;
  }

  /**
   * Record a rejected refactoring suggestion. Stored separately so that on
   * the next refactoring request we can inject it into the LLM prompt as a
   * negative example ("don't suggest this kind of thing again").
   *   pattern: { embedding, original, attemptedRefactoring, reason, metadata }
   */
  async addRejection(pattern) {
    if (!this.initialized) await this.initialize();
    const { embedding, original, attemptedRefactoring, reason = '', metadata = {} } = pattern;
    if (!embedding || !original || !attemptedRefactoring) return false;
    const record = {
      id: metadata.id || `rej-${Date.now()}-${Math.floor(Math.random() * 10000)}`,
      embedding,
      original,
      attemptedRefactoring,
      reason,
      metadata: { timestamp: new Date().toISOString(), ...metadata }
    };
    this.rejections.push(record);
    await this._flushRejections();
    return record.id;
  }

  /**
   * Top-K cosine similarity search over rejections.
   */
  async findSimilarRejections(queryEmbedding, limit = 3) {
    if (!this.initialized) await this.initialize();
    if (!Array.isArray(queryEmbedding) || queryEmbedding.length === 0) return [];
    if (this.rejections.length === 0) return [];
    const scored = this.rejections.map(r => ({
      record: r,
      similarity: cosineSimilarity(queryEmbedding, r.embedding)
    }));
    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit).map(({ record, similarity }) => ({
      original: record.original,
      attemptedRefactoring: record.attemptedRefactoring,
      reason: record.reason,
      metadata: record.metadata,
      similarity
    }));
  }

  size() {
    return this.records.length;
  }

  rejectionsSize() {
    return this.rejections.length;
  }

  async _flush() {
    if (!this.file) return;
    try {
      await fs.writeFile(this.file, JSON.stringify(this.records, null, 2), 'utf8');
    } catch (err) {
      console.warn(`KnowledgeBase flush failed: ${err.message}`);
    }
  }

  async _flushRejections() {
    if (!this.rejectionFile) return;
    try {
      await fs.writeFile(this.rejectionFile, JSON.stringify(this.rejections, null, 2), 'utf8');
    } catch (err) {
      console.warn(`KnowledgeBase rejection flush failed: ${err.message}`);
    }
  }
}

module.exports = { CodeKnowledgeBase };
