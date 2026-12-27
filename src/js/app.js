/**
 * app.js - Main Application Orchestrator (v2.5)
 * 
 * Coordinates:
 * - Scanning, nested .gitignore & zero-value sink purge
 * - Fast content-hash file deduplication (detects mirror/build duplicates like Deploy/)
 * - Optimization pipeline (Full, Compressed, Skeleton, Duplicate)
 * - Secret sanitization
 * - Non-blocking Web Worker token counting (o200k_base BPE)
 * - Full context overhead accounting (prompts, tree, manifests, XML tags)
 * - Structured XML (with <context_guide> & <architecture_map>) / Plain-text assembly
 * - Instant local Blob download & Netlify Serverless Telegram relay
 */

import {
  scanFileSystemEntries,
  scanFileList,
  sanitizeSecrets,
  computeContentHash,
  compileGitignore,
  isZeroValueSink,
  isDefaultIgnoredDir,
  isEligibleFile,
  MANIFEST_FILENAMES,
  getExtension,
  getFileDirectory,
  groupFilesByDirectory,
  getFolderSelectionState
} from './scanner.js';

import {
  isOcrSupportedFile,
  isPdfFile,
  extractImageOcr,
  extractPdfContent
} from './ocrEngine.js';

import {
  parseGitHubUrl,
  fetchGitHubRepo,
  extractZipArchive
} from './remoteIngestion.js';

import {
  autoFitToBudget,
  buildDependencyGraph,
  computeBlastRadius,
  splitContextIntoChunks
} from './budgeter.js';

import {
  parseUnifiedDiff,
  matchDiffFilesToWorkspace
} from './diffContext.js';

import {
  optimizeContent
} from './optimizer.js';

import {
  initTokenizer,
  estimateTokensSync,
  batchCountTokensAsync,
  calculateContextOverhead,
  getBudgetStatus,
  getTokenizerStatus,
  MODEL_THRESHOLDS
} from './tokenizer.js';

import {
  buildXmlContext,
  buildPlainTextContext,
  generateAsciiTree,
  extractManifestSummary
} from './xmlFormatter.js';

import {
  analyzeFile,
  buildArchitectureMap
} from './analyzer.js';

import {
  getPromptPreset,
  PROMPT_CATEGORIES,
  PROMPT_LIBRARY,
  filterPrompts,
  getLibraryPromptById,
  extractPromptPlaceholders,
  splitPromptIntoPrefixSuffix,
  autoFillPlaceholdersFromRepo
} from './presets.js';

// Application State
const state = {
  folderName: 'project',
  files: new Map(), // relativePath -> FileEntry
  manifestMap: new Map(), // path -> text
  totalTokens: 0,
  codeTokens: 0,
  overheadTokens: 0,
  outputFormat: 'xml', // 'xml' | 'text'
  searchQuery: '',
  options: {
    sanitize: true,
    preserveDocstrings: false
  },
  activePreviewFile: null,
  isWorkerTokenizing: false,
  viewMode: 'grouped', // 'grouped' | 'flat'
  collapsedFolders: new Set(),
  targetBudgetTokens: 120000,
  dependencyGraph: {},
  chunks: [],
  copiedChunks: new Set(),
  focusSnapshot: null,
  recentDiff: null,
  workerRequestId: 0,
  promptLibrary: {
    selectedCategory: 'Planning & Architecture',
    selectedPromptId: 'existing-project-plan',
    searchQuery: '',
    placementMode: 'split', // 'split' | 'prefix' | 'suffix'
    showRawPreview: false,
    placeholderValues: {},
    favorites: new Set(JSON.parse(localStorage.getItem('promptshelf_favorites') || '[]')),
    customPrompts: JSON.parse(localStorage.getItem('promptshelf_custom') || '[]')
  }
};

// DOM Elements
const dropZone = document.getElementById('dropZone');
const folderInput = document.getElementById('folderInput');
const btnSelectFolder = document.getElementById('btnSelectFolder');
const consoleOutput = document.getElementById('consoleOutput');
const selectionArea = document.getElementById('selectionArea');
const fileList = document.getElementById('fileList');
const searchInput = document.getElementById('fileSearch');
const toggleAllBtn = document.getElementById('toggleAllBtn');
const generateBtn = document.getElementById('generateBtn');
const copyBtn = document.getElementById('copyBtn');
const telegramBtn = document.getElementById('telegramBtn');
const customStart = document.getElementById('customStart');
const customEnd = document.getElementById('customEnd');
const promptPresetSelect = document.getElementById('promptPresetSelect');
const promptPresetDesc = document.getElementById('promptPresetDesc');

// Folder Selection & Grouping Controls
const viewModeBtn = document.getElementById('viewModeBtn');
const folderFilterBar = document.getElementById('folderFilterBar');
const folderPillsContainer = document.getElementById('folderPillsContainer');
const selectAllFoldersBtn = document.getElementById('selectAllFoldersBtn');
const deselectAllFoldersBtn = document.getElementById('deselectAllFoldersBtn');
const expandAllFoldersBtn = document.getElementById('expandAllFoldersBtn');
const collapseAllFoldersBtn = document.getElementById('collapseAllFoldersBtn');
const folderCountBadge = document.getElementById('folderCountBadge');

// Token Budget Elements
const tokenCountDisplay = document.getElementById('tokenCountDisplay');
const overheadTokensDisplay = document.getElementById('overheadTokensDisplay');
const tokenTierBadge = document.getElementById('tokenTierBadge');
const tokenProgressBar = document.getElementById('tokenProgressBar');
const tokenStatusText = document.getElementById('tokenStatusText');
const selectedFilesCount = document.getElementById('selectedFilesCount');
const totalSizeDisplay = document.getElementById('totalSizeDisplay');
const tokenizerStatusBadge = document.getElementById('tokenizerStatusBadge');
const modelCalibrationDisplay = document.getElementById('modelCalibrationDisplay');

// Bulk Mode Buttons
const bulkFullBtn = document.getElementById('bulkFullBtn');
const bulkCompressedBtn = document.getElementById('bulkCompressedBtn');
const bulkSkeletonBtn = document.getElementById('bulkSkeletonBtn');
const formatSelect = document.getElementById('formatSelect');

// Options checkboxes
const optSanitize = document.getElementById('optSanitize');
const optDocstrings = document.getElementById('optDocstrings');

// Preview Modal Elements
const previewModal = document.getElementById('previewModal');
const previewTitle = document.getElementById('previewTitle');
const previewModeBadge = document.getElementById('previewModeBadge');
const previewCode = document.getElementById('previewCode');
const closePreviewBtn = document.getElementById('closePreviewBtn');

// v3.0 Multimodal, Remote, Budget & Chunker Elements
const btnAddAttachment = document.getElementById('btnAddAttachment');
const attachmentInput = document.getElementById('attachmentInput');
const githubFetchBar = document.getElementById('githubFetchBar');
const githubUrlInput = document.getElementById('githubUrlInput');
const btnFetchGitHub = document.getElementById('btnFetchGitHub');
const ingestionStatusPill = document.getElementById('ingestionStatusPill');
const ingestionStatusText = document.getElementById('ingestionStatusText');
const budgetPresetPills = document.getElementById('budgetPresetPills');
const btnAutoFitBudget = document.getElementById('btnAutoFitBudget');
const btnResetFocus = document.getElementById('btnResetFocus');
const btnSplitParts = document.getElementById('btnSplitParts');
const chunkCopyBar = document.getElementById('chunkCopyBar');
const chunkCopyLabel = document.getElementById('chunkCopyLabel');
const chunkButtonsWrap = document.getElementById('chunkButtonsWrap');
const toastContainer = document.getElementById('toastContainer');
const tokenHeatmapWrap = document.getElementById('tokenHeatmapWrap');
const tokenHeatmapBar = document.getElementById('tokenHeatmapBar');
const heatmapHoverLabel = document.getElementById('heatmapHoverLabel');
const btnOpenDiffModal = document.getElementById('btnOpenDiffModal');
const diffActiveDot = document.getElementById('diffActiveDot');
const diffModal = document.getElementById('diffModal');
const closeDiffModalBtn = document.getElementById('closeDiffModalBtn');
const diffInputTextarea = document.getElementById('diffInputTextarea');
const diffStatsLabel = document.getElementById('diffStatsLabel');
const btnApplyDiff = document.getElementById('btnApplyDiff');
const btnClearDiff = document.getElementById('btnClearDiff');
const btnDiffFocusMode = document.getElementById('btnDiffFocusMode');
const btnOpenCmdPalette = document.getElementById('btnOpenCmdPalette');
const cmdPaletteModal = document.getElementById('cmdPaletteModal');
const cmdPaletteInput = document.getElementById('cmdPaletteInput');
const cmdPaletteResults = document.getElementById('cmdPaletteResults');
const closeCmdPaletteBtn = document.getElementById('closeCmdPaletteBtn');

// v3.0 UX Redesign Elements (Stepper, Demo, Friendly Readiness, Floating Dock, Global Drop)
const latestLogPreview = document.getElementById('latestLogPreview');
const btnLoadDemo = document.getElementById('btnLoadDemo');
const btnLoadDemoHero = document.getElementById('btnLoadDemoHero');
const dropZoneSection = document.getElementById('dropZoneSection');
const loadedProjectBanner = document.getElementById('loadedProjectBanner');
const loadedBannerName = document.getElementById('loadedBannerName');
const loadedBannerCount = document.getElementById('loadedBannerCount');
const btnToggleDropzone = document.getElementById('btnToggleDropzone');
const btnBannerReset = document.getElementById('btnBannerReset');
const btnClearWorkspace = document.getElementById('btnClearWorkspace');
const step1Pill = document.getElementById('step1Pill');
const step2Pill = document.getElementById('step2Pill');
const step3Pill = document.getElementById('step3Pill');
const friendlyFitHeadline = document.getElementById('friendlyFitHeadline');
const outputSettingsBadge = document.getElementById('outputSettingsBadge');
const quickGoalGrid = document.getElementById('quickGoalGrid');
const quickTaskInput = document.getElementById('quickTaskInput');
const btnTogglePromptStudio = document.getElementById('btnTogglePromptStudio');
const promptStudioBody = document.getElementById('promptStudioBody');
const promptStudioChevron = document.getElementById('promptStudioChevron');
const autoSplitHintPill = document.getElementById('autoSplitHintPill');
const floatingActionDock = document.getElementById('floatingActionDock');
const dockStatusDot = document.getElementById('dockStatusDot');
const dockTokenSummary = document.getElementById('dockTokenSummary');
const dockFitSub = document.getElementById('dockFitSub');
const dockPreviewBtn = document.getElementById('dockPreviewBtn');
const dockDownloadBtn = document.getElementById('dockDownloadBtn');
const dockCopyBtn = document.getElementById('dockCopyBtn');
const previewCopyBtn = document.getElementById('previewCopyBtn');
const globalDropOverlay = document.getElementById('globalDropOverlay');

function formatCompactTokens(n = 0) {
  const num = Number(n) || 0;
  if (num >= 1000000) return `${(num / 1000000).toFixed(1)}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(num >= 10000 ? 0 : 1)}k`;
  return String(num);
}

function updateStepperState(hasFiles) {
  if (!step1Pill || !step2Pill || !step3Pill) return;
  step1Pill.className = `step-pill ${hasFiles ? 'step-done' : 'step-active'} inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border transition-all`;
  step2Pill.className = `step-pill ${hasFiles ? 'step-active' : ''} inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border transition-all`;
  step3Pill.className = `step-pill ${hasFiles ? 'step-active' : ''} inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border transition-all`;
}

function updateOutputSettingsBadge() {
  if (!outputSettingsBadge) return;
  const fmt = (formatSelect?.value || state.outputFormat) === 'xml' ? 'XML' : 'Plain Text';
  const sec = state.options.sanitize ? 'Secrets Hidden ✓' : 'Secrets Unredacted';
  outputSettingsBadge.textContent = `(${fmt} • ${sec})`;
}

function showLoadedBanner(collapseDropzone = true) {
  const hasFiles = state.files.size > 0;
  if (loadedProjectBanner) {
    loadedProjectBanner.classList.toggle('hidden', !hasFiles);
  }
  if (loadedBannerName) loadedBannerName.textContent = state.folderName || 'project';
  if (loadedBannerCount) loadedBannerCount.textContent = `(${state.files.size} file${state.files.size === 1 ? '' : 's'})`;
  if (dropZoneSection && hasFiles && collapseDropzone) {
    dropZoneSection.classList.add('hidden');
  } else if (dropZoneSection && !hasFiles) {
    dropZoneSection.classList.remove('hidden');
  }
  updateStepperState(hasFiles);
}

function showToast(msg, type = 'info') {
  if (!toastContainer) return;
  const el = document.createElement('div');
  const tone =
    type === 'success' ? 'bg-emeraldMint-bg text-emerald-800 border-emeraldMint-border' :
    type === 'warn' ? 'bg-amberSand-bg text-amber-800 border-amberSand-border' :
    type === 'error' ? 'bg-crimsonCoral-bg text-rose-800 border-crimsonCoral-border' :
    'bg-white text-charcoal-900 border-sand-300';
  el.className = `toast-enter pointer-events-auto px-4 py-2.5 rounded-2xl border shadow-soft-card-hover text-xs font-mono font-semibold ${tone}`;
  el.textContent = msg;
  toastContainer.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s ease';
    setTimeout(() => el.remove(), 260);
  }, 3600);
}

function setIngestionStatus(text) {
  if (!ingestionStatusPill || !ingestionStatusText) return;
  if (!text) {
    ingestionStatusPill.classList.add('hidden');
    return;
  }
  ingestionStatusText.textContent = text;
  ingestionStatusPill.classList.remove('hidden');
}

/**
 * Terminal Logger with color and timestamp
 */
function log(msg, type = 'info') {
  if (!consoleOutput) return;

  const line = document.createElement('div');
  line.className = 'py-0.5 leading-relaxed font-mono text-xs flex items-start gap-2';

  const time = new Date().toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const timeSpan = document.createElement('span');
  timeSpan.className = 'text-gray-500 select-none';
  timeSpan.textContent = `[${time}]`;
  line.appendChild(timeSpan);

  const textSpan = document.createElement('span');

  switch (type) {
    case 'success':
      textSpan.className = 'text-emerald-400 font-semibold';
      textSpan.textContent = `[OK] ${msg}`;
      break;
    case 'warn':
      textSpan.className = 'text-amber-300';
      textSpan.textContent = `[WARN] ${msg}`;
      break;
    case 'error':
      textSpan.className = 'text-rose-400 font-semibold';
      textSpan.textContent = `[ERR] ${msg}`;
      break;
    case 'engine':
      textSpan.className = 'text-cyan-400';
      textSpan.textContent = `[ENGINE] ${msg}`;
      break;
    case 'filter':
      textSpan.className = 'text-indigo-300';
      textSpan.textContent = `[FILTER] ${msg}`;
      break;
    case 'dedup':
      textSpan.className = 'text-purple-400 font-semibold';
      textSpan.textContent = `[DEDUP] ${msg}`;
      break;
    default:
      textSpan.className = 'text-slate-300';
      textSpan.textContent = `> ${msg}`;
      break;
  }

  line.appendChild(textSpan);
  consoleOutput.appendChild(line);
  consoleOutput.scrollTop = consoleOutput.scrollHeight;
  if (latestLogPreview) latestLogPreview.textContent = msg;
}

