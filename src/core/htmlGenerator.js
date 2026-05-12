const path = require('path');

// Ensure array helper function
function ensureArray(item) {
  return Array.isArray(item) ? item : [item];
}

// HTML escape function
function escapeHtml(text) {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

const HTML_TEMPLATE = {
  STYLES: `
    <style>
      body { font-family: var(--vscode-font-family); background-color: var(--vscode-editor-background); color: var(--vscode-foreground); }
      .class { margin-bottom: 30px; padding: 15px; border: 1px solid var(--vscode-panel-border); border-radius: 5px; }
      .class-title { font-weight: bold; font-size: 16px; margin-bottom: 10px; }
      ul { padding-left: 20px; }
      li { margin-bottom: 8px; }
      a { color: var(--vscode-textLink-foreground); cursor: pointer; text-decoration: none; }
      a:hover { text-decoration: underline; }
      button { background-color: var(--vscode-button-background); color: var(--vscode-button-foreground); 
               border: none; padding: 6px 12px; margin-right: 8px; margin-top: 10px; cursor: pointer; }
      button:hover { background-color: var(--vscode-button-hoverBackground); }
      .secondary-button { background-color: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
      .secondary-button:hover { background-color: var(--vscode-button-secondaryHoverBackground); }
      pre { background-color: var(--vscode-editor-background); padding: 10px; overflow: auto; }
      .button-row { display: flex; gap: 8px; margin-top: 10px; }
      .score-badge {
        display: inline-block;
        margin-left: 8px;
        padding: 2px 8px;
        border-radius: 10px;
        font-size: 12px;
        font-weight: 600;
        background: var(--vscode-badge-background);
        color: var(--vscode-badge-foreground);
        cursor: help;
      }
      .score-badge.rag-boosted {
        background: var(--vscode-charts-yellow, #d4a017);
        color: var(--vscode-editor-background);
      }
      .score-badge.rag-demoted {
        background: var(--vscode-charts-red, #c44);
        color: var(--vscode-editor-background);
        opacity: 0.85;
      }
      .rank-num {
        display: inline-block;
        width: 28px;
        color: var(--vscode-descriptionForeground);
        font-variant-numeric: tabular-nums;
      }
      .distribution {
        font-size: 12px;
        color: var(--vscode-descriptionForeground);
        margin: 4px 0 6px 0;
      }
      .file-tag {
        display: inline-block;
        padding: 1px 6px;
        margin: 2px 4px 2px 0;
        background: var(--vscode-textBlockQuote-background);
        border-radius: 8px;
        font-size: 11px;
        font-family: var(--vscode-editor-font-family);
      }
      details.more-instances,
      details.more-classes {
        margin: 6px 0;
      }
      details.more-instances > summary,
      details.more-classes > summary {
        cursor: pointer;
        color: var(--vscode-textLink-foreground);
        font-size: 12px;
        padding: 4px 0;
        user-select: none;
      }
      details.more-instances > summary:hover,
      details.more-classes > summary:hover {
        text-decoration: underline;
      }
      details.more-instances[open] > summary,
      details.more-classes[open] > summary {
        margin-bottom: 4px;
      }
    </style>
  `,
  SCRIPTS: `
    <script>
      const vscode = acquireVsCodeApi();
      let lastAnalyzedClones = null;

      // Listen for messages
      window.addEventListener('message', event => {
        const message = event.data;
        if (message.command === 'showSuggestions') {
          lastAnalyzedClones = message.suggestions;
        }
      });

      function openFile(file, startLine, endLine) {
        vscode.postMessage({
          command: 'openFile',
          file: file,
          line: parseInt(startLine),
          endline: parseInt(endLine)
        });
      }
      
      // Single entry point: one button per clone class, "Refactor with AI".
      // Routes to the Refactoring Assistant view, where the developer can
      // preview the diff, see RAG retrieval context, and Apply or Reject.
      document.addEventListener('click', function(e) {
        if (e.target.classList.contains('refactor-with-ai-btn')) {
          const encoded = e.target.getAttribute('data-encoded');
          const sources = JSON.parse(atob(encoded));
          vscode.postMessage({
            command: 'sendToRefactoringAssistant',
            sources: sources
          });
        }
      });
    </script>
  `
};

function generateCloneReport(classes) {
  // Add safety check
  if (!classes || !Array.isArray(classes) || classes.length === 0) {
    return `
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
          ${HTML_TEMPLATE.STYLES}
        </head>
        <body>
          <h2>No Code Clones Found</h2>
          <p>NiCad did not find any code clones in your project.</p>
          ${HTML_TEMPLATE.SCRIPTS}
        </body>
      </html>
    `;
  }

  try {
    // Render a single source as a list item — pulled out so we can reuse it
    // for the always-visible preview and the collapsed "show more" body.
    const renderSourceLi = (src) => {
      if (!src || !src.$ || !src.$.file) {
        return `<li class="source">Invalid source data</li>`;
      }
      return `
          <li class="source">
            <a onclick="openFile('${escapeHtml(src.$.file)}',
              ${src.$.startline || 0},
              ${src.$.endline || 0})">
              ${escapeHtml(path.basename(src.$.file))}
              (lines ${src.$.startline || '?'}–${src.$.endline || '?'})
            </a>
          </li>`;
    };

    // Number of instances always rendered up-front per class. Anything beyond
    // that goes into a <details> block — keeps clone classes with hundreds
    // of instances from blowing up the side panel.
    const PREVIEW_N = 5;
    // Top-K clone classes rendered up-front; the remainder is collapsed.
    const TOP_K = 25;

    const renderClass = (cls, idx) => {
      if (!cls || !cls.$ || !cls.$.classid) {
        console.log("Invalid class object:", cls);
        return `<div class="class"><div class="class-title">Invalid clone class data</div></div>`;
      }

      const score = typeof cls._score === 'number' ? cls._score : 0;
      const bd = cls._scoreBreakdown || {};

      // Tooltip shows the full multiplicative decomposition so the user
      // (and a paper reviewer) can see exactly why a class ranks where it
      // does. score = base × dispersion × type × learning.
      const fmt = (n, d = 2) => (typeof n === 'number' ? n.toFixed(d) : String(n));
      const tooltipParts = [
        `base = ${bd.nlines || 0} lines × (${bd.nclones || 0} clones − 1) = ${bd.base || 0}`
      ];
      if (typeof bd.dispersionFactor === 'number' && Math.abs(bd.dispersionFactor - 1) > 1e-6) {
        tooltipParts.push(`× dispersion ${fmt(bd.dispersionFactor)} (${bd.fileCount} files)`);
      }
      if (typeof bd.typeFactor === 'number' && Math.abs(bd.typeFactor - 1) > 1e-6) {
        const simPct = typeof bd.similarityPct === 'number' ? bd.similarityPct.toFixed(0) : '?';
        tooltipParts.push(`× type ${fmt(bd.typeFactor)} (similarity ${simPct}%)`);
      }
      if (typeof bd.learningFactor === 'number' && Math.abs(bd.learningFactor - 1) > 1e-6) {
        const seg = [];
        if (bd.posBoost) seg.push(`+${(bd.posBoost * 100).toFixed(0)}% from accepted (sim ${fmt(bd.positiveSimilarity)})`);
        if (bd.negPenalty) seg.push(`−${(bd.negPenalty * 100).toFixed(0)}% from rejected (sim ${fmt(bd.negativeSimilarity)})`);
        tooltipParts.push(`× learning ${fmt(bd.learningFactor)}${seg.length ? ' [' + seg.join(', ') + ']' : ''}`);
      }
      const learningBoosted = typeof bd.learningFactor === 'number' && bd.learningFactor > 1.001;
      const learningDemoted = typeof bd.learningFactor === 'number' && bd.learningFactor < 0.999;
      let badgeClass = 'score-badge';
      if (learningBoosted) badgeClass += ' rag-boosted';
      else if (learningDemoted) badgeClass += ' rag-demoted';
      const scoreBadge = `<span class="${badgeClass}" title="${escapeHtml(tooltipParts.join('  '))}">score ${score.toFixed(0)}</span>`;
      const rankPrefix = `<span class="rank-num">#${idx + 1}</span>`;

      const sourceArray = cls.source ? ensureArray(cls.source) : [];

      // File distribution: counts per file — gives the developer a structural
      // signal at a glance (e.g., "200 instances in 1 file" is boilerplate;
      // "20 instances across 18 files" is a true cross-cutting clone).
      const fileCounts = new Map();
      for (const s of sourceArray) {
        if (s && s.$ && s.$.file) {
          fileCounts.set(s.$.file, (fileCounts.get(s.$.file) || 0) + 1);
        }
      }
      const fileCount = fileCounts.size;
      const totalInstances = sourceArray.length;
      // Render up to 4 file tags inline; everything else folds into "+N more".
      const topFiles = [...fileCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([f, n]) => `<span class="file-tag" title="${escapeHtml(f)}">${escapeHtml(path.basename(f))}${n > 1 ? ` ×${n}` : ''}</span>`)
        .join('');
      const moreFiles = fileCount > 4 ? `<span class="file-tag" title="${fileCount - 4} more file(s) not shown">+${fileCount - 4} more</span>` : '';

      const distributionLine = `
        <div class="distribution">
          ${totalInstances} instance${totalInstances === 1 ? '' : 's'} across ${fileCount} file${fileCount === 1 ? '' : 's'}: ${topFiles}${moreFiles}
        </div>`;

      // Preview: first PREVIEW_N sources always visible; remainder in <details>.
      const preview = sourceArray.slice(0, PREVIEW_N);
      const rest = sourceArray.slice(PREVIEW_N);
      const previewHtml = `<ul>${preview.map(renderSourceLi).join('')}</ul>`;
      const restHtml = rest.length > 0
        ? `<details class="more-instances"><summary>Show ${rest.length} more instance${rest.length === 1 ? '' : 's'}</summary><ul>${rest.map(renderSourceLi).join('')}</ul></details>`
        : '';

      const sourcesBase64 = Buffer.from(JSON.stringify(sourceArray)).toString('base64');

      return `
        <div class="class">
          <div class="class-title">
            ${rankPrefix}Class ${cls.$.classid}
            (${cls.$.nclones || '?'} clones, ${cls.$.nlines || '?'} lines)
            ${scoreBadge}
          </div>
          ${distributionLine}
          ${previewHtml}
          ${restHtml}
          <div class="button-row">
            <button class="refactor-with-ai-btn" data-classid="${cls.$.classid}" data-encoded="${sourcesBase64}" title="Open the Refactoring Assistant to preview a diff and Apply or Reject">
              Refactor with AI
            </button>
          </div>
        </div>
      `;
    };

    // Report-level pagination: render top-K classes inline; the rest go into
    // a single <details>. Even on a real-world repo where NiCad finds
    // hundreds of clone classes the panel stays scrollable.
    const topClasses = classes.slice(0, TOP_K);
    const restClasses = classes.slice(TOP_K);
    const topHtml = topClasses.map((cls, idx) => renderClass(cls, idx)).join('');
    const restHtml = restClasses.length > 0
      ? `<details class="more-classes"><summary>Show ${restClasses.length} more clone class${restClasses.length === 1 ? '' : 'es'}</summary>${restClasses.map((cls, i) => renderClass(cls, TOP_K + i)).join('')}</details>`
      : '';
    const classesHtml = topHtml + restHtml;

    return `
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
          ${HTML_TEMPLATE.STYLES}
        </head>
        <body>
          <h2>Code Clone Detection Results</h2>
          <p>${classes.length} clone classes found, ranked by refactor priority (highest impact first).</p>
          ${classesHtml}
          ${HTML_TEMPLATE.SCRIPTS}
        </body>
      </html>
    `;
  } catch (error) {
    console.error("Error generating HTML:", error);
    return `
      <!DOCTYPE html>
      <html lang="en">
        <head>
          <meta charset="UTF-8">
          <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
          ${HTML_TEMPLATE.STYLES}
        </head>
        <body>
          <h2>Error Generating Report</h2>
          <p>${error.message}</p>
          <pre>${error.stack}</pre>
          ${HTML_TEMPLATE.SCRIPTS}
        </body>
      </html>
    `;
  }
}

module.exports = {
  generateCloneReport,
  HTML_TEMPLATE
};