/**
 * remoteIngestion.js - 1-Click GitHub Repo URL & .zip Archive Ingestion (v3.0)
 *
 * Pure URL parser (parseGitHubUrl) is safe in Node.js tests.
 * Uses lazy jsDelivr CDN import for fflate (8KB ESM) only when a .zip is dropped.
 */

const FFLATE_CDN = 'https://cdn.jsdelivr.net/npm/fflate@0.8.4/esm/browser.js';

/**
 * Parses GitHub repo URLs:
 * - https://github.com/owner/repo
 * - https://github.com/owner/repo/tree/branch/sub/path
 * - owner/repo
 */
export function parseGitHubUrl(input = '') {
  const trimmed = String(input).trim().replace(/\.git$/, '').replace(/\/+$/, '');
  if (!trimmed) return null;

  const shortMatch = trimmed.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (shortMatch) {
    return { owner: shortMatch[1], repo: shortMatch[2], branch: null, subpath: '' };
  }

  try {
    const url = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    if (!/^(www\.)?github\.com$/i.test(url.hostname)) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length < 2) return null;
    const owner = parts[0];
    const repo = parts[1];
    let branch = null;
    let subpath = '';
    if (parts[2] === 'tree' && parts[3]) {
      branch = parts[3];
      subpath = parts.slice(4).join('/');
    }
    return { owner, repo, branch, subpath };
  } catch {
    return null;
  }
}

/**
 * Fetches public GitHub repo files client-side with concurrency control (max 8 parallel).
 * Filters paths through `shouldIgnorePath(path)` BEFORE downloading raw contents to save bandwidth.
 */
export async function fetchGitHubRepo(urlOrSlug, { shouldIgnorePath, maxFiles = 250, token = '', onProgress } = {}) {
  const parsed = parseGitHubUrl(urlOrSlug);
  if (!parsed) throw new Error('Invalid GitHub URL. Use https://github.com/owner/repo or owner/repo');

  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  let branch = parsed.branch;
  if (!branch) {
    const metaRes = await fetch(`https://api.github.com/repos/${parsed.owner}/${parsed.repo}`, { headers });
    if (metaRes.status === 403) {
      throw new Error('GitHub API rate limit reached (60 req/hr unauthenticated). Optional: add a read-only GitHub PAT in Settings.');
    }
    if (!metaRes.ok) {
      throw new Error(`Repository not found or private (${metaRes.status})`);
    }
    const meta = await metaRes.json();
    branch = meta.default_branch || 'main';
  }

  const treeRes = await fetch(
    `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
    { headers }
  );
  if (!treeRes.ok) throw new Error(`Failed to fetch repo tree for branch "${branch}"`);
  const treeData = await treeRes.json();

  const prefix = parsed.subpath ? `${parsed.subpath}/` : '';
  const blobs = (treeData.tree || [])
    .filter((item) => item.type === 'blob' && (!prefix || item.path.startsWith(prefix)))
    .filter((item) => (item.size || 0) <= 1_500_000) // skip >1.5MB binaries
    .filter((item) => !shouldIgnorePath || !shouldIgnorePath(item.path))
    .slice(0, maxFiles);

  const results = [];
  let completed = 0;
  const concurrency = 8;
  const queue = [...blobs];

  async function worker() {
    while (queue.length > 0) {
      const item = queue.shift();
      const rawUrl = `https://raw.githubusercontent.com/${parsed.owner}/${parsed.repo}/${encodeURIComponent(branch)}/${item.path.split('/').map(encodeURIComponent).join('/')}`;
      try {
        const res = await fetch(rawUrl);
        if (res.ok) {
          const text = await res.text();
          if (!text.includes('\u0000')) {
            results.push({ path: item.path, content: text });
          }
        }
      } catch {
        // Ignore single-file fetch errors gracefully
      }
      completed++;
      onProgress?.({ completed, total: blobs.length, current: item.path });
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, blobs.length) }, worker));
  return { repoName: `${parsed.owner}/${parsed.repo}`, branch, files: results };
}

/**
 * Extracts a dropped .zip File client-side using lazy-loaded fflate (8KB ESM).
 */
export async function extractZipArchive(zipFile, { shouldIgnorePath, onProgress } = {}) {
  onProgress?.({ stage: 'loading_unzipper', progress: 10 });
  const { unzipSync, strFromU8 } = await import(/* @vite-ignore */ FFLATE_CDN);
  const bytes = new Uint8Array(await zipFile.arrayBuffer());
  onProgress?.({ stage: 'decompressing', progress: 40 });
  const entries = unzipSync(bytes);
  const paths = Object.keys(entries);
  const files = [];

  for (let i = 0; i < paths.length; i++) {
    const rawPath = paths[i];
    if (rawPath.endsWith('/')) continue; // directory entry
    if (shouldIgnorePath && shouldIgnorePath(rawPath)) continue;
    const data = entries[rawPath];
    if (!data || data.length === 0 || data.length > 2_000_000) continue;

    // Quick binary check on first 512 bytes
    let isBinary = false;
    const checkLen = Math.min(512, data.length);
    for (let b = 0; b < checkLen; b++) {
      if (data[b] === 0) {
        isBinary = true;
        break;
      }
    }
    if (isBinary) continue;

    files.push({ path: rawPath, content: strFromU8(data) });
  }
  onProgress?.({ stage: 'done', progress: 100 });
  return files;
}
