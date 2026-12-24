import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AgentDock } from './agent-dock.jsx';
import { attachGroupAgentContext, detachAgentDocumentContext } from './document-summary.js';
import { createRagCitationLinker } from './rag-citation-links.js';
import { normalizeGroupSearchMode } from '../rag-discovery.js';

const LIBRARY_API = '/api/pdf-studio/libraries';
const SEARCH_MODE_STORAGE_KEY = 'dsh-pdf-studio.group-search-mode.v1';
const SEARCH_MODES = [
  { value: 'auto', label: '自动判断', hint: '把具体事实问题按定向检索处理，开放式方法问题用方法发现。' },
  { value: 'targeted', label: '定向检索', hint: '直接查找最相关的原文片段，适合一个明确、有限的事实问题。' },
  { value: 'discovery', label: '方法发现', hint: '扩大候选范围，先整理方法族，再组织成有出处的综合回答。' },
];

function searchModeStorageKey(libraryId, groupId) {
  return `${SEARCH_MODE_STORAGE_KEY}:${libraryId}:${groupId ?? 'all'}`;
}

function readSearchMode(libraryId, groupId) {
  try {
    return normalizeGroupSearchMode(globalThis.localStorage?.getItem(searchModeStorageKey(libraryId, groupId)));
  } catch { return 'auto'; }
}

function saveSearchMode(libraryId, groupId, mode) {
  try { globalThis.localStorage?.setItem(searchModeStorageKey(libraryId, groupId), mode); } catch { /* storage is optional */ }
}

async function ragRequest(path, options = {}) {
  const response = await fetch(`${LIBRARY_API}${path}`, options);
  let payload = null;
  try { payload = await response.json(); } catch { /* use the HTTP status below */ }
  if (!response.ok || payload?.ok === false) {
    throw new Error(payload?.error || payload?.message || `原文检索请求失败（${response.status}）。`);
  }
  return payload || {};
}

/**
 * The right-hand pane when no individual document is selected. It is the same
 * real DSH conversation surface as a PDF's AgentDock, but its system-prompt
 * context is the current group. The host retrieves only a few original-paper
 * chunks for each question from the SQLite FTS5/embedding index instead of
 * resending all abstracts and summaries with every model call.
 *
 * The parent remounts this component when the group changes. A background
 * summary/metadata refresh only bumps `revision`; the existing conversation
 * stays mounted while the host snapshot is refreshed with a short debounce.
 */
