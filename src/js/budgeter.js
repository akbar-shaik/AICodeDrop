/**
 * budgeter.js - Smart Token Budgeter, Blast-Radius Focus & Multi-Part Chunker (v3.0)
 *
 * 100% pure JS, zero DOM dependencies, Node-testable.
 */

export const MODEL_BUDGET_PRESETS = [
  { id: '32k', label: '32K Fast', tokens: 28000 },
  { id: '64k', label: '64K Focused', tokens: 60000 },
  { id: '128k', label: '128K Standard', tokens: 120000 },
  { id: '200k', label: '200K Claude', tokens: 190000 },
  { id: '1m', label: '1M Gemini', tokens: 950000 }
];

/**
 * Normalizes mode labels between engine keys ('full'|'compressed'|'skeleton'|'duplicate')
 * and budgeter keys ('Full'|'Min'|'Skel'|'Dup').
 */
function normalizeMode(mode = 'Full') {
  const m = String(mode).toLowerCase();
  if (m === 'compressed' || m === 'min') return 'Min';
  if (m === 'skeleton' || m === 'skel') return 'Skel';
  if (m === 'duplicate' || m === 'dup') return 'Dup';
  return 'Full';
}

/**
 * Computes file importance score for budget protection (higher = kept in Full longer).
 * Pinned files always score Infinity.
 */
export function scoreFilePriority(file, dependencyGraph = {}) {
  if (file.pinned) return Number.POSITIVE_INFINITY;
  let score = 50;
  const p = (file.path || '').toLowerCase();

  if (file.isAttachment) score += 35; // User explicitly attached OCR/PDF context
  if (file.inDiff) score += 60;       // Touched by active git diff
  if (/(^|\/)(index|main|app|server|schema|types|config)\./.test(p)) score += 25;
  if (/(^|\/)(test|tests|__tests__|spec|mocks|fixtures)\b|\.test\.|\.spec\./.test(p)) score -= 30;
  if (/\.(md|txt|json|yaml|yml|css)$/.test(p) && !p.endsWith('package.json')) score -= 15;

  // Boost files imported by many other files (architectural hubs)
  const dependentsCount = dependencyGraph[file.path]?.importedBy?.length || 0;
  score += Math.min(40, dependentsCount * 8);
  return score;
}

/**
 * 1-Click Auto-Fit Optimizer:
 * Progressively downgrades lowest-priority unpinned files:
 * Pass 1: Full -> Min
 * Pass 2: Min -> Skel
 * Pass 3: Skel -> Deselected (optional if still over budget)
 * Returns { plan, estimatedTokens, fitsBudget, downgradedCount, excludedCount }.
 */
export function autoFitToBudget(files, { targetTokens, overheadTokens = 1200, dependencyGraph = {}, allowDeselect = false }) {
  const active = files
    .filter((f) => f.selected)
    .map((f) => ({
      path: f.path,
      pinned: Boolean(f.pinned),
      mode: normalizeMode(f.mode),
      selected: true,
      tokensByMode: {
        Full: f.tokensFull ?? f.tokens ?? 0,
        Min: f.tokensMin ?? Math.round((f.tokens ?? 0) * 0.72),
        Skel: f.tokensSkel ?? Math.round((f.tokens ?? 0) * 0.22),
        Dup: f.tokensDup ?? 18
      },
      priority: scoreFilePriority(f, dependencyGraph)
    }));

  const currentTotal = () =>
    overheadTokens + active.reduce((sum, f) => (f.selected ? sum + (f.tokensByMode[f.mode] ?? 0) : sum), 0);

  const sortedLowestFirst = [...active]
    .filter((f) => !f.pinned && f.mode !== 'Dup')
    .sort((a, b) => a.priority - b.priority || b.tokensByMode.Full - a.tokensByMode.Full);

  let downgradedCount = 0;
  let excludedCount = 0;

  // Pass 1: Full -> Min
  for (const item of sortedLowestFirst) {
    if (currentTotal() <= targetTokens) break;
    if (item.mode === 'Full' && item.tokensByMode.Min < item.tokensByMode.Full) {
      item.mode = 'Min';
      downgradedCount++;
    }
  }

  // Pass 2: Min -> Skel
  for (const item of sortedLowestFirst) {
    if (currentTotal() <= targetTokens) break;
    if ((item.mode === 'Min' || item.mode === 'Full') && item.tokensByMode.Skel < item.tokensByMode[item.mode]) {
      item.mode = 'Skel';
      downgradedCount++;
    }
  }

  // Pass 3: Optional deselect lowest-priority non-pinned files
  if (allowDeselect) {
    for (const item of sortedLowestFirst) {
      if (currentTotal() <= targetTokens) break;
      item.selected = false;
      excludedCount++;
    }
  }

  const finalTokens = currentTotal();
  return {
    plan: new Map(active.map((f) => [f.path, { mode: f.mode, selected: f.selected }])),
    estimatedTokens: finalTokens,
    fitsBudget: finalTokens <= targetTokens,
    downgradedCount,
    excludedCount
  };
}