/**
 * Format bytes to readable size
 */
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/**
 * Reset application state and view
 */
function resetState() {
  state.files.clear();
  state.manifestMap.clear();
  state.collapsedFolders.clear();
  state.totalTokens = 0;
  state.codeTokens = 0;
  state.overheadTokens = 0;
  if (fileList) fileList.innerHTML = '';
  if (consoleOutput) consoleOutput.innerHTML = '';
  if (folderPillsContainer) folderPillsContainer.innerHTML = '';
  if (folderFilterBar) {
    folderFilterBar.classList.add('hidden');
    folderFilterBar.classList.remove('flex');
  }
  if (folderCountBadge) folderCountBadge.textContent = '';
  if (selectionArea) selectionArea.classList.add('hidden');
  if (floatingActionDock) floatingActionDock.classList.add('hidden');
  if (loadedProjectBanner) loadedProjectBanner.classList.add('hidden');
  if (dropZoneSection) dropZoneSection.classList.remove('hidden');
  if (autoSplitHintPill) autoSplitHintPill.classList.add('hidden');
  if (chunkCopyBar) chunkCopyBar.classList.add('hidden');
  if (btnResetFocus) btnResetFocus.classList.add('hidden');
  if (diffActiveDot) diffActiveDot.classList.add('hidden');
  state.focusSnapshot = null;
  state.recentDiff = null;
  state.chunks = [];
  updateStepperState(false);
  updateBudgetDashboard();
}

/**
 * Process raw file content into transformed content based on file mode
 */
function processFileEntry(entry) {
  if (entry.mode === 'duplicate') {
    entry.optimizedContent = '';
    entry.tokens = 5; // Pointer tag cost only
    return entry;
  }

  let content = entry.rawContent;

  // 1. Sanitization pass
  if (state.options.sanitize) {
    content = sanitizeSecrets(content);
  }

  // 2. Optimization pass (whitespace, comments, skeleton, SVG/JSON minification)
  content = optimizeContent(content, entry.path, entry.mode, {
    preserveDocstrings: state.options.preserveDocstrings
  });

  entry.optimizedContent = content;
  entry.tokens = estimateTokensSync(content);
  return entry;
}

/**
 * Re-computes token counts, overhead, and updates UI dashboard
 */
function updateBudgetDashboard() {
  let codeTokens = 0;
  let selectedCount = 0;
  let totalSizeBytes = 0;
  const selectedPaths = [];

  for (const entry of state.files.values()) {
    if (entry.selected) {
      codeTokens += (entry.tokens || 0);
      selectedCount++;
      totalSizeBytes += (entry.optimizedContent ? entry.optimizedContent.length : (entry.mode === 'duplicate' ? 50 : entry.size));
      selectedPaths.push(entry.path);
    }
  }

  state.codeTokens = codeTokens;

  // Calculate full wrapper overhead (ASCII tree + prompts + manifests + architecture map + XML tags)
  const format = formatSelect ? formatSelect.value : state.outputFormat;
  const userInstructions = customStart ? customStart.value : '';
  const userPrompt = customEnd ? customEnd.value : '';
  const asciiTree = generateAsciiTree(state.folderName, selectedPaths);

  const manifestSummaries = extractManifestSummary(state.manifestMap);
  const manifestText = manifestSummaries.map(m => m.summary).join('\n');

  const selectedAnalyses = selectedPaths.map(p => analyzeFile(p, state.files.get(p)?.rawContent || ''));
  const archMapText = buildArchitectureMap(selectedAnalyses);

  const overheadTokens = calculateContextOverhead({
    userInstructions,
    userPrompt,
    asciiTree,
    manifestSummary: manifestText,
    architectureMap: archMapText,
    fileCount: selectedCount,
    format
  });

  state.overheadTokens = overheadTokens;
  const totalTokens = codeTokens + overheadTokens;
  state.totalTokens = totalTokens;

  // Update DOM counts
  if (tokenCountDisplay) {
    tokenCountDisplay.textContent = totalTokens.toLocaleString();
  }
  if (overheadTokensDisplay) {
    overheadTokensDisplay.textContent = `(${codeTokens.toLocaleString()} code + ${overheadTokens.toLocaleString()} prompt/XML overhead)`;
  }
  if (selectedFilesCount) {
    selectedFilesCount.textContent = `${selectedCount} / ${state.files.size} files`;
  }
  if (totalSizeDisplay) {
    totalSizeDisplay.textContent = formatBytes(totalSizeBytes);
  }

  // Compute status against model context thresholds
  const budget = getBudgetStatus(totalTokens);

  if (tokenStatusText) {
    tokenStatusText.textContent = budget.statusText;
  }

  // Friendly plain-English readiness pill
  let friendlyText = '✓ Ready for ChatGPT, Claude & Gemini';
  let friendlyClass = 'bg-emeraldMint-bg text-emerald-800 border-emeraldMint-border';
  let dockDotColor = 'bg-emerald-500';
  let dockSub = 'Ready to paste into ChatGPT, Claude & Gemini';

  if (totalTokens > MODEL_THRESHOLDS.CLAUDE_200K) {
    friendlyText = '⚠ Very Large — Click "Auto-Shrink" or Split Parts';
    friendlyClass = 'bg-amberSand-bg text-amber-800 border-amberSand-border';
    dockDotColor = 'bg-amber-500';
    dockSub = 'Very large — fits Gemini 1M or use Auto-Shrink';
  } else if (totalTokens > MODEL_THRESHOLDS.GPT4O_128K) {
    friendlyText = '✓ Fits Claude (200K) & Gemini (1M)';
    friendlyClass = 'bg-indigo-50 text-indigo-800 border-indigo-200';
    dockDotColor = 'bg-indigo-500';
    dockSub = 'Fits Claude (200K) & Gemini (1M)';
  } else if (totalTokens > MODEL_THRESHOLDS.STANDARD_32K) {
    friendlyText = '✓ Fits GPT-4o, Claude & Gemini';
    friendlyClass = 'bg-teal-50 text-teal-800 border-teal-200';
    dockDotColor = 'bg-teal-600';
    dockSub = 'Fits GPT-4o, Claude & Gemini';
  }

  if (friendlyFitHeadline) {
    friendlyFitHeadline.textContent = friendlyText;
    friendlyFitHeadline.className = `px-3 py-1 rounded-full text-xs font-bold border inline-flex items-center gap-1.5 ${friendlyClass}`;
  }

  // Floating Bottom Action Dock sync
  if (floatingActionDock) {
    floatingActionDock.classList.toggle('hidden', state.files.size === 0);
  }
  if (dockTokenSummary) {
    dockTokenSummary.textContent = `${formatCompactTokens(totalTokens)} tokens • ${selectedCount} file${selectedCount === 1 ? '' : 's'}`;
  }
  if (dockFitSub) dockFitSub.textContent = dockSub;
  if (dockStatusDot) dockStatusDot.className = `w-2.5 h-2.5 rounded-full shrink-0 ${dockDotColor}`;

  // Auto-split hint when context is likely > 120k chars (~30k+ tokens)
  if (autoSplitHintPill) {
    const isLarge = totalSizeBytes > 120000 || totalTokens > 30000;
    autoSplitHintPill.classList.toggle('hidden', !isLarge || state.files.size === 0);
  }

  updateOutputSettingsBadge();
  updateStepperState(state.files.size > 0);

  if (tokenTierBadge) {
    tokenTierBadge.className = `px-2.5 py-0.5 rounded-full text-xs font-semibold text-white ${budget.badgeColor}`;
    if (totalTokens <= MODEL_THRESHOLDS.STANDARD_32K) {
      tokenTierBadge.textContent = '32K Budget';
    } else if (totalTokens <= MODEL_THRESHOLDS.GPT4O_128K) {
      tokenTierBadge.textContent = '128K Budget (GPT-4o)';
    } else if (totalTokens <= MODEL_THRESHOLDS.CLAUDE_200K) {
      tokenTierBadge.textContent = '200K Budget (Claude)';
    } else {
      tokenTierBadge.textContent = '1M+ Budget (Gemini)';
    }
  }

  if (tokenProgressBar) {
    const baseline = totalTokens > MODEL_THRESHOLDS.CLAUDE_200K ? MODEL_THRESHOLDS.GEMINI_1M : MODEL_THRESHOLDS.CLAUDE_200K;
    const pct = Math.min(100, Math.max(1, Math.round((totalTokens / baseline) * 100)));
    tokenProgressBar.style.width = `${pct}%`;
    tokenProgressBar.className = `h-full rounded-full token-bar-fill ${budget.badgeColor}`;
  }

  // Model calibration details
  if (modelCalibrationDisplay) {
    const cal = budget.calibrated;
    modelCalibrationDisplay.textContent = `OpenAI: ~${cal.openai.toLocaleString()} | Claude (+8%): ~${cal.claude.toLocaleString()} | Gemini (+4%): ~${cal.gemini.toLocaleString()}`;
  }

  // Telegram payload warning check
  if (telegramBtn) {
    const isOverLimit = totalSizeBytes > (4.5 * 1024 * 1024);
    if (isOverLimit) {
      telegramBtn.classList.add('opacity-50');
      telegramBtn.title = 'Payload exceeds 4.5MB Netlify serverless limit. Use local download.';
    } else {
      telegramBtn.classList.remove('opacity-50');
      telegramBtn.title = 'Send context file to configured Telegram Chat';
    }
  }

  renderTokenHeatmap();
}

const HEATMAP_COLORS = ['#0D9488', '#374151', '#F59E0B', '#6366F1', '#F43F5E', '#14B8A6', '#4B5563', '#94A3B8'];

/**
 * Renders the interactive 12px stacked horizontal Token Heatmap bar
 * for the top 8 heaviest selected files. Clicking scrolls & pulses the row.
 */
function renderTokenHeatmap() {
  if (!tokenHeatmapWrap || !tokenHeatmapBar) return;
  const selected = Array.from(state.files.values()).filter((e) => e.selected && (e.tokens || 0) > 0);
  if (selected.length === 0) {
    tokenHeatmapWrap.classList.add('hidden');
    return;
  }

  const totalCode = selected.reduce((sum, e) => sum + (e.tokens || 0), 0);
  if (totalCode <= 0) {
    tokenHeatmapWrap.classList.add('hidden');
    return;
  }

  const sorted = [...selected].sort((a, b) => (b.tokens || 0) - (a.tokens || 0));
  const top = sorted.slice(0, 8);
  const otherTokens = sorted.slice(8).reduce((sum, e) => sum + (e.tokens || 0), 0);

  tokenHeatmapBar.innerHTML = '';
  top.forEach((entry, i) => {
    const pct = Math.max(1.5, ((entry.tokens || 0) / totalCode) * 100);
    const label = `${entry.path} • ${(entry.tokens || 0).toLocaleString()} tok • ${Math.round(((entry.tokens || 0) / totalCode) * 100)}%`;
    const seg = document.createElement('div');
    seg.className = 'heatmap-seg';
    seg.style.width = `${pct}%`;
    seg.style.backgroundColor = HEATMAP_COLORS[i % HEATMAP_COLORS.length];
    seg.title = label;
    seg.addEventListener('mouseenter', () => {
      if (heatmapHoverLabel) heatmapHoverLabel.textContent = label;
    });
    seg.addEventListener('mouseleave', () => {
      if (heatmapHoverLabel) heatmapHoverLabel.textContent = '';
    });
    seg.addEventListener('click', () => {
      const targetRow = fileList?.querySelector(`[data-file-path="${CSS.escape(entry.path)}"]`);
      if (targetRow) {
        targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
        targetRow.classList.remove('heatmap-pulse');
        void targetRow.offsetWidth;
        targetRow.classList.add('heatmap-pulse');
      } else {
        showToast(`${entry.path} (${(entry.tokens || 0).toLocaleString()} tokens)`, 'info');
      }
    });
    tokenHeatmapBar.appendChild(seg);
  });

  if (otherTokens > 0) {
    const pct = Math.max(1, (otherTokens / totalCode) * 100);
    const otherSeg = document.createElement('div');
    otherSeg.className = 'heatmap-seg';
    otherSeg.style.width = `${pct}%`;
    otherSeg.style.backgroundColor = '#CBD5E1';
    const label = `${sorted.length - 8} other files • ${otherTokens.toLocaleString()} tok • ${Math.round((otherTokens / totalCode) * 100)}%`;
    otherSeg.title = label;
    otherSeg.addEventListener('mouseenter', () => {
      if (heatmapHoverLabel) heatmapHoverLabel.textContent = label;
    });
    otherSeg.addEventListener('mouseleave', () => {
      if (heatmapHoverLabel) heatmapHoverLabel.textContent = '';
    });
    tokenHeatmapBar.appendChild(otherSeg);
  }

  tokenHeatmapWrap.classList.remove('hidden');
}

/**
 * Triggers background Web Worker batch tokenization
 */
function runWorkerBatchTokenization() {
  if (state.files.size === 0) return;

  const reqId = ++state.workerRequestId;
  state.isWorkerTokenizing = true;
  if (tokenizerStatusBadge) {
    tokenizerStatusBadge.textContent = 'Calculating exact BPE (o200k)...';
    tokenizerStatusBadge.className = 'text-[10px] font-mono text-teal-600 font-semibold animate-pulse';
  }

  const batch = {};
  for (const [path, entry] of state.files.entries()) {
    if (entry.mode !== 'duplicate') {
      batch[path] = entry.optimizedContent || entry.rawContent;
    }
  }

  batchCountTokensAsync(batch).then((results) => {
    // Drop stale worker replies when a newer request is in flight
    if (reqId !== state.workerRequestId) return;
    state.isWorkerTokenizing = false;
    let updatedCount = 0;

    for (const [path, exactTokens] of Object.entries(results)) {
      const entry = state.files.get(path);
      if (entry && entry.mode !== 'duplicate') {
        entry.tokens = exactTokens;
        updatedCount++;
      }
    }

    if (tokenizerStatusBadge) {
      const status = getTokenizerStatus();
      tokenizerStatusBadge.textContent = status.isExact ? `Exact BPE (${status.encoding})` : 'Heuristic Estimate';
      tokenizerStatusBadge.className = status.isExact
        ? 'text-[10px] font-mono text-emerald-700 font-bold'
        : 'text-[10px] font-mono text-amber-700 font-semibold';
    }

    renderFileList();
    updateBudgetDashboard();
    log(`Web Worker completed exact BPE tokenization for ${updatedCount} files`, 'success');
  }).catch((err) => {
    state.isWorkerTokenizing = false;
    log(`Worker tokenization error: ${err.message}`, 'warn');
  });
}

/**
 * Toggle selection of all files inside a given directory
 */
function setFolderSelection(folderPath, isSelected) {
  let count = 0;
  for (const entry of state.files.values()) {
    if (getFileDirectory(entry.path) === folderPath) {
      entry.selected = isSelected;
      count++;
    }
  }
  log(`${isSelected ? 'Selected' : 'Deselected'} all ${count} files in "${folderPath}"`, 'engine');
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();
}

