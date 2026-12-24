import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './icons.jsx';
import PageStage, { PageThumb, clearPageBitmapCache } from './page-stage.jsx';
import PropertyPanel from './properties.jsx';
import { CloseUnsavedDialog, ConfirmDialog, ConflictDialog, FileBrowser } from './file-browser.jsx';
import { LibraryLauncher, LibraryWorkspace, libraryFetch, libraryPdfPath, jsonOptions } from './library-ui.jsx';
import { createSummaryQueue } from './summary-queue.js';
import {
  STARTUP_AUTO_CONCURRENCY,
  computeMemoryConcurrency,
  estimateTaskMemoryBytes,
  hasMemoryForTask,
} from './memory-budget.js';
import { buildEditedPdf, inspectSourcePdf, precompressFont } from './pdf-export.js';
import { PDFDocument, PDFName } from 'pdf-lib';
import { PDFDocument as ProtectedPDFDocument } from '@cantoo/pdf-lib';
import {
  clamp,
  cloneAnnotation,
  makeId,
  normalizeRotation,
  rotatePageStep,
  translateAnnotation,
} from './geometry.js';
import { layoutAnnotationText } from './render.js';
import {
  attachAgentDocumentContext,
  collectDocumentText,
  detachAgentDocumentContext,
  requestDocumentSummary,
} from './document-summary.js';
import { destroyPdfiumDocument, loadPdfiumDocument, renderPdfiumPage } from './pdfium-renderer.js';
import { primeDocumentText } from './document-text.js';
import { readPdfMarkupAnnotations } from './pdf-markup.js';
import DocumentTools from './document-tools.jsx';
import { mergePdfBytes, splitPdfBytes } from './page-organize.js';
import { createImportPdf } from './pdf-create.js';
import { redactPdfPagesInPlace } from './pdf-structure.js';
import editorCss from './styles.css';

const API_ROOT = '/api/pdf-studio';
// Bust caches from older plugin releases. In particular, PDF.js 6 uses a new
// worker protocol that a cached PDF.js 4 worker cannot understand.
const PDFJS_ASSET_VERSION = '6.5.438';
const pdfjsAssetUrl = (name) => `${API_ROOT}/assets/pdfjs/${name}?v=${PDFJS_ASSET_VERSION}`;
const MAX_HISTORY = 60;
const COALESCE_MS = 1100;

const DEFAULT_STYLES = {
  text: { fontSize: 16, bold: false, color: '#000000', width: 240 },
  ink: { color: '#000000', width: 2.5 },
  highlight: { color: '#000000', width: 18, opacity: 0.22 },
  shape: { stroke: '#000000', strokeWidth: 1.5, fill: null },
};

const TOOL_DEFS = [
  { id: 'text', label: '文本', icon: 'text', key: 'T' },
  { id: 'ink', label: '画笔', icon: 'pen', key: 'P' },
  { id: 'highlight', label: '高亮', icon: 'highlighter', key: 'H' },
  { id: 'rect', label: '矩形', icon: 'square', key: 'R' },
  { id: 'ellipse', label: '椭圆', icon: 'ellipse', key: 'E' },
];

let pdfjsPromise = null;

// DSH keeps only the active main panel mounted. This in-memory hand-off lets a
// PDF survive a trip to another sidebar destination; a full window reload is
// still protected by the beforeunload prompt below.
let panelDraft = null;

// These caches outlive a sidebar switch on purpose. DSH unmounts the main
// panel when another sidebar item is selected, while `panelDraft` keeps the
// same loaded PDF document. Keys are the PDFDocumentProxy objects, so a new
// open (even of the same file) still gets a fresh summary; only a return to an
// already-opened document reuses it. WeakMaps let closed documents be collected.
const documentTextCache = new WeakMap();
const summaryCache = new WeakMap();

// Page reordering keeps the original page objects.  Rebuilding a page subset
// copies outlines, form fields and attached files together with the pages, so
// page organisation no longer needs a "these structures will be lost" warning.
function lossyStructureKinds() {
  return null;
}

async function importPdfBookmarks(pdf, pages) {
  let outline = null;
  try { outline = await pdf.getOutline(); } catch { return null; }
  if (!Array.isArray(outline)) return [];
  const imported = [];
  const visit = async (items) => {
    for (const item of items || []) {
      let pageIndex = -1;
      try {
        let destination = item.dest;
        if (typeof destination === 'string') destination = await pdf.getDestination(destination);
        if (Array.isArray(destination) && destination.length) {
          const ref = destination[0];
          if (typeof ref === 'number') pageIndex = ref;
          else if (ref) pageIndex = await pdf.getPageIndex(ref);
        }
      } catch { pageIndex = -1; }
      const title = String(item.title || '').replace(/\s+/g, ' ').trim();
      if (pageIndex >= 0 && pageIndex < pages.length) {
        imported.push({
          id: makeId('bookmark'),
          title: title || `第 ${pageIndex + 1} 页`,
          pageId: pages[pageIndex].id,
        });
      }
      if (Array.isArray(item.items) && item.items.length) await visit(item.items);
    }
  };
  await visit(outline);
  return imported;
}

function splitNames(fileName, count) {
  const base = String(fileName || '文档').replace(/\.pdf$/i, '');
  return Array.from({ length: count }, (_, index) => `${base}-第${index + 1}部分.pdf`);
}

function safePdfStem(value) {
  return String(value || '文献知识库').replace(/[\\/:*?"<>|]+/g, '_').replace(/\.pdf$/i, '').trim().slice(0, 80) || '文献知识库';
}

function downloadPdfBytes(bytes, fileName) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const mod = await import(/* @vite-ignore */ pdfjsAssetUrl('pdf.min.mjs'));
      const lib = mod.getDocument ? mod : (mod.default || mod);
      lib.GlobalWorkerOptions.workerSrc = pdfjsAssetUrl('pdf.worker.min.mjs');
      return lib;
    })().catch((error) => {
      pdfjsPromise = null;
      throw error;
    });
  }
  return pdfjsPromise;
}

async function loadPdfjsDocument(bytes) {
  const pdfjs = await loadPdfjs();
  const data = new Uint8Array(bytes);
  const task = pdfjs.getDocument({
    // getDocument transfers the buffer to its worker, so always pass a copy.
    data: data.slice(0),
    cMapUrl: API_ROOT + '/assets/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: API_ROOT + '/assets/pdfjs/standard_fonts/',
    wasmUrl: API_ROOT + '/assets/pdfjs/wasm/',
    iccUrl: API_ROOT + '/assets/pdfjs/iccs/',
    // Page pixels are produced by the PDFium worker (pdfium-renderer.js).
    // PDF.js remains the source of text geometry, annotations and links.
    enableHWA: false,
    enableWebGPU: false,
  });
  try {
    const pdf = await task.promise;
    await loadPdfiumDocument(pdf, bytes);
    return pdf;
  } catch (error) {
    try { await task.destroy(); } catch { /* noop */ }
    throw error;
  }
}

// PDF.js 6 moved destroy() from PDFDocumentProxy to its loading task. The
// proxy has no destroy method, so `pdf.destroy?.()` silently leaked the
// document's worker. Always release through the loading task when available.
async function destroyPdfjsDocument(pdf) {
  if (!pdf) return;
  try {
    const loadingTask = pdf.loadingTask;
    if (loadingTask && typeof loadingTask.destroy === 'function') {
      await loadingTask.destroy();
      return;
    }
  } catch { /* already destroyed */ }
  try {
    if (typeof pdf.destroy === 'function') await pdf.destroy();
  } catch { /* already destroyed */ }
}

function destroyPdfjsWhenReady(pdfPromise) {
  if (!pdfPromise) return;
  void pdfPromise.then((pdf) => destroyPdfjsDocument(pdf)).catch(() => {});
}

const fontCache = new Map();
const fontRequests = new Map();

async function loadFontBytes(kind) {
  const file = kind === 'bold' ? 'NotoSansSC-Bold.ttf' : 'NotoSansSC-Regular.ttf';
  if (fontCache.has(file)) return fontCache.get(file);
  if (!fontRequests.has(file)) {
    const request = (async () => {
      const response = await fetch(API_ROOT + '/assets/fonts/' + file, { cache: 'force-cache' });
      if (!response.ok) throw new Error('字体资源加载失败，无法写入文本批注。');
      const bytes = new Uint8Array(await response.arrayBuffer());
      fontCache.set(file, bytes);
      // Prepare the expensive FlateDecode pass while the user is still
      // editing; the first save can then reuse it instead of stalling.
      precompressFont(bytes);
      return bytes;
    })();
    fontRequests.set(file, request);
    request.finally(() => {
      if (fontRequests.get(file) === request) fontRequests.delete(file);
    }).catch(() => {});
  }
  return fontRequests.get(file);
}

function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value < 1024) return value + ' B';
  if (value < 1024 * 1024) return (value / 1024).toFixed(value < 10240 ? 1 : 0) + ' KB';
  return (value / 1024 / 1024).toFixed(1) + ' MB';
}

function parentDir(filePath) {
  const text = String(filePath || '');
  const index = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  if (index < 0) return '';
  const dir = text.slice(0, index + 1);
  if (dir === '\\' || dir === '/' || /^[A-Za-z]:[\\/]$/.test(dir)) return dir;
  return dir.replace(/[\\/]+$/, '');
}

function baseName(filePath) {
  const text = String(filePath || '');
  const index = Math.max(text.lastIndexOf('\\'), text.lastIndexOf('/'));
  return index >= 0 ? text.slice(index + 1) : text;
}

function normalizeFileKey(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/\/$/, '')
    .toLowerCase();
}

function suggestEditedName(name) {
  const source = String(name || '未命名.pdf');
  const stem = source.replace(/\.pdf$/i, '');
  return /已编辑/i.test(stem) ? stem + '.pdf' : stem + ' - 已编辑.pdf';
}

function suggestAltName(name) {
  const source = String(name || '未命名.pdf');
  return source.replace(/\.pdf$/i, '') + ' (新).pdf';
}

function describeError(error) {
  const raw = error instanceof Error ? error.message : String(error || '');
  const name = error?.name || '';
  if (name === 'PasswordException' || /password|encrypt/i.test(raw)) {
    return '这个 PDF 受密码保护，当前版本暂不支持加密文档。';
  }
  if (name === 'InvalidPDFException' || /Invalid PDF|No PDF header|Failed to parse|Invalid object|Invalid XRef/i.test(raw)) {
    return '无法读取这个 PDF：文件可能已损坏，或格式不受支持。';
  }
  if (/worker/i.test(raw) && /load|fetch|failed|error/i.test(raw)) {
    return 'PDF 渲染引擎没有加载成功，请刷新页面后重试。';
  }
  if (/Failed to fetch|NetworkError|Load failed/i.test(raw)) {
    return '无法连接到 文献知识库的本地服务，请确认 DSH 正在运行。';
  }
  return raw || '发生未知错误。';
}

function decodeHeader(value) {
  if (!value) return '';
  try { return decodeURIComponent(value); } catch { return value; }
}

function Welcome({ meta, onOpenPath, onPickLocal, error, onDismissError }) {
  const [dragOver, setDragOver] = useState(false);

  return (
    <div className="pdfs-welcome">
      <div className="pdfs-welcome-glow pdfs-welcome-glow-a" aria-hidden="true" />
      <div className="pdfs-welcome-glow pdfs-welcome-glow-b" aria-hidden="true" />
      <div className="pdfs-welcome-inner">
        <div className="pdfs-welcome-copy">
          <div className="pdfs-eyebrow"><span className="pdfs-eyebrow-dot" />文献知识库</div>
          <h1>把 PDF 变成<br /><em>你的工作稿。</em></h1>
          <p className="pdfs-welcome-lede">
            打开、批注、整理页面，再保存为一份真正可分享的 PDF。
            排版、笔迹和文字都是真实写入文件的内容，不只是屏幕上的涂画。
          </p>
          <div className="pdfs-welcome-actions">
            <button type="button" className="pdfs-btn pdfs-btn-primary pdfs-btn-large" onClick={onOpenPath}>
              <Icon name="folderOpen" size={18} />打开 PDF…
            </button>
            <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-large" onClick={onPickLocal}>
              <Icon name="file" size={17} />选择本地文件
            </button>
          </div>
          <div className="pdfs-welcome-drop-hint">也可以把 PDF 拖到窗口中的任意位置</div>
          {error ? (
            <div className="pdfs-welcome-error" role="alert">
              <Icon name="alert" size={17} />
              <span>{error}</span>
              <button type="button" className="pdfs-icon-btn" onClick={onDismissError} aria-label="关闭提示">
                <Icon name="x" size={15} />
              </button>
            </div>
          ) : null}
        </div>

        <div className="pdfs-welcome-art" aria-hidden="true">
          <div className="pdfs-art-paper pdfs-art-paper-back">
            <span className="pdfs-art-line w-60" /><span className="pdfs-art-line w-80" />
          </div>
          <div className="pdfs-art-paper pdfs-art-paper-mid">
            <span className="pdfs-art-line w-70" /><span className="pdfs-art-line w-50" />
          </div>
          <div className="pdfs-art-paper pdfs-art-paper-front">
            <div className="pdfs-art-topline">
              <span className="pdfs-art-tag"><span className="pdfs-art-tag-dot" />批注</span>
              <span className="pdfs-art-dots">···</span>
            </div>
            <span className="pdfs-art-heading">项目说明</span>
            <span className="pdfs-art-line w-90" /><span className="pdfs-art-line w-75" />
            <span className="pdfs-art-mark"><span className="pdfs-art-mark-ink">关键句被高亮了</span></span>
            <span className="pdfs-art-line w-85" /><span className="pdfs-art-line w-55" />
            <div className="pdfs-art-ink">
              <svg viewBox="0 0 220 46" fill="none">
                <path d="M5 34C35 2 55 45 82 23S125 6 149 26s38 15 62-12" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                <path d="M174 16l9 5-8 5" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
              <span className="pdfs-art-sig">签名 / 手写</span>
            </div>
            <div className="pdfs-art-box">矩形批注</div>
            <div className="pdfs-art-page-no">01</div>
          </div>
          <div className="pdfs-art-sticker pdfs-art-sticker-a"><Icon name="text" size={15} /> 文本框</div>
          <div className="pdfs-art-sticker pdfs-art-sticker-b"><Icon name="highlighter" size={15} /> 荧光笔</div>
        </div>
      </div>

      <div className="pdfs-feature-row">
        <div className="pdfs-feature-card">
          <div className="pdfs-feature-icon"><Icon name="text" size={19} /></div>
          <div><strong>批注与标记</strong><span>文本、手写、荧光笔、矩形与椭圆</span></div>
        </div>
        <div className="pdfs-feature-card">
          <div className="pdfs-feature-icon"><Icon name="stack" size={19} /></div>
          <div><strong>页面整理</strong><span>旋转、重排、复制和删除页面</span></div>
        </div>
        <div className="pdfs-feature-card">
          <div className="pdfs-feature-icon"><Icon name="shield" size={19} /></div>
          <div><strong>本地保存</strong><span>写回原文件或另存为新的 PDF</span></div>
        </div>
      </div>

      <div className="pdfs-welcome-foot">
        <span><Icon name="shield" size={13} /> 本地处理 · 不上传云端</span>
        <span>支持 PDF · 大文件按可用内存排队处理</span>
      </div>
    </div>
  );
}