/**
 * Resolves a local relative import (e.g. './scanner.js' or '../utils/helper')
 * against the set of workspace file paths.
 */
export function resolveLocalImport(fromPath, importSpec, allPathsSet) {
  if (!importSpec || (!importSpec.startsWith('./') && !importSpec.startsWith('../'))) {
    return null;
  }
  const fromParts = fromPath.replace(/\\/g, '/').split('/').slice(0, -1);
  const specParts = importSpec.replace(/\\/g, '/').split('/');

  for (const seg of specParts) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') fromParts.pop();
    else fromParts.push(seg);
  }

  const base = fromParts.join('/');
  const candidates = [
    base,
    `${base}.js`,
    `${base}.ts`,
    `${base}.jsx`,
    `${base}.tsx`,
    `${base}.mjs`,
    `${base}/index.js`,
    `${base}/index.ts`
  ];

  for (const c of candidates) {
    if (allPathsSet.has(c)) return c;
  }
  return null;
}

/**
 * Builds a bidirectional dependency graph:
 * { [path]: { imports: string[], importedBy: string[] } }
 */
export function buildDependencyGraph(fileEntries) {
  const graph = {};
  const pathSet = new Set(fileEntries.map((f) => f.path.replace(/\\/g, '/')));

  for (const f of fileEntries) {
    const norm = f.path.replace(/\\/g, '/');
    graph[norm] = { imports: [], importedBy: [] };
  }

  for (const f of fileEntries) {
    const norm = f.path.replace(/\\/g, '/');
    const rawImports = f.imports || [];
    for (const spec of rawImports) {
      const resolved = resolveLocalImport(norm, spec, pathSet);
      if (resolved && resolved !== norm && graph[resolved]) {
        if (!graph[norm].imports.includes(resolved)) graph[norm].imports.push(resolved);
        if (!graph[resolved].importedBy.includes(norm)) graph[resolved].importedBy.push(norm);
      }
    }
  }

  return graph;
}

/**
 * Blast-Radius Dependency Focus:
 * Given a seed file path and dependencyGraph ({ [path]: { imports: [], importedBy: [] } }),
 * returns the Set of all files within `hops` (default 1 or 2) in both directions.
 */
export function computeBlastRadius(seedPaths, dependencyGraph = {}, hops = 1) {
  const visited = new Set(Array.isArray(seedPaths) ? seedPaths : [seedPaths]);
  let frontier = new Set(visited);

  for (let depth = 0; depth < hops; depth++) {
    const next = new Set();
    for (const path of frontier) {
      const node = dependencyGraph[path];
      if (!node) continue;
      for (const neighbor of [...(node.imports || []), ...(node.importedBy || [])]) {
        if (!visited.has(neighbor)) {
          visited.add(neighbor);
          next.add(neighbor);
        }
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }
  return visited;
}

/**
 * Multi-Part Context Chunker:
 * Splits a huge generated XML/Text context cleanly on file boundaries (`<file ` or `<attachment `)
 * into copyable chunks under `maxCharsPerChunk`, wrapping each part with LLM continuation instructions.
 */
export function splitContextIntoChunks(fullOutput, maxCharsPerChunk = 120000) {
  if (!fullOutput || fullOutput.length <= maxCharsPerChunk) {
    return [{ index: 1, total: 1, content: fullOutput, chars: (fullOutput || '').length }];
  }

  const segments = fullOutput.split(/(?=<file\s|<attachment\s)/g);
  const rawChunks = [];
  let current = '';

  for (const seg of segments) {
    if (current.length + seg.length > maxCharsPerChunk && current.length > 0) {
      rawChunks.push(current);
      current = seg;
    } else {
      current += seg;
    }
  }
  if (current.length > 0) rawChunks.push(current);

  const total = rawChunks.length;
  return rawChunks.map((body, idx) => {
    const partNum = idx + 1;
    const footer = partNum < total
      ? `\n<!-- PART ${partNum}/${total}: Acknowledge receipt with "Ready for Part ${partNum + 1}" and wait before answering. -->`
      : `\n<!-- PART ${partNum}/${total} (FINAL): All codebase context is now provided. Proceed with the user's request. -->`;
    const wrapped = `<codebase_part index="${partNum}" total="${total}">\n${body}\n</codebase_part>${footer}`;
    return { index: partNum, total, content: wrapped, chars: wrapped.length };
  });
}