/**
 * Set mode (full | compressed | skeleton) for all files in a folder
 */
function setFolderMode(folderPath, mode) {
  let count = 0;
  for (const entry of state.files.values()) {
    if (getFileDirectory(entry.path) === folderPath) {
      if (entry.isDuplicateOf && mode !== 'full') {
        entry.mode = 'duplicate';
      } else {
        entry.mode = mode;
      }
      processFileEntry(entry);
      count++;
    }
  }
  log(`Set mode "${mode.toUpperCase()}" for ${count} files in "${folderPath}"`, 'engine');
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();
  runWorkerBatchTokenization();
}

/**
 * Toggle collapsed state of a folder in grouped view
 */
function toggleFolderCollapse(folderPath) {
  if (state.collapsedFolders.has(folderPath)) {
    state.collapsedFolders.delete(folderPath);
  } else {
    state.collapsedFolders.add(folderPath);
  }
  renderFileList();
}

/**
 * Renders the folder pills/chips above the file list
 */
function renderFolderPills() {
  if (!folderPillsContainer || !folderFilterBar) return;

  const entries = Array.from(state.files.values());
  if (entries.length === 0) {
    folderFilterBar.classList.add('hidden');
    folderFilterBar.classList.remove('flex');
    return;
  }

  folderFilterBar.classList.remove('hidden');
  folderFilterBar.classList.add('flex');

  const folderMap = groupFilesByDirectory(entries);
  if (folderCountBadge) {
    folderCountBadge.textContent = `${folderMap.size} folder${folderMap.size === 1 ? '' : 's'}`;
  }

  folderPillsContainer.innerHTML = '';
  const fragment = document.createDocumentFragment();

  for (const [folderPath, folderEntries] of folderMap.entries()) {
    const selState = getFolderSelectionState(folderEntries);
    const selectedCount = folderEntries.filter(e => e.selected).length;

    const chip = document.createElement('div');
    chip.className = `folder-chip inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-mono border cursor-pointer select-none transition-all shadow-sm active:scale-95 ${
      selState === 'all'
        ? 'bg-teal-50 border-teal-600 text-teal-800 font-bold'
        : selState === 'partial'
        ? 'bg-amberSand-bg border-amberSand-border text-amberSand-text font-semibold'
        : 'bg-sand-50 border-sand-300 text-charcoal-500 hover:bg-white hover:text-charcoal-800'
    }`;
    chip.title = `Click to toggle selection for all files in "${folderPath}" (${selectedCount}/${folderEntries.length} selected)`;

    // Checkbox inside pill
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selState === 'all';
    checkbox.indeterminate = selState === 'partial';
    checkbox.className = 'w-3.5 h-3.5 rounded text-teal-600 bg-sand-50 border-sand-300 focus:ring-0 cursor-pointer pointer-events-none';

    // Folder icon + Name
    const nameSpan = document.createElement('span');
    nameSpan.className = 'font-semibold truncate max-w-[150px]';
    nameSpan.textContent = folderPath;

    // Badge showing count
    const countBadge = document.createElement('span');
    countBadge.className = 'text-[10px] opacity-75';
    countBadge.textContent = `(${selectedCount}/${folderEntries.length})`;

    chip.appendChild(checkbox);
    chip.appendChild(nameSpan);
    chip.appendChild(countBadge);

    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      const shouldSelect = selState !== 'all';
      setFolderSelection(folderPath, shouldSelect);
    });

    fragment.appendChild(chip);
  }

  folderPillsContainer.appendChild(fragment);
}

/**
 * Synchronize a specific folder header without re-rendering entire list
 */
function syncFolderHeaderState(folderPath) {
  if (!fileList) return;
  const safePath = folderPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const folderHeader = fileList.querySelector(`[data-folder="${safePath}"]`);
  if (!folderHeader) return;

  const entriesInFolder = Array.from(state.files.values()).filter(e => getFileDirectory(e.path) === folderPath);
  const selState = getFolderSelectionState(entriesInFolder);
  const checkbox = folderHeader.querySelector('.folder-select-checkbox');
  if (checkbox) {
    checkbox.checked = selState === 'all';
    checkbox.indeterminate = selState === 'partial';
  }

  const countBadge = folderHeader.querySelector('.folder-count-badge');
  if (countBadge) {
    const selCount = entriesInFolder.filter(e => e.selected).length;
    countBadge.textContent = `${selCount}/${entriesInFolder.length} files`;
  }
}

/**
 * Creates a file row element
 */
function createFileRowElement(entry) {
  const row = document.createElement('div');
  row.setAttribute('data-file-path', entry.path);
  row.className = `flex flex-col sm:flex-row sm:items-center justify-between p-3 rounded-2xl border border-sand-200 bg-white hover:border-sand-300 shadow-soft-card transition-all gap-2`;

  // Left section: checkbox + badges + path
  const left = document.createElement('div');
  left.className = 'flex items-center gap-2.5 min-w-0 flex-1';

  const checkbox = document.createElement('input');
  checkbox.type = 'checkbox';
  checkbox.checked = entry.selected;
  checkbox.className = 'w-4 h-4 rounded text-teal-600 bg-sand-50 border-sand-300 focus:ring-teal-600 cursor-pointer';
  checkbox.addEventListener('change', () => {
    entry.selected = checkbox.checked;
    updateBudgetDashboard();
    renderFolderPills();
    syncFolderHeaderState(getFileDirectory(entry.path));
  });

  const ext = getExtension(entry.path);
  const badge = document.createElement('span');
  badge.className = 'px-2 py-0.5 text-[10px] uppercase font-mono font-bold rounded-lg bg-sand-100 text-charcoal-700 border border-sand-200';
  badge.textContent = ext || 'txt';

  left.appendChild(checkbox);
  left.appendChild(badge);

  // Duplicate badge [DUP]
  if (entry.isDuplicateOf) {
    const dupBadge = document.createElement('span');
    dupBadge.className = 'px-2 py-0.5 text-[10px] uppercase font-mono font-bold rounded-lg bg-purple-50 text-purple-700 border border-purple-200';
    dupBadge.textContent = 'DUP';
    dupBadge.title = `Identical content to ${entry.isDuplicateOf}`;
    left.appendChild(dupBadge);
  }

  // Attachment badge [OCR/PDF]
  if (entry.isAttachment) {
    const attBadge = document.createElement('span');
    attBadge.className = 'px-2 py-0.5 text-[10px] uppercase font-mono font-bold rounded-lg bg-teal-50 text-teal-700 border border-teal-200';
    attBadge.textContent = entry.attachmentMeta?.sourceType?.startsWith('pdf') ? 'PDF' : 'OCR';
    attBadge.title = entry.attachmentMeta?.confidence
      ? `OCR confidence: ${entry.attachmentMeta.confidence}%`
      : entry.attachmentMeta?.pages ? `${entry.attachmentMeta.pages} pages extracted` : 'Extracted attachment';
    left.appendChild(attBadge);
  }

  // Pin toggle indicator
  if (entry.pinned) {
    const pinDot = document.createElement('span');
    pinDot.className = 'text-[11px]';
    pinDot.textContent = '📌';
    pinDot.title = 'Pinned (protected from Auto-Fit downgrade)';
    left.appendChild(pinDot);
  }

  // Active Git Diff badge [DIFF]
  if (entry.inDiff) {
    const diffBadge = document.createElement('span');
    diffBadge.className = 'px-2 py-0.5 text-[10px] uppercase font-mono font-bold rounded-lg bg-amberSand-bg text-amber-800 border border-amberSand-border';
    diffBadge.textContent = 'DIFF';
    diffBadge.title = 'Touched by active git diff';
    left.appendChild(diffBadge);
  }

  const pathLabel = document.createElement('span');
  pathLabel.className = 'font-mono text-xs truncate cursor-pointer hover:text-teal-700 transition-colors';
  const lastSlash = entry.path.lastIndexOf('/');
  if (lastSlash !== -1) {
    const dirSpan = document.createElement('span');
    dirSpan.className = 'text-charcoal-400';
    dirSpan.textContent = entry.path.slice(0, lastSlash + 1);
    const fileSpan = document.createElement('span');
    fileSpan.className = 'font-bold text-charcoal-900';
    fileSpan.textContent = entry.path.slice(lastSlash + 1);
    pathLabel.appendChild(dirSpan);
    pathLabel.appendChild(fileSpan);
  } else {
    pathLabel.className = 'font-mono text-xs font-bold text-charcoal-900 truncate cursor-pointer hover:text-teal-700 transition-colors';
    pathLabel.textContent = entry.path;
  }
  pathLabel.title = entry.isDuplicateOf ? `Duplicate of ${entry.isDuplicateOf}` : `Click to preview: ${entry.path}`;
  pathLabel.addEventListener('click', () => openPreviewModal(entry));

  left.appendChild(pathLabel);

  // Right section: Size + Tokens + Mode Segmented Selector + Preview Button
  const right = document.createElement('div');
  right.className = 'flex items-center gap-2.5 shrink-0 self-end sm:self-auto';

  // Human-friendly token count badge
  const tokenBadge = document.createElement('span');
  tokenBadge.className = entry.isDuplicateOf
    ? 'font-mono text-[11px] text-purple-700 bg-purple-50 border border-purple-200 px-2 py-0.5 rounded-lg font-bold'
    : 'font-mono text-[11px] text-charcoal-700 bg-sand-100 border border-sand-200 px-2 py-0.5 rounded-lg font-bold';
  tokenBadge.textContent = entry.isDuplicateOf ? `dup` : formatCompactTokens(entry.tokens || 0);
  tokenBadge.title = entry.isDuplicateOf ? 'Identical duplicate (pointer reference only)' : `~${(entry.tokens || 0).toLocaleString()} tokens`;

  // Mode Selector (Full | Compact | Outline | Dup)
  const modeGroup = document.createElement('div');
  modeGroup.className = 'inline-flex rounded-xl shadow-sm border border-sand-200 bg-sand-50 p-0.5 text-xs';

  const modes = [
    { key: 'full', label: 'Full', title: 'Complete code (100% verbatim)' },
    { key: 'compressed', label: 'Compact', title: 'Smart Compact — no comments, saves ~30%' },
    { key: 'skeleton', label: 'Outline', title: 'Outline Only — signatures only, saves ~75%' }
  ];

  if (entry.isDuplicateOf) {
    modes.push({ key: 'duplicate', label: 'Dup', title: `Referenced duplicate of ${entry.isDuplicateOf}` });
  }

  modes.forEach(m => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `px-2.5 py-0.5 rounded-lg mode-btn font-mono text-[11px] ${
      entry.mode === m.key ? `active-${m.key}` : 'text-charcoal-500 hover:text-charcoal-900'
    }`;
    btn.textContent = m.label;
    btn.title = m.title;

    btn.addEventListener('click', () => {
      if (entry.mode === m.key) return;
      entry.mode = m.key;
      processFileEntry(entry);
      tokenBadge.textContent = entry.mode === 'duplicate' ? 'dup' : formatCompactTokens(entry.tokens || 0);
      tokenBadge.title = entry.mode === 'duplicate' ? 'Identical duplicate' : `~${(entry.tokens || 0).toLocaleString()} tokens`;

      Array.from(modeGroup.children).forEach((b, idx) => {
        b.className = `px-2.5 py-0.5 rounded-lg mode-btn font-mono text-[11px] ${
          modes[idx].key === m.key ? `active-${modes[idx].key}` : 'text-charcoal-500 hover:text-charcoal-900'
        }`;
      });

      updateBudgetDashboard();
      runWorkerBatchTokenization();
    });

    modeGroup.appendChild(btn);
  });

  // Pin Button (protects file from Auto-Fit budget downgrade)
  const pinBtn = document.createElement('button');
  pinBtn.type = 'button';
  pinBtn.className = `p-1 rounded-lg transition-all ${entry.pinned ? 'bg-amberSand-bg text-amber-700 border border-amberSand-border' : 'text-charcoal-400 hover:text-charcoal-900 hover:bg-sand-100'}`;
  pinBtn.title = entry.pinned ? 'Unlock file' : 'Lock Full — prevents Auto-Shrink from compressing this file';
  pinBtn.textContent = '📌';
  pinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    entry.pinned = !entry.pinned;
    renderFileList();
    showToast(entry.pinned ? `Locked Full: ${entry.path}` : `Unlocked: ${entry.path}`, 'info');
  });

  // Blast-Radius Focus Button
  const focusBtn = document.createElement('button');
  focusBtn.type = 'button';
  focusBtn.className = 'text-charcoal-400 hover:text-teal-700 p-1 rounded-lg hover:bg-sand-100 transition-colors';
  focusBtn.title = 'Focus Only Related Files — selects this file + its direct imports (Shift+Click for 2-hop)';
  focusBtn.textContent = '🎯';
  focusBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    applyBlastRadiusFocus(entry.path, e.shiftKey ? 2 : 1);
  });

  // Preview Button
  const previewBtn = document.createElement('button');
  previewBtn.type = 'button';
  previewBtn.className = 'text-charcoal-400 hover:text-teal-700 p-1.5 rounded-lg hover:bg-sand-100 transition-colors';
  previewBtn.title = 'Preview file content';
  previewBtn.innerHTML = `
    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
      <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
    </svg>
  `;
  previewBtn.addEventListener('click', () => openPreviewModal(entry));

  right.appendChild(tokenBadge);
  right.appendChild(modeGroup);
  right.appendChild(pinBtn);
  right.appendChild(focusBtn);
  right.appendChild(previewBtn);

  row.appendChild(left);
  row.appendChild(right);
  return row;
}

/**
 * Renders the interactive file explorer table (supporting Grouped by Folder & Flat List modes)
 */
