/**
 * diffContext.js - Git Diff / PR Priority Context Parser (v3.0)
 *
 * 100% pure JS, zero DOM dependencies, Node-testable.
 */

/**
 * Parses a unified `git diff` string and extracts modified file paths + stats.
 */
export function parseUnifiedDiff(diffText = '') {
  const clean = String(diffText).replace(/\r\n/g, '\n').trim();
  if (!clean) return { files: [], additions: 0, deletions: 0, raw: '' };

  const files = new Set();
  let additions = 0;
  let deletions = 0;

  for (const line of clean.split('\n')) {
    const gitHeader = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitHeader) {
      files.add(gitHeader[2].trim());
      continue;
    }
    const plusPath = line.match(/^\+\+\+ (?:b\/)?(.+)$/);
    if (plusPath && plusPath[1] !== '/dev/null') {
      files.add(plusPath[1].trim());
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }

  return {
    files: [...files],
    additions,
    deletions,
    raw: clean
  };
}

/**
 * Matches diff paths (e.g. `src/js/scanner.js`) against workspace paths
 * (e.g. `AICodeDrop/src/js/scanner.js` or `src/js/scanner.js`).
 */
export function matchDiffFilesToWorkspace(diffPaths, workspaceFiles) {
  const matchedPaths = new Set();
  for (const wf of workspaceFiles) {
    const normW = String(wf.path || '').replace(/\\/g, '/');
    for (const dp of diffPaths) {
      const normD = String(dp || '').replace(/\\/g, '/');
      if (normW === normD || normW.endsWith('/' + normD)) {
        matchedPaths.add(wf.path);
        break;
      }
    }
  }
  return matchedPaths;
}
