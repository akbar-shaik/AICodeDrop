/**
 * ocrEngine.js - Free Client-Side OCR & PDF Text Extractor (v3.0)
 *
 * Dynamically imports Tesseract.js and PDF.js from jsDelivr CDN ONLY when
 * an image or PDF is processed, keeping initial page load at zero extra bytes.
 * Pure helpers (isOcrSupportedFile, normalizeExtractedText) are safe in Node.js.
 */

const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.esm.min.js';
const PDFJS_CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.min.mjs';
const PDFJS_WORKER_CDN = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.min.mjs';

let sharedTesseractWorker = null;
let workerIdleTimer = null;
let pdfjsModule = null;

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
export const PDF_EXTENSIONS = new Set(['.pdf']);

export function isOcrSupportedFile(filename = '') {
  const lower = String(filename).toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot === -1) return false;
  const ext = lower.slice(dot);
  return IMAGE_EXTENSIONS.has(ext) || PDF_EXTENSIONS.has(ext);
}

export function isPdfFile(filename = '') {
  return String(filename).toLowerCase().endsWith('.pdf');
}

/**
 * Pure text cleanup safe for Node tests & browser.
 * Removes OCR noise, collapses excessive blank lines, and normalizes ligatures.
 */
export function normalizeExtractedText(rawText = '') {
  return String(rawText)
    .replace(/\r\n/g, '\n')
    .replace(/\uFB01/g, 'fi')
    .replace(/\uFB02/g, 'fl')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Preprocess image on an offscreen canvas (2x upscale for small screenshots,
 * grayscale + contrast stretch) to significantly improve UI/code OCR accuracy.
 */
async function preprocessImageForOcr(blob) {
  const bitmap = await createImageBitmap(blob);
  const scale = bitmap.width < 1200 ? 2 : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.min(bitmap.width * scale, 3200);
  canvas.height = Math.min(bitmap.height * scale, 3200);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();

  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const data = imgData.data;
  const contrast = 1.35; // boost text/background separation
  const intercept = 128 * (1 - contrast);

  for (let i = 0; i < data.length; i += 4) {
    const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    const adj = Math.max(0, Math.min(255, lum * contrast + intercept));
    data[i] = data[i + 1] = data[i + 2] = adj;
  }
  ctx.putImageData(imgData, 0, 0);
  return canvas;
}

async function getTesseractWorker(lang = 'eng', onProgress) {
  clearTimeout(workerIdleTimer);
  if (!sharedTesseractWorker) {
    const mod = await import(/* @vite-ignore */ TESSERACT_CDN);
    const createWorker = mod.createWorker || mod.default?.createWorker;
    if (!createWorker) throw new Error('Failed to load Tesseract.js createWorker from CDN');
    sharedTesseractWorker = await createWorker(lang, 1, {
      logger: (m) => {
        if (onProgress && m.status) {
          onProgress({ stage: m.status, progress: Math.round((m.progress || 0) * 100) });
        }
      }
    });
  }
  // Auto-terminate worker after 2 minutes of inactivity to reclaim WASM memory
  workerIdleTimer = setTimeout(async () => {
    if (sharedTesseractWorker) {
      await sharedTesseractWorker.terminate();
      sharedTesseractWorker = null;
    }
  }, 120000);
  return sharedTesseractWorker;
}

export async function extractImageOcr(fileOrBlob, { lang = 'eng', onProgress } = {}) {
  onProgress?.({ stage: 'preprocessing', progress: 10 });
  const canvas = await preprocessImageForOcr(fileOrBlob);
  const worker = await getTesseractWorker(lang, onProgress);
  const { data } = await worker.recognize(canvas);
  canvas.width = 0;
  canvas.height = 0;
  return {
    text: normalizeExtractedText(data.text || ''),
    confidence: Math.round(data.confidence || 0),
    sourceType: 'ocr_image'
  };
}

/**
 * Extracts PDF text natively via PDF.js first; falls back to Canvas -> Tesseract OCR
 * ONLY on pages with < 25 characters of embedded text (scanned PDFs).
 */
export async function extractPdfContent(fileOrBlob, { maxPages = 25, lang = 'eng', onProgress } = {}) {
  if (!pdfjsModule) {
    pdfjsModule = await import(/* @vite-ignore */ PDFJS_CDN);
    pdfjsModule.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_CDN;
  }
  const buffer = await fileOrBlob.arrayBuffer();
  const pdf = await pdfjsModule.getDocument({ data: buffer }).promise;
  const pageCount = Math.min(pdf.numPages, maxPages);
  const pagesOut = [];
  let ocrFallbackPages = 0;

  for (let p = 1; p <= pageCount; p++) {
    onProgress?.({ stage: `pdf_page_${p}/${pageCount}`, progress: Math.round((p / pageCount) * 100) });
    const page = await pdf.getPage(p);
    const textContent = await page.getTextContent();
    const nativeText = normalizeExtractedText(
      textContent.items.map((item) => item.str + (item.hasEOL ? '\n' : ' ')).join('')
    );

    if (nativeText.length >= 25) {
      pagesOut.push(`--- Page ${p} ---\n${nativeText}`);
    } else {
      // Scanned page fallback: render page to canvas at 2x scale and OCR it
      ocrFallbackPages++;
      const viewport = page.getViewport({ scale: 2.0 });
      const canvas = document.createElement('canvas');
      canvas.width = viewport.width;
      canvas.height = viewport.height;
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport }).promise;

      const worker = await getTesseractWorker(lang, onProgress);
      const { data } = await worker.recognize(canvas);
      canvas.width = 0;
      canvas.height = 0;
      pagesOut.push(`--- Page ${p} (OCR ${Math.round(data.confidence || 0)}%) ---\n${normalizeExtractedText(data.text || '')}`);
    }
  }

  return {
    text: pagesOut.join('\n\n'),
    pages: pageCount,
    totalPages: pdf.numPages,
    ocrFallbackPages,
    sourceType: ocrFallbackPages > 0 ? 'pdf_hybrid_ocr' : 'pdf_text'
  };
}