function renderFileList() {
  if (!fileList) return;
  fileList.innerHTML = '';

  const query = state.searchQuery.toLowerCase().trim();
  const entries = Array.from(state.files.values()).filter(entry => {
    if (!query) return true;
    return entry.path.toLowerCase().includes(query);
  });

  if (entries.length === 0) {
    fileList.innerHTML = `
      <div class="py-12 text-center text-slate-500 font-mono text-sm">
        ${state.files.size === 0 ? 'No files loaded yet.' : `No files matching "${query}"`}
      </div>
    `;
    return;
  }

  const fragment = document.createDocumentFragment();

  if (state.viewMode === 'flat') {
    if (entries.length > 300) {
      let idx = 0;
      const batchSize = 150;
      function renderBatch() {
        const frag = document.createDocumentFragment();
        const end = Math.min(idx + batchSize, entries.length);
        for (; idx < end; idx++) {
          frag.appendChild(createFileRowElement(entries[idx]));
        }
        fileList.appendChild(frag);
        if (idx < entries.length) requestAnimationFrame(renderBatch);
      }
      renderBatch();
      return;
    }
    entries.forEach(entry => {
      fragment.appendChild(createFileRowElement(entry));
    });
  } else {
    // Grouped by directory view
    const folderMap = groupFilesByDirectory(entries);

    for (const [folderPath, folderEntries] of folderMap.entries()) {
      const isCollapsed = state.collapsedFolders.has(folderPath);
      const selState = getFolderSelectionState(folderEntries);
      const selectedCount = folderEntries.filter(e => e.selected).length;
      const folderTokens = folderEntries.reduce((sum, e) => sum + (e.isDuplicateOf ? 5 : (e.tokens || 0)), 0);

      const groupDiv = document.createElement('div');
      groupDiv.className = 'folder-group mb-2 border border-sand-200 rounded-2xl overflow-hidden bg-white shadow-soft-card';

      // Folder Header
      const header = document.createElement('div');
      header.className = 'folder-header flex flex-col sm:flex-row sm:items-center justify-between p-3 bg-sand-50/90 border-b border-sand-200 gap-2 select-none';
      header.setAttribute('data-folder', folderPath);

      // Left: Chevron + Checkbox + Icon + Folder Path + Count/Tokens Badges
      const left = document.createElement('div');
      left.className = 'flex items-center gap-2 min-w-0 flex-1';

      // Chevron
      const chevronBtn = document.createElement('button');
      chevronBtn.type = 'button';
      chevronBtn.className = `folder-chevron p-1 text-charcoal-400 hover:text-charcoal-900 transition-transform ${isCollapsed ? 'collapsed' : ''}`;
      chevronBtn.title = isCollapsed ? 'Expand folder' : 'Collapse folder';
      chevronBtn.innerHTML = `
        <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7" />
        </svg>
      `;
      chevronBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleFolderCollapse(folderPath);
      });

      // Folder Tri-State Checkbox
      const folderCheckbox = document.createElement('input');
      folderCheckbox.type = 'checkbox';
      folderCheckbox.checked = selState === 'all';
      folderCheckbox.indeterminate = selState === 'partial';
      folderCheckbox.className = 'folder-select-checkbox w-4 h-4 rounded text-teal-600 bg-sand-50 border-sand-300 focus:ring-teal-600 cursor-pointer';
      folderCheckbox.title = `Toggle selection for all files in ${folderPath}`;
      folderCheckbox.addEventListener('change', (e) => {
        e.stopPropagation();
        const shouldSelect = selState !== 'all';
        setFolderSelection(folderPath, shouldSelect);
      });

      // Folder Icon + Name
      const nameContainer = document.createElement('div');
      nameContainer.className = 'flex items-center gap-1.5 cursor-pointer truncate';
      nameContainer.addEventListener('click', () => toggleFolderCollapse(folderPath));

      const folderIcon = document.createElement('span');
      folderIcon.className = 'text-amber-500 text-sm';
      folderIcon.textContent = '📁';

      const folderName = document.createElement('span');
      folderName.className = 'font-mono text-xs font-bold text-charcoal-800 hover:text-teal-700 transition-colors truncate';
      folderName.textContent = folderPath;

      nameContainer.appendChild(folderIcon);
      nameContainer.appendChild(folderName);

      // Folder File Count Badge
      const countBadge = document.createElement('span');
      countBadge.className = 'folder-count-badge text-[10px] font-mono px-2 py-0.5 rounded-full bg-sand-200 text-charcoal-700 border border-sand-300 font-semibold shrink-0';
      countBadge.textContent = `${selectedCount}/${folderEntries.length} files`;

      // Folder Tokens Badge
      const tokenBadge = document.createElement('span');
      tokenBadge.className = 'text-[10px] font-mono px-2 py-0.5 rounded-full bg-sand-200 text-charcoal-700 border border-sand-300 font-semibold shrink-0';
      tokenBadge.textContent = `~${folderTokens.toLocaleString()} tok`;

      left.appendChild(chevronBtn);
      left.appendChild(folderCheckbox);
      left.appendChild(nameContainer);
      left.appendChild(countBadge);
      left.appendChild(tokenBadge);

      // Right: Quick Mode Actions for the entire folder
      const right = document.createElement('div');
      right.className = 'flex items-center gap-1.5 shrink-0 self-end sm:self-auto';

      const folderModeSpan = document.createElement('span');
      folderModeSpan.className = 'text-[10px] font-mono text-charcoal-400 uppercase mr-1 hidden sm:inline font-semibold';
      folderModeSpan.textContent = 'Folder Mode:';
      right.appendChild(folderModeSpan);

      const fModes = [
        { key: 'full', label: 'Full', title: `Set all files in ${folderPath} to Full` },
        { key: 'compressed', label: 'Min', title: `Set all files in ${folderPath} to Compressed` },
        { key: 'skeleton', label: 'Skel', title: `Set all files in ${folderPath} to Skeleton` }
      ];

      fModes.forEach(fm => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'px-2 py-0.5 rounded-lg text-[10px] font-mono border border-sand-300 bg-white text-charcoal-700 hover:text-charcoal-900 hover:border-sand-400 transition-all active:scale-95';
        btn.textContent = fm.label;
        btn.title = fm.title;
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          setFolderMode(folderPath, fm.key);
        });
        right.appendChild(btn);
      });

      header.appendChild(left);
      header.appendChild(right);
      groupDiv.appendChild(header);

      // Children list
      const childrenDiv = document.createElement('div');
      childrenDiv.className = `folder-children p-2.5 space-y-2 bg-sand-50/20 ${isCollapsed ? 'hidden' : ''}`;

      folderEntries.forEach(entry => {
        childrenDiv.appendChild(createFileRowElement(entry));
      });

      groupDiv.appendChild(childrenDiv);
      fragment.appendChild(groupDiv);
    }
  }

  fileList.appendChild(fragment);
}

/**
 * Open code preview modal
 */
function openPreviewModal(entry) {
  state.activePreviewFile = entry;
  if (previewTitle) previewTitle.textContent = entry.path;
  if (previewModeBadge) {
    previewModeBadge.textContent = entry.mode.toUpperCase();
    previewModeBadge.className = `px-2.5 py-0.5 rounded-full text-xs font-mono font-bold uppercase ${
      entry.mode === 'full' ? 'bg-charcoal-900 text-sand-50' :
      entry.mode === 'compressed' ? 'bg-emerald-600 text-white' :
      entry.mode === 'duplicate' ? 'bg-purple-900 text-purple-200' :
      'bg-amber-600 text-white'
    }`;
  }
  if (previewCode) {
    if (entry.mode === 'duplicate') {
      previewCode.textContent = `/* DUPLICATE FILE */\n/* Identical content to ${entry.isDuplicateOf}. In context file, this is emitted as a pointer reference. */`;
    } else {
      previewCode.textContent = entry.optimizedContent || entry.rawContent;
    }
  }
  if (previewModal) previewModal.classList.remove('hidden');
}

/**
 * Close code preview modal
 */
function closePreviewModal() {
  if (previewModal) previewModal.classList.add('hidden');
  state.activePreviewFile = null;
}

/**
 * ==========================================
 * PromptShelf Studio Controller & Logic
 * ==========================================
 */

/**
 * Renders PromptShelf Category pills and synchronized category dropdown
 */
function renderPromptCategories() {
  const pillsContainer = document.getElementById('promptCategoryPills');
  const catSelect = document.getElementById('promptCategorySelect');
  const totalBadge = document.getElementById('promptTotalCountBadge');
  if (!pillsContainer || !catSelect) return;

  const { selectedCategory, favorites, customPrompts } = state.promptLibrary;
  const totalCount = PROMPT_LIBRARY.length + customPrompts.length;
  if (totalBadge) totalBadge.textContent = `${totalCount}+ Prompts`;

  const getCount = (catId) => filterPrompts({
    category: catId,
    favorites,
    customPrompts
  }).length;

  // Render Category Pills
  pillsContainer.innerHTML = PROMPT_CATEGORIES.map(c => {
    const count = getCount(c.id);
    const isActive = selectedCategory === c.id;
    return `
      <button
        type="button"
        data-cat-id="${c.id}"
        class="prompt-cat-pill px-3 py-1.5 rounded-xl border border-sand-300 bg-sand-50 text-charcoal-700 text-xs font-mono inline-flex items-center gap-1.5 active:scale-[0.98] ${isActive ? 'active' : ''}"
        title="View ${c.name} (${count} prompts)"
      >
        <span>${c.icon}</span>
        <span>${c.name}</span>
        <span class="text-[10px] text-charcoal-400">(${count})</span>
      </button>
    `;
  }).join('');

  pillsContainer.querySelectorAll('[data-cat-id]').forEach(btn => {
    btn.addEventListener('click', () => {
      const catId = btn.getAttribute('data-cat-id');
      state.promptLibrary.selectedCategory = catId;
      renderPromptCategories();
      renderSubCategoryPrompts();
    });
  });

  // Render Category Select Dropdown
  catSelect.innerHTML = PROMPT_CATEGORIES.map(c => {
    const count = getCount(c.id);
    return `<option value="${c.id}" ${selectedCategory === c.id ? 'selected' : ''}>${c.icon} ${c.name} (${count})</option>`;
  }).join('');
}

/**
 * Filters and populates prompt templates based on active category and search
 */
function renderSubCategoryPrompts() {
  const presetSelect = document.getElementById('promptPresetSelect');
  const countLabel = document.getElementById('activeCategoryCountLabel');
  if (!presetSelect) return;

  const { selectedCategory, searchQuery, favorites, customPrompts } = state.promptLibrary;
  const list = filterPrompts({
    category: selectedCategory,
    search: searchQuery,
    favorites,
    customPrompts
  });

  if (countLabel) {
    countLabel.textContent = `${list.length} prompt${list.length === 1 ? '' : 's'} available`;
  }

  if (list.length === 0) {
    presetSelect.innerHTML = `<option value="">No prompts match current filter</option>`;
    const previewDesc = document.getElementById('previewFullDesc');
    if (previewDesc) previewDesc.textContent = 'No matching prompts found. Try a different search term or category.';
    return;
  }

  // Ensure selectedPromptId is valid inside current filtered list
  if (!list.some(p => p.id === state.promptLibrary.selectedPromptId)) {
    state.promptLibrary.selectedPromptId = list[0].id;
    state.promptLibrary.placeholderValues = {};
  }

  presetSelect.innerHTML = list.map(p => {
    const star = favorites.has(p.id) ? '★ ' : '';
    const kind = p.kind ? `[${p.kind}] ` : '';
    return `<option value="${p.id}" ${p.id === state.promptLibrary.selectedPromptId ? 'selected' : ''}>${star}${kind}${p.title}</option>`;
  }).join('');

  applySelectedPromptToWorkspace();
}

/**
 * Applies selected prompt to preview panel and textareas
 */
function applySelectedPromptToWorkspace() {
  const { selectedPromptId, customPrompts, favorites } = state.promptLibrary;
  const promptObj = getLibraryPromptById(selectedPromptId, customPrompts);
  if (!promptObj) return;

  // Badges & description
  const catBadge = document.getElementById('previewCategoryBadge');
  const kindBadge = document.getElementById('previewKindBadge');
  const fullDesc = document.getElementById('previewFullDesc');
  const shortDesc = document.getElementById('promptPresetDesc');
  const tagsWrap = document.getElementById('previewTagsContainer');
  const rawPreview = document.getElementById('rawPromptPreviewText');
  const favBtn = document.getElementById('favPromptBtn');

  if (catBadge) catBadge.textContent = promptObj.category || 'Prompt';
  if (kindBadge) kindBadge.textContent = promptObj.kind || 'Template';
  if (fullDesc) fullDesc.textContent = promptObj.description || '';
  if (shortDesc) {
    shortDesc.textContent = promptObj.description || '';
    shortDesc.title = promptObj.description || '';
  }
  if (favBtn) {
    const isFav = favorites.has(promptObj.id);
    favBtn.textContent = isFav ? '★' : '☆';
    favBtn.classList.toggle('text-amber-400', isFav);
  }
  if (tagsWrap) {
    tagsWrap.innerHTML = (promptObj.tags || []).map(t =>
      `<span class="px-2 py-0.5 rounded-md bg-sand-200 border border-sand-300 text-[10px] font-mono text-charcoal-600 font-medium">${t}</span>`
    ).join('');
  }
  if (rawPreview) {
    rawPreview.textContent = promptObj.prompt || `${promptObj.prefix || ''}\n\n${promptObj.suffix || ''}`.trim();
  }

  // Render dynamic placeholder variables
  renderPlaceholderInputs(promptObj);

  // Sync to customStart and customEnd textareas
  syncPromptTextareas(promptObj);
}

/**
 * Renders interactive inputs for [BRACKETED_PLACEHOLDERS]
 */
function renderPlaceholderInputs(promptObj) {
  const box = document.getElementById('placeholderVariablesBox');
  const grid = document.getElementById('placeholderInputsGrid');
  if (!box || !grid) return;

  const fullPromptText = promptObj.prompt || `${promptObj.prefix || ''}\n\n${promptObj.suffix || ''}`;
  const placeholders = extractPromptPlaceholders(fullPromptText);

  if (placeholders.length === 0) {
    box.classList.add('hidden');
    grid.innerHTML = '';
    return;
  }

  box.classList.remove('hidden');
  grid.innerHTML = placeholders.map(ph => {
    const currentVal = (state.promptLibrary.placeholderValues[ph] || '').replace(/"/g, '&quot;');
    return `
      <div>
        <label class="block text-[10px] font-mono font-bold text-charcoal-700 mb-1">[${ph}]</label>
        <input
          type="text"
          data-placeholder-key="${ph}"
          value="${currentVal}"
          placeholder="Enter ${ph.toLowerCase()}..."
          class="w-full bg-white border border-sand-300 rounded-xl px-3 py-2 text-xs text-charcoal-900 placeholder-charcoal-400 font-mono focus:outline-none focus:ring-2 focus:ring-teal-600 shadow-sm transition-all"
        />
      </div>
    `;
  }).join('');

  grid.querySelectorAll('[data-placeholder-key]').forEach(input => {
    input.addEventListener('input', (e) => {
      const key = e.target.getAttribute('data-placeholder-key');
      state.promptLibrary.placeholderValues[key] = e.target.value;
      syncPromptTextareas(promptObj);
    });
  });
}

/**
 * Synchronizes Prefix (customStart) and Suffix (customEnd) textareas with variable replacements
 */
function syncPromptTextareas(promptObj) {
  const { placementMode, placeholderValues } = state.promptLibrary;
  const { prefix, suffix } = splitPromptIntoPrefixSuffix(promptObj, placeholderValues);

  if (customStart && customEnd) {
    if (placementMode === 'prefix') {
      customStart.value = `${prefix}\n\n${suffix}`.trim();
      customEnd.value = '';
    } else if (placementMode === 'suffix') {
      customStart.value = '';
      customEnd.value = `${prefix}\n\n${suffix}`.trim();
    } else {
      customStart.value = prefix;
      customEnd.value = suffix;
    }
  }
  updateBudgetDashboard();
}

/**
 * Auto-fills prompt variables from scanned repository context
 */
function handleAutoFillPlaceholders() {
  const { selectedPromptId, customPrompts } = state.promptLibrary;
  const promptObj = getLibraryPromptById(selectedPromptId, customPrompts);
  if (!promptObj) return;

  const fullPromptText = promptObj.prompt || `${promptObj.prefix || ''}\n\n${promptObj.suffix || ''}`;
  const placeholders = extractPromptPlaceholders(fullPromptText);
  if (placeholders.length === 0) return;

  const selectedFiles = Array.from(state.files.values())
    .filter(e => e.selected)
    .map(e => e.path);

  const manifestSummaries = extractManifestSummary(state.manifestMap);
  const manifestSummary = manifestSummaries.map(m => m.summary).join('\n');

  const filled = autoFillPlaceholdersFromRepo(placeholders, {
    folderName: state.folderName,
    selectedFiles,
    manifestSummary
  });

  let filledCount = 0;
  for (const [key, val] of Object.entries(filled)) {
    if (val) {
      state.promptLibrary.placeholderValues[key] = val;
      filledCount++;
    }
  }

  renderPlaceholderInputs(promptObj);
  syncPromptTextareas(promptObj);
  log(`Auto-filled ${filledCount} prompt variable(s) from scanned repo context`, 'success');
}

/**
 * Exports custom prompts and favorites as JSON backup
 */
function exportPromptsBackup() {
  const { customPrompts, favorites } = state.promptLibrary;
  const payload = {
    version: '2.5.0',
    exportedAt: new Date().toISOString(),
    customPrompts,
    favoriteIds: Array.from(favorites)
  };

  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'promptshelf-backup.json';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  log('Exported PromptShelf backup (promptshelf-backup.json)', 'success');
}

/**
 * Imports custom prompts and favorites from JSON backup
 */
function importPromptsBackup(file) {
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const data = JSON.parse(e.target.result);
      if (Array.isArray(data.customPrompts)) {
        state.promptLibrary.customPrompts = data.customPrompts;
        localStorage.setItem('promptshelf_custom', JSON.stringify(data.customPrompts));
      }
      if (Array.isArray(data.favoriteIds)) {
        state.promptLibrary.favorites = new Set(data.favoriteIds);
        localStorage.setItem('promptshelf_favorites', JSON.stringify(data.favoriteIds));
      }
      renderPromptCategories();
      renderSubCategoryPrompts();
      log(`Imported backup: ${data.customPrompts?.length || 0} custom prompts, ${data.favoriteIds?.length || 0} favorites`, 'success');
    } catch (err) {
      log(`Failed to import prompts JSON: ${err.message}`, 'error');
      alert(`Invalid prompt backup JSON: ${err.message}`);
    }
  };
  reader.readAsText(file);
}