export default function App({ agentHost } = {}) {
  const [meta, setMeta] = useState(null);
  const [bootState, setBootState] = useState('loading');
  const [bootError, setBootError] = useState('');

  const [tabs, setTabs] = useState([]);
  const tabsRef = useRef([]);
  const [activeTabId, setActiveTabId] = useState(null);
  const activeTabIdRef = useRef(null);

  const [doc, setDoc] = useState(null);
  const [pdfDoc, setPdfDoc] = useState(null);
  const docRef = useRef(null);
  const pdfDocRef = useRef(null);

  const [edit, setEdit] = useState(null);
  const editRef = useRef(null);
  const baselineRef = useRef('');
  const historyRef = useRef({ past: [], future: [] });
  const coalesceRef = useRef({ key: null, time: 0 });
  const dragBaseRef = useRef(null);
  const [historyVersion, setHistoryVersion] = useState(0);

  const [currentPageId, setCurrentPageId] = useState(null);
  const currentPageIdRef = useRef(null);
  const [pageJump, setPageJump] = useState('1');

  const [tool, setTool] = useState('select');
  const toolRef = useRef('select');
  const [selectedId, setSelectedId] = useState(null);
  const selectedIdRef = useRef(null);
  const [focusTextId, setFocusTextId] = useState(null);
  const [styles, setStyles] = useState(DEFAULT_STYLES);

  const [zoomMode, setZoomMode] = useState('fit');
  const [zoom, setZoom] = useState(1);
  const [scaleInfo, setScaleInfo] = useState({ scale: 1, fitScale: 1, baseWidth: 595, baseHeight: 842 });
  const [showPages, setShowPages] = useState(true);
  const [showProps, setShowProps] = useState(() => (
    typeof window === 'undefined' ? true : window.innerWidth > 640
  ));
  const [documentToolsOpen, setDocumentToolsOpen] = useState(false);

  const [fileBrowser, setFileBrowser] = useState(null);
  const [confirmDialog, setConfirmDialog] = useState(null);
  // null when closed; otherwise the id of the tab whose close was requested.
  const [closeDialog, setCloseDialog] = useState(null);
  const [conflict, setConflict] = useState(null);
  const [toast, setToast] = useState(null);
  const toastTimerRef = useRef(null);
  const [lastOpenError, setLastOpenError] = useState('');
  const [library, setLibrary] = useState(null);
  const libraryRef = useRef(null);
  const [showLibrary, setShowLibrary] = useState(false);
  // Keep the library view alive after it has been shown so returning from a
  // PDF does not reload its list or chat. A library created only as a
  // side-effect of opening a loose PDF stays unmounted while the PDF is open.
  const [libraryMounted, setLibraryMounted] = useState(false);
  const showLibraryRef = useRef(false);
  const [libraryRevision, setLibraryRevision] = useState(0);
  const [summaryJobs, setSummaryJobs] = useState({});
  const summaryJobsRef = useRef(new Map());
  const summaryQueueRef = useRef(null);
  const summaryQueueResetRef = useRef(null);
  const runLibrarySummaryTaskRef = useRef(null);
  const memorySampleRef = useRef(null);
  const memoryLimitRef = useRef(STARTUP_AUTO_CONCURRENCY);
  const memoryReservationsRef = useRef(new Map());
  const libraryImportOnlyRef = useRef(false);

  const [busy, setBusy] = useState(null);
  const busyRef = useRef(null);
  const [openingName, setOpeningName] = useState('');
  const [agentAsk, setAgentAsk] = useState(null);
  const agentHostRef = useRef(agentHost);
  const summaryRequestRef = useRef({ seq: 0, controller: null });
  const [summaryState, setSummaryState] = useState({
    status: 'idle', text: '', model: '', provider: '', error: '', cached: false, fixed: false,
  });
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef(null);
  const lastDirRef = useRef('');
  const lossAcknowledgedRef = useRef(false);

  selectedIdRef.current = selectedId;
  currentPageIdRef.current = currentPageId;
  toolRef.current = tool;
  activeTabIdRef.current = activeTabId;
  agentHostRef.current = agentHost;
  libraryRef.current = library;
  showLibraryRef.current = showLibrary;
  const activeAgentSessionId = tabs.find((tab) => tab.id === activeTabId)?.agentSessionId || null;

  const surviveRef = useRef(null);
  surviveRef.current = {
    doc: docRef.current,
    pdfDoc: pdfDocRef.current,
    edit: editRef.current,
    baseline: baselineRef.current,
    history: historyRef.current,
    currentPageId: currentPageIdRef.current,
    tool: toolRef.current,
    selectedId: selectedIdRef.current,
    styles,
    showPages,
    showProps,
    zoomMode,
    zoom,
    scaleInfo,
    lossAcknowledged: lossAcknowledgedRef.current,
  };

  const showToast = useCallback((text, kind = 'info', duration) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    setToast({ text, kind, id: Date.now() });
    toastTimerRef.current = window.setTimeout(
      () => setToast(null),
      duration || (kind === 'error' ? 6000 : 3400),
    );
  }, []);

  const rememberLibrary = useCallback((nextLibrary, visible = Boolean(nextLibrary)) => {
    const previousId = libraryRef.current?.id || '';
    const nextId = nextLibrary?.id || '';
    if (previousId !== nextId) summaryQueueResetRef.current?.();
    libraryRef.current = nextLibrary;
    setLibrary(nextLibrary);
    const nextVisible = Boolean(nextLibrary) && visible;
    showLibraryRef.current = nextVisible;
    setShowLibrary(nextVisible);
  }, []);

  useEffect(() => {
    if (!library) {
      setLibraryMounted(false);
    } else if (showLibrary) {
      setLibraryMounted(true);
    }
  }, [library, showLibrary]);

  // Going back to the library is deliberately different from closing a tab:
  // it only switches the visible view. The tab, PDF.js document and rendered
  // canvas stay alive so returning to the same paper is instant.
  const returnToLibrary = useCallback(() => {
    if (!libraryRef.current) return;
    showLibraryRef.current = true;
    setShowLibrary(true);
  }, []);

  const createLocalLibrary = useCallback(async (selectedPath, name) => {
    // The desktop picker selects the new library folder itself (created with
    // Windows' “新建文件夹” action). The in-app fallback asks for a parent
    // folder plus a name and creates the child directory on the host.
    const result = name
      ? await libraryFetch('/libraries/create', jsonOptions('POST', { parentPath: selectedPath, name }))
      : await libraryFetch('/libraries/create-here', jsonOptions('POST', { path: selectedPath }));
    rememberLibrary(result.library, true);
    setLastOpenError('');
    showToast(`已创建知识库「${result.library.name}」`, 'success');
    return result.library;
  }, [rememberLibrary, showToast]);

  const openLocalLibrary = useCallback(async (path) => {
    const result = await libraryFetch('/libraries/open', jsonOptions('POST', { path }));
    rememberLibrary(result.library, true);
    setLastOpenError('');
    showToast(`已打开知识库「${result.library.name}」`, 'success');
    return result.library;
  }, [rememberLibrary, showToast]);

  // Summary and Agent context both need the same page-by-page extraction.
  // Share one promise per loaded PDF so opening a file only walks its text
  // layer once, while retries still use the last complete extraction.
  const readDocumentText = useCallback((targetPdf) => {
    let pending = documentTextCache.get(targetPdf);
    if (!pending) {
      pending = collectDocumentText(targetPdf).catch((error) => {
        documentTextCache.delete(targetPdf);
        throw error;
      });
      documentTextCache.set(targetPdf, pending);
    }
    return pending;
  }, []);

  const runDocumentSummary = useCallback(async (targetPdf, force = false) => {
    if (!targetPdf) return;
    const request = summaryRequestRef.current;
    request.controller?.abort();
    const controller = new AbortController();
    const seq = request.seq + 1;
    summaryRequestRef.current = { seq, controller };
    const owner = docRef.current;
    const libraryId = owner?.libraryId || '';
    const libraryDocumentId = owner?.libraryDocumentId || '';
    const isLibraryDocument = Boolean(libraryId && libraryDocumentId);

    const cached = !force ? summaryCache.get(targetPdf) : null;
    if (cached) {
      setSummaryState({ status: 'success', ...cached, error: '' });
      return;
    }

    setSummaryState({ status: 'loading', text: '', model: '', provider: '', error: '', fixed: isLibraryDocument });
    try {
      if (libraryId && libraryDocumentId && !force) {
        const background = summaryJobsRef.current.get(`${libraryId}:${libraryDocumentId}`);
        if (background) await background;
        if (controller.signal.aborted || summaryRequestRef.current.seq !== seq) return;
        const saved = await libraryFetch(
          `/libraries/summary?id=${encodeURIComponent(libraryId)}&documentId=${encodeURIComponent(libraryDocumentId)}`,
          { cache: 'no-store', signal: controller.signal },
        );
        if (controller.signal.aborted || summaryRequestRef.current.seq !== seq) return;
        if (saved.summary?.text) {
          const next = {
            text: saved.summary.text,
            model: saved.summary.model || '',
            provider: saved.summary.provider || '',
            fixed: true,
          };
          summaryCache.set(targetPdf, next);
          setSummaryState({ status: 'success', ...next, error: '' });
          return;
        }
      }
      const collected = await readDocumentText(targetPdf);
      if (controller.signal.aborted || summaryRequestRef.current.seq !== seq) return;
      if (!collected.text) {
        throw new Error('这份 PDF 没有可提取的文字，可能是扫描件。当前版本不做 OCR，无法生成摘要。');
      }
      let next;
      if (libraryId && libraryDocumentId) {
        const saved = await libraryFetch('/libraries/summary', jsonOptions('POST', {
          id: libraryId,
          documentId: libraryDocumentId,
          text: collected.text,
          title: owner.libraryTitle || owner.name || 'PDF 文档',
          pageCount: collected.pageCount,
          force: Boolean(force),
        }, { signal: controller.signal }));
        if (controller.signal.aborted || summaryRequestRef.current.seq !== seq) return;
        if (!saved.summary?.text) throw new Error('知识库没有保存这次生成的摘要，请重试。');
        next = {
          text: saved.summary.text,
          model: saved.summary.model || '',
          provider: saved.summary.provider || '',
          fixed: true,
        };
      } else {
        const result = await requestDocumentSummary({
          text: collected.text,
          title: owner?.name || 'PDF 文档',
          pageCount: collected.pageCount,
          signal: controller.signal,
        });
        if (controller.signal.aborted || summaryRequestRef.current.seq !== seq) return;
        next = { text: result.summary, model: result.model || '', provider: result.provider || '' };
      }
      summaryCache.set(targetPdf, next);
      setSummaryState({ status: 'success', ...next, error: '' });
    } catch (error) {
      if (controller.signal.aborted || summaryRequestRef.current.seq !== seq) return;
      setSummaryState({
        status: 'error',
        text: '',
        model: '',
        provider: '',
        fixed: isLibraryDocument,
        error: error?.message || '无法生成摘要，请稍后重试。',
      });
    }
  }, [readDocumentText]);

  const refreshSummary = useCallback(() => {
    if (pdfDocRef.current) runDocumentSummary(pdfDocRef.current, true);
  }, [runDocumentSummary]);

  // One automatic job = fill missing scholarly metadata, then (when the
  // document has a PDF and no saved summary) generate and save its summary.
  // The shared queue below runs at most ten jobs, reduces that number under
  // memory pressure, and shares one promise per document so opening a PDF
  // waits for the in-flight job instead of sending it to the model twice.
  const generateLibrarySummary = useCallback(async (libraryId, document) => {
    if (!libraryId || !document?.id) return null;
    const key = `${libraryId}:${document.id}`;
    let loadedPdf = null;
    let workingDocument = document;
    try {
      const isBibliographic = document.source === 'pdf' || document.source === 'citation';
      const isIdentifiedFile = (document.source === 'markdown' || document.source === 'file')
        && Boolean(document.doi || document.pmid);
      const hasAbstract = document.hasAbstract ?? Boolean(document.abstract);
      const needsLookup = Boolean(!document.metadataCheckedAt && (isBibliographic || isIdentifiedFile)
        && (!document.pmid || !document.authors || !document.journal || !document.publicationDate
          || !document.doi || !hasAbstract));
      if (needsLookup) {
        try {
          const enriched = await libraryFetch('/libraries/enrich', jsonOptions('POST', {
            id: libraryId,
            documentId: document.id,
          }));
          if (enriched.document) {
            workingDocument = {
              ...document,
              ...enriched.document,
              groups: document.groups || enriched.document.groups || [],
              hasSummary: Boolean(document.hasSummary),
            };
            if (libraryRef.current?.id === libraryId) {
              setLibraryRevision((value) => value + 1);
            }
          }
        } catch (error) {
          // A PubMed outage must not trap the PDF: keep its existing metadata
          // and still run the article summary. A later reload can retry lookup.
          console.warn('[PDF Studio] 自动补全文献信息失败，继续生成文章总结：', error);
        }
        if (libraryRef.current?.id !== libraryId) return null;
      }
      if (workingDocument.hasPdf === false || workingDocument.hasSummary) {
        if (libraryRef.current?.id === libraryId) {
          setSummaryJobs((prev) => ({ ...prev, [key]: { status: 'success', message: '' } }));
        }
        return workingDocument;
      }
      const query = new URLSearchParams({ id: libraryId, documentId: document.id });
      const fileResponse = await fetch(`${API_ROOT}/libraries/file?${query.toString()}`, { cache: 'no-store' });
      if (!fileResponse.ok) {
        const body = await fileResponse.json().catch(() => ({}));
        throw new Error(body.error || `无法读取 PDF（HTTP ${fileResponse.status}）。`);
      }
      const bytes = new Uint8Array(await fileResponse.arrayBuffer());
      loadedPdf = await loadPdfjsDocument(bytes);
      const collected = await collectDocumentText(loadedPdf);
      if (!collected.text) throw new Error('这份 PDF 没有可提取的文字，可能是扫描件，无法自动生成文章总结。');
      const saved = await libraryFetch('/libraries/summary', jsonOptions('POST', {
        id: libraryId,
        documentId: document.id,
        text: collected.text,
        title: workingDocument.title || workingDocument.originalName || 'PDF 文档',
        pageCount: collected.pageCount || workingDocument.pageCount || 0,
        force: false,
      }));
      if (!saved.summary?.text) throw new Error('知识库没有保存这次生成的文章总结。');
      if (libraryRef.current?.id !== libraryId) return null;
      setSummaryJobs((prev) => ({ ...prev, [key]: { status: 'success', message: '' } }));
      setLibraryRevision((value) => value + 1);
      return saved.summary;
    } catch (error) {
      if (libraryRef.current?.id === libraryId) {
        setSummaryJobs((prev) => ({ ...prev, [key]: { status: 'error', message: describeError(error) } }));
        console.warn('[PDF Studio] 自动生成文章总结失败：', error);
      }
      return null;
    } finally {
      try {
        await destroyPdfjsDocument(loadedPdf);
      } catch { /* no-op */ }
    }
  }, []);

  runLibrarySummaryTaskRef.current = generateLibrarySummary;
  if (!summaryQueueRef.current) {
    summaryQueueRef.current = createSummaryQueue({
      limit: STARTUP_AUTO_CONCURRENCY,
      getLimit: () => memoryLimitRef.current,
      canStart: (entry) => {
        const reserved = [...memoryReservationsRef.current.values()].reduce((sum, value) => sum + value, 0);
        return hasMemoryForTask(
          memorySampleRef.current,
          reserved,
          estimateTaskMemoryBytes(entry.payload.document),
        );
      },
      runner: (entry) => {
        const reservedBytes = estimateTaskMemoryBytes(entry.payload.document);
        memoryReservationsRef.current.set(entry.key, reservedBytes);
        return Promise.resolve(runLibrarySummaryTaskRef.current(entry.payload.libraryId, entry.payload.document))
          .finally(() => {
            memoryReservationsRef.current.delete(entry.key);
            summaryQueueRef.current?.poke();
          });
      },
      onStart: (entry) => setSummaryJobs((prev) => ({
        ...prev,
        [entry.key]: { status: 'loading', message: '' },
      })),
      onFinish: (entry) => { summaryJobsRef.current.delete(entry.key); },
    });
  }
  summaryQueueResetRef.current = () => {
    summaryQueueRef.current?.clearWaiting();
    summaryJobsRef.current.clear();
    setSummaryJobs({});
  };

  const ensureLibrarySummary = useCallback((libraryId, document) => {
    if (!libraryId || !document?.id) return null;
    const key = `${libraryId}:${document.id}`;
    const pending = summaryJobsRef.current.get(key);
    if (pending) return pending;
    setSummaryJobs((prev) => ({ ...prev, [key]: { status: 'queued', message: '' } }));
    const promise = summaryQueueRef.current.enqueue(key, { libraryId, document });
    summaryJobsRef.current.set(key, promise);
    return promise;
  }, []);

  useEffect(() => {
    let active = true;
    const readMemory = async () => {
      try {
        const response = await fetch(`${API_ROOT}/libraries/memory`, { cache: 'no-store' });
        if (!response.ok) return;
        const host = await response.json();
        if (!active || !host?.ok) return;
        const heap = window.performance?.memory;
        const sample = {
          ...host,
          jsHeapUsed: Number(heap?.usedJSHeapSize) || 0,
          jsHeapLimit: Number(heap?.jsHeapSizeLimit) || 0,
        };
        memorySampleRef.current = sample;
        memoryLimitRef.current = computeMemoryConcurrency(sample);
        summaryQueueRef.current?.poke();
      } catch {
        // The next poll will try again. Keeping the previous sample is safer
        // than disabling the memory guard after one transient failure.
      }
    };
    void readMemory();
    const timer = window.setInterval(readMemory, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!pdfDoc) {
      summaryRequestRef.current.controller?.abort();
      summaryRequestRef.current.seq += 1;
      setSummaryState({ status: 'idle', text: '', model: '', provider: '', error: '', fixed: false });
      return undefined;
    }
    runDocumentSummary(pdfDoc, false);
    return () => {
      summaryRequestRef.current.controller?.abort();
      summaryRequestRef.current.seq += 1;
    };
  }, [pdfDoc, runDocumentSummary]);

  // Keep the DSH session's system prompt in sync with this tab's PDF only.
  // The host keys the excerpt by sessionId, so finishing a conversation in one
  // tab can never teach another tab about the wrong paper.
  useEffect(() => {
    if (!activeAgentSessionId || !pdfDoc) return undefined;
    const controller = new AbortController();
    const targetTitle = doc?.name || 'PDF 文档';
    (async () => {
      try {
        const collected = await readDocumentText(pdfDoc);
        if (controller.signal.aborted) return;
        await attachAgentDocumentContext({
          sessionId: activeAgentSessionId,
          title: targetTitle,
          pageCount: collected.pageCount,
          text: collected.text,
          sampled: collected.sampled,
          signal: controller.signal,
        });
      } catch (error) {
        if (error?.name !== 'AbortError') {
          console.warn('[PDF Studio] 无法同步当前 PDF 会话上下文：', error);
        }
      }
    })();
    return () => controller.abort();
  }, [activeAgentSessionId, pdfDoc, doc?.name, readDocumentText]);

  const askAgent = useCallback((text) => {
    const value = String(text || '').trim().slice(0, 12000);
    if (!value) return;
    setAgentAsk({ id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text: value });
    setShowProps(true);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    const current = captureActiveTab();
    const activeLibrary = libraryRef.current;
    if (current) {
      const snapshotTabs = tabsRef.current.map((tab) => (tab.id === current.id ? current : tab));
      panelDraft = {
        tabs: snapshotTabs,
        activeTabId: current.id,
        library: activeLibrary,
        showLibrary: Boolean(activeLibrary && showLibraryRef.current),
      };
    } else if (activeLibrary && showLibraryRef.current) {
      panelDraft = { tabs: [], activeTabId: null, library: activeLibrary, showLibrary: true };
    } else {
      panelDraft = null;
    }
  }, []);

  // A sidebar switch only unmounts this panel; `pagehide` is the browser
  // lifetime boundary. Temporary libraries are deleted when that page closes.
  useEffect(() => {
    const onPageHide = () => {
      const current = libraryRef.current;
      if (current?.kind !== 'temporary') return;
      fetch(API_ROOT + '/libraries/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: current.id }),
        keepalive: true,
      }).catch(() => {});
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  const applyEdit = useCallback((next) => {
    editRef.current = next;
    setEdit(next);
  }, []);

  const isDirty = useCallback(() => {
    if (!editRef.current) return false;
    return JSON.stringify(editRef.current) !== baselineRef.current;
  }, []);

  const loadMeta = useCallback(async () => {
    setBootState('loading');
    setBootError('');
    try {
      const response = await fetch(API_ROOT + '/meta', { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok) throw new Error(body.error || '文献知识库的本地服务没有响应。');
      setMeta(body);
      setBootState('ready');
    } catch (error) {
      setBootError(describeError(error));
      setBootState('error');
    }
  }, []);

  useEffect(() => {
    void loadMeta();
  }, [loadMeta]);

  // Warm the measurement font once the host API is ready. Keep this off the
  // PDF-open path: fetching and preparing the CJK faces there delayed the
  // first visible page, while text annotation already needs them ready here.
  useEffect(() => {
    if (bootState !== 'ready' || typeof document === 'undefined' || !document.fonts?.load) return;
    document.fonts.load('400 16px "PDF Studio Noto"').catch(() => {});
    document.fonts.load('700 16px "PDF Studio Noto"').catch(() => {});
  }, [bootState]);

  // The library module is a separate ~2 MB fetch. Load it after the welcome
  // screen has painted so choosing a file does not wait for that network work.
  useEffect(() => {
    if (bootState !== 'ready') return undefined;
    let idleId = null;
    let timer = null;
    const schedule = () => { void loadPdfjs().catch(() => {}); };
    if (typeof window.requestIdleCallback === 'function') {
      idleId = window.requestIdleCallback(schedule, { timeout: 900 });
    } else {
      timer = window.setTimeout(schedule, 250);
    }
    return () => {
      if (idleId !== null && typeof window.cancelIdleCallback === 'function') window.cancelIdleCallback(idleId);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [bootState]);

  const beginBusy = useCallback((kind) => {
    busyRef.current = kind;
    setBusy(kind);
  }, []);

  const endBusy = useCallback(() => {
    busyRef.current = null;
    setBusy(null);
  }, []);

  const bumpHistory = useCallback(() => setHistoryVersion((v) => v + 1), []);

  // The tab strip stores snapshots, while the editor always edits the one
  // active snapshot through the refs above. Switching tabs captures the live
  // editor state before activating another snapshot.
  const captureActiveTab = () => {
    const id = activeTabIdRef.current;
    if (!id || !docRef.current || !editRef.current || !pdfDocRef.current) return null;
    const live = surviveRef.current || {};
    const liveTab = tabsRef.current.find((tab) => tab.id === id);
    const history = historyRef.current || { past: [], future: [] };
    return {
      id,
      agentSessionId: liveTab?.agentSessionId || makeId('agent'),
      doc: docRef.current,
      pdfDoc: pdfDocRef.current,
      edit: editRef.current,
      baseline: baselineRef.current,
      history: { past: history.past.slice(), future: history.future.slice() },
      currentPageId: currentPageIdRef.current,
      tool: toolRef.current || 'select',
      selectedId: selectedIdRef.current || null,
      styles: live.styles || DEFAULT_STYLES,
      showPages: live.showPages !== false,
      showProps: live.showProps !== false,
      zoomMode: live.zoomMode || 'fit',
      zoom: Number.isFinite(live.zoom) ? live.zoom : 1,
      scaleInfo: live.scaleInfo || { scale: 1, fitScale: 1, baseWidth: 595, baseHeight: 842 },
      lossAcknowledged: Boolean(lossAcknowledgedRef.current),
      dirty: JSON.stringify(editRef.current) !== baselineRef.current,
    };
  };

  const flushActiveTab = () => {
    const snapshot = captureActiveTab();
    if (!snapshot) return tabsRef.current;
    const next = tabsRef.current.map((tab) => (tab.id === snapshot.id ? snapshot : tab));
    tabsRef.current = next;
    setTabs(next);
    return next;
  };

  const commit = useCallback((updater, options = {}) => {
    const previous = editRef.current;
    if (!previous) return false;
    const next = typeof updater === 'function' ? updater(previous) : updater;
    if (!next || next === previous) return false;
    let push = true;
    if (options.coalesceKey) {
      const now = Date.now();
      if (coalesceRef.current.key === options.coalesceKey && now - coalesceRef.current.time < COALESCE_MS) {
        push = false;
      }
      coalesceRef.current = { key: options.coalesceKey, time: now };
    } else {
      coalesceRef.current = { key: null, time: 0 };
    }
    if (push) {
      const past = historyRef.current.past.slice(-(MAX_HISTORY - 1));
      past.push(previous);
      historyRef.current.past = past;
    }
    historyRef.current.future = [];
    applyEdit(next);
    bumpHistory();
    return true;
  }, [applyEdit, bumpHistory]);

  const resetHistory = useCallback(() => {
    historyRef.current = { past: [], future: [] };
    coalesceRef.current = { key: null, time: 0 };
    dragBaseRef.current = null;
    bumpHistory();
  }, [bumpHistory]);

  const clearEditorState = useCallback(() => {
    // A close is an intentional discard, not a temporary sidebar switch.
    // Clear the hand-off before React unmounts PageStage so the welcome screen
    // stays empty when DSH remounts this panel.
    panelDraft = null;
    surviveRef.current = null;
    docRef.current = null;
    setDoc(null);
    pdfDocRef.current = null;
    setPdfDoc(null);
    editRef.current = null;
    setEdit(null);
    baselineRef.current = '';
    currentPageIdRef.current = null;
    setCurrentPageId(null);
    setPageJump('1');
    selectedIdRef.current = null;
    setSelectedId(null);
    setFocusTextId(null);
    toolRef.current = 'select';
    setTool('select');
    setZoomMode('fit');
    setZoom(1);
    setScaleInfo({ scale: 1, fitScale: 1, baseWidth: 595, baseHeight: 842 });
    resetHistory();
    setFileBrowser(null);
    setConfirmDialog(null);
    setCloseDialog(null);
    setConflict(null);
    lossAcknowledgedRef.current = false;
    setLastOpenError('');
    dragDepthRef.current = 0;
    setDragActive(false);
    setOpeningName('');
  }, [resetHistory]);

  const destroyPdfLater = (pdf) => {
    if (!pdf) return;
    window.setTimeout(() => {
      try {
        clearPageBitmapCache(pdf);
        destroyPdfiumDocument(pdf);
        void destroyPdfjsDocument(pdf);
      } catch { /* already destroyed */ }
    }, 0);
  };

  const activateTab = useCallback((tab) => {
    if (!tab?.doc || !tab.edit || !tab.pdfDoc) return;
    activeTabIdRef.current = tab.id;
    setActiveTabId(tab.id);
    docRef.current = tab.doc;
    setDoc(tab.doc);
    pdfDocRef.current = tab.pdfDoc;
    setPdfDoc(tab.pdfDoc);
    editRef.current = tab.edit;
    setEdit(tab.edit);
    baselineRef.current = tab.baseline || JSON.stringify(tab.edit);
    historyRef.current = {
      past: (tab.history?.past || []).slice(),
      future: (tab.history?.future || []).slice(),
    };
    const pageId = tab.edit.pages.some((page) => page.id === tab.currentPageId)
      ? tab.currentPageId
      : tab.edit.pages[0]?.id || null;
    currentPageIdRef.current = pageId;
    setCurrentPageId(pageId);
    toolRef.current = tab.tool || 'select';
    setTool(tab.tool || 'select');
    selectedIdRef.current = tab.selectedId || null;
    setSelectedId(tab.selectedId || null);
    setFocusTextId(null);
    setStyles(tab.styles || DEFAULT_STYLES);
    setShowPages(tab.showPages !== false);
    setShowProps(tab.showProps !== false);
    setZoomMode(tab.zoomMode || 'fit');
    setZoom(Number.isFinite(tab.zoom) ? tab.zoom : 1);
    setScaleInfo(tab.scaleInfo || { scale: 1, fitScale: 1, baseWidth: 595, baseHeight: 842 });
    lossAcknowledgedRef.current = Boolean(tab.lossAcknowledged);
    coalesceRef.current = { key: null, time: 0 };
    dragBaseRef.current = null;
    setFileBrowser(null);
    setConfirmDialog(null);
    setCloseDialog(null);
    setConflict(null);
    setLastOpenError('');
    bumpHistory();
  }, [bumpHistory]);

  const switchTab = useCallback((tabId) => {
    if (busyRef.current) return false;
    if (tabId === activeTabIdRef.current) return true;
    const records = flushActiveTab();
    const target = records.find((tab) => tab.id === tabId);
    if (!target) return false;
    setAgentAsk(null);
    activateTab(target);
    return true;
  }, [activateTab]);

  const closeTabNow = useCallback((tabId, message = '已关闭 PDF 标签。') => {
    const records = tabsRef.current;
    const index = records.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const target = records[index];
    const remaining = records.filter((tab) => tab.id !== tabId);
    const wasActive = activeTabIdRef.current === tabId;
    const closingAgentSessionId = target.agentSessionId;
    setCloseDialog(null);
    setConfirmDialog(null);
    setFileBrowser(null);
    setConflict(null);
    tabsRef.current = remaining;
    setTabs(remaining);
    if (wasActive) {
      setAgentAsk(null);
      if (remaining.length) {
        activateTab(remaining[Math.min(index, remaining.length - 1)]);
      } else {
        activeTabIdRef.current = null;
        setActiveTabId(null);
        clearEditorState();
        const closingLibrary = libraryRef.current;
        if (closingLibrary?.kind === 'temporary') {
          rememberLibrary(null, false);
          void libraryFetch('/libraries/close', jsonOptions('POST', { id: closingLibrary.id })).catch(() => {});
        } else if (closingLibrary) {
          showLibraryRef.current = true;
          setShowLibrary(true);
        }
      }
    }
    if (closingAgentSessionId) {
      void detachAgentDocumentContext(closingAgentSessionId);
      try {
        Promise.resolve(agentHostRef.current?.archiveAgentSession?.(closingAgentSessionId))
          .catch((error) => console.warn('[PDF Studio] 关闭 PDF 会话失败：', error));
      } catch (error) {
        console.warn('[PDF Studio] 关闭 PDF 会话失败：', error);
      }
    }
    destroyPdfLater(target.pdfDoc);
    showToast(message, 'info');
  }, [activateTab, clearEditorState, rememberLibrary, showToast]);

  const requestCloseTab = useCallback((tabId) => {
    if (busyRef.current) return;
    const records = tabsRef.current;
    const tab = records.find((item) => item.id === tabId);
    if (!tab) return;
    if (tabId !== activeTabIdRef.current) {
      if (!tab.dirty) {
        closeTabNow(tabId, `已关闭 ${tab.doc.name}。`);
        return;
      }
      // Show the dirty tab and its close confirmation; cancelling leaves the
      // user on that tab, with its edits still intact.
      if (switchTab(tabId)) setCloseDialog(tabId);
      return;
    }
    if (!isDirty()) {
      closeTabNow(tabId, `已关闭 ${docRef.current?.name || 'PDF'}。`);
      return;
    }
    setCloseDialog(tabId);
  }, [closeTabNow, isDirty, switchTab]);

  const closeLocalLibrary = useCallback(async () => {
    const current = libraryRef.current;
    if (!current) {
      rememberLibrary(null, false);
      return;
    }
    try {
      await libraryFetch('/libraries/close', jsonOptions('POST', { id: current.id }));
    } finally {
      // Switching the PDF sidebar away only hides this workspace. Explicitly
      // closing a library is different: every PDF tab opened from that library,
      // including its PDF-scoped Agent conversation and document context, must
      // be disposed even if the user is currently looking at the library list.
      const libraryTabIds = tabsRef.current
        .filter((tab) => tab.doc?.libraryId === current.id)
        .map((tab) => tab.id);
      rememberLibrary(null, false);
      for (const tabId of libraryTabIds) {
        closeTabNow(tabId, `已关闭知识库「${current.name}」及关联的 PDF 标签。`);
      }
    }
  }, [closeTabNow, rememberLibrary]);

  // Restore all open tabs that were live when DSH unmounted this panel to show
  // a different sidebar destination. Bytes, PDF.js docs and undo histories
  // stay in memory, so returning is instant and unsaved edits are preserved.
  useEffect(() => {
    const draft = panelDraft;
    if (!draft) return;
    if (draft.library) {
      libraryRef.current = draft.library;
      setLibrary(draft.library);
      const restoreLibraryView = Boolean(draft.showLibrary);
      showLibraryRef.current = restoreLibraryView;
      setShowLibrary(restoreLibraryView);
    }
    if (!Array.isArray(draft.tabs) || !draft.tabs.length) {
      if (draft.library) {
        showLibraryRef.current = true;
        setShowLibrary(true);
      }
      return;
    }
    const records = draft.tabs
      .filter((tab) => tab?.doc && tab?.edit && tab?.pdfDoc)
      .map((tab) => (tab.agentSessionId ? tab : { ...tab, agentSessionId: makeId('agent') }));
    if (!records.length) return;
    tabsRef.current = records;
    setTabs(records);
    const target = records.find((tab) => tab.id === draft.activeTabId) || records[0];
    activateTab(target);
    if (records.some((tab) => tab.dirty || JSON.stringify(tab.edit) !== tab.baseline)) {
      showToast(`已恢复 ${records.length} 个标签页，并保留了未保存的修改。`, 'info', 4600);
    }
  }, [activateTab, showToast]);

  const ensureCurrentPage = useCallback((target) => {
    const currentId = currentPageIdRef.current;
    if (target.pages.some((page) => page.id === currentId)) return;
    const fallback = target.pages[0]?.id || null;
    currentPageIdRef.current = fallback;
    setCurrentPageId(fallback);
  }, []);

  const restoreHistory = useCallback((target, id) => {
    applyEdit(target);
    ensureCurrentPage(target);
    setSelectedId((current) => (current && target.annotations.some((ann) => ann.id === id) ? current : null));
    coalesceRef.current = { key: null, time: 0 };
    bumpHistory();
  }, [applyEdit, ensureCurrentPage, bumpHistory]);

  const undo = useCallback(() => {
    if (busyRef.current || !editRef.current) return;
    const history = historyRef.current;
    if (!history.past.length) return;
    const previous = history.past[history.past.length - 1];
    history.past = history.past.slice(0, -1);
    history.future = [editRef.current, ...history.future].slice(0, MAX_HISTORY);
    restoreHistory(previous, selectedIdRef.current);
  }, [restoreHistory]);

  const redo = useCallback(() => {
    if (busyRef.current || !editRef.current) return;
    const history = historyRef.current;
    if (!history.future.length) return;
    const next = history.future[0];
    history.future = history.future.slice(1);
    history.past = [...history.past.slice(-(MAX_HISTORY - 1)), editRef.current];
    restoreHistory(next, selectedIdRef.current);
  }, [restoreHistory]);

  const addDocumentTab = useCallback(async (payload, info, nextPdf) => {
    // Index text once as soon as the PDF opens. Selection, zooming, summary and
    // the Agent dialog all reuse this snapshot instead of re-analysing pages.
    primeDocumentText(nextPdf);
    const pages = Array.from({ length: info.pageCount }, (_, index) => ({
      id: makeId('page'),
      srcIndex: index,
      extraRotation: 0,
    }));
    // Import Acrobat-style text markups (PDF annotations, not page ink) once,
    // at open time, so they stay editable and can carry comments.
    let importedAnnotations = [];
    try {
      importedAnnotations = await readPdfMarkupAnnotations(nextPdf, pages);
    } catch {
      // An exotic annotation must never prevent a readable PDF from opening.
    }
    let importedBookmarks = null;
    try {
      importedBookmarks = await importPdfBookmarks(nextPdf, pages);
    } catch {
      // A malformed outline should not leave an otherwise valid document unreadable.
    }
    const meta = { ...info.meta };
    if (info.encrypted) {
      // pdf-lib cannot decode metadata strings in an encrypted PDF. Use PDF.js
      // metadata (the same document we just loaded for rendering) if present.
      try {
        const { info: pdfInfo } = await nextPdf.getMetadata();
        const fields = {
          title: 'Title', author: 'Author', subject: 'Subject',
          keywords: 'Keywords', creator: 'Creator', producer: 'Producer',
        };
        for (const [field, pdfField] of Object.entries(fields)) {
          if (!meta[field] && typeof pdfInfo?.[pdfField] === 'string') meta[field] = pdfInfo[pdfField];
        }
      } catch { /* metadata is optional for opening a document */ }
    }
    const nextEdit = {
      pages,
      annotations: importedAnnotations,
      ...(importedBookmarks === null ? {} : { bookmarks: importedBookmarks }),
      meta,
    };
    const nextDoc = {
      bytes: payload.bytes,
      name: payload.name || '未命名.pdf',
      path: payload.path || null,
      revision: payload.revision || null,
      size: payload.size ?? payload.bytes.byteLength,
      modifiedAt: payload.modifiedAt || null,
      pageCount: info.pageCount,
      features: info.features || { outlines: false, forms: false },
      libraryId: payload.libraryId || null,
      libraryDocumentId: payload.libraryDocumentId || null,
      libraryPath: payload.libraryPath || null,
      libraryTitle: payload.libraryTitle || '',
      libraryAuthors: payload.libraryAuthors || '',
    };
    const live = surviveRef.current || {};
    const requestedPage = Math.trunc(Number(payload.initialPage));
    const initialPageIndex = Number.isFinite(requestedPage) && requestedPage > 0
      ? Math.min(pages.length - 1, requestedPage - 1)
      : 0;
    const initialTab = {
      id: makeId('tab'),
      agentSessionId: makeId('agent'),
      doc: nextDoc,
      pdfDoc: nextPdf,
      edit: nextEdit,
      baseline: JSON.stringify(nextEdit),
      history: { past: [], future: [] },
      currentPageId: pages[initialPageIndex]?.id || null,
      tool: 'select',
      selectedId: null,
      styles: live.styles || DEFAULT_STYLES,
      showPages: live.showPages !== false,
      showProps: live.showProps !== false,
      zoomMode: 'fit',
      zoom: 1,
      scaleInfo: { scale: 1, fitScale: 1, baseWidth: 595, baseHeight: 842 },
      lossAcknowledged: false,
      dirty: false,
    };
    const existing = flushActiveTab();
    const nextTabs = [...existing, initialTab];
    tabsRef.current = nextTabs;
    setTabs(nextTabs);
    activateTab(initialTab);
    if (payload.path) lastDirRef.current = parentDir(payload.path);
  }, [activateTab]);

  const openLibraryDocument = useCallback(async (libraryDocument, options = {}) => {
    const owner = libraryRef.current;
    if (!owner) throw new Error('请先打开一个知识库。');
    if (!libraryDocument || busyRef.current) throw new Error('正在处理另一个操作，请稍候。');

    const alreadyOpen = flushActiveTab().find((tab) => (
      tab.doc?.libraryId === owner.id && tab.doc?.libraryDocumentId === libraryDocument.id
    ));
    if (alreadyOpen) {
      let jumpedPageId = null;
      const requestedPage = Math.trunc(Number(options.initialPage));
      if (Number.isFinite(requestedPage) && requestedPage > 0) {
        const index = Math.min(alreadyOpen.edit.pages.length - 1, requestedPage - 1);
        const pageId = alreadyOpen.edit.pages[index]?.id;
        if (pageId) {
          jumpedPageId = pageId;
          const updatedTabs = tabsRef.current.map((tab) => (
            tab.id === alreadyOpen.id
              ? { ...tab, currentPageId: pageId, selectedId: null }
              : tab
          ));
          tabsRef.current = updatedTabs;
          setTabs(updatedTabs);
        }
      }
      const switched = switchTab(alreadyOpen.id);
      if (switched && jumpedPageId) {
        currentPageIdRef.current = jumpedPageId;
        setCurrentPageId(jumpedPageId);
        selectedIdRef.current = null;
        setSelectedId(null);
      }
      showLibraryRef.current = false;
      setShowLibrary(false);
      return;
    }

    beginBusy('opening');
    setOpeningName(libraryDocument.title || libraryDocument.originalName || 'PDF');
    setLastOpenError('');
    let nextPdf = null;
    let loadingPdf = null;
    try {
      const query = new URLSearchParams({ id: owner.id, documentId: libraryDocument.id });
      const response = await fetch(`${API_ROOT}/libraries/file?${query.toString()}`, { cache: 'no-store' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `无法打开这篇文献（HTTP ${response.status}）。`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      loadingPdf = loadPdfjsDocument(bytes);
      const [info, loadedPdf] = await Promise.all([inspectSourcePdf(bytes), loadingPdf]);
      nextPdf = loadedPdf;
      loadingPdf = null;
      if (!info.pageCount) throw new Error('这个 PDF 没有可显示的页面。');
      const name = decodeHeader(response.headers.get('x-pdf-name'))
        || libraryDocument.originalName || `${libraryDocument.title || '未命名'}.pdf`;
      const revision = response.headers.get('x-pdf-revision') || null;
      const modifiedAt = decodeHeader(response.headers.get('x-pdf-modified')) || null;
      const sizeHeader = Number(response.headers.get('x-pdf-size'));
      const managedPath = libraryPdfPath(owner, libraryDocument);
      await addDocumentTab({
        bytes,
        name,
        path: managedPath,
        revision,
        size: Number.isFinite(sizeHeader) ? sizeHeader : bytes.byteLength,
        modifiedAt,
        libraryId: owner.id,
        libraryDocumentId: libraryDocument.id,
        libraryPath: managedPath,
        libraryTitle: libraryDocument.title || '',
        libraryAuthors: libraryDocument.authors || '',
        initialPage: options.initialPage,
      }, info, nextPdf);
      nextPdf = null;
      showLibraryRef.current = false;
      setShowLibrary(false);
      showToast(`已打开 ${libraryDocument.title || name}`, 'success');
    } catch (error) {
      if (loadingPdf) destroyPdfjsWhenReady(loadingPdf);
      if (nextPdf) {
        try { await destroyPdfjsDocument(nextPdf); } catch { /* noop */ }
      }
      const message = describeError(error);
      setLastOpenError(message);
      throw new Error(message);
    } finally {
      endBusy();
    }
  }, [addDocumentTab, beginBusy, endBusy, showToast, switchTab]);

  const openFileObject = useCallback(async (file, options = {}) => {
    if (!file || busyRef.current) return;
    const lowerName = String(file.name || '').toLowerCase();
    const isCitationFile = /\.(ris|nbib|bib|enw|citation|json|txt)$/i.test(lowerName);
    if (isCitationFile && !libraryRef.current) {
      showToast('请先新建或打开知识库，再导入引用文件。', 'info');
      return;
    }
    beginBusy('opening');
    setOpeningName(file.name || 'PDF');
    setLastOpenError('');
    let nextPdf = null;
    let loadingPdf = null;
    let temporaryLibrary = null;
    try {
      let targetLibrary = libraryRef.current;
      if (!targetLibrary) {
        const created = await libraryFetch('/libraries/temporary', { method: 'POST' });
        targetLibrary = created.library;
        temporaryLibrary = targetLibrary;
        rememberLibrary(targetLibrary, false);
      }

      if (isCitationFile) {
        const saved = await libraryFetch(
          `/libraries/import-citations?id=${encodeURIComponent(targetLibrary.id)}`,
          jsonOptions('POST', {
            text: await file.text(),
            fileName: file.name || 'citations.ris',
          }),
        );
        const total = Array.isArray(saved.documents) ? saved.documents.length : 0;
        setLibraryRevision((value) => value + 1);
        showToast(
          saved.duplicates
            ? `已加入 ${total} 条引用记录；${saved.duplicates} 条已经存在。`
            : `已加入 ${total} 条引用记录（仅题录，暂无 PDF）。`,
          'success',
        );
        return;
      }

      const bytes = new Uint8Array(await file.arrayBuffer());
      const uploadQuery = new URLSearchParams({
        id: targetLibrary.id,
        filename: file.name || '未命名.pdf',
      });
      const uploadResponse = await fetch(`${API_ROOT}/libraries/import-upload?${uploadQuery.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/octet-stream' },
        body: bytes,
      });
      const uploadBody = await uploadResponse.json().catch(() => ({}));
      if (!uploadResponse.ok || !uploadBody.ok) {
        throw new Error(uploadBody.error || `导入知识库失败（HTTP ${uploadResponse.status}）。`);
      }
      const libraryDocument = uploadBody.document;
      const importKind = uploadBody.kind || libraryDocument.source || 'file';
      const isPdfImport = importKind === 'pdf' && libraryDocument.hasPdf !== false;
      if (options.importOnly || !isPdfImport) {
        setLibraryRevision((value) => value + 1);
        if (isPdfImport && !libraryDocument.hasSummary) {
          void ensureLibrarySummary(targetLibrary.id, libraryDocument);
        }
        const label = libraryDocument.title || libraryDocument.originalName || file.name || '文件';
        if (isPdfImport && libraryDocument.hasSummary) {
          showToast(`已加入知识库：${label}`, 'success');
        } else if (isPdfImport) {
          showToast(`已导入知识库：${label}；文章总结正在后台生成。`, 'success');
        } else {
          showToast(libraryDocument.duplicate ? `知识库中已有：${label}` : `已导入知识库：${label}`, 'success');
        }
        if (!options.importOnly) {
          showLibraryRef.current = true;
          setShowLibrary(true);
        }
        return;
      }
      const storedQuery = new URLSearchParams({ id: targetLibrary.id, documentId: libraryDocument.id });
      const storedResponse = await fetch(`${API_ROOT}/libraries/file?${storedQuery.toString()}`, { cache: 'no-store' });
      if (!storedResponse.ok) {
        const body = await storedResponse.json().catch(() => ({}));
        throw new Error(body.error || `无法打开导入后的文献（HTTP ${storedResponse.status}）。`);
      }
      const storedBytes = new Uint8Array(await storedResponse.arrayBuffer());
      loadingPdf = loadPdfjsDocument(storedBytes);
      const [info, loadedPdf] = await Promise.all([inspectSourcePdf(storedBytes), loadingPdf]);
      nextPdf = loadedPdf;
      loadingPdf = null;
      if (!info.pageCount) throw new Error('这个 PDF 没有可显示的页面。');
      const name = decodeHeader(storedResponse.headers.get('x-pdf-name')) || file.name || '未命名.pdf';
      const revision = storedResponse.headers.get('x-pdf-revision') || null;
      const modifiedAt = decodeHeader(storedResponse.headers.get('x-pdf-modified')) || null;
      const sizeHeader = Number(storedResponse.headers.get('x-pdf-size'));
      const managedPath = libraryPdfPath(targetLibrary, libraryDocument);
      await addDocumentTab({
        bytes: storedBytes,
        name,
        // A temporary library is an internal reading session, not a save
        // destination. Keep its managed path for loading and summary storage,
        // but leave doc.path empty so Save / Save-and-close keep the original
        // untitled-PDF behaviour: choose an external file before closing.
        path: targetLibrary.kind === 'temporary' ? null : managedPath,
        revision,
        size: Number.isFinite(sizeHeader) ? sizeHeader : storedBytes.byteLength,
        modifiedAt,
        libraryId: targetLibrary.id,
        libraryDocumentId: libraryDocument.id,
        libraryPath: managedPath,
        libraryTitle: libraryDocument.title || '',
        libraryAuthors: libraryDocument.authors || '',
      }, info, nextPdf);
      nextPdf = null;
      showToast(libraryDocument.duplicate ? `已打开 ${name}` : `已打开并加入知识库：${name}`, 'success');
    } catch (error) {
      if (loadingPdf) destroyPdfjsWhenReady(loadingPdf);
      if (nextPdf) {
        try { await destroyPdfjsDocument(nextPdf); } catch { /* noop */ }
      }
      if (temporaryLibrary && libraryRef.current?.id === temporaryLibrary.id) {
        rememberLibrary(null, false);
        await fetch(API_ROOT + '/libraries/close', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: temporaryLibrary.id }),
        }).catch(() => {});
      }
      const message = describeError(error);
      setLastOpenError(message);
      showToast(message, 'error');
    } finally {
      endBusy();
    }
  }, [addDocumentTab, beginBusy, endBusy, ensureLibrarySummary, rememberLibrary, showToast]);

  const openPath = useCallback(async (path) => {
    if (!path || busyRef.current) return;
    const existing = flushActiveTab().find((tab) => (
      tab.doc?.path && normalizeFileKey(tab.doc.path) === normalizeFileKey(path)
    ));
    if (existing) {
      switchTab(existing.id);
      showToast('这个 PDF 已经在一个标签页中打开。', 'info');
      return;
    }
    beginBusy('opening');
    setOpeningName(baseName(path));
    setLastOpenError('');
    let nextPdf = null;
    let loadingPdf = null;
    try {
      const response = await fetch(API_ROOT + '/file?path=' + encodeURIComponent(path), { cache: 'no-store' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `无法打开这个文件（HTTP ${response.status}）。`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      loadingPdf = loadPdfjsDocument(bytes);
      const [info, loadedPdf] = await Promise.all([inspectSourcePdf(bytes), loadingPdf]);
      nextPdf = loadedPdf;
      loadingPdf = null;
      if (!info.pageCount) throw new Error('这个 PDF 没有可显示的页面。');
      const openedPath = decodeHeader(response.headers.get('x-pdf-path')) || path;
      const name = decodeHeader(response.headers.get('x-pdf-name')) || baseName(path);
      const revision = response.headers.get('x-pdf-revision') || null;
      const sizeHeader = Number(response.headers.get('x-pdf-size'));
      const modifiedAt = decodeHeader(response.headers.get('x-pdf-modified')) || null;
      await addDocumentTab({
        bytes,
        name,
        path: openedPath,
        revision,
        size: Number.isFinite(sizeHeader) ? sizeHeader : bytes.byteLength,
        modifiedAt,
      }, info, nextPdf);
      nextPdf = null;
      lastDirRef.current = parentDir(openedPath);
      showToast(`已打开 ${name}`, 'success');
    } catch (error) {
      if (loadingPdf) destroyPdfjsWhenReady(loadingPdf);
      if (nextPdf) {
        try { await destroyPdfjsDocument(nextPdf); } catch { /* noop */ }
      }
      const message = describeError(error);
      setLastOpenError(message);
      showToast(message, 'error');
    } finally {
      endBusy();
    }
  }, [addDocumentTab, beginBusy, endBusy, showToast, switchTab]);

  const defaultOpenDir = useCallback(() => {
    if (docRef.current?.path) return parentDir(docRef.current.path);
    if (lastDirRef.current) return lastDirRef.current;
    return meta?.homedir || meta?.cwd || '';
  }, [meta]);

  const openBrowser = useCallback((mode, options = {}) => {
    setFileBrowser({
      mode,
      initialPath: options.initialPath ?? defaultOpenDir(),
      initialFileName: options.initialFileName ?? '未命名.pdf',
      closeOnSuccess: Boolean(options.closeOnSuccess),
    });
  }, [defaultOpenDir]);

  const requestOpen = useCallback(() => {
    if (busyRef.current || !meta) return;
    openBrowser('open');
  }, [meta, openBrowser]);

  const onPickOpen = useCallback(async (path) => {
    setFileBrowser(null);
    const owner = libraryRef.current;
    if (!owner) {
      void openPath(path);
      return;
    }
    if (/\.(ris|nbib|bib|enw|citation|json|txt)$/i.test(path || '')) {
      beginBusy('opening');
      try {
        const saved = await libraryFetch(
          '/libraries/import-citations',
          jsonOptions('POST', { id: owner.id, path }),
        );
        setLibraryRevision((value) => value + 1);
        showToast(`已加入 ${saved.documents?.length || 0} 条引用记录（仅题录，暂无 PDF）。`, 'success');
      } catch (error) {
        const message = describeError(error);
        setLastOpenError(message);
        showToast(message, 'error');
      } finally {
        endBusy();
      }
      return;
    }
    try {
      const imported = await libraryFetch('/libraries/import', jsonOptions('POST', { id: owner.id, path }));
      const importedDocument = imported.document;
      if (imported.kind === 'pdf' || importedDocument?.source === 'pdf') {
        await openLibraryDocument(importedDocument);
        return;
      }
      setLibraryRevision((value) => value + 1);
      const label = importedDocument?.title || importedDocument?.originalName || baseName(path);
      const prefix = imported.kind === 'markdown' ? '已导入 Markdown：' : '已导入知识库：';
      showToast(importedDocument?.duplicate ? `知识库中已有：${label}` : `${prefix}${label}`, 'success');
    } catch (error) {
      const message = describeError(error);
      setLastOpenError(message);
      showToast(message, 'error');
    }
  }, [beginBusy, endBusy, openLibraryDocument, openPath, showToast]);

  const buildOutputFor = useCallback(async (editSnapshot, docSnapshot) => {
    return buildEditedPdf({
      sourceBytes: docSnapshot.bytes,
      present: editSnapshot,
      loadFont: loadFontBytes,
      now: new Date(),
      fontSubset: false,
    });
  }, []);

  // Kept as a single gate for future non-preserving operations.  The page
  // operations currently handled by buildEditedPdf retain document structures.
  const guardStructureLoss = useCallback((action) => {
    const kinds = lossyStructureKinds(docRef.current, editRef.current);
    if (!kinds) {
      lossAcknowledgedRef.current = false;
      action();
      return;
    }
    if (lossAcknowledgedRef.current) {
      action();
      return;
    }
    setConfirmDialog({
      title: '重新生成 PDF 会丢失部分结构',
      message: `这份文档含有${kinds.join('和')}。调整、增加、复制或删除页面后，当前版本只能重建页面，无法保留这些结构。`,
      details: '继续会生成一个不含上述结构的副本。建议先取消并撤销页面整理，或使用其他工具保留它们。',
      confirmLabel: '我已知晓，继续保存',
      cancelLabel: '取消',
      tone: 'danger',
      onConfirm: () => {
        lossAcknowledgedRef.current = true;
        action();
      },
    });
  }, []);

  const saveToPath = useCallback(async (targetPath, options = {}) => {
    const currentDoc = docRef.current;
    const editAtStart = editRef.current;
    if (!currentDoc || !editAtStart || busyRef.current) return;
    if (!options.structureLossAcknowledged) {
      guardStructureLoss(() => {
        void saveToPath(targetPath, { ...options, structureLossAcknowledged: true });
      });
      return;
    }
    beginBusy('saving');
    try {
      const output = await buildOutputFor(editAtStart, currentDoc);
      const params = new URLSearchParams({ path: targetPath });
      if (options.baseRevision) params.set('baseRevision', options.baseRevision);
      if (options.overwrite) params.set('overwrite', '1');
      const response = await fetch(API_ROOT + '/file?' + params.toString(), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/pdf' },
        body: output,
      });
      const body = await response.json().catch(() => ({}));
      if (response.ok && body.ok) {
        const staysInLibrary = Boolean(
          currentDoc.libraryId && currentDoc.libraryDocumentId && currentDoc.libraryPath
          && normalizeFileKey(targetPath) === normalizeFileKey(currentDoc.libraryPath),
        );
        const nextDoc = {
          ...currentDoc,
          path: body.path || targetPath,
          name: staysInLibrary ? currentDoc.name : (body.name || baseName(targetPath)),
          revision: body.revision || null,
          size: body.size ?? output.byteLength,
          modifiedAt: body.modifiedAt || new Date().toISOString(),
          libraryId: staysInLibrary ? currentDoc.libraryId : null,
          libraryDocumentId: staysInLibrary ? currentDoc.libraryDocumentId : null,
          libraryPath: staysInLibrary ? currentDoc.libraryPath : null,
          libraryTitle: staysInLibrary ? currentDoc.libraryTitle : '',
          libraryAuthors: staysInLibrary ? currentDoc.libraryAuthors : '',
        };
        docRef.current = nextDoc;
        setDoc(nextDoc);
        baselineRef.current = JSON.stringify(editAtStart);
        lastDirRef.current = parentDir(nextDoc.path || targetPath);
        if (staysInLibrary) {
          try {
            const syncResponse = await fetch(API_ROOT + '/libraries/document-sync', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                id: currentDoc.libraryId,
                documentId: currentDoc.libraryDocumentId,
                revision: nextDoc.revision,
                sizeBytes: nextDoc.size,
                pageCount: currentDoc.pageCount,
              }),
            });
            if (!syncResponse.ok) {
              const syncBody = await syncResponse.json().catch(() => ({}));
              showToast(syncBody.error || 'PDF 已保存，但知识库索引没有同步成功。', 'error');
            }
          } catch {
            showToast('PDF 已保存，但知识库索引没有同步成功。', 'error');
          }
        }
        if (options.closeOnSuccess) {
          closeTabNow(activeTabIdRef.current, '已保存并关闭当前 PDF。');
          return;
        }
        showToast(`已保存到 ${nextDoc.name}`, 'success');
        return;
      }
      if (response.status === 409 && (body.code === 'REVISION_CONFLICT' || body.code === 'NEEDS_OVERWRITE')) {
        setConflict({
          code: body.code,
          title: body.code === 'REVISION_CONFLICT' ? '磁盘上的文件已经变化' : '覆盖这个文件？',
          message: body.code === 'REVISION_CONFLICT'
            ? '这个 PDF 在打开后已被其他程序修改。直接覆盖会丢失那次修改，建议另存为新文件。'
            : '同名文件已经存在。确认后才会覆盖它。',
          path: targetPath,
          closeOnSuccess: Boolean(options.closeOnSuccess),
        });
        return;
      }
      throw new Error(body.error || `保存失败（HTTP ${response.status}）。`);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error || '');
      const message = /font|字体/i.test(raw) ? raw : `保存失败：${describeError(error)}`;
      showToast(message, 'error');
    } finally {
      endBusy();
    }
  }, [beginBusy, buildOutputFor, closeTabNow, endBusy, guardStructureLoss, showToast]);

  const downloadCurrent = useCallback(async (options = {}) => {
    const currentDoc = docRef.current;
    const editAtStart = editRef.current;
    if (!currentDoc || !editAtStart || busyRef.current) return;
    if (!options.structureLossAcknowledged) {
      guardStructureLoss(() => {
        void downloadCurrent({ ...options, structureLossAcknowledged: true });
      });
      return;
    }
    beginBusy('saving');
    try {
      const output = await buildOutputFor(editAtStart, currentDoc);
      const blob = new Blob([output], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = suggestEditedName(currentDoc.name);
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      showToast('已下载编辑后的 PDF。', 'success');
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error || '');
      showToast(/font|字体/i.test(raw) ? raw : `生成 PDF 失败：${describeError(error)}`, 'error');
    } finally {
      endBusy();
    }
  }, [beginBusy, buildOutputFor, endBusy, guardStructureLoss, showToast]);

  const requestSaveAs = useCallback(() => {
    const currentDoc = docRef.current;
    if (!currentDoc || busyRef.current) return;
    const currentPath = currentDoc.path;
    const initialPath = currentPath ? parentDir(currentPath) : (meta?.homedir || meta?.cwd || '');
    const initialFileName = currentPath ? currentDoc.name : suggestEditedName(currentDoc.name);
    openBrowser('saveAs', { initialPath, initialFileName });
  }, [meta, openBrowser]);

  const onPickSave = useCallback((path) => {
    const closeOnSuccess = Boolean(fileBrowser?.closeOnSuccess);
    setFileBrowser(null);
    void saveToPath(path, { overwrite: false, closeOnSuccess });
  }, [fileBrowser?.closeOnSuccess, saveToPath]);

  const saveCurrent = useCallback(() => {
    const currentDoc = docRef.current;
    if (!currentDoc || busyRef.current) return;
    if (!isDirty()) {
      showToast('没有需要保存的修改。', 'info');
      return;
    }
    if (currentDoc.path) {
      void saveToPath(currentDoc.path, { baseRevision: currentDoc.revision, overwrite: false });
    } else {
      void downloadCurrent();
    }
  }, [downloadCurrent, isDirty, saveToPath, showToast]);

  const saveAndClose = useCallback(() => {
    const currentDoc = docRef.current;
    if (!currentDoc || busyRef.current) return;
    if (!isDirty()) {
      closeTabNow(activeTabIdRef.current, '已关闭当前 PDF。');
      return;
    }
    if (currentDoc.path) {
      void saveToPath(currentDoc.path, {
        baseRevision: currentDoc.revision,
        overwrite: false,
        closeOnSuccess: true,
      });
      return;
    }
    openBrowser('saveAs', {
      initialPath: meta?.homedir || meta?.cwd || '',
      initialFileName: suggestEditedName(currentDoc.name),
      closeOnSuccess: true,
    });
  }, [closeTabNow, isDirty, meta, openBrowser, saveToPath]);

  const overwriteConflict = useCallback(() => {
    const current = conflict;
    if (!current) return;
    setConflict(null);
    void saveToPath(current.path, { overwrite: true, closeOnSuccess: Boolean(current.closeOnSuccess) });
  }, [conflict, saveToPath]);

  const saveConflictAs = useCallback(() => {
    const current = conflict;
    if (!current) return;
    setConflict(null);
    openBrowser('saveAs', {
      initialPath: parentDir(current.path) || meta?.homedir || meta?.cwd || '',
      initialFileName: suggestAltName(baseName(current.path)),
      closeOnSuccess: Boolean(current.closeOnSuccess),
    });
  }, [conflict, meta, openBrowser]);

  // ----- Editing operations -------------------------------------------------
  const updateAnnotation = useCallback((annotation, options = {}) => {
    if (!annotation) return;
    if (options.transient) {
      const previous = editRef.current;
      if (!previous) return;
      applyEdit({
        ...previous,
        annotations: previous.annotations.map((ann) => (ann.id === annotation.id ? annotation : ann)),
      });
      return;
    }
    commit((previous) => ({
      ...previous,
      annotations: previous.annotations.map((ann) => (ann.id === annotation.id ? annotation : ann)),
    }), { coalesceKey: options.coalesceKey });
  }, [applyEdit, commit]);

  const addAnnotation = useCallback((annotationOrList, options = {}) => {
    const list = (Array.isArray(annotationOrList) ? annotationOrList : [annotationOrList])
      .filter(Boolean);
    if (!list.length) return;
    commit((previous) => ({
      ...previous,
      annotations: [...previous.annotations, ...list],
    }));
    setSelectedId(list[0].id);
    setShowProps(true);
    if (options.focusText) setFocusTextId(list[0].id);
  }, [commit]);

  const selectAnnotation = useCallback((id) => {
    setSelectedId(id);
    if (id) setShowProps(true);
  }, []);

  const focusMarkupComment = useCallback((id) => {
    setSelectedId(id);
    setShowProps(true);
    setFocusTextId(id);
  }, []);

  const beginDrag = useCallback(() => {
    dragBaseRef.current = editRef.current;
  }, []);

  const endDrag = useCallback(() => {
    const base = dragBaseRef.current;
    dragBaseRef.current = null;
    const current = editRef.current;
    if (!base || !current || base === current) return;
    if (JSON.stringify(base) === JSON.stringify(current)) return;
    historyRef.current.past = [...historyRef.current.past.slice(-(MAX_HISTORY - 1)), base];
    historyRef.current.future = [];
    coalesceRef.current = { key: null, time: 0 };
    bumpHistory();
  }, [bumpHistory]);

  const patchSelected = useCallback((patch, coalesceKey) => {
    const id = selectedIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    const current = previous.annotations.find((ann) => ann.id === id);
    if (!current) return;
    const merged = { ...current, ...patch };
    if (merged.type === 'text') {
      merged.lines = layoutAnnotationText(merged.text, merged.fontSize, merged.width, Boolean(merged.bold));
    }
    updateAnnotation(merged, { coalesceKey });
  }, [updateAnnotation]);

  const deleteSelected = useCallback(() => {
    const id = selectedIdRef.current;
    if (!id || busyRef.current) return;
    commit((previous) => ({
      ...previous,
      annotations: previous.annotations.filter((ann) => ann.id !== id),
    }));
    setSelectedId(null);
    setFocusTextId(null);
  }, [commit]);

  const duplicateSelected = useCallback(() => {
    const id = selectedIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    const source = previous.annotations.find((ann) => ann.id === id);
    if (!source) return;
    const copy = cloneAnnotation(source);
    copy.id = makeId(source.type);
    if (Array.isArray(copy.points)) {
      copy.points = copy.points.map((point) => ({ x: point.x + 12, y: point.y - 12 }));
    } else if (Array.isArray(copy.rects)) {
      copy.rects = copy.rects.map((rect) => ({
        ...rect,
        x: (Number(rect.x) || 0) + 8,
        y: (Number(rect.y) || 0) - 8,
      }));
    } else {
      copy.x = (Number(copy.x) || 0) + 12;
      copy.y = (Number(copy.y) || 0) - 12;
    }
    commit((state) => ({
      ...state,
      annotations: [...state.annotations, copy],
    }));
    setSelectedId(copy.id);
    showToast('已复制选中的批注。', 'success');
  }, [commit, showToast]);

  const nudgeSelected = useCallback((dx, dy) => {
    const id = selectedIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    const current = previous.annotations.find((ann) => ann.id === id);
    if (!current) return;
    updateAnnotation(translateAnnotation(current, dx, dy), { coalesceKey: 'nudge:' + id });
  }, [updateAnnotation]);

  const changeMeta = useCallback((field, value) => {
    const previous = editRef.current;
    if (!previous) return;
    if ((previous.meta?.[field] || '') === value) return;
    commit((state) => ({ ...state, meta: { ...state.meta, [field]: value } }), { coalesceKey: 'meta:' + field });
  }, [commit]);

  const changeStyle = useCallback((kind, patch) => {
    setStyles((previous) => {
      const key = kind === 'rect' || kind === 'ellipse' ? 'shape' : kind;
      if (!Object.prototype.hasOwnProperty.call(previous, key)) return previous;
      return {
        ...previous,
        [key]: { ...previous[key], ...patch },
      };
    });
  }, []);

  const chooseTool = useCallback((nextTool) => {
    if (!editRef.current) return;
    if (nextTool !== 'select' && !TOOL_DEFS.some((item) => item.id === nextTool)) return;
    if (nextTool === toolRef.current) return;
    toolRef.current = nextTool;
    setTool(nextTool);
    setFocusTextId(null);
    if (nextTool !== 'select') setSelectedId(null);
  }, []);

  const selectPage = useCallback((pageId) => {
    if (!pageId || pageId === currentPageIdRef.current) return;
    currentPageIdRef.current = pageId;
    setCurrentPageId(pageId);
    setSelectedId(null);
    setFocusTextId(null);
  }, []);

  // ----- Page operations ----------------------------------------------------
  const rotateCurrent = useCallback((delta) => {
    const id = currentPageIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    commit((state) => ({
      ...state,
      pages: state.pages.map((page) => (
        page.id === id ? { ...page, extraRotation: rotatePageStep(page.extraRotation, delta) } : page
      )),
    }));
  }, [commit]);

  const moveCurrentPage = useCallback((direction) => {
    const id = currentPageIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    const index = previous.pages.findIndex((page) => page.id === id);
    const target = index + direction;
    if (index < 0 || target < 0 || target >= previous.pages.length) return;
    commit((state) => {
      const pages = state.pages.slice();
      [pages[index], pages[target]] = [pages[target], pages[index]];
      return { ...state, pages };
    });
  }, [commit]);

  const duplicateCurrentPage = useCallback(() => {
    const id = currentPageIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    const index = previous.pages.findIndex((page) => page.id === id);
    if (index < 0) return;
    const sourcePage = previous.pages[index];
    const newPage = { ...sourcePage, id: makeId('page') };
    const copies = previous.annotations
      .filter((ann) => ann.page === id)
      .map((ann) => {
        const copy = cloneAnnotation(ann);
        copy.id = makeId(ann.type);
        copy.page = newPage.id;
        return copy;
      });
    commit((state) => {
      const pages = state.pages.slice();
      pages.splice(index + 1, 0, newPage);
      return { ...state, pages, annotations: [...state.annotations, ...copies] };
    });
    currentPageIdRef.current = newPage.id;
    setCurrentPageId(newPage.id);
    setSelectedId(null);
    setFocusTextId(null);
    showToast('已复制当前页。', 'success');
  }, [commit, showToast]);

  const deleteCurrentPage = useCallback(() => {
    const id = currentPageIdRef.current;
    const previous = editRef.current;
    if (!id || !previous) return;
    if (previous.pages.length <= 1) {
      showToast('PDF 至少需要保留一页。', 'error');
      return;
    }
    const index = previous.pages.findIndex((page) => page.id === id);
    if (index < 0) return;
    const nextPages = previous.pages.filter((page) => page.id !== id);
    const nextPage = nextPages[Math.min(index, nextPages.length - 1)];
    commit((state) => ({
      ...state,
      pages: state.pages.filter((page) => page.id !== id),
      annotations: state.annotations.filter((ann) => ann.page !== id),
      bookmarks: (state.bookmarks || []).filter((bookmark) => bookmark.pageId !== id),
    }));
    currentPageIdRef.current = nextPage.id;
    setCurrentPageId(nextPage.id);
    setSelectedId(null);
    setFocusTextId(null);
    showToast(`已删除第 ${index + 1} 页，可按 Ctrl+Z 撤销。`, 'info');
  }, [commit, showToast]);

  const jumpToPage = useCallback((number) => {
    const previous = editRef.current;
    if (!previous) return;
    const index = previous.pages.findIndex((page) => page.id === currentPageIdRef.current);
    const n = Math.round(Number(number));
    if (!Number.isFinite(n) || n < 1 || n > previous.pages.length) {
      setPageJump(String(index >= 0 ? index + 1 : 1));
      return;
    }
    const target = previous.pages[n - 1];
    currentPageIdRef.current = target.id;
    setCurrentPageId(target.id);
    setPageJump(String(n));
    setSelectedId(null);
    setFocusTextId(null);
  }, []);

  const stepPage = useCallback((delta) => {
    const previous = editRef.current;
    if (!previous) return;
    const index = previous.pages.findIndex((page) => page.id === currentPageIdRef.current);
    const target = index + delta;
    if (target < 0 || target >= previous.pages.length) return;
    const pageId = previous.pages[target].id;
    currentPageIdRef.current = pageId;
    setCurrentPageId(pageId);
    setSelectedId(null);
    setFocusTextId(null);
  }, []);

  const navigateToLinkedPage = useCallback((sourcePageIndex) => {
    const previous = editRef.current;
    if (!previous) return;
    const target = previous.pages.find((page) => page.srcIndex === sourcePageIndex);
    if (!target) {
      showToast('链接的目标页已不在当前文档中。', 'error');
      return;
    }
    currentPageIdRef.current = target.id;
    setCurrentPageId(target.id);
    setSelectedId(null);
    setFocusTextId(null);
  }, [showToast]);

  // ----- Zoom ----------------------------------------------------------------
  const onViewInfo = useCallback((info) => {
    setScaleInfo((previous) => (
      previous.scale === info.scale &&
      previous.fitScale === info.fitScale &&
      previous.baseWidth === info.baseWidth &&
      previous.baseHeight === info.baseHeight
        ? previous
        : info
    ));
  }, []);

  const zoomBy = useCallback((factor) => {
    setZoomMode('custom');
    setZoom((current) => {
      const currentDisplay = zoomModeRef.current === 'fit' ? scaleInfoRef.current.fitScale : scaleInfoRef.current.scale;
      const next = clamp((currentDisplay || scaleInfoRef.current.scale || 1) * factor, 0.25, 4);
      return Math.round(next * 1000) / 1000;
    });
  }, []);

  const setActualSize = useCallback(() => {
    setZoomMode('custom');
    setZoom(1);
  }, []);

  const fitPage = useCallback(() => {
    setZoomMode('fit');
  }, []);

  // Refs used by stable callbacks above.
  const zoomModeRef = useRef(zoomMode);
  const scaleInfoRef = useRef(scaleInfo);
  zoomModeRef.current = zoomMode;
  scaleInfoRef.current = scaleInfo;

  // Keep the page-jump field in sync with actual navigation and page edits.
  useEffect(() => {
    if (!edit) {
      setPageJump('1');
      return;
    }
    const index = edit.pages.findIndex((page) => page.id === currentPageId);
    setPageJump(String(index >= 0 ? index + 1 : 1));
  }, [edit, currentPageId]);

  // ----- Document tools -----------------------------------------------------
  const handleDocumentToolGoPage = useCallback((pageId) => {
    if (!pageId || !editRef.current?.pages.some((page) => page.id === pageId)) return;
    selectPage(pageId);
    setDocumentToolsOpen(false);
  }, [selectPage]);

  const handleDocumentToolReview = useCallback((annotationId, status) => {
    const nextStatus = ['approved', 'rejected', 'resolved'].includes(status) ? status : '';
    commit((state) => ({
      ...state,
      annotations: state.annotations.map((annotation) => {
        if (!String(annotation.comment || '').trim()) return annotation;
        if (annotationId && annotation.id !== annotationId) return annotation;
        if (nextStatus) return { ...annotation, reviewStatus: nextStatus };
        if (!annotation.reviewStatus) return annotation;
        const next = { ...annotation };
        delete next.reviewStatus;
        return next;
      }),
    }));
  }, [commit]);

  const handleDocumentToolAddSignature = useCallback(async (text) => {
    const pageId = currentPageIdRef.current;
    const currentEdit = editRef.current;
    const currentPdf = pdfDocRef.current;
    const value = String(text || '').trim();
    if (!value) {
      showToast('请先输入签名文字。', 'info');
      return;
    }
    if (!pageId || !currentEdit || !currentPdf) return;
    const page = currentEdit.pages.find((item) => item.id === pageId);
    if (!page) return;
    try {
      const pdfPage = await currentPdf.getPage(page.srcIndex + 1);
      const viewport = pdfPage.getViewport({ scale: 1 });
      const width = Math.max(120, Math.min(280, viewport.width - 84));
      const fontSize = 22;
      const rotation = normalizeRotation(
        (Number(pdfPage.rotate) || 0) + (Number(page.extraRotation) || 0),
      );
      const annotation = {
        id: makeId('text'),
        type: 'text',
        page: pageId,
        x: 42,
        y: 62,
        rot: rotation,
        width,
        text: value,
        lines: layoutAnnotationText(value, fontSize, width, true),
        fontSize,
        bold: true,
        color: '#111827',
      };
      addAnnotation(annotation, { focusText: true });
      setDocumentToolsOpen(false);
      showToast('已添加文字签名，可以继续拖动或在右侧调整。', 'success');
    } catch (error) {
      showToast(`无法在当前页添加签名：${describeError(error)}`, 'error');
    }
  }, [addAnnotation, showToast]);

  const handleDocumentToolRedactSelected = useCallback((enabled) => {
    patchSelected({ redact: Boolean(enabled) });
  }, [patchSelected]);

  const handleDocumentToolExportSanitized = useCallback(async () => {
    const currentDoc = docRef.current;
    const currentEdit = editRef.current;
    if (!currentDoc || !currentEdit || busyRef.current) return;
    const redactedPages = new Set(
      currentEdit.pages
        .filter((page) => currentEdit.annotations.some((ann) => ann.page === page.id && ann.redact))
        .map((page) => page.id),
    );
    if (!redactedPages.size) {
      showToast('当前没有脱敏标记。请先选中矩形或椭圆覆盖敏感内容，再点“标记为脱敏”。', 'info');
      return;
    }
    beginBusy('saving');
    let temporaryPdf = null;
    try {
      const output = await buildOutputFor(currentEdit, currentDoc);
      temporaryPdf = await loadPdfjsDocument(output);
      await loadPdfiumDocument(temporaryPdf, output);
      const source = await PDFDocument.load(output);
      if (source.getPageCount() !== currentEdit.pages.length) {
        throw new Error('生成脱敏稿时页数不一致，已取消。');
      }
      // A redacted copy should not silently keep the original title/author in
      // its document information dictionary or XMP metadata. Remove all
      // original keys (including custom properties), not just the editable
      // fields shown in the properties panel.
      const info = source.getInfoDict();
      for (const key of Array.from(info.keys())) info.delete(key);
      source.catalog.delete(PDFName.of('Metadata'));
      source.setTitle('');
      source.setAuthor('');
      source.setSubject('');
      source.setKeywords([]);
      source.setCreator('DSH 文献知识库（脱敏副本）');
      source.setProducer('DSH 文献知识库');
      const rasterScale = 2;
      const replacements = [];
      for (let index = 0; index < currentEdit.pages.length; index += 1) {
        const page = currentEdit.pages[index];
        if (!redactedPages.has(page.id)) continue;
        const canvas = await renderPdfiumPage(temporaryPdf, index, rasterScale, 0, 0);
        const png = await new Promise((resolve, reject) => {
          canvas.toBlob((blob) => (
            blob ? resolve(blob) : reject(new Error('无法读取脱敏页面图像。'))
          ), 'image/png');
        });
        replacements.push({
          pageIndex: index,
          bytes: new Uint8Array(await png.arrayBuffer()),
          width: canvas.width / rasterScale,
          height: canvas.height / rasterScale,
        });
        canvas.width = 0;
        canvas.height = 0;
      }
      const stats = await redactPdfPagesInPlace(source, replacements);
      const bytes = await source.save({ updateMetadata: false, updateFieldAppearances: false });
      downloadPdfBytes(bytes, `${safePdfStem(currentDoc.name)}-脱敏.pdf`);
      setDocumentToolsOpen(false);
      showToast(`已生成脱敏副本：${stats.redactedPages} 页已转为平面图像并清空文档元数据；其余页的书签、链接、表单和附件保留，原文件未修改。`, 'success');
    } catch (error) {
      showToast(`生成脱敏副本失败：${describeError(error)}`, 'error');
    } finally {
      if (temporaryPdf) {
        destroyPdfiumDocument(temporaryPdf);
        try { await destroyPdfjsDocument(temporaryPdf); } catch { /* best effort */ }
      }
      endBusy();
    }
  }, [beginBusy, buildOutputFor, endBusy, showToast]);

  const handleDocumentToolsMerge = useCallback(async (files) => {
    const currentDoc = docRef.current;
    const currentEdit = editRef.current;
    if (!currentDoc || !currentEdit || busyRef.current) return;
    const extraFiles = Array.from(files || []);
    if (!extraFiles.length) {
      showToast('请先选择要合并的 PDF 文件。', 'info');
      return;
    }
    beginBusy('saving');
    try {
      const parts = [{
        name: currentDoc.name,
        bytes: await buildOutputFor(currentEdit, currentDoc),
      }];
      for (const file of extraFiles) {
        parts.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) });
      }
      const merged = await mergePdfBytes(parts);
      downloadPdfBytes(merged, `${safePdfStem(currentDoc.name)}-合并.pdf`);
      showToast(`已按顺序合并 ${parts.length} 个 PDF 并下载副本，原文件未修改。`, 'success');
    } catch (error) {
      showToast(`合并 PDF 失败：${describeError(error)}`, 'error');
    } finally {
      endBusy();
    }
  }, [beginBusy, buildOutputFor, endBusy, showToast]);

  const handleDocumentToolsProtect = useCallback(async (options = {}) => {
    const currentDoc = docRef.current;
    const currentEdit = editRef.current;
    if (!currentDoc || !currentEdit || busyRef.current) return;
    const userPassword = String(options.userPassword || '');
    const ownerPassword = String(options.ownerPassword || '').trim() || userPassword;
    if (!userPassword) {
      throw new Error('请先设置打开密码。');
    }
    const allowed = options.allowed || {};
    beginBusy('saving');
    try {
      const output = await buildOutputFor(currentEdit, currentDoc);
      const secured = await ProtectedPDFDocument.load(output, { updateMetadata: false });
      secured.encrypt({
        userPassword,
        ownerPassword,
        algorithm: 'AES-256',
        permissions: {
          printing: allowed.print === false ? false : 'highResolution',
          modifying: Boolean(allowed.modify),
          copying: Boolean(allowed.copy),
          annotating: Boolean(allowed.annotate),
          fillingForms: Boolean(allowed.forms),
          contentAccessibility: true,
          documentAssembly: Boolean(allowed.assemble),
        },
      });
      const bytes = await secured.save();
      downloadPdfBytes(bytes, `${safePdfStem(currentDoc.name)}-保护.pdf`);
      setDocumentToolsOpen(false);
      showToast('已生成受保护的 PDF 副本（AES-256）。请妥善保管打开密码；原文件未改动。', 'success');
    } catch (error) {
      showToast(`生成保护副本失败：${describeError(error)}`, 'error');
    } finally {
      endBusy();
    }
  }, [beginBusy, buildOutputFor, endBusy, showToast]);

  const handleDocumentToolsSignCertificate = useCallback(async (options = {}) => {
    const currentDoc = docRef.current;
    const currentEdit = editRef.current;
    const certificateFile = options.certificateFile;
    if (!currentDoc || !currentEdit || busyRef.current) return;
    if (!certificateFile) {
      showToast('请先选择 .p12 或 .pfx 数字证书文件。', 'info');
      return;
    }
    if (certificateFile.size > 2 * 1024 * 1024) {
      showToast('证书文件超过 2 MB，无法作为 PKCS#12 数字证书读取。', 'error');
      return;
    }
    beginBusy('saving');
    try {
      const output = await buildOutputFor(currentEdit, currentDoc);
      const form = new FormData();
      form.append('pdf', new Blob([output], { type: 'application/pdf' }), `${safePdfStem(currentDoc.name)}.pdf`);
      form.append('certificate', new Blob([await certificateFile.arrayBuffer()], { type: 'application/x-pkcs12' }), certificateFile.name);
      form.append('passphrase', String(options.passphrase || ''));
      form.append('reason', String(options.reason || ''));
      form.append('location', '');
      form.append('pageIndex', String(Math.max(0, Number(options.pageIndex) || 0)));
      const response = await fetch(API_ROOT + '/sign-pdf', { method: 'POST', body: form });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail.error || `本机证书签名服务返回了 HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      let signer = '证书签名者';
      try {
        signer = decodeURIComponent(response.headers.get('x-pdf-signer') || '') || signer;
      } catch { /* keep fallback */ }
      downloadPdfBytes(bytes, `${safePdfStem(currentDoc.name)}-证书签名.pdf`);
      setDocumentToolsOpen(false);
      const expired = response.headers.get('x-pdf-certificate-expired') === '1';
      showToast(expired
        ? `已嵌入数字证书签名（${signer}），但证书已过期，阅读器很可能提示签名不可信；已下载副本。`
        : `已嵌入数字证书签名（${signer}）。请用 PDF 阅读器查看签名详情和证书信任状态；原文件未改动。`,
      expired ? 'info' : 'success');
    } catch (error) {
      showToast(`添加证书签名失败：${describeError(error)}`, 'error');
    } finally {
      endBusy();
    }
  }, [beginBusy, buildOutputFor, endBusy, showToast]);

  const handleDocumentToolsSplit = useCallback(async (spec) => {
    const currentDoc = docRef.current;
    const currentEdit = editRef.current;
    if (!currentDoc || !currentEdit || busyRef.current) return;
    beginBusy('saving');
    try {
      const output = await buildOutputFor(currentEdit, currentDoc);
      const outputs = await splitPdfBytes(output, spec);
      const names = splitNames(currentDoc.name, outputs.length);
      outputs.forEach((bytes, index) => downloadPdfBytes(bytes, names[index]));
      showToast(`已按规则拆分为 ${outputs.length} 个 PDF 并下载，原文件未修改。`, 'success');
    } catch (error) {
      showToast(`拆分 PDF 失败：${describeError(error)}`, 'error');
    } finally {
      endBusy();
    }
  }, [beginBusy, buildOutputFor, endBusy, showToast]);

  const handleDocumentToolCreate = useCallback(async (request = {}) => {
    if (busyRef.current) return;
    const kind = String(request.kind || '').toLowerCase();
    const labels = {
      blank: '空白页', images: '图片', txt: '文本', md: 'Markdown',
      docx: 'Word（DOCX）', doc: 'Word（DOC）', pptx: 'PowerPoint（PPTX）', ppt: 'PowerPoint（PPT）',
    };
    const label = labels[kind];
    if (!label) {
      showToast('请选择要创建 PDF 的来源类型。', 'info');
      return;
    }
    const files = Array.from(request.files || []);
    beginBusy('opening');
    setOpeningName(`正在从${label}创建 PDF`);
    let nextPdf = null;
    let officeFallback = '';
    let officeExported = false;
    try {
      const options = { kind, loadFont: loadFontBytes };
      if (kind === 'txt' || kind === 'md') {
        const text = String(request.text || '');
        if (!text.trim()) throw new Error('请先输入要转换为 PDF 的文本。');
        options.text = text;
      } else if (kind === 'images') {
        if (!files.length) throw new Error('请先选择至少一张图片。');
        options.items = await Promise.all(files.map(async (file) => ({
          name: file.name,
          mime: file.type,
          bytes: new Uint8Array(await file.arrayBuffer()),
        })));
      } else if (['docx', 'doc', 'pptx', 'ppt'].includes(kind)) {
        if (!files[0]) throw new Error(`请先选择一个 .${kind} 文件。`);
        options.bytes = new Uint8Array(await files[0].arrayBuffer());
        options.title = files[0].name.replace(/\.[^.]+$/, '');
      }
      let bytes;
      if (['docx', 'doc', 'pptx', 'ppt'].includes(kind)) {
        // Prefer a real Office export: it keeps page layout, pictures,
        // tables and charts instead of flattening the document to plain text.
        try {
          const response = await fetch(`${API_ROOT}/office-to-pdf?kind=${encodeURIComponent(kind)}`, {
            method: 'POST',
            headers: { 'Content-Type': files[0].type || 'application/octet-stream' },
            body: options.bytes,
          });
          if (response.ok) {
            bytes = new Uint8Array(await response.arrayBuffer());
            officeExported = true;
          } else {
            const detail = await response.json().catch(() => ({}));
            officeFallback = detail.error || `Microsoft Office 返回了 HTTP ${response.status}`;
          }
        } catch (error) {
          officeFallback = `无法连接本机 Microsoft Office 转换服务：${describeError(error)}`;
        }
      }
      if (!bytes) {
        if (kind === 'doc' || kind === 'ppt') {
          throw new Error(officeFallback || '旧版 Word/PPT 需要本机 Microsoft Office 才能按原版式转换。');
        }
        bytes = await createImportPdf(options);
      }
      nextPdf = await loadPdfjsDocument(bytes);
      const info = await inspectSourcePdf(bytes);
      if (!info.pageCount) throw new Error('生成的 PDF 没有可显示的页面。');
      const sourceStem = files[0]?.name ? files[0].name.replace(/\.[^.]+$/, '') : '';
      const generatedNames = {
        blank: '空白文档.pdf',
        images: `${safePdfStem(sourceStem || '图片')}-图片.pdf`,
        txt: `${safePdfStem(sourceStem || '文本')}-文本.pdf`,
        md: `${safePdfStem(sourceStem || '笔记')}-Markdown.pdf`,
        docx: `${safePdfStem(sourceStem || 'Word')}.pdf`,
        pptx: `${safePdfStem(sourceStem || 'PPT')}.pdf`,
        doc: `${safePdfStem(sourceStem || 'Word')}.pdf`,
        ppt: `${safePdfStem(sourceStem || 'PPT')}.pdf`,
      };
      const name = generatedNames[kind];
      await addDocumentTab({
        bytes,
        name,
        path: null,
        revision: null,
        size: bytes.byteLength,
        modifiedAt: new Date().toISOString(),
      }, info, nextPdf);
      nextPdf = null;
      showLibraryRef.current = false;
      setShowLibrary(false);
      setDocumentToolsOpen(false);
      if (officeExported) {
        showToast(`已用 Microsoft Office 按原版式转换为 PDF：${name}`, 'success');
      } else if (officeFallback) {
        showToast(`${officeFallback}；已改用纯文本重建 PDF：${name}`, 'info');
      } else {
        showToast(`已从${label}创建 PDF：${name}`, 'success');
      }
    } catch (error) {
      if (nextPdf) {
        try { await destroyPdfjsDocument(nextPdf); } catch { /* best effort */ }
      }
      showToast(`创建 PDF 失败：${describeError(error)}`, 'error');
    } finally {
      endBusy();
    }
  }, [addDocumentTab, beginBusy, endBusy, showToast]);

  const pages = edit?.pages || [];
  const currentIndex = pages.findIndex((page) => page.id === currentPageId);
  const currentPage = currentIndex >= 0 ? pages[currentIndex] : null;
  const pageAnnotations = useMemo(
    () => (edit?.annotations || []).filter((ann) => ann.page === currentPage?.id),
    [edit, currentPage?.id],
  );
  const selected = useMemo(
    () => (edit?.annotations || []).find((ann) => ann.id === selectedId) || null,
    [edit, selectedId],
  );
  const dirty = Boolean(doc && edit) && JSON.stringify(edit) !== baselineRef.current;
  const displayTabs = tabs.map((tab) => {
    const active = tab.id === activeTabId;
    return {
      ...tab,
      displayName: active ? (doc?.name || tab.doc?.name || '未命名.pdf') : (tab.doc?.name || '未命名.pdf'),
      unsaved: active ? dirty : Boolean(tab.dirty),
    };
  });
  const hasUnsavedTabs = displayTabs.some((tab) => tab.unsaved);

  // ----- File input and drag/drop -------------------------------------------
  const handleFileInput = useCallback((event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const importOnly = libraryImportOnlyRef.current;
    libraryImportOnlyRef.current = false;
    void openFileObject(file, { importOnly: importOnly && Boolean(libraryRef.current) });
  }, [openFileObject]);

  const pickLocalFile = useCallback(() => {
    if (busyRef.current) return;
    libraryImportOnlyRef.current = false;
    fileInputRef.current?.click();
  }, []);

  const pickLibraryImportFile = useCallback(() => {
    if (busyRef.current) return;
    libraryImportOnlyRef.current = true;
    fileInputRef.current?.click();
  }, []);

  const onWindowDragEnter = (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };
  const onWindowDragOver = (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const onWindowDragLeave = (event) => {
    if (!event.dataTransfer?.types?.includes('Files')) return;
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };
  const onWindowDrop = (event) => {
    if (!event.dataTransfer?.files?.length) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    const file = event.dataTransfer.files[0];
    if (busyRef.current) return;
    void openFileObject(file);
  };

  // Warn on tab close / navigation when there are unsaved edits.
  useEffect(() => {
    if (!hasUnsavedTabs) return undefined;
    const handleBeforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = '';
      return '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedTabs]);

  // ----- Global keyboard shortcuts ------------------------------------------
  const actionsRef = useRef({});
  actionsRef.current = {
    isBlocked: () => Boolean(fileBrowser || confirmDialog || closeDialog || conflict || bootState !== 'ready'),
    hasSelection: () => Boolean(selectedIdRef.current),
    hasDocument: () => Boolean(docRef.current),
    saveCurrent,
    requestOpen,
    undo,
    redo,
    deleteSelected,
    nudgeSelected,
    chooseTool,
    escape: () => {
      if (!docRef.current) return;
      setFocusTextId(null);
      if (selectedIdRef.current) {
        setSelectedId(null);
        return;
      }
      if (toolRef.current !== 'select') {
        toolRef.current = 'select';
        setTool('select');
      }
    },
  };

  useEffect(() => {
    const handleKeyDown = (event) => {
      const actions = actionsRef.current;
      if (actions.isBlocked()) return;
      const target = event.target;
      const tag = target?.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable;
      const mod = event.ctrlKey || event.metaKey;
      const key = String(event.key || '').toLowerCase();

      if (mod && key === 's') {
        event.preventDefault();
        actions.saveCurrent();
        return;
      }
      if (mod && key === 'o') {
        event.preventDefault();
        actions.requestOpen();
        return;
      }
      if (typing) return;
      if (mod && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) actions.redo();
        else actions.undo();
        return;
      }
      if (mod && key === 'y') {
        event.preventDefault();
        actions.redo();
        return;
      }
      if (event.altKey) return;
      if (event.key === 'Escape') {
        actions.escape();
        return;
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && actions.hasSelection()) {
        event.preventDefault();
        actions.deleteSelected();
        return;
      }
      if (event.key.startsWith('Arrow') && actions.hasSelection()) {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        if (event.key === 'ArrowLeft') actions.nudgeSelected(-step, 0);
        else if (event.key === 'ArrowRight') actions.nudgeSelected(step, 0);
        else if (event.key === 'ArrowUp') actions.nudgeSelected(0, step);
        else if (event.key === 'ArrowDown') actions.nudgeSelected(0, -step);
        return;
      }
      if (!mod) {
        if (key === 'v' || key === 's') {
          if (actions.hasDocument()) actions.chooseTool('select');
          return;
        }
        const toolForKey = TOOL_DEFS.find((item) => item.key.toLowerCase() === key);
        if (toolForKey && actions.hasDocument()) actions.chooseTool(toolForKey.id);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // ----- Render --------------------------------------------------------------
  const rootProps = {
    className: `pdfs-root${dragActive ? ' is-drag-active' : ''}`,
    onDragEnter: onWindowDragEnter,
    onDragOver: onWindowDragOver,
    onDragLeave: onWindowDragLeave,
    onDrop: onWindowDrop,
  };

  const styleTag = <style dangerouslySetInnerHTML={{ __html: editorCss }} />;
  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept={library ? undefined : 'application/pdf,.pdf'}
      className="pdfs-visually-hidden"
      onChange={handleFileInput}
      aria-hidden="true"
      tabIndex={-1}
    />
  );

  if (bootState === 'loading') {
    return (
      <div {...rootProps}>
        {styleTag}
        <div className="pdfs-boot" role="status">
          <div className="pdfs-boot-mark"><Icon name="file" size={26} /></div>
          <div className="pdfs-boot-title">文献知识库</div>
          <span className="pdfs-spinner" aria-hidden="true" />
          <p>正在准备知识库与编辑器…</p>
        </div>
      </div>
    );
  }

  if (bootState === 'error') {
    return (
      <div {...rootProps}>
        {styleTag}
        <div className="pdfs-boot" role="alert">
          <div className="pdfs-boot-mark pdfs-boot-mark-error"><Icon name="alert" size={26} /></div>
          <div className="pdfs-boot-title">没能连接到 文献知识库</div>
          <p>{bootError}</p>
          <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={() => void loadMeta()}>
            <Icon name="refresh" size={16} />重试
          </button>
        </div>
      </div>
    );
  }


  const hasDocument = Boolean(doc && edit && pdfDoc);
  const libraryVisible = Boolean(library && showLibrary);

  return (
    <div {...rootProps}>
      {styleTag}
      {hiddenFileInput}

      {library && (showLibrary || libraryMounted) ? (
        <div className="pdfs-view-slot" hidden={!showLibrary}>
          <LibraryWorkspace
            key={library.id}
            library={library}
            revision={libraryRevision}
            summaryJobs={summaryJobs}
            agentHost={agentHost}
            onEnsureSummary={ensureLibrarySummary}
            onCloseLibrary={closeLocalLibrary}
            onOpenDocument={openLibraryDocument}
            onImportLocal={pickLibraryImportFile}
            onChanged={() => setLastOpenError('')}
          />
        </div>
      ) : null}

      {!hasDocument && !libraryVisible ? (
        <LibraryLauncher
          meta={meta}
          error={lastOpenError}
          onDismissError={() => setLastOpenError('')}
          onOpenLibrary={openLocalLibrary}
          onCreateLibrary={createLocalLibrary}
          onPickLocal={pickLocalFile}
        />
      ) : null}

      {hasDocument ? (
        <div className="pdfs-view-slot" hidden={libraryVisible}>
        <div className="pdfs-app">
          <header className="pdfs-topbar">
            <div className="pdfs-brand">
              <span className="pdfs-brand-mark"><Icon name="file" size={18} /></span>
              <span className="pdfs-brand-name">文献知识库</span>
            </div>
            <span className="pdfs-topbar-sep" aria-hidden="true" />
            <div className="pdfs-workspace-summary" title={doc.path || doc.name}>
              <span className="pdfs-workspace-title">{tabs.length} 个标签</span>
              <span className="pdfs-doc-status">
                {busy === 'saving' ? '正在保存…' : dirty ? '有未保存的修改' : doc.path ? '本地文件 · 已保存' : '浏览器本地副本'}
              </span>
            </div>
            <span className="pdfs-topbar-spacer" />
            <div className="pdfs-topbar-actions">
              <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={requestOpen} disabled={Boolean(busy)} title="打开另一个 PDF (Ctrl+O)">
                <Icon name="folderOpen" size={16} /><span className="pdfs-btn-label">打开</span>
              </button>
              <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={requestSaveAs} disabled={Boolean(busy)} title="另存为新的文件">
                <Icon name="save" size={16} /><span className="pdfs-btn-label">另存为</span>
              </button>
              <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => void downloadCurrent()} disabled={Boolean(busy)} title="下载编辑后的 PDF 副本">
                <Icon name="download" size={16} /><span className="pdfs-btn-label">下载</span>
              </button>
              <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => setDocumentToolsOpen(true)} disabled={Boolean(busy)} title="书签、页面整理、审阅、表单与签名、脱敏和创建 PDF">
                <Icon name="stack" size={16} /><span className="pdfs-btn-label">文档工具</span>
              </button>
              <span className="pdfs-topbar-action-sep" aria-hidden="true" />
              <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={saveCurrent} disabled={Boolean(busy) || !dirty} title="保存到原文件 (Ctrl+S)">
                {busy === 'saving' ? <span className="pdfs-spinner pdfs-spinner-small" aria-hidden="true" /> : <Icon name="save" size={16} />}
                <span>{busy === 'saving' ? '保存中…' : '保存'}</span>
              </button>
            </div>
          </header>

          <div className="pdfs-tabbar">
            <div className="pdfs-tabs" role="tablist" aria-label="已打开的 PDF 标签页">
              {displayTabs.map((tab) => (
                <div
                  key={tab.id}
                  className={`pdfs-tab${tab.id === activeTabId ? ' is-active' : ''}${tab.unsaved ? ' is-dirty' : ''}`}
                  data-tab-id={tab.id}
                  data-dirty={tab.unsaved ? 'true' : 'false'}
                  title={tab.doc?.path || tab.displayName}
                >
                  <button
                    type="button"
                    className="pdfs-tab-main"
                    id={`pdfs-tab-${tab.id}`}
                    role="tab"
                    aria-selected={tab.id === activeTabId}
                    aria-controls="pdfs-main-stage"
                    aria-label={`${tab.displayName}${tab.unsaved ? '，有未保存的修改' : ''}`}
                    onClick={() => switchTab(tab.id)}
                    disabled={Boolean(busy)}
                  >
                    <Icon name="file" size={14} />
                    <span className="pdfs-tab-name">{tab.displayName}</span>
                    {tab.unsaved ? <span className="pdfs-tab-unsaved" aria-hidden="true" /> : null}
                  </button>
                  <button
                    type="button"
                    className="pdfs-tab-close"
                    aria-label={`关闭标签：${tab.displayName}`}
                    title="关闭这个 PDF 标签"
                    onClick={() => requestCloseTab(tab.id)}
                    disabled={Boolean(busy)}
                  >
                    <Icon name="x" size={13} />
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              className="pdfs-tab-add"
              onClick={requestOpen}
              disabled={Boolean(busy)}
              aria-label="打开新 PDF 标签"
              title="打开新 PDF 标签 (Ctrl+O)"
            >
              <Icon name="plus" size={16} />
            </button>
            <span className="pdfs-tabbar-hint">打开多个 PDF，分别保留各自的修改与撤销记录</span>
          </div>

          <div className="pdfs-body">
            <nav className="pdfs-rail" aria-label="编辑工具">
              <div className="pdfs-rail-tools">
                {TOOL_DEFS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`pdfs-tool-btn${tool === item.id ? ' is-active' : ''}`}
                    aria-pressed={tool === item.id}
                    title={`${item.id === 'highlight' ? '荧光笔' : item.label} (${item.key})`}
                    onClick={() => chooseTool(item.id)}
                  >
                    <Icon name={item.icon} size={19} />
                    <span>{item.label}</span>
                  </button>
                ))}
              </div>
              <div className="pdfs-rail-bottom">
                <button
                  type="button"
                  className="pdfs-tool-btn pdfs-tool-btn-plain"
                  onClick={undo}
                  disabled={Boolean(busy) || historyVersion < 0 || !(historyRef.current?.past.length)}
                  title="撤销 (Ctrl+Z)"
                  aria-label="撤销"
                >
                  <Icon name="undo" size={18} />
                  <span>撤销</span>
                </button>
                <button
                  type="button"
                  className="pdfs-tool-btn pdfs-tool-btn-plain"
                  onClick={redo}
                  disabled={Boolean(busy) || !(historyRef.current?.future.length)}
                  title="重做 (Ctrl+Y)"
                  aria-label="重做"
                >
                  <Icon name="redo" size={18} />
                  <span>重做</span>
                </button>
              </div>
            </nav>

            {showPages ? (
              <aside className="pdfs-pages" aria-label="页面列表">
                <div className="pdfs-pages-head">
                  <div className="pdfs-pages-title">
                    <span>页面</span>
                    <span className="pdfs-pages-count">{pages.length}</span>
                  </div>
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => setShowPages(false)} title="收起页面栏" aria-label="收起页面栏">
                    <Icon name="panelLeft" size={16} />
                  </button>
                </div>
                <div className="pdfs-page-ops" role="toolbar" aria-label="当前页操作">
                  <button type="button" className="pdfs-page-op" onClick={() => rotateCurrent(-90)} title="向左旋转 90°" aria-label="向左旋转当前页">
                    <Icon name="rotateCcw" size={15} />
                  </button>
                  <button type="button" className="pdfs-page-op" onClick={() => rotateCurrent(90)} title="向右旋转 90°" aria-label="向右旋转当前页">
                    <Icon name="rotateCw" size={15} />
                  </button>
                  <button type="button" className="pdfs-page-op" onClick={() => moveCurrentPage(-1)} disabled={currentIndex <= 0} title="上移一页" aria-label="当前页上移一页">
                    <Icon name="arrowUp" size={15} />
                  </button>
                  <button type="button" className="pdfs-page-op" onClick={() => moveCurrentPage(1)} disabled={currentIndex < 0 || currentIndex >= pages.length - 1} title="下移一页" aria-label="当前页下移一页">
                    <Icon name="arrowDown" size={15} />
                  </button>
                  <button type="button" className="pdfs-page-op" onClick={duplicateCurrentPage} title="复制这一页" aria-label="复制当前页">
                    <Icon name="copy" size={15} />
                  </button>
                  <button type="button" className="pdfs-page-op" onClick={deleteCurrentPage} disabled={pages.length <= 1} title="删除这一页" aria-label="删除当前页">
                    <Icon name="trash" size={15} />
                  </button>
                </div>
                <div className="pdfs-thumb-list">
                  {pages.map((page, index) => (
                    <PageThumb
                      key={page.id}
                      pdfDoc={pdfDoc}
                      page={page}
                      pageNumber={index + 1}
                      active={page.id === currentPageId}
                      onSelect={selectPage}
                    />
                  ))}
                </div>
                <div className="pdfs-pages-foot">Ctrl+Z 可撤销页面修改</div>
              </aside>
            ) : null}

            <main
              className="pdfs-center"
              id="pdfs-main-stage"
              role="tabpanel"
              aria-labelledby={activeTabId ? `pdfs-tab-${activeTabId}` : undefined}
            >
              {currentPage ? (
                <PageStage
                  pdfDoc={pdfDoc}
                  pdfBytes={doc.bytes}
                  pageState={currentPage}
                  pages={pages}
                  annotations={edit.annotations}
                  selectedId={selectedId}
                  tool={tool}
                  styles={styles}
    brandColor="#000000"
                  zoomMode={zoomMode}
                  zoom={zoom}
                  onViewInfo={onViewInfo}
                  onSelect={selectAnnotation}
                  onUpdateAnnotation={updateAnnotation}
                  onAddAnnotation={addAnnotation}
                  onBeginDrag={beginDrag}
                  onEndDrag={endDrag}
                  onError={(message) => showToast(message, 'error')}
                  onStepPage={stepPage}
                  onLinkNavigate={navigateToLinkedPage}
                  onAskSelection={askAgent}
                  onZoomBy={zoomBy}
                  onCommentRequest={focusMarkupComment}
                />
              ) : (
                <div className="pdfs-stage-empty">没有可显示的页面</div>
              )}
              <footer className="pdfs-statusbar" aria-label="页面与缩放">
                <div className="pdfs-status-left">
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => setShowPages((value) => !value)} title={showPages ? '隐藏页面栏' : '显示页面栏'} aria-label={showPages ? '隐藏页面栏' : '显示页面栏'}>
                    <Icon name="panelLeft" size={16} />
                  </button>
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => setShowProps((value) => !value)} title={showProps ? '隐藏属性面板' : '显示属性面板'} aria-label={showProps ? '隐藏属性面板' : '显示属性面板'}>
                    <Icon name="panelRight" size={16} />
                  </button>
                  <span className="pdfs-status-sep" aria-hidden="true" />
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => stepPage(-1)} disabled={currentIndex <= 0} title="上一页" aria-label="上一页">
                    <Icon name="chevronLeft" size={17} />
                  </button>
                  <label className="pdfs-page-jump">
                    <span className="pdfs-visually-hidden">跳到页码</span>
                    <input
                      value={pageJump}
                      inputMode="numeric"
                      aria-label="当前页码"
                      onChange={(event) => setPageJump(event.target.value.replace(/[^\d]/g, '').slice(0, 4))}
                      onBlur={() => jumpToPage(pageJump)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') {
                          event.preventDefault();
                          jumpToPage(pageJump);
                          event.currentTarget.blur();
                        }
                      }}
                    />
                    <span>/ {pages.length}</span>
                  </label>
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => stepPage(1)} disabled={currentIndex < 0 || currentIndex >= pages.length - 1} title="下一页" aria-label="下一页">
                    <Icon name="chevronRight" size={17} />
                  </button>
                </div>
                <div className="pdfs-status-center">
                  <Icon name="shield" size={13} />
                  <span>PDFium · 本地处理 · 不上传云端</span>
                </div>
                <div className="pdfs-status-right">
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => zoomBy(1 / 1.15)} disabled={scaleInfo.scale <= 0.2501} title="缩小" aria-label="缩小">
                    <Icon name="zoomOut" size={17} />
                  </button>
                  <button type="button" className="pdfs-zoom-percent" onClick={setActualSize} title="点击切换到实际大小（100%）">
                    {Math.round((scaleInfo.scale || 1) * 100)}%
                  </button>
                  <button type="button" className="pdfs-icon-btn pdfs-icon-btn-small" onClick={() => zoomBy(1.15)} disabled={scaleInfo.scale >= 3.999} title="放大" aria-label="放大">
                    <Icon name="zoomIn" size={17} />
                  </button>
                  <button type="button" className={`pdfs-fit-btn${zoomMode === 'fit' ? ' is-active' : ''}`} onClick={fitPage} title="适合页面">
                    <Icon name="fit" size={15} />
                    <span>适合页面</span>
                  </button>
                </div>
              </footer>
            </main>

            {showProps ? (
              <PropertyPanel
                edit={edit}
                selected={selected}
                tool={tool}
                styles={styles}
                onClose={() => setShowProps(false)}
                focusTextId={focusTextId}
                onFocusTextConsumed={() => setFocusTextId(null)}
                onStyleChange={changeStyle}
                onSelectedPatch={patchSelected}
                onDeleteSelected={deleteSelected}
                onDuplicateSelected={duplicateSelected}
                onMetaChange={changeMeta}
                summaryState={summaryState}
                onRefreshSummary={refreshSummary}
                agentHost={agentHost}
                agentSessionId={activeAgentSessionId}
                agentTitle={doc.name}
                agentAsk={agentAsk}
                onAgentAskHandled={() => setAgentAsk(null)}
                onReturnToLibrary={library ? returnToLibrary : null}
              />
            ) : null}
          </div>

          {documentToolsOpen ? (
            <DocumentTools
              key={activeTabId}
              doc={doc}
              edit={edit}
              currentPageId={currentPageId}
              selectedId={selectedId}
              busy={Boolean(busy)}
              onClose={() => setDocumentToolsOpen(false)}
              onGoPage={handleDocumentToolGoPage}
              onCommit={commit}
              onMerge={handleDocumentToolsMerge}
              onSplit={handleDocumentToolsSplit}
              onSetReview={handleDocumentToolReview}
              onAddSignature={handleDocumentToolAddSignature}
              onSignCertificate={handleDocumentToolsSignCertificate}
              onRedactSelected={handleDocumentToolRedactSelected}
              onExportSanitized={handleDocumentToolExportSanitized}
              onProtect={handleDocumentToolsProtect}
              onCreate={handleDocumentToolCreate}
            />
          ) : null}

          {dragActive ? (
            <div className="pdfs-drop-overlay" aria-hidden="true">
              <div className="pdfs-drop-overlay-card">
                <Icon name="file" size={30} />
                <strong>松开以打开 PDF</strong>
                <span>文件会作为新标签打开，当前标签保持不变</span>
              </div>
            </div>
          ) : null}
        </div>
        </div>
      ) : null}

      {dragActive && (!doc || !edit || !pdfDoc) ? (
        <div className="pdfs-drop-overlay" aria-hidden="true">
          <div className="pdfs-drop-overlay-card">
            <Icon name="file" size={30} />
            <strong>松开以打开 PDF</strong>
            <span>也可以在稍后把文件拖进来</span>
          </div>
        </div>
      ) : null}

      {busy === 'opening' ? (
        <div className="pdfs-opening-mask" role="status" aria-live="polite">
          <div className="pdfs-opening-card">
            <span className="pdfs-spinner" aria-hidden="true" />
            <div>
              <strong>正在打开 PDF</strong>
              <span>{openingName || '请稍候…'}</span>
            </div>
          </div>
        </div>
      ) : null}

      {fileBrowser ? (
        <FileBrowser
          mode={fileBrowser.mode}
          meta={meta}
          initialPath={fileBrowser.initialPath}
          initialFileName={fileBrowser.initialFileName}
          onClose={() => setFileBrowser(null)}
          onPickOpen={onPickOpen}
          onPickSave={onPickSave}
          onSystemPick={() => {
            setFileBrowser(null);
            window.setTimeout(() => fileInputRef.current?.click(), 0);
          }}
        />
      ) : null}

      {confirmDialog ? (
        <ConfirmDialog
          title={confirmDialog.title}
          message={confirmDialog.message}
          details={confirmDialog.details}
          confirmLabel={confirmDialog.confirmLabel}
          cancelLabel={confirmDialog.cancelLabel}
          tone={confirmDialog.tone}
          onClose={() => setConfirmDialog(null)}
          onConfirm={() => {
            const action = confirmDialog.onConfirm;
            setConfirmDialog(null);
            window.setTimeout(() => action?.(), 0);
          }}
        />
      ) : null}

      {closeDialog ? (
        <CloseUnsavedDialog
          fileName={doc?.name}
          onClose={() => setCloseDialog(null)}
          onDiscard={() => {
            const tabId = closeDialog;
            setCloseDialog(null);
            closeTabNow(tabId);
          }}
          onSave={() => {
            setCloseDialog(null);
            saveAndClose();
          }}
        />
      ) : null}

      {conflict ? (
        <ConflictDialog
          title={conflict.title}
          message={conflict.message}
          path={conflict.path}
          onClose={() => setConflict(null)}
          onOverwrite={overwriteConflict}
          onSaveAs={saveConflictAs}
        />
      ) : null}

      {toast ? (
        <div className={`pdfs-toast pdfs-toast-${toast.kind || 'info'}`} role={toast.kind === 'error' ? 'alert' : 'status'}>
          <span className="pdfs-toast-icon">
            <Icon name={toast.kind === 'error' ? 'alert' : toast.kind === 'success' ? 'check' : 'info'} size={16} />
          </span>
          <span className="pdfs-toast-text">{toast.text}</span>
          <button type="button" className="pdfs-toast-close" onClick={() => setToast(null)} aria-label="关闭通知">
            <Icon name="x" size={14} />
          </button>
        </div>
      ) : null}
    </div>
  );
}