export default function GroupAgentDock({
  host,
  sessionId,
  libraryId,
  groupId = 'all',
  groupLabel = '全部文献',
  documentCount = 0,
  revision = 0,
  onOpenSource,
  onNewConversation,
}) {
  const [sync, setSync] = useState({ status: 'loading', error: '', total: 0 });
  const [attempt, setAttempt] = useState(0);
  const readyRef = useRef(false);
  const [rag, setRag] = useState(null);
  const [ragError, setRagError] = useState('');
  const [ragNonce, setRagNonce] = useState(0);
  const [evidence, setEvidence] = useState(null);
  const [searchMode, setSearchMode] = useState(() => readSearchMode(libraryId, groupId));
  const ragBusyRef = useRef(false);
  const autoIndexAttemptsRef = useRef(new Set());
  const appliedSearchModeRef = useRef(null);
  const asideRef = useRef(null);
  const evidenceRef = useRef(null);
  const onOpenSourceRef = useRef(onOpenSource);
  const citationLinkerRef = useRef(null);
  evidenceRef.current = evidence;
  onOpenSourceRef.current = onOpenSource;

  useEffect(() => {
    setSearchMode(readSearchMode(libraryId, groupId));
  }, [groupId, libraryId]);

  const changeSearchMode = useCallback((mode) => {
    const next = normalizeGroupSearchMode(mode);
    setSearchMode(next);
    saveSearchMode(libraryId, groupId, next);
  }, [groupId, libraryId]);

  const startRagIndex = useCallback(async () => {
    if (ragBusyRef.current || !libraryId) return;
    ragBusyRef.current = true;
    setRagError('');
    try {
      await ragRequest(`/rag/index?id=${encodeURIComponent(libraryId)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ groupId: String(groupId ?? 'all') }),
      });
      setRagNonce((value) => value + 1);
    } catch (error) {
      setRagError(error?.message || String(error));
    } finally {
      ragBusyRef.current = false;
    }
  }, [groupId, libraryId]);

  useEffect(() => {
    if (!sessionId || !libraryId) {
      setSync({ status: 'error', error: '还没有可用的分组或知识库会话。', total: 0 });
      return undefined;
    }
    let active = true;
    const controller = new AbortController();
    if (!readyRef.current) {
      setSync((previous) => ({ ...previous, status: 'loading', error: '' }));
    }
    const delay = readyRef.current && appliedSearchModeRef.current === searchMode ? 450 : 0;
    const timer = window.setTimeout(async () => {
      try {
        const result = await attachGroupAgentContext({
          sessionId,
          libraryId,
          groupId,
          searchMode,
          signal: controller.signal,
        });
        if (!active) return;
        readyRef.current = true;
        appliedSearchModeRef.current = searchMode;
        setSync({
          status: 'ready',
          error: '',
          total: Number(result.total) || 0,
          summarized: Number(result.summarized) || 0,
        });
      } catch (error) {
        if (!active || error?.name === 'AbortError') return;
        if (readyRef.current) {
          // Keep the last usable snapshot and conversation mounted; show a
          // quiet warning and let the next completed background job retry.
          setSync((previous) => ({ ...previous, error: error?.message || String(error) }));
        } else {
          setSync({ status: 'error', error: error?.message || String(error), total: 0 });
        }
      }
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [attempt, groupId, libraryId, revision, searchMode, sessionId]);

  useEffect(() => {
    if (!sessionId) return undefined;
    return () => { void detachAgentDocumentContext(sessionId); };
  }, [sessionId]);

  useEffect(() => {
    if (!libraryId) return undefined;
    let active = true;
    let timer = 0;
    const controller = new AbortController();
    const load = async () => {
      try {
        const data = await ragRequest(`/rag/status?id=${encodeURIComponent(libraryId)}&groupId=${encodeURIComponent(String(groupId ?? 'all'))}`, {
          signal: controller.signal,
        });
        if (!active) return;
        setRag(data);
        setRagError('');
        if (data.job?.status === 'running') timer = window.setTimeout(() => { void load(); }, 650);
      } catch (error) {
        if (!active || error?.name === 'AbortError') return;
        setRagError(error?.message || String(error));
      }
    };
    void load();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [groupId, libraryId, ragNonce, revision]);

  // Opening a group conversation is enough: fill any missing text/vector
  // index automatically, without a manual button. Remember attempted states
  // so a permanently unreadable PDF cannot create a retry loop.
  useEffect(() => {
    if (!rag || !libraryId) return;
    const total = Number(rag.total) || 0;
    if (total <= 0 || rag.job?.status === 'running') return;
    const embeddingAvailable = Boolean(rag.embedding?.available);
    const outstanding = (rag.pending || 0) + (rag.indexing || 0) + (rag.error || 0);
    const complete = embeddingAvailable
      ? (rag.empty || 0) + (rag.fullyEmbedded || 0)
      : (rag.empty || 0) + (rag.ready || 0);
    if (outstanding === 0 && complete >= total) {
      autoIndexAttemptsRef.current.clear();
      return;
    }
    const signature = [
      libraryId, groupId ?? 'all', total, rag.pending || 0, rag.indexing || 0,
      rag.ready || 0, rag.empty || 0, rag.error || 0, rag.chunks || 0,
      rag.embedded || 0, rag.fullyEmbedded || 0, embeddingAvailable ? 'embed' : 'text',
    ].join('|');
    if (autoIndexAttemptsRef.current.has(signature)) return;
    autoIndexAttemptsRef.current.add(signature);
    void startRagIndex();
  }, [groupId, libraryId, rag, startRagIndex]);

  // The host keeps the sources of the latest retrieval round in memory. Poll
  // that tiny local record rather than serializing source metadata into every
  // model prompt. The list remains available after returning from a PDF.
  useEffect(() => {
    if (!sessionId || !libraryId) return undefined;
    let active = true;
    let timer = 0;
    const controller = new AbortController();
    const load = async () => {
      try {
        const data = await ragRequest(`/rag/evidence?sessionId=${encodeURIComponent(sessionId)}`, {
          signal: controller.signal,
        });
        if (!active) return;
        setEvidence(data.evidence || null);
      } catch {
        // A stale/missing evidence record must never interrupt the conversation.
      }
      if (active) timer = window.setTimeout(() => { void load(); }, 1600);
    };
    void load();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [groupId, libraryId, sessionId]);

  // Citations in the real DSH transcript are intercepted inside this aside.
  // The host keeps only the latest round for the visible source list, so the
  // linker also remembers tiny per-turn source metadata for plain [S#] text.
  useEffect(() => {
    const linker = createRagCitationLinker(asideRef.current, {
      sessionId,
      getEvidence: () => evidenceRef.current,
      onOpenSource: (source) => onOpenSourceRef.current?.(source),
    });
    citationLinkerRef.current = linker;
    return () => {
      linker.destroy();
      if (citationLinkerRef.current === linker) citationLinkerRef.current = null;
    };
  }, [sessionId]);

  useEffect(() => {
    citationLinkerRef.current?.refresh();
  }, [evidence]);

  const total = sync.status === 'ready' && Number.isFinite(sync.total) ? sync.total : documentCount;
  const subtitle = `已关联当前分组「${groupLabel}」 · ${total} 篇文献`;
  const ragEmbeddingAvailable = Boolean(rag?.embedding?.available);
  const ragComplete = rag
    ? (rag.empty || 0) + (ragEmbeddingAvailable ? (rag.fullyEmbedded || 0) : (rag.ready || 0))
    : 0;
  const ragPercent = rag && rag.total > 0
    ? Math.min(100, Math.floor((ragComplete / rag.total) * 100))
    : 0;
  const modeDescription = SEARCH_MODES.find((item) => item.value === searchMode)?.hint || '';
  const discovery = evidence?.discovery || null;
  const discoveryMethods = Array.isArray(discovery?.methods) ? discovery.methods : [];

  return (
    <aside ref={asideRef} className="pdfs-kb-detail pdfs-kb-group-chat" aria-label="分组 AI 对话">
      {rag && rag.total > 0 ? (
        <div className="pdfs-kb-rag" role="status" aria-live="polite">
          <div className="pdfs-kb-rag-row">
            <span className="pdfs-kb-rag-label">原文索引</span>
            <span className="pdfs-kb-rag-copy">{ragPercent}%</span>
          </div>
          <div className="pdfs-kb-rag-progress" aria-hidden="true"><span style={{ width: `${ragPercent}%` }} /></div>
        </div>
      ) : null}
      <div className="pdfs-kb-search-mode">
        <div className="pdfs-kb-search-mode-title">检索方式</div>
        <div className="pdfs-kb-search-mode-buttons" role="group" aria-label="检索方式">
          {SEARCH_MODES.map((mode) => (
            <button
              key={mode.value}
              type="button"
              className={`pdfs-kb-search-mode-button${searchMode === mode.value ? ' is-active' : ''}`}
              aria-pressed={searchMode === mode.value}
              title={mode.hint}
              onClick={() => changeSearchMode(mode.value)}
            >
              {mode.label}
            </button>
          ))}
        </div>
        <div className="pdfs-kb-search-mode-hint">{modeDescription}</div>
      </div>
      {ragError ? <div className="pdfs-kb-rag-note is-error" role="alert">{ragError}</div> : null}
      {discovery ? (
        <details className="pdfs-kb-rag-evidence pdfs-kb-rag-discovery">
          <summary>
            方法发现 · {discoveryMethods.length} 个候选方法族 · 扫描 {discovery.candidateCount} 个片段
          </summary>
          {discovery.warning ? <div className="pdfs-kb-rag-note is-warning">{discovery.warning}</div> : null}
          {discoveryMethods.length ? (
            <div className="pdfs-kb-rag-discovery-list">
              {discoveryMethods.map((method, index) => (
                <div className="pdfs-kb-rag-discovery-item" key={`${method.label}-${index}`}>
                  <div className="pdfs-kb-rag-discovery-name">{index + 1}. {method.label}</div>
                  {method.action ? <div className="pdfs-kb-rag-discovery-detail">操作：{method.action}</div> : null}
                  {method.context ? <div className="pdfs-kb-rag-discovery-detail">条件：{method.context}</div> : null}
                  {method.result ? <div className="pdfs-kb-rag-discovery-detail">原文结果：{method.result}</div> : null}
                  {method.evidence?.length ? (
                    <div className="pdfs-kb-rag-discovery-sources">证据：{method.evidence.map((id) => `[${id}]`).join(' ')}</div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <div className="pdfs-kb-rag-note">
              {discovery.extraction === 'no-hits'
                ? '本轮没有找到可用的原文片段。'
                : '本轮没有整理出有来源支撑的方法族；仍可查看下面的原文证据。'}
            </div>
          )}
        </details>
      ) : null}
      {evidence ? (
        evidence.sources?.length ? (
          <details className="pdfs-kb-rag-evidence">
            <summary>
              本轮检索来源 · {evidence.sources.length} 个原文片段
            </summary>
            <div className="pdfs-kb-rag-evidence-list">
              {evidence.sources.map((source) => (
                <button
                  key={source.chunkId || source.id}
                  type="button"
                  className="pdfs-kb-rag-evidence-item"
                  disabled={!onOpenSource || !source.documentId}
                  title="打开 PDF 并定位到引用页"
                  onClick={() => onOpenSource?.(source)}
                >
                  <span className="pdfs-kb-rag-evidence-badge">[{source.id}]</span>
                  <span className="pdfs-kb-rag-evidence-main">
                    <span className="pdfs-kb-rag-evidence-title">{source.title || '未命名文献'}</span>
                    <span className="pdfs-kb-rag-evidence-location">
                      {source.page || '摘要/题录'}{source.section ? ` · ${source.section}` : ''}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          </details>
        ) : (
          <div className="pdfs-kb-rag-note">
            {evidence.reason === 'index-not-ready'
              ? '本轮没有引用来源：这个分组还没有可用的原文索引。'
              : '本轮没有检索到可引用的原文片段。'}
          </div>
        )
      ) : null}
      {sync.status === 'ready' ? (
        <>
          {sync.error ? (
            <div className="pdfs-kb-group-chat-warning" role="status">
              分组资料暂未刷新，对话仍使用上一次快照：{sync.error}
            </div>
          ) : null}
          <AgentDock
            host={host}
            sessionId={sessionId}
            title={`${groupLabel} · ${total} 篇文献`}
            ask={null}
            onAskHandled={() => {}}
            subtitle={subtitle}
            ariaLabel="分组 AI 对话"
            loadingText="正在连接当前分组的对话…"
            sessionTitlePrefix="知识库"
            headerAction={onNewConversation ? (
              <button
                type="button"
                className="pdfs-btn pdfs-btn-ghost pdfs-btn-small pdfs-agent-inline-new"
                onClick={onNewConversation}
                title="清空当前上下文，开始一个新对话"
              >
                新对话
              </button>
            ) : null}
          />
        </>
      ) : null}
      {sync.status === 'loading' ? (
        <div className="pdfs-kb-group-chat-state" role="status">
          <span className="pdfs-spinner" aria-hidden="true" />
          <strong>正在准备当前分组的对话资料…</strong>
          <span>正在连接当前分组；每轮提问会按需检索原文，只把相关的少量片段交给模型。</span>
        </div>
      ) : null}
      {sync.status === 'error' ? (
        <div className="pdfs-kb-group-chat-state is-error" role="alert">
          <strong>无法准备当前分组的对话</strong>
          <span>{sync.error}</span>
          <button
            type="button"
            className="pdfs-btn pdfs-btn-ghost pdfs-btn-small"
            onClick={() => setAttempt((value) => value + 1)}
          >
            重试
          </button>
        </div>
      ) : null}
    </aside>
  );
}