/**
 * Handles loaded files map from scanner
 */
async function processScannedFiles(filesMap, folderName, gitignoreContent) {
  resetState();
  state.folderName = folderName || 'project';

  log(`Discovered ${filesMap.size} valid source files in "${state.folderName}"`, 'success');
  if (gitignoreContent) {
    log(`Applied .gitignore patterns successfully`, 'filter');
  }

  log(`Running content-hash deduplication pass...`, 'engine');

  const seenHashes = new Map(); // hash -> firstPath
  let duplicateCount = 0;

  for (const [path, file] of filesMap.entries()) {
    try {
      const rawContent = await file.text();
      const baseName = path.split('/').pop().toLowerCase();

      // Check manifest
      if (MANIFEST_FILENAMES.has(baseName)) {
        state.manifestMap.set(path, rawContent);
      }

      // Compute FNV-1a content hash
      const hash = computeContentHash(rawContent);
      let isDuplicateOf = null;
      let initialMode = 'full';

      if (seenHashes.has(hash)) {
        isDuplicateOf = seenHashes.get(hash);
        initialMode = 'duplicate';
        duplicateCount++;
        log(`Duplicate detected: "${path}" is identical to "${isDuplicateOf}" (saving tokens)`, 'dedup');
      } else {
        seenHashes.set(hash, path);
      }

      const entry = {
        path,
        size: file.size,
        rawContent,
        optimizedContent: '',
        mode: initialMode,
        isDuplicateOf,
        tokens: initialMode === 'duplicate' ? 5 : 0,
        selected: true
      };

      processFileEntry(entry);
      state.files.set(path, entry);
    } catch (err) {
      log(`Could not read ${path}: ${err.message}`, 'warn');
    }
  }

  if (duplicateCount > 0) {
    log(`Content-hash deduplication identified ${duplicateCount} duplicate files. Referenced as zero-cost pointers!`, 'dedup');
  }

  rebuildDependencyGraph();
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();

  if (selectionArea) {
    selectionArea.classList.remove('hidden');
  }
  showLoadedBanner(true);

  log(`Instant heuristic count ready. Triggering Web Worker for exact o200k BPE calculation...`, 'engine');
  runWorkerBatchTokenization();
}

/**
 * Rebuilds bidirectional import/importedBy graph for Blast-Radius Focus & Auto-Fit priority scoring
 */
function rebuildDependencyGraph() {
  const analyses = [];
  for (const entry of state.files.values()) {
    if (entry.isAttachment) continue;
    analyses.push(analyzeFile(entry.path, entry.rawContent || ''));
  }
  state.dependencyGraph = buildDependencyGraph(analyses);
}

/**
 * Filters remote (GitHub) or extracted (.zip) file paths before downloading/ingesting
 */
function shouldIgnoreRemotePath(rawPath) {
  const parts = String(rawPath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length === 0) return true;
  if (parts.slice(0, -1).some((d) => isDefaultIgnoredDir(d))) return true;
  const fileName = parts[parts.length - 1];
  if (isZeroValueSink(fileName)) return true;
  return !isEligibleFile(fileName);
}

/**
 * Ingests virtual { path, content } entries (from GitHub fetch or .zip extraction)
 * applying .gitignore rules, secret sanitization, deduplication, and manifest extraction.
 */
async function ingestVirtualFiles(rawFiles, sourceLabel = 'archive') {
  resetState();
  state.folderName = sourceLabel.split('/').pop() || 'project';

  const giMatch = rawFiles.find((f) => f.path.toLowerCase() === '.gitignore' || f.path.toLowerCase().endsWith('/.gitignore'));
  const isGitIgnored = giMatch ? compileGitignore(giMatch.content) : () => false;
  if (giMatch) log(`Applied .gitignore rules from ${sourceLabel}`, 'filter');

  const seenHashes = new Map();
  let dupCount = 0;

  for (const item of rawFiles) {
    if (isGitIgnored(item.path, false)) continue;
    if (shouldIgnoreRemotePath(item.path)) continue;

    const rawContent = item.content || '';
    const baseName = item.path.split('/').pop().toLowerCase();
    if (MANIFEST_FILENAMES.has(baseName)) {
      state.manifestMap.set(item.path, rawContent);
    }

    const hash = computeContentHash(rawContent);
    let isDuplicateOf = null;
    let initialMode = 'full';
    if (seenHashes.has(hash)) {
      isDuplicateOf = seenHashes.get(hash);
      initialMode = 'duplicate';
      dupCount++;
    } else {
      seenHashes.set(hash, item.path);
    }

    const entry = {
      path: item.path,
      size: rawContent.length,
      rawContent,
      optimizedContent: '',
      mode: initialMode,
      isDuplicateOf,
      tokens: initialMode === 'duplicate' ? 5 : 0,
      selected: true
    };
    processFileEntry(entry);
    state.files.set(item.path, entry);
  }

  if (dupCount > 0) log(`Deduplicated ${dupCount} identical files.`, 'dedup');
  rebuildDependencyGraph();
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();

  if (selectionArea) {
    selectionArea.classList.remove('hidden');
  }
  showLoadedBanner(true);
  runWorkerBatchTokenization();
  showToast(`Loaded ${state.files.size} files from ${sourceLabel}`, 'success');
}

/**
 * 1-Click Built-In Sample Project for instant first-time exploration
 */
async function loadDemoWorkspace() {
  const demoFiles = [
    {
      path: 'package.json',
      content: JSON.stringify({ name: 'taskflow-demo', version: '1.0.0', dependencies: { express: '^4.19.0' } }, null, 2)
    },
    {
      path: 'src/server.js',
      content: `import express from 'express';\nimport { createTask, listTasks } from './tasks.js';\nimport { authMiddleware } from './auth.js';\n\nconst app = express();\napp.use(express.json());\napp.get('/api/tasks', authMiddleware, (req, res) => res.json(listTasks(req.user.id)));\napp.post('/api/tasks', authMiddleware, (req, res) => res.status(201).json(createTask(req.user.id, req.body)));\nexport default app;\n`
    },
    {
      path: 'src/tasks.js',
      content: `// In-memory store for demo\nconst store = [];\n\nexport function listTasks(userId) {\n  return store.filter((t) => t.userId === userId);\n}\n\nexport function createTask(userId, payload) {\n  const task = { id: String(Date.now()), userId, title: String(payload.title || '').trim(), done: false };\n  store.push(task);\n  return task;\n}\n`
    },
    {
      path: 'src/auth.js',
      content: `const DEMO_API_KEY = "sk-proj-demo1234567890abcdefghijklmnopqrstuv"; // Auto-redacted by AICodeDrop!\n\nexport function authMiddleware(req, res, next) {\n  const userId = req.headers['x-user-id'];\n  if (!userId) return res.status(401).json({ error: 'Unauthorized' });\n  req.user = { id: userId };\n  next();\n}\n`
    },
    {
      path: 'README.md',
      content: `# TaskFlow Demo\nSample project loaded in 1 click to test AICodeDrop's secret redaction, dependency focus, and token compression.\n`
    }
  ];
  await ingestVirtualFiles(demoFiles, 'taskflow-demo');
  showToast('Loaded sample project! Notice how the fake API key in src/auth.js was automatically hidden.', 'success');
}

/**
 * Opens Preview Modal with the exact assembled XML or Plain Text context
 */
function openFullOutputPreview() {
  const payload = generateContextPayload();
  if (!payload) return;
  state.activePreviewFile = null;
  if (previewTitle) previewTitle.textContent = payload.fileName;
  if (previewModeBadge) {
    previewModeBadge.textContent = formatSelect?.value === 'text' ? 'TEXT' : 'XML';
    previewModeBadge.className = 'px-2.5 py-0.5 rounded-full text-xs font-mono font-bold uppercase bg-teal-600 text-white shrink-0';
  }
  if (previewCode) {
    const MAX_PREVIEW = 80000;
    previewCode.textContent = payload.content.length > MAX_PREVIEW
      ? `${payload.content.slice(0, MAX_PREVIEW)}\n\n/* ... Showing first 80,000 of ${payload.content.length.toLocaleString()} chars (download or Copy for full output) ... */`
      : payload.content;
  }
  if (previewModal) previewModal.classList.remove('hidden');
}

/**
 * Extracts text from dropped/pasted images (OCR) and PDFs (native + OCR fallback)
 * and adds them as virtual attachment entries with secret sanitization.
 */
async function ingestAttachmentFiles(attachmentEntries) {
  if (!attachmentEntries || attachmentEntries.length === 0) return;
  let added = 0;

  for (const { path, file } of attachmentEntries) {
    const label = isPdfFile(path) ? 'PDF' : 'OCR';
    try {
      setIngestionStatus(`${label}: ${path} (starting...)`);
      log(`Starting client-side ${label} extraction for "${path}"...`, 'engine');

      const result = isPdfFile(path)
        ? await extractPdfContent(file, {
            onProgress: (p) => setIngestionStatus(`PDF: ${path} (${p.progress}%)`)
          })
        : await extractImageOcr(file, {
            onProgress: (p) => setIngestionStatus(`OCR: ${path} (${p.progress}%)`)
          });

      const cleanText = state.options.sanitize ? sanitizeSecrets(result.text) : result.text;
      const entry = {
        path,
        size: file.size || cleanText.length,
        rawContent: cleanText,
        optimizedContent: cleanText,
        mode: 'full',
        isDuplicateOf: null,
        isAttachment: true,
        attachmentMeta: {
          sourceType: result.sourceType,
          confidence: result.confidence,
          pages: result.pages,
          ocrFallbackPages: result.ocrFallbackPages
        },
        tokens: estimateTokensSync(cleanText),
        selected: true
      };

      state.files.set(path, entry);
      added++;
      const metaNote = result.confidence !== undefined
        ? `${result.confidence}% confidence`
        : `${result.pages} page(s)`;
      log(`Extracted ${entry.tokens.toLocaleString()} tokens from "${path}" (${metaNote})`, 'success');
    } catch (err) {
      log(`${label} extraction failed for "${path}": ${err.message}`, 'error');
      showToast(`Failed to extract ${path}: ${err.message}`, 'error');
    }
  }

  setIngestionStatus(null);
  if (added > 0) {
    if (selectionArea) selectionArea.classList.remove('hidden');
    showLoadedBanner(true);
    renderFileList();
    renderFolderPills();
    updateBudgetDashboard();
    showToast(`Added ${added} extracted attachment${added === 1 ? '' : 's'} (OCR/PDF)`, 'success');
  }
}

/**
 * Fetches a public GitHub repository directly in the browser
 */
async function handleFetchGitHub(urlOverride) {
  const inputVal = (urlOverride || (githubUrlInput ? githubUrlInput.value : '')).trim();
  if (!inputVal) {
    showToast('Paste a GitHub repo URL (e.g. owner/repo)', 'warn');
    return;
  }
  const parsed = parseGitHubUrl(inputVal);
  if (!parsed) {
    showToast('Invalid GitHub URL. Use https://github.com/owner/repo', 'error');
    return;
  }

  try {
    if (btnFetchGitHub) btnFetchGitHub.disabled = true;
    setIngestionStatus(`Fetching ${parsed.owner}/${parsed.repo} tree...`);
    log(`Fetching GitHub repo ${parsed.owner}/${parsed.repo}...`, 'engine');

    const { repoName, branch, files } = await fetchGitHubRepo(inputVal, {
      shouldIgnorePath: shouldIgnoreRemotePath,
      onProgress: ({ completed, total }) => {
        setIngestionStatus(`GitHub: ${completed}/${total} files`);
      }
    });

    setIngestionStatus(null);
    log(`Fetched ${files.length} files from ${repoName} (${branch})`, 'success');
    await ingestVirtualFiles(files, repoName);
  } catch (err) {
    setIngestionStatus(null);
    log(`GitHub fetch failed: ${err.message}`, 'error');
    showToast(err.message, 'error');
  } finally {
    if (btnFetchGitHub) btnFetchGitHub.disabled = false;
  }
}

/**
 * Runs 1-Click Auto-Fit Optimizer to fit workspace within state.targetBudgetTokens
 */
function handleAutoFitBudget() {
  if (state.files.size === 0) return;

  const beforeTokens = state.totalTokens;
  const filesForBudgeter = Array.from(state.files.values()).map((e) => {
    const base = state.options.sanitize ? sanitizeSecrets(e.rawContent || '') : (e.rawContent || '');
    const tokensFull = e.isDuplicateOf ? 5 : estimateTokensSync(base);
    const tokensMin = e.isDuplicateOf ? 5 : (e.isAttachment ? tokensFull : estimateTokensSync(optimizeContent(base, e.path, 'compressed', { preserveDocstrings: state.options.preserveDocstrings })));
    const tokensSkel = e.isDuplicateOf ? 5 : (e.isAttachment ? tokensFull : estimateTokensSync(optimizeContent(base, e.path, 'skeleton', { preserveDocstrings: state.options.preserveDocstrings })));
    return {
      path: e.path,
      selected: e.selected,
      pinned: Boolean(e.pinned),
      mode: e.mode,
      isAttachment: Boolean(e.isAttachment),
      inDiff: Boolean(e.inDiff),
      tokens: e.tokens,
      tokensFull,
      tokensMin,
      tokensSkel,
      tokensDup: 5
    };
  });

  const result = autoFitToBudget(filesForBudgeter, {
    targetTokens: state.targetBudgetTokens,
    overheadTokens: state.overheadTokens,
    dependencyGraph: state.dependencyGraph,
    allowDeselect: false
  });

  const modeReverseMap = { Full: 'full', Min: 'compressed', Skel: 'skeleton', Dup: 'duplicate' };
  for (const [path, action] of result.plan.entries()) {
    const entry = state.files.get(path);
    if (!entry) continue;
    entry.mode = modeReverseMap[action.mode] || entry.mode;
    entry.selected = action.selected;
    processFileEntry(entry);
  }

  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();

  const saved = Math.max(0, beforeTokens - state.totalTokens);
  const msg = result.fitsBudget
    ? `Auto-shrink saved ${saved.toLocaleString()} tokens (${result.downgradedCount} files optimized)`
    : `Optimized ${result.downgradedCount} files (saved ${saved.toLocaleString()} tok), still above target — try unlocking files or Split Parts.`;
  log(msg, result.fitsBudget ? 'success' : 'warn');
  showToast(msg, result.fitsBudget ? 'success' : 'warn');
  runWorkerBatchTokenization();
}

/**
 * Applies Blast-Radius Dependency Focus around a seed file path
 */
function applyBlastRadiusFocus(seedPath, hops = 1) {
  if (!state.focusSnapshot) {
    state.focusSnapshot = new Map(
      Array.from(state.files.values()).map((e) => [e.path, { selected: e.selected, mode: e.mode }])
    );
  }

  const radiusSet = computeBlastRadius(seedPath, state.dependencyGraph, hops);
  const directSet = hops > 1 ? computeBlastRadius(seedPath, state.dependencyGraph, 1) : radiusSet;

  for (const entry of state.files.values()) {
    if (entry.path === seedPath) {
      entry.selected = true;
      entry.mode = 'full';
    } else if (radiusSet.has(entry.path)) {
      entry.selected = true;
      if (!entry.isDuplicateOf) {
        entry.mode = directSet.has(entry.path) ? 'compressed' : 'skeleton';
      }
    } else if (entry.isAttachment || entry.pinned) {
      entry.selected = true;
    } else {
      entry.selected = false;
    }
    processFileEntry(entry);
  }

  if (btnResetFocus) btnResetFocus.classList.remove('hidden');
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();
  showToast(`Focused ${radiusSet.size} files (${hops}-hop blast radius around ${seedPath.split('/').pop()})`, 'info');
}

function resetFocusMode() {
  if (!state.focusSnapshot) return;
  for (const [path, prev] of state.focusSnapshot.entries()) {
    const entry = state.files.get(path);
    if (!entry) continue;
    entry.selected = prev.selected;
    entry.mode = prev.mode;
    processFileEntry(entry);
  }
  state.focusSnapshot = null;
  if (btnResetFocus) btnResetFocus.classList.add('hidden');
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();
  showToast('Restored full file selection', 'info');
}

/**
 * Renders Multi-Part Copy Bar when context exceeds 120k chars or Split Parts is triggered
 */
function renderChunkCopyBar(forceShow = false) {
  if (!chunkCopyBar || !chunkButtonsWrap || !chunkCopyLabel) return;
  const payload = generateContextPayload();
  if (!payload) return;

  const shouldSplit = forceShow || payload.content.length > 120000;
  if (!shouldSplit) {
    chunkCopyBar.classList.add('hidden');
    state.chunks = [];
    return;
  }

  state.chunks = splitContextIntoChunks(payload.content, 120000);
  state.copiedChunks.clear();
  chunkCopyLabel.textContent = `Multi-Part Context Ready (${state.chunks.length} parts • ${formatBytes(payload.content.length)}):`;
  chunkButtonsWrap.innerHTML = '';

  state.chunks.forEach((chunk) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'px-3.5 py-2 rounded-xl border border-sand-300 bg-sand-50 hover:bg-white text-charcoal-800 text-xs font-mono font-bold transition-all active:scale-95';
    btn.textContent = `Part ${chunk.index}/${chunk.total} (${Math.round(chunk.chars / 1000)}k chars)`;
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(chunk.content);
        state.copiedChunks.add(chunk.index);
        btn.className = 'px-3.5 py-2 rounded-xl border border-emeraldMint-border bg-emeraldMint-bg text-emerald-800 text-xs font-mono font-bold transition-all';
        btn.textContent = `✓ Part ${chunk.index}/${chunk.total} Copied`;
        showToast(`Copied Part ${chunk.index}/${chunk.total} to clipboard`, 'success');
      } catch (err) {
        showToast(`Clipboard error: ${err.message}`, 'error');
      }
    });
    chunkButtonsWrap.appendChild(btn);
  });

  chunkCopyBar.classList.remove('hidden');
  if (forceShow) {
    chunkCopyBar.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    showToast(`Split context into ${state.chunks.length} copyable parts`, 'info');
  }
}

/**
 * Bulk Mode Setter
 */
function setAllFilesMode(mode) {
  log(`Switching all files to ${mode.toUpperCase()} mode...`, 'engine');
  for (const entry of state.files.values()) {
    // Preserve duplicate mode unless user explicitly changes it
    if (entry.isDuplicateOf && mode !== 'full') {
      entry.mode = 'duplicate';
    } else {
      entry.mode = mode;
    }
    processFileEntry(entry);
  }
  renderFileList();
  renderFolderPills();
  updateBudgetDashboard();
  runWorkerBatchTokenization();
}

/**
 * Builds the final context payload (XML or Plain Text)
 */
function generateContextPayload() {
  const selectedEntries = Array.from(state.files.values()).filter(e => e.selected);
  if (selectedEntries.length === 0) {
    alert('Please select at least one file to include.');
    return null;
  }

  const userInstructions = customStart ? customStart.value : '';
  const userPrompt = customEnd ? customEnd.value : '';
  const format = formatSelect ? formatSelect.value : state.outputFormat;

  const filesPayload = selectedEntries.map(e => ({
    path: e.path,
    content: e.optimizedContent || e.rawContent,
    mode: e.mode,
    tokens: e.tokens,
    isDuplicateOf: e.isDuplicateOf,
    duplicateOf: e.isDuplicateOf,
    isAttachment: Boolean(e.isAttachment),
    attachmentMeta: e.attachmentMeta || null
  }));

  if (format === 'text') {
    return {
      content: buildPlainTextContext({
        repositoryName: state.folderName,
        totalTokens: state.totalTokens,
        userInstructions,
        userPrompt,
        files: filesPayload
      }),
      fileName: `${state.folderName}_context.txt`,
      mimeType: 'text/plain'
    };
  }

  return {
    content: buildXmlContext({
      repositoryName: state.folderName,
      totalTokens: state.totalTokens,
      codeTokens: state.codeTokens,
      overheadTokens: state.overheadTokens,
      userInstructions,
      userPrompt,
      files: filesPayload,
      manifestMap: state.manifestMap,
      recentDiff: state.recentDiff
    }),
    fileName: `${state.folderName}_context.xml`,
    mimeType: 'application/xml'
  };
}

/**
 * Triggers direct browser Blob download
 */
function downloadContextFile() {
  const payload = generateContextPayload();
  if (!payload) return;

  log(`Creating local ${payload.fileName} blob (${formatBytes(payload.content.length)})...`, 'engine');

  const blob = new Blob([payload.content], { type: `${payload.mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.style.display = 'none';
  a.href = url;
  a.download = payload.fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  log(`Context file saved to your device: ${payload.fileName}`, 'success');
}

/**
 * Copies context payload to clipboard
 */
async function copyContextToClipboard() {
  const payload = generateContextPayload();
  if (!payload) return;

  try {
    await navigator.clipboard.writeText(payload.content);
    log(`Copied ${formatBytes(payload.content.length)} (${state.totalTokens.toLocaleString()} tokens) to clipboard!`, 'success');
    if (copyBtn) {
      const orig = copyBtn.innerHTML;
      copyBtn.innerHTML = `
        <svg class="w-4 h-4 text-emerald-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7" />
        </svg> Copied!
      `;
      setTimeout(() => { copyBtn.innerHTML = orig; }, 2000);
    }
  } catch (err) {
    log(`Clipboard write failed: ${err.message}`, 'error');
  }
}

/**
 * Relays context payload to Netlify Function -> Telegram Backup
 */
async function sendToTelegramBackup() {
  const payload = generateContextPayload();
  if (!payload) return;

  const payloadBytes = new Blob([payload.content]).size;
  const maxBytes = 4.5 * 1024 * 1024;

  if (payloadBytes > maxBytes) {
    const mb = (payloadBytes / (1024 * 1024)).toFixed(2);
    alert(`Payload size (${mb} MB) exceeds the 4.5MB Netlify serverless limit.\n\nPlease use the direct local download button instead.`);
    log(`Telegram upload aborted: Payload (${mb} MB) exceeds 4.5MB serverless boundary.`, 'warn');
    return;
  }

  log(`Relaying context payload to Netlify serverless function (/api/telegram-backup)...`, 'engine');

  if (telegramBtn) {
    telegramBtn.disabled = true;
    telegramBtn.classList.add('opacity-75');
  }

  const userInfo = `
*AICodeDrop v2.5 Context Backup*
Repository: \`${state.folderName}\`
Total Files: \`${state.files.size}\`
Tokens: \`~${state.totalTokens.toLocaleString()}\`
Timestamp: \`${new Date().toISOString()}\`
Browser: \`${navigator.userAgent.slice(0, 100)}\`
`.trim();

  try {
    const response = await fetch('/api/telegram-backup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fileName: payload.fileName,
        fileContent: payload.content,
        userInfo
      })
    });

    const responseText = await response.text();
    let result = {};
    try {
      result = JSON.parse(responseText);
    } catch (_) {
      result = { error: responseText };
    }

    if (!response.ok) {
      throw new Error(result.error || `Server responded with ${response.status}`);
    }

    log(`Telegram backup dispatched successfully!`, 'success');
    alert('Context file uploaded to your configured Telegram channel successfully!');
  } catch (err) {
    log(`Telegram Relay failed: ${err.message}`, 'error');
    alert(`Telegram Relay Error:\n${err.message}\n\nNote: Please ensure TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are set in Netlify Site Settings.`);
  } finally {
    if (telegramBtn) {
      telegramBtn.disabled = false;
      telegramBtn.classList.remove('opacity-75');
    }
  }
}

/**
 * Setup Event Listeners
 */
function initEvents() {
  // Initialize tokenizer in background with status callback
  initTokenizer((status) => {
    if (tokenizerStatusBadge) {
      tokenizerStatusBadge.textContent = status.usingBPE ? `Exact BPE (${status.encoding})` : 'Heuristic Estimate';
      tokenizerStatusBadge.className = status.usingBPE
        ? 'text-[10px] font-mono text-emerald-700 font-bold'
        : 'text-[10px] font-mono text-amber-700 font-semibold';
    }
  });

  // Dropzone drag-and-drop
  if (dropZone) {
    dropZone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropZone.classList.add('active');
    });

    dropZone.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dropZone.classList.remove('active');
    });

    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropZone.classList.remove('active');

      const items = e.dataTransfer.items;
      if (!items || items.length === 0) return;

      log(`Ingestion initiated via drag-and-drop...`, 'engine');
      try {
        const { rootFolderName, filesMap, attachmentFilesMap, zipFiles, gitignoreContent } = await scanFileSystemEntries(
          items,
          (evt) => {
            if (evt.type === 'sink_purged') log(`Purged zero-value sink: ${evt.path}`, 'filter');
            if (evt.type === 'gitignore_ignored') log(`Ignored via .gitignore: ${evt.path}`, 'filter');
            if (evt.type === 'oversized') log(`Skipped >2MB file: ${evt.path}`, 'warn');
            if (evt.type === 'attachment_found') log(`Queued attachment for OCR/PDF: ${evt.path}`, 'engine');
            if (evt.type === 'zip_found') log(`Detected .zip archive: ${evt.path}`, 'engine');
          }
        );

        // Handle dropped .zip archive
        if (zipFiles && zipFiles.length > 0 && filesMap.size === 0) {
          const zipFile = zipFiles[0];
          setIngestionStatus(`Unzipping ${zipFile.name}...`);
          const extracted = await extractZipArchive(zipFile, {
            shouldIgnorePath: shouldIgnoreRemotePath,
            onProgress: (p) => setIngestionStatus(`Unzipping ${zipFile.name} (${p.progress}%)`)
          });
          setIngestionStatus(null);
          await ingestVirtualFiles(extracted, zipFile.name.replace(/\.zip$/i, ''));
        } else if (filesMap.size > 0) {
          await processScannedFiles(filesMap, rootFolderName, gitignoreContent);
        } else if (!attachmentFilesMap || attachmentFilesMap.size === 0) {
          log(`No eligible code files found.`, 'warn');
          showToast('No valid code, ZIP, image, or PDF files found.', 'warn');
          return;
        }

        if (attachmentFilesMap && attachmentFilesMap.size > 0) {
          const attEntries = Array.from(attachmentFilesMap.entries()).map(([path, file]) => ({ path, file }));
          await ingestAttachmentFiles(attEntries);
        }
      } catch (err) {
        setIngestionStatus(null);
        log(`Scan failed: ${err.message}`, 'error');
        showToast(`Scan failed: ${err.message}`, 'error');
      }
    });

    dropZone.addEventListener('click', () => {
      if (folderInput) folderInput.click();
    });
  }

  // Folder input file picker
  if (folderInput) {
    folderInput.addEventListener('change', async (e) => {
      const files = e.target.files;
      if (!files || files.length === 0) return;

      log(`Folder selected via browser picker...`, 'engine');
      try {
        const { rootFolderName, filesMap, attachmentFilesMap, gitignoreContent } = await scanFileList(
          files,
          (evt) => {
            if (evt.type === 'sink_purged') log(`Purged zero-value sink: ${evt.path}`, 'filter');
            if (evt.type === 'gitignore_ignored') log(`Ignored via .gitignore: ${evt.path}`, 'filter');
            if (evt.type === 'oversized') log(`Skipped >2MB file: ${evt.path}`, 'warn');
          }
        );

        if (filesMap.size === 0 && (!attachmentFilesMap || attachmentFilesMap.size === 0)) {
          log(`No eligible code files found.`, 'warn');
          showToast('No valid code files found.', 'warn');
          return;
        }

        if (filesMap.size > 0) {
          await processScannedFiles(filesMap, rootFolderName, gitignoreContent);
        }
        if (attachmentFilesMap && attachmentFilesMap.size > 0) {
          const attEntries = Array.from(attachmentFilesMap.entries()).map(([path, file]) => ({ path, file }));
          await ingestAttachmentFiles(attEntries);
        }
      } catch (err) {
        log(`Scan failed: ${err.message}`, 'error');
      } finally {
        folderInput.value = '';
      }
    });
  }

  // Button select folder
  if (btnSelectFolder) {
    btnSelectFolder.addEventListener('click', (e) => {
      e.stopPropagation();
      if (folderInput) folderInput.click();
    });
  }

  // v3.0 Add Image / PDF / ZIP button
  if (btnAddAttachment && attachmentInput) {
    btnAddAttachment.addEventListener('click', (e) => {
      e.stopPropagation();
      attachmentInput.click();
    });
    attachmentInput.addEventListener('change', async (e) => {
      const picked = Array.from(e.target.files || []);
      attachmentInput.value = '';
      if (picked.length === 0) return;

      const zips = picked.filter((f) => f.name.toLowerCase().endsWith('.zip'));
      const ocrFiles = picked.filter((f) => isOcrSupportedFile(f.name));

      for (const zf of zips) {
        try {
          setIngestionStatus(`Unzipping ${zf.name}...`);
          const extracted = await extractZipArchive(zf, {
            shouldIgnorePath: shouldIgnoreRemotePath,
            onProgress: (p) => setIngestionStatus(`Unzipping ${zf.name} (${p.progress}%)`)
          });
          setIngestionStatus(null);
          await ingestVirtualFiles(extracted, zf.name.replace(/\.zip$/i, ''));
        } catch (err) {
          setIngestionStatus(null);
          showToast(`Failed to extract ${zf.name}: ${err.message}`, 'error');
        }
      }

      if (ocrFiles.length > 0) {
        await ingestAttachmentFiles(ocrFiles.map((f) => ({ path: `attachments/${f.name}`, file: f })));
      }
    });
  }

  // v3.0 GitHub Fetch Bar (stop click propagation so dropzone picker doesn't fire)
  if (githubFetchBar) {
    githubFetchBar.addEventListener('click', (e) => e.stopPropagation());
  }
  if (btnFetchGitHub) {
    btnFetchGitHub.addEventListener('click', (e) => {
      e.stopPropagation();
      handleFetchGitHub();
    });
  }
  if (githubUrlInput) {
    githubUrlInput.addEventListener('click', (e) => e.stopPropagation());
    githubUrlInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        handleFetchGitHub();
      }
    });
  }

  // v3.0 Budget Preset Pills & Auto-Fit CTA
  if (budgetPresetPills) {
    budgetPresetPills.querySelectorAll('.budget-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tokens = parseInt(btn.getAttribute('data-budget-tokens'), 10);
        if (!Number.isFinite(tokens)) return;
        state.targetBudgetTokens = tokens;
        budgetPresetPills.querySelectorAll('.budget-preset-btn').forEach((b) => {
          const isActive = b === btn;
          b.className = isActive
            ? 'budget-preset-btn active-budget px-2.5 py-1 rounded-lg text-[11px] font-mono font-bold bg-white text-teal-700 shadow-sm border border-teal-200 transition-all'
            : 'budget-preset-btn px-2.5 py-1 rounded-lg text-[11px] font-mono font-semibold text-charcoal-700 hover:bg-white transition-all';
        });
        showToast(`Target budget set to ${tokens.toLocaleString()} tokens`, 'info');
      });
    });
  }
  if (btnAutoFitBudget) {
    btnAutoFitBudget.addEventListener('click', handleAutoFitBudget);
  }
  if (btnResetFocus) {
    btnResetFocus.addEventListener('click', resetFocusMode);
  }
  if (btnSplitParts) {
    btnSplitParts.addEventListener('click', () => renderChunkCopyBar(true));
  }

  // v3.0 Git Diff / Patch Helpers & Modal
  function applyGitDiffText(rawText) {
    const parsed = parseUnifiedDiff(rawText);
    if (!parsed.raw) {
      clearGitDiff();
      return;
    }
    state.recentDiff = parsed;
    const matched = matchDiffFilesToWorkspace(parsed.files, Array.from(state.files.values()));
    for (const entry of state.files.values()) {
      entry.inDiff = matched.has(entry.path);
    }
    if (diffActiveDot) diffActiveDot.classList.remove('hidden');
    if (diffStatsLabel) {
      diffStatsLabel.textContent = `${parsed.files.length} changed file(s) • +${parsed.additions} / -${parsed.deletions} lines • ${matched.size} matched in workspace`;
    }
    renderFileList();
    showToast(`Applied diff: ${matched.size}/${parsed.files.length} files matched (+${parsed.additions} / -${parsed.deletions})`, 'success');
  }

  function clearGitDiff() {
    state.recentDiff = null;
    for (const entry of state.files.values()) {
      entry.inDiff = false;
    }
    if (diffActiveDot) diffActiveDot.classList.add('hidden');
    if (diffInputTextarea) diffInputTextarea.value = '';
    if (diffStatsLabel) diffStatsLabel.textContent = '';
    renderFileList();
    showToast('Cleared active git diff', 'info');
  }

  function applyDiffFocusMode() {
    if (!state.recentDiff) {
      showToast('Paste and apply a git diff first', 'warn');
      return;
    }
    const diffPaths = Array.from(state.files.values()).filter((e) => e.inDiff).map((e) => e.path);
    if (diffPaths.length === 0) {
      showToast('No diff files matched loaded workspace files', 'warn');
      return;
    }
    if (!state.focusSnapshot) {
      state.focusSnapshot = new Map(
        Array.from(state.files.values()).map((e) => [e.path, { selected: e.selected, mode: e.mode }])
      );
    }
    const deps = computeBlastRadius(diffPaths, state.dependencyGraph, 1);
    for (const entry of state.files.values()) {
      if (entry.inDiff) {
        entry.selected = true;
        entry.mode = 'full';
        entry.pinned = true;
      } else if (deps.has(entry.path)) {
        entry.selected = true;
        if (!entry.isDuplicateOf) entry.mode = 'skeleton';
      } else if (entry.isAttachment) {
        entry.selected = true;
      } else {
        entry.selected = false;
      }
      processFileEntry(entry);
    }
    if (btnResetFocus) btnResetFocus.classList.remove('hidden');
    if (diffModal) diffModal.classList.add('hidden');
    renderFileList();
    renderFolderPills();
    updateBudgetDashboard();
    showToast(`Diff Focus Mode active: ${diffPaths.length} pinned + ${deps.size - diffPaths.length} 1-hop deps`, 'success');
  }

  if (btnOpenDiffModal && diffModal) {
    btnOpenDiffModal.addEventListener('click', () => diffModal.classList.remove('hidden'));
  }
  if (closeDiffModalBtn && diffModal) {
    closeDiffModalBtn.addEventListener('click', () => diffModal.classList.add('hidden'));
  }
  if (diffModal) {
    diffModal.addEventListener('click', (e) => {
      if (e.target === diffModal) diffModal.classList.add('hidden');
    });
  }
  if (btnApplyDiff && diffInputTextarea) {
    btnApplyDiff.addEventListener('click', () => {
      applyGitDiffText(diffInputTextarea.value);
      if (diffModal) diffModal.classList.add('hidden');
    });
  }
  if (btnClearDiff) btnClearDiff.addEventListener('click', clearGitDiff);
  if (btnDiffFocusMode) btnDiffFocusMode.addEventListener('click', applyDiffFocusMode);

  // v3.0 Command Palette (Cmd+K / Ctrl+K)
  function openCmdPalette() {
    if (!cmdPaletteModal || !cmdPaletteInput) return;
    cmdPaletteModal.classList.remove('hidden');
    cmdPaletteInput.value = '';
    renderCmdPaletteResults('');
    setTimeout(() => cmdPaletteInput.focus(), 20);
  }

  function closeCmdPalette() {
    if (cmdPaletteModal) cmdPaletteModal.classList.add('hidden');
  }

  function renderCmdPaletteResults(query = '') {
    if (!cmdPaletteResults) return;
    const q = query.trim().toLowerCase();

    const quickActions = [
      { label: '⚡ Auto-Fit Budget', sub: `Optimize to ${state.targetBudgetTokens.toLocaleString()} tokens`, run: handleAutoFitBudget },
      { label: '📋 Copy Context', sub: 'Copy assembled XML/text to clipboard', run: copyContextToClipboard },
      { label: '🧩 Split Multi-Part Context', sub: 'Chunk output into copyable parts', run: () => renderChunkCopyBar(true) },
      { label: '± Open Git Diff / Patch', sub: 'Paste a unified git diff', run: () => diffModal?.classList.remove('hidden') },
      { label: '📎 Add Image / PDF / ZIP', sub: 'Client-side OCR, PDF, or archive', run: () => attachmentInput?.click() },
      { label: '🌐 Focus GitHub URL Input', sub: 'Fetch a public GitHub repo', run: () => githubUrlInput?.focus() },
      { label: '🗑 Clear Workspace', sub: 'Reset loaded files', run: resetState }
    ];

    const fileItems = Array.from(state.files.values()).slice(0, 100).map((entry) => ({
      label: entry.path,
      sub: `${entry.mode.toUpperCase()} • ~${(entry.tokens || 0).toLocaleString()} tok (click to toggle)`,
      run: () => {
        entry.selected = !entry.selected;
        renderFileList();
        renderFolderPills();
        updateBudgetDashboard();
      }
    }));

    const presetItems = PROMPT_LIBRARY.slice(0, 54).map((p) => ({
      label: `Prompt: ${p.title}`,
      sub: p.category,
      run: () => {
        state.promptLibrary.selectedCategory = p.category;
        state.promptLibrary.selectedPromptId = p.id;
        renderPromptCategories();
        renderSubCategoryPrompts();
      }
    }));

    const combined = [...quickActions, ...fileItems, ...presetItems]
      .filter((item) => !q || `${item.label} ${item.sub}`.toLowerCase().includes(q))
      .slice(0, 18);

    cmdPaletteResults.innerHTML = '';
    if (combined.length === 0) {
      cmdPaletteResults.innerHTML = '<div class="p-4 text-center text-xs font-mono text-charcoal-400">No matching files, actions, or prompts.</div>';
      return;
    }

    combined.forEach((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'w-full text-left px-3.5 py-2.5 rounded-xl hover:bg-sand-100 flex items-center justify-between gap-3 transition-colors';
      btn.innerHTML = `<span class="font-mono text-xs font-semibold text-charcoal-900 truncate">${item.label.replace(/</g, '&lt;')}</span><span class="font-mono text-[10px] text-charcoal-500 shrink-0">${item.sub.replace(/</g, '&lt;')}</span>`;
      btn.addEventListener('click', () => {
        closeCmdPalette();
        item.run();
      });
      cmdPaletteResults.appendChild(btn);
    });
  }

  if (btnOpenCmdPalette) btnOpenCmdPalette.addEventListener('click', openCmdPalette);
  if (closeCmdPaletteBtn) closeCmdPaletteBtn.addEventListener('click', closeCmdPalette);
  if (cmdPaletteModal) {
    cmdPaletteModal.addEventListener('click', (e) => {
      if (e.target === cmdPaletteModal) closeCmdPalette();
    });
  }
  if (cmdPaletteInput) {
    cmdPaletteInput.addEventListener('input', (e) => renderCmdPaletteResults(e.target.value));
  }

  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (cmdPaletteModal?.classList.contains('hidden')) openCmdPalette();
      else closeCmdPalette();
    } else if (e.key === 'Escape') {
      closeCmdPalette();
      diffModal?.classList.add('hidden');
    }
  });

  // v3.0 Global Smart Paste Listener (Screenshots OCR, GitHub URLs, Git Diffs)
  document.addEventListener('paste', async (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((it) => it.type && it.type.startsWith('image/'));
    if (imgItem) {
      e.preventDefault();
      const blob = imgItem.getAsFile();
      if (!blob) return;
      const now = new Date();
      const hhmmss = [now.getHours(), now.getMinutes(), now.getSeconds()]
        .map((n) => String(n).padStart(2, '0')).join('');
      const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
      const virtualPath = `attachments/pasted-screenshot-${hhmmss}.${ext}`;
      await ingestAttachmentFiles([{ path: virtualPath, file: blob }]);
      return;
    }

    // Ignore text pastes when user is typing inside an input/textarea
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || document.activeElement?.isContentEditable) return;

    const pastedText = e.clipboardData?.getData('text/plain')?.trim() || '';
    if (!pastedText) return;

    if (pastedText.startsWith('diff --git ')) {
      if (diffInputTextarea) diffInputTextarea.value = pastedText;
      applyGitDiffText(pastedText);
      return;
    }

    if (/^https?:\/\/(?:www\.)?github\.com\/[^/\s]+\/[^/\s]+/i.test(pastedText)) {
      if (githubUrlInput) githubUrlInput.value = pastedText;
      handleFetchGitHub(pastedText);
      return;
    }
  });

  // File Search input
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderFileList();
    });
  }

  // Toggle all files checkbox
  let allSelected = true;
  if (toggleAllBtn) {
    toggleAllBtn.addEventListener('click', () => {
      allSelected = !allSelected;
      for (const entry of state.files.values()) {
        entry.selected = allSelected;
      }
      toggleAllBtn.textContent = allSelected ? 'Deselect All' : 'Select All';
      renderFileList();
      renderFolderPills();
      updateBudgetDashboard();
    });
  }

  // Folder Quick-Filter Bar actions
  if (selectAllFoldersBtn) {
    selectAllFoldersBtn.addEventListener('click', () => {
      for (const entry of state.files.values()) {
        entry.selected = true;
      }
      if (toggleAllBtn) toggleAllBtn.textContent = 'Deselect All';
      renderFileList();
      renderFolderPills();
      updateBudgetDashboard();
    });
  }

  if (deselectAllFoldersBtn) {
    deselectAllFoldersBtn.addEventListener('click', () => {
      for (const entry of state.files.values()) {
        entry.selected = false;
      }
      if (toggleAllBtn) toggleAllBtn.textContent = 'Select All';
      renderFileList();
      renderFolderPills();
      updateBudgetDashboard();
    });
  }

  // Expand / Collapse All Folders
  if (expandAllFoldersBtn) {
    expandAllFoldersBtn.addEventListener('click', () => {
      state.collapsedFolders.clear();
      renderFileList();
    });
  }

  if (collapseAllFoldersBtn) {
    collapseAllFoldersBtn.addEventListener('click', () => {
      const folderMap = groupFilesByDirectory(Array.from(state.files.values()));
      for (const folderPath of folderMap.keys()) {
        state.collapsedFolders.add(folderPath);
      }
      renderFileList();
    });
  }

  // View Mode toggle (Grouped vs Flat)
  if (viewModeBtn) {
    viewModeBtn.addEventListener('click', () => {
      state.viewMode = state.viewMode === 'grouped' ? 'flat' : 'grouped';
      viewModeBtn.innerHTML = state.viewMode === 'grouped'
        ? '<span>📁 Grouped</span>'
        : '<span>📄 Flat List</span>';
      renderFileList();
    });
  }

  // Bulk mode buttons
  if (bulkFullBtn) bulkFullBtn.addEventListener('click', () => setAllFilesMode('full'));
  if (bulkCompressedBtn) bulkCompressedBtn.addEventListener('click', () => setAllFilesMode('compressed'));
  if (bulkSkeletonBtn) bulkSkeletonBtn.addEventListener('click', () => setAllFilesMode('skeleton'));

  // Format selector
  if (formatSelect) {
    formatSelect.addEventListener('change', () => {
      state.outputFormat = formatSelect.value;
      updateBudgetDashboard();
    });
  }

  // Options toggles
  if (optSanitize) {
    optSanitize.addEventListener('change', () => {
      state.options.sanitize = optSanitize.checked;
      for (const entry of state.files.values()) {
        processFileEntry(entry);
      }
      renderFileList();
      updateBudgetDashboard();
      runWorkerBatchTokenization();
    });
  }

  if (optDocstrings) {
    optDocstrings.addEventListener('change', () => {
      state.options.preserveDocstrings = optDocstrings.checked;
      for (const entry of state.files.values()) {
        processFileEntry(entry);
      }
      renderFileList();
      updateBudgetDashboard();
      runWorkerBatchTokenization();
    });
  }

  // Prompts inputs live update overhead
  if (customStart) customStart.addEventListener('input', () => updateBudgetDashboard());
  if (customEnd) customEnd.addEventListener('input', () => updateBudgetDashboard());

  // PromptShelf Studio Event Bindings
  const promptCategorySelect = document.getElementById('promptCategorySelect');
  if (promptCategorySelect) {
    promptCategorySelect.addEventListener('change', (e) => {
      state.promptLibrary.selectedCategory = e.target.value;
      renderPromptCategories();
      renderSubCategoryPrompts();
    });
  }

  const promptPresetSelect = document.getElementById('promptPresetSelect');
  if (promptPresetSelect) {
    promptPresetSelect.addEventListener('change', (e) => {
      const promptId = e.target.value;
      if (!promptId) return;
      state.promptLibrary.selectedPromptId = promptId;
      state.promptLibrary.placeholderValues = {};
      applySelectedPromptToWorkspace();
      const p = getLibraryPromptById(promptId, state.promptLibrary.customPrompts);
      if (p) log(`Applied prompt: "${p.title}"`, 'engine');
    });
  }

  const promptSearchInput = document.getElementById('promptSearchInput');
  if (promptSearchInput) {
    promptSearchInput.addEventListener('input', (e) => {
      state.promptLibrary.searchQuery = e.target.value;
      renderPromptCategories();
      renderSubCategoryPrompts();
    });
  }

  const favPromptBtn = document.getElementById('favPromptBtn');
  if (favPromptBtn) {
    favPromptBtn.addEventListener('click', () => {
      const { selectedPromptId, favorites } = state.promptLibrary;
      if (!selectedPromptId) return;
      if (favorites.has(selectedPromptId)) {
        favorites.delete(selectedPromptId);
      } else {
        favorites.add(selectedPromptId);
      }
      localStorage.setItem('promptshelf_favorites', JSON.stringify(Array.from(favorites)));
      favPromptBtn.textContent = favorites.has(selectedPromptId) ? '★' : '☆';
      favPromptBtn.classList.toggle('text-amber-500', favorites.has(selectedPromptId));
      renderPromptCategories();
      renderSubCategoryPrompts();
    });
  }

  const togglePromptPreviewBtn = document.getElementById('togglePromptPreviewBtn');
  if (togglePromptPreviewBtn) {
    togglePromptPreviewBtn.addEventListener('click', () => {
      state.promptLibrary.showRawPreview = !state.promptLibrary.showRawPreview;
      const wrap = document.getElementById('rawPromptPreviewWrap');
      if (wrap) wrap.classList.toggle('hidden', !state.promptLibrary.showRawPreview);
      togglePromptPreviewBtn.classList.toggle('bg-sand-200', state.promptLibrary.showRawPreview);
    });
  }

  const copyRawPromptBtn = document.getElementById('copyRawPromptBtn');
  if (copyRawPromptBtn) {
    copyRawPromptBtn.addEventListener('click', () => {
      const text = document.getElementById('rawPromptPreviewText')?.textContent || '';
      if (!text) return;
      navigator.clipboard.writeText(text).then(() => {
        log('Raw prompt template copied to clipboard', 'success');
        const orig = copyRawPromptBtn.textContent;
        copyRawPromptBtn.textContent = 'Copied!';
        setTimeout(() => { copyRawPromptBtn.textContent = orig; }, 1800);
      });
    });
  }

  const promptPlacementMode = document.getElementById('promptPlacementMode');
  if (promptPlacementMode) {
    promptPlacementMode.addEventListener('change', (e) => {
      state.promptLibrary.placementMode = e.target.value;
      const promptObj = getLibraryPromptById(state.promptLibrary.selectedPromptId, state.promptLibrary.customPrompts);
      syncPromptTextareas(promptObj);
    });
  }

  const autoFillVariablesBtn = document.getElementById('autoFillVariablesBtn');
  if (autoFillVariablesBtn) {
    autoFillVariablesBtn.addEventListener('click', handleAutoFillPlaceholders);
  }

  const resetPlaceholdersBtn = document.getElementById('resetPlaceholdersBtn');
  if (resetPlaceholdersBtn) {
    resetPlaceholdersBtn.addEventListener('click', () => {
      state.promptLibrary.placeholderValues = {};
      const promptObj = getLibraryPromptById(state.promptLibrary.selectedPromptId, state.promptLibrary.customPrompts);
      renderPlaceholderInputs(promptObj);
      syncPromptTextareas(promptObj);
      log('Prompt variables reset', 'engine');
    });
  }

  // Backup Import & Export
  const exportPromptsBtn = document.getElementById('exportPromptsBtn');
  if (exportPromptsBtn) exportPromptsBtn.addEventListener('click', exportPromptsBackup);

  const importPromptsBtn = document.getElementById('importPromptsBtn');
  const importPromptInput = document.getElementById('importPromptInput');
  if (importPromptsBtn && importPromptInput) {
    importPromptsBtn.addEventListener('click', () => importPromptInput.click());
    importPromptInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        importPromptsBackup(e.target.files[0]);
        e.target.value = '';
      }
    });
  }

  // Custom Prompt Modal & Form
  const openCustomPromptModalBtn = document.getElementById('openCustomPromptModalBtn');
  const customPromptModal = document.getElementById('customPromptModal');
  const closeCustomPromptModalBtn = document.getElementById('closeCustomPromptModalBtn');
  const cancelCustomPromptBtn = document.getElementById('cancelCustomPromptBtn');
  const customPromptForm = document.getElementById('customPromptForm');

  if (openCustomPromptModalBtn && customPromptModal) {
    openCustomPromptModalBtn.addEventListener('click', () => {
      customPromptModal.classList.remove('hidden');
    });
  }

  const closeCustomModal = () => {
    if (customPromptModal) customPromptModal.classList.add('hidden');
    if (customPromptForm) customPromptForm.reset();
  };

  if (closeCustomPromptModalBtn) closeCustomPromptModalBtn.addEventListener('click', closeCustomModal);
  if (cancelCustomPromptBtn) cancelCustomPromptBtn.addEventListener('click', closeCustomModal);
  if (customPromptModal) {
    customPromptModal.addEventListener('click', (e) => {
      if (e.target === customPromptModal) closeCustomModal();
    });
  }

  if (customPromptForm) {
    customPromptForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const title = document.getElementById('newPromptTitle')?.value.trim();
      const category = document.getElementById('newPromptCategory')?.value;
      const description = document.getElementById('newPromptDesc')?.value.trim();
      const prompt = document.getElementById('newPromptBody')?.value.trim();

      if (title && description && prompt) {
        const id = 'custom-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7);
        const newPrompt = {
          id,
          title,
          category,
          kind: 'Custom Prompt',
          featured: false,
          description,
          tags: ['Custom'],
          prompt,
          createdAt: Date.now()
        };

        state.promptLibrary.customPrompts.unshift(newPrompt);
        localStorage.setItem('promptshelf_custom', JSON.stringify(state.promptLibrary.customPrompts));
        state.promptLibrary.selectedCategory = 'custom';
        state.promptLibrary.selectedPromptId = id;
        state.promptLibrary.placeholderValues = {};

        closeCustomModal();
        renderPromptCategories();
        renderSubCategoryPrompts();
        log(`Created custom prompt: "${title}"`, 'success');
      }
    });
  }

  // Initial render of PromptShelf Studio (keep default clean unless user chooses a goal)
  renderPromptCategories();
  renderSubCategoryPrompts();
  if (customStart) customStart.value = '';
  if (customEnd) customEnd.value = '';
  updateBudgetDashboard();

  // v3.0 UX: Demo, Banner, Reset, Output Settings Badge
  if (btnLoadDemo) btnLoadDemo.addEventListener('click', loadDemoWorkspace);
  if (btnLoadDemoHero) btnLoadDemoHero.addEventListener('click', (e) => {
    e.stopPropagation();
    loadDemoWorkspace();
  });
  if (btnToggleDropzone && dropZoneSection) {
    btnToggleDropzone.addEventListener('click', () => {
      dropZoneSection.classList.toggle('hidden');
      if (!dropZoneSection.classList.contains('hidden')) {
        dropZoneSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    });
  }
  if (btnBannerReset) btnBannerReset.addEventListener('click', resetState);
  if (btnClearWorkspace) btnClearWorkspace.addEventListener('click', resetState);

  // Highlight active optimization preset card
  const presetCards = [bulkFullBtn, bulkCompressedBtn, bulkSkeletonBtn].filter(Boolean);
  presetCards.forEach((btn) => {
    btn.addEventListener('click', () => {
      presetCards.forEach((b) => b.classList.remove('active-preset-card'));
      btn.classList.add('active-preset-card');
    });
  });

  // v3.0 UX: 5 Instant Goal Chips
  if (quickGoalGrid) {
    quickGoalGrid.querySelectorAll('[data-goal]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const goalId = chip.getAttribute('data-goal');
        quickGoalGrid.querySelectorAll('[data-goal]').forEach((c) => c.classList.remove('active-goal'));
        chip.classList.add('active-goal');

        if (goalId === 'no-prompt') {
          if (customStart) customStart.value = '';
          if (customEnd) customEnd.value = quickTaskInput?.value || '';
          updateBudgetDashboard();
          showToast('Code Only — clean package with no extra system prompt', 'info');
          return;
        }

        const promptObj = getLibraryPromptById(goalId, state.promptLibrary.customPrompts);
        if (promptObj) {
          state.promptLibrary.selectedCategory = promptObj.category || 'all';
          state.promptLibrary.selectedPromptId = promptObj.id;
          state.promptLibrary.placeholderValues = {};
          renderPromptCategories();
          renderSubCategoryPrompts();
          // Preserve user's quick question if typed
          if (quickTaskInput && quickTaskInput.value.trim() && customEnd) {
            customEnd.value = `${customEnd.value}\n\n${quickTaskInput.value.trim()}`.trim();
          }
          updateBudgetDashboard();
          showToast(`Applied goal: ${promptObj.title}`, 'success');
        }
      });
    });
  }

  // v3.0 UX: Quick Question live-sync to Suffix (customEnd)
  if (quickTaskInput) {
    quickTaskInput.addEventListener('input', (e) => {
      if (customEnd) {
        customEnd.value = e.target.value;
        updateBudgetDashboard();
      }
    });
  }

  // v3.0 UX: Collapsible Full PromptShelf Studio
  if (btnTogglePromptStudio && promptStudioBody) {
    btnTogglePromptStudio.addEventListener('click', () => {
      const hidden = promptStudioBody.classList.toggle('hidden');
      if (promptStudioChevron) promptStudioChevron.textContent = hidden ? '▾' : '▴';
    });
  }

  // v3.0 UX: Floating Bottom Action Pill Dock
  if (dockPreviewBtn) dockPreviewBtn.addEventListener('click', openFullOutputPreview);
  if (dockDownloadBtn) dockDownloadBtn.addEventListener('click', downloadContextFile);
  if (dockCopyBtn) dockCopyBtn.addEventListener('click', copyContextToClipboard);
  if (previewCopyBtn) {
    previewCopyBtn.addEventListener('click', async () => {
      try {
        const text = state.activePreviewFile
          ? (state.activePreviewFile.optimizedContent || state.activePreviewFile.rawContent || '')
          : (generateContextPayload()?.content || '');
        if (!text) return;
        await navigator.clipboard.writeText(text);
        showToast('Copied preview content to clipboard', 'success');
      } catch (err) {
        showToast(`Clipboard error: ${err.message}`, 'error');
      }
    });
  }

  // v3.0 UX: Global Drag-and-Drop Overlay (works anywhere on page)
  let globalDragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    globalDragDepth++;
    if (globalDropOverlay) globalDropOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    globalDragDepth = Math.max(0, globalDragDepth - 1);
    if (globalDragDepth === 0 && globalDropOverlay) globalDropOverlay.classList.add('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', async (e) => {
    globalDragDepth = 0;
    if (globalDropOverlay) globalDropOverlay.classList.add('hidden');
    if (dropZone && dropZone.contains(e.target)) return; // already handled by dropZone listener
    if (!e.dataTransfer?.items || e.dataTransfer.items.length === 0) return;
    e.preventDefault();
    try {
      const { rootFolderName, filesMap, attachmentFilesMap, zipFiles, gitignoreContent } = await scanFileSystemEntries(
        e.dataTransfer.items,
        (evt) => {
          if (evt.type === 'sink_purged') log(`Purged zero-value sink: ${evt.path}`, 'filter');
          if (evt.type === 'gitignore_ignored') log(`Ignored via .gitignore: ${evt.path}`, 'filter');
        }
      );
      if (zipFiles && zipFiles.length > 0 && filesMap.size === 0) {
        const zf = zipFiles[0];
        setIngestionStatus(`Unzipping ${zf.name}...`);
        const extracted = await extractZipArchive(zf, { shouldIgnorePath: shouldIgnoreRemotePath });
        setIngestionStatus(null);
        await ingestVirtualFiles(extracted, zf.name.replace(/\.zip$/i, ''));
      } else if (filesMap.size > 0) {
        await processScannedFiles(filesMap, rootFolderName, gitignoreContent);
      }
      if (attachmentFilesMap && attachmentFilesMap.size > 0) {
        await ingestAttachmentFiles(Array.from(attachmentFilesMap.entries()).map(([path, file]) => ({ path, file })));
      }
    } catch (err) {
      setIngestionStatus(null);
      showToast(`Drop failed: ${err.message}`, 'error');
    }
  });

  // Actions
  if (generateBtn) generateBtn.addEventListener('click', downloadContextFile);
  if (copyBtn) copyBtn.addEventListener('click', copyContextToClipboard);
  if (telegramBtn) telegramBtn.addEventListener('click', sendToTelegramBackup);

  // Preview Modal
  if (closePreviewBtn) closePreviewBtn.addEventListener('click', closePreviewModal);
  if (previewModal) {
    previewModal.addEventListener('click', (e) => {
      if (e.target === previewModal) closePreviewModal();
    });
  }
}

// Initialize on DOM ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initEvents);
} else {
  initEvents();
}
