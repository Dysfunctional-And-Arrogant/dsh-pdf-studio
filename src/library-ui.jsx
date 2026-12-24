import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './icons.jsx';
import { DialogShell } from './file-browser.jsx';
import { parseSummaryMarkup } from './summary-format.js';
import DocumentDetailPanel from './library-detail.jsx';
import MarkdownEditor from './markdown-editor.jsx';
import GroupAgentDock from './group-agent-dock.jsx';

const API_ROOT = '/api/pdf-studio';

// DSH has no "clear context" API: clearing means opening a new session. Keep
// one generation counter per library + group so a reload remembers the new
// conversation instead of reopening the old, still-readable session.
const GROUP_SESSION_GENERATIONS_KEY = 'dsh-pdf-studio.group-session-generations.v1';

function readGroupSessionGenerations() {
  if (typeof window === 'undefined') return {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(GROUP_SESSION_GENERATIONS_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export async function libraryFetch(pathname, options = {}) {
  const response = await fetch(`${API_ROOT}${pathname}`, options);
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(payload?.error || payload?.message || `请求失败（HTTP ${response.status}）。`);
  }
  return payload || {};
}

export function jsonOptions(method, body, extra = {}) {
  return {
    method,
    headers: { 'content-type': 'application/json', ...(extra.headers || {}) },
    body: JSON.stringify(body),
    ...extra,
  };
}

export function libraryPdfPath(library, document) {
  const separator = String(library?.path || '').includes('\\') ? '\\' : '/';
  return `${String(library?.path || '').replace(/[\\/]+$/, '')}${separator}pdfs${separator}${document.id}.pdf`;
}

function errorText(error, fallback = '操作没有完成，请重试。') {
  return String(error?.message || error || fallback);
}

function formatDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function LibraryFolderDialog({ mode, meta, onClose, onOpen, onCreate }) {
  const initialPath = meta?.homedir || meta?.cwd || '';
  const [target, setTarget] = useState(initialPath);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const requestSeq = useRef(0);

  const browse = useCallback(async (candidate) => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setLoading(true);
    setError('');
    try {
      const result = await libraryFetch(`/browse?path=${encodeURIComponent(candidate || '')}`);
      if (requestSeq.current !== seq) return;
      setData(result);
      setTarget(result.path || candidate || '');
    } catch (err) {
      if (requestSeq.current !== seq) return;
      setError(errorText(err, '这个文件夹打不开。'));
    } finally {
      if (requestSeq.current === seq) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void browse(initialPath);
    return () => {
      requestSeq.current += 1;
    };
  }, [browse, initialPath]);

  const directories = useMemo(
    () => (data?.entries || []).filter((entry) => entry.type === 'dir'),
    [data],
  );

  const submit = useCallback(async () => {
    if (submitting) return;
    if (mode === 'open') {
      if (!data?.path) return;
      if (!data.hasLibrary) {
        setError('这个文件夹里没有找到 library.sqlite。请进入知识库文件夹后再打开。');
        return;
      }
      setSubmitting(true);
      setError('');
      try {
        await onOpen(data.path);
        onClose();
      } catch (err) {
        setError(errorText(err, '无法打开知识库。'));
      } finally {
        setSubmitting(false);
      }
      return;
    }
    const cleanName = name.trim();
    if (!data?.path) return;
    if (!cleanName) {
      setError('请先填写知识库名称。');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      await onCreate(data.path, cleanName);
      onClose();
    } catch (err) {
      setError(errorText(err, '无法新建知识库。'));
    } finally {
      setSubmitting(false);
    }
  }, [data, mode, name, onClose, onCreate, onOpen, submitting]);

  const shortcutButtons = (meta?.shortcuts || []).map((shortcut) => (
    <button
      key={`shortcut-${shortcut.path}`}
      type="button"
      className="pdfs-kb-link-btn"
      onClick={() => void browse(shortcut.path)}
      disabled={loading || submitting}
      title={shortcut.hint || shortcut.path}
    >
      {shortcut.label}
    </button>
  ));

  const footer = (
    <div className="pdfs-kb-dialog-actions">
      <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onClose} disabled={submitting}>
        取消
      </button>
      <button
        type="button"
        className="pdfs-btn pdfs-btn-primary"
        onClick={() => void submit()}
        disabled={loading || submitting || !data?.path || (mode === 'open' ? !data.hasLibrary : !name.trim())}
      >
        {submitting ? '处理中…' : mode === 'open' ? '打开这个知识库' : '在这里新建'}
      </button>
    </div>
  );

  return (
    <DialogShell
      title={mode === 'open' ? '打开已有知识库' : '新建本地知识库'}
      icon="folderOpen"
      onClose={() => { if (!submitting) onClose(); }}
      footer={footer}
      className="pdfs-kb-folder-dialog"
      width={640}
    >
      <div className="pdfs-kb-dialog">
        <p className="pdfs-kb-dialog-lede">
          {mode === 'open'
            ? '选择一个包含 library.sqlite 的知识库文件夹。打开不会改动其中的 PDF 或摘要。'
            : '先选一个父文件夹，再给知识库起名。以后可以在同一个位置重新打开它。'}
        </p>

        <div className="pdfs-kb-path-row">
          <button
            type="button"
            className="pdfs-btn pdfs-btn-ghost pdfs-btn-small"
            disabled={!data?.parent || loading || submitting}
            onClick={() => data?.parent && void browse(data.parent)}
            title="上一级"
          >
            <Icon name="arrowUp" size={13} />上一级
          </button>
          <input
            className="pdfs-text-input pdfs-kb-path-input"
            value={target}
            onChange={(event) => setTarget(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                void browse(target);
              }
            }}
            aria-label="文件夹路径"
            spellCheck={false}
          />
          <button
            type="button"
            className="pdfs-btn pdfs-btn-ghost pdfs-btn-small"
            disabled={loading || submitting}
            onClick={() => void browse(target)}
          >
            前往
          </button>
        </div>

        {(shortcutButtons.length > 0 || (meta?.drives || []).length > 0) ? (
          <div className="pdfs-kb-shortcuts" aria-label="常用位置">
            {shortcutButtons}
            {(meta?.drives || []).map((drive) => (
              <button
                key={`drive-${drive}`}
                type="button"
                className="pdfs-kb-link-btn"
                onClick={() => void browse(drive)}
                disabled={loading || submitting}
              >
                {drive}
              </button>
            ))}
          </div>
        ) : null}

        <div className="pdfs-kb-dir-list" aria-label="子文件夹">
          {loading ? (
            <div className="pdfs-kb-dir-empty"><span className="pdfs-spinner" aria-hidden="true" />正在读取文件夹…</div>
          ) : directories.length > 0 ? (
            directories.map((entry) => (
              <button
                key={entry.path}
                type="button"
                className="pdfs-kb-dir-row"
                onClick={() => void browse(entry.path)}
                disabled={submitting}
              >
                <Icon name="folder" size={15} />
                <span>{entry.name}</span>
                <Icon name="chevronRight" size={13} />
              </button>
            ))
          ) : (
            <div className="pdfs-kb-dir-empty">这个文件夹里没有子文件夹。</div>
          )}
        </div>

        {data ? (
          <div className={`pdfs-kb-path-status${data.hasLibrary ? ' is-library' : ''}`}>
            <Icon name={data.hasLibrary ? 'check' : 'info'} size={14} />
            {data.hasLibrary
              ? '这个文件夹包含知识库，可以直接打开。'
              : mode === 'open'
                ? '这个文件夹不是知识库（未找到 library.sqlite）。'
                : '知识库将建在当前文件夹下。'}
          </div>
        ) : null}

        {mode === 'create' ? (
          <label className="pdfs-field pdfs-kb-name-field">
            <span className="pdfs-field-label">知识库名称</span>
            <input
              className="pdfs-text-input"
              value={name}
              onChange={(event) => setName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void submit();
                }
              }}
              placeholder="例如：神经免疫文献"
              maxLength={120}
              autoFocus
              disabled={submitting}
            />
          </label>
        ) : null}

        {error ? <div className="pdfs-kb-inline-error" role="alert">{error}</div> : null}
      </div>
    </DialogShell>
  );
}

export function LibraryLauncher({
  meta,
  error,
  onDismissError,
  onOpenLibrary,
  onCreateLibrary,
  onPickLocal,
}) {
  const [dialog, setDialog] = useState(null);
  const [nativeBusy, setNativeBusy] = useState('');
  const [nativeError, setNativeError] = useState('');
  const hasNativePicker = typeof window !== 'undefined'
    && typeof window.__DSH_DIRECTORY_PICKER__?.pick === 'function';

  const chooseDirectory = useCallback(async (mode) => {
    if (nativeBusy) return;
    setNativeError('');
    setNativeBusy(mode);
    try {
      const picked = await window.__DSH_DIRECTORY_PICKER__.pick();
      if (!picked) return;
      if (mode === 'create') {
        await onCreateLibrary(picked);
      } else {
        await onOpenLibrary(picked);
      }
    } catch (err) {
      setNativeError(errorText(err, mode === 'create' ? '无法创建知识库。' : '无法打开知识库。'));
    } finally {
      setNativeBusy('');
    }
  }, [nativeBusy, onCreateLibrary, onOpenLibrary]);

  const openDialog = (mode) => {
    setNativeError('');
    if (hasNativePicker) {
      void chooseDirectory(mode);
    } else {
      setDialog(mode);
    }
  };

  return (
    <section className="pdfs-welcome pdfs-kb-home">
      <div className="pdfs-kb-home-inner">
        <div className="pdfs-kb-home-copy">
          <span className="pdfs-eyebrow"><span className="pdfs-eyebrow-dot" />文献知识库</span>
          <h1>把文献收进<br /><em>你的知识库。</em></h1>
          <p className="pdfs-welcome-lede">
            固定每次阅读的概述，按标题、作者、摘要与标签检索。
            知识库、PDF 和阅读轨迹都保存在本机。
          </p>
          <div className="pdfs-welcome-actions">
            <button type="button" className="pdfs-btn pdfs-btn-primary pdfs-btn-large"
              onClick={() => openDialog('create')} disabled={Boolean(nativeBusy)}>
              <Icon name="plus" size={16} />{nativeBusy === 'create' ? '正在打开文件夹…' : '新建知识库'}
            </button>
            <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-large"
              onClick={() => openDialog('open')} disabled={Boolean(nativeBusy)}>
              <Icon name="folderOpen" size={16} />{nativeBusy === 'open' ? '正在打开文件夹…' : '打开知识库'}
            </button>
            <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-large" onClick={onPickLocal} disabled={Boolean(nativeBusy)}>
              <Icon name="file" size={16} />直接打开 PDF
            </button>
          </div>
          <p className="pdfs-welcome-drop-hint">
            直接打开会创建临时知识库，用于本次阅读；关闭页面后自动删除。
          </p>
          {error ? (
            <div className="pdfs-welcome-error" role="alert">
              <Icon name="alert" size={15} />
              <span>{error}</span>
              <button type="button" className="pdfs-icon-btn" onClick={onDismissError} aria-label="关闭提示">
                <Icon name="x" size={14} />
              </button>
            </div>
          ) : null}
          {nativeError ? (
            <div className="pdfs-welcome-error" role="alert">
              <Icon name="alert" size={15} />
              <span>{nativeError}</span>
              <button type="button" className="pdfs-icon-btn" onClick={() => setNativeError('')} aria-label="关闭提示">
                <Icon name="x" size={14} />
              </button>
            </div>
          ) : null}
          {hasNativePicker ? (
            <p className="pdfs-welcome-drop-hint">
              新建时会打开 Windows 文件夹窗口；请先新建并命名一个文件夹，再选中它作为知识库。
            </p>
          ) : null}
        </div>
        <div className="pdfs-kb-home-art" aria-hidden="true">
          <div className="pdfs-kb-art-card pdfs-kb-art-card-back">
            <span className="pdfs-kb-art-kicker">LOCAL · SQLITE</span>
            <strong>不只是一个 PDF 阅读器</strong>
            <div className="pdfs-kb-art-bar" />
            <div className="pdfs-kb-art-bar is-short" />
          </div>
          <div className="pdfs-kb-art-card pdfs-kb-art-card-front">
            <span className="pdfs-kb-art-kicker">文献库</span>
            <strong>每一篇，都有归档的概述。</strong>
            <div className="pdfs-kb-art-row"><span>标题 · 作者</span><i>可检索</i></div>
            <div className="pdfs-kb-art-row"><span>文章总结</span><i>不重复生成</i></div>
            <div className="pdfs-kb-art-row"><span>标签与收藏</span><i>保存在本机</i></div>
          </div>
        </div>
      </div>
      <div className="pdfs-kb-home-features">
        <div><Icon name="shield" size={17} /><span><strong>本地优先</strong>SQLite 与 PDF 不离开电脑</span></div>
        <div><Icon name="message" size={17} /><span><strong>文章总结</strong>再次打开直接显示，可手动重生成</span></div>
        <div><Icon name="stack" size={17} /><span><strong>快速找回</strong>标题、作者、摘要、标签统一检索</span></div>
      </div>
      {dialog && !hasNativePicker ? (
        <LibraryFolderDialog
          mode={dialog}
          meta={meta}
          onClose={() => setDialog(null)}
          onOpen={onOpenLibrary}
          onCreate={onCreateLibrary}
        />
      ) : null}
    </section>
  );
}

function DocumentMetaDialog({ libraryId, document, onClose, onChanged }) {
  const [title, setTitle] = useState(document.title || '');
  const [authors, setAuthors] = useState(document.authors || '');
  const [tags, setTags] = useState(document.tags || []);
  const [tagInput, setTagInput] = useState('');
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const addTag = useCallback(async () => {
    const value = tagInput.trim();
    if (!value || busy) return;
    setBusy('tag-add');
    setError('');
    try {
      const result = await libraryFetch('/libraries/tag', jsonOptions('POST', {
        id: libraryId,
        documentId: document.id,
        name: value,
      }));
      setTags(result.tags || []);
      setTagInput('');
      onChanged();
    } catch (err) {
      setError(errorText(err, '无法添加标签。'));
    } finally {
      setBusy('');
    }
  }, [busy, document.id, libraryId, onChanged, tagInput]);

  const removeTag = useCallback(async (name) => {
    if (busy) return;
    setBusy('tag-remove');
    setError('');
    try {
      const result = await libraryFetch(
        `/libraries/tag?id=${encodeURIComponent(libraryId)}&documentId=${encodeURIComponent(document.id)}&name=${encodeURIComponent(name)}`,
        { method: 'DELETE' },
      );
      setTags(result.tags || []);
      onChanged();
    } catch (err) {
      setError(errorText(err, '无法移除标签。'));
    } finally {
      setBusy('');
    }
  }, [busy, document.id, libraryId, onChanged]);

  const save = useCallback(async () => {
    if (busy) return;
    setBusy('save');
    setError('');
    try {
      await libraryFetch('/libraries/document', jsonOptions('PATCH', {
        id: libraryId,
        documentId: document.id,
        title,
        authors,
      }));
      onChanged();
      onClose();
    } catch (err) {
      setError(errorText(err, '无法保存文献信息。'));
    } finally {
      setBusy('');
    }
  }, [authors, busy, document.id, libraryId, onChanged, onClose, title]);

  const footer = (
    <div className="pdfs-kb-dialog-actions">
      <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onClose} disabled={Boolean(busy)}>取消</button>
      <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={() => void save()} disabled={Boolean(busy)}>
        {busy === 'save' ? '保存中…' : '保存并关闭'}
      </button>
    </div>
  );

  return (
    <DialogShell
      title="文献信息"
      icon="file"
      onClose={() => { if (!busy) onClose(); }}
      footer={footer}
      className="pdfs-kb-meta-dialog-shell"
      width={560}
    >
      <div className="pdfs-kb-meta-dialog">
        <p className="pdfs-kb-dialog-lede">修改只写入知识库的元数据，不会改写 PDF 原文件。</p>
        <label className="pdfs-field">
          <span className="pdfs-field-label">标题</span>
          <input
            className="pdfs-text-input"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={1000}
            placeholder="例如：Engineered AAVs for…"
            autoFocus
            disabled={Boolean(busy)}
          />
        </label>
        <label className="pdfs-field">
          <span className="pdfs-field-label">作者</span>
          <input
            className="pdfs-text-input"
            value={authors}
            onChange={(event) => setAuthors(event.target.value)}
            maxLength={1200}
            placeholder="例如：Xinhong Chen, Viviana Gradinaru"
            disabled={Boolean(busy)}
          />
        </label>
        <div className="pdfs-field">
          <span className="pdfs-field-label">标签</span>
          <div className="pdfs-kb-edit-tags">
            {tags.length ? tags.map((tag) => (
              <span key={tag} className="pdfs-kb-edit-tag">
                {tag}
                <button
                  type="button"
                  onClick={() => void removeTag(tag)}
                  disabled={Boolean(busy)}
                  aria-label={`移除标签 ${tag}`}
                >
                  ×
                </button>
              </span>
            )) : <span className="pdfs-kb-muted">还没有标签。</span>}
          </div>
          <div className="pdfs-kb-tag-add-row">
            <input
              className="pdfs-text-input"
              value={tagInput}
              onChange={(event) => setTagInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  void addTag();
                }
              }}
              placeholder="输入标签后添加，例如：神经免疫"
              maxLength={80}
              disabled={Boolean(busy)}
            />
            <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" onClick={() => void addTag()} disabled={Boolean(busy) || !tagInput.trim()}>
              添加标签
            </button>
          </div>
          <p className="pdfs-field-note">标签会立即保存；标题和作者在点击“保存并关闭”后保存。</p>
        </div>
        <div className="pdfs-kb-original-file">
          {document.hasPdf
            ? `原始文件：${document.originalName}`
            : document.source === 'citation'
              ? '引用记录：暂无关联的 PDF 文件。'
              : `知识库文件：${document.originalName || document.title || '未命名文件'}`}
        </div>
        {error ? <div className="pdfs-kb-inline-error" role="alert">{error}</div> : null}
      </div>
    </DialogShell>
  );
}

export function LibraryWorkspace({
  library,
  revision = 0,
  summaryJobs = {},
  agentHost,
  onEnsureSummary,
  onCloseLibrary,
  onOpenDocument,
  onImportLocal,
  onChanged,
}) {
  const [documents, setDocuments] = useState([]);
  const [tags, setTags] = useState([]);
  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState('');
  const [groups, setGroups] = useState([]);
  const [allCount, setAllCount] = useState(0);
  const [unassignedCount, setUnassignedCount] = useState(0);
  const [activeGroup, setActiveGroup] = useState('all');
  const [groupSessionGenerations, setGroupSessionGenerations] = useState(readGroupSessionGenerations);
  const [newGroupName, setNewGroupName] = useState('');
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [editingDoc, setEditingDoc] = useState(null);
  const [editingMarkdown, setEditingMarkdown] = useState(null);
  const [showMarkdownView, setShowMarkdownView] = useState(false);
  const [workingId, setWorkingId] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [detailSummary, setDetailSummary] = useState({ status: 'idle', text: '', model: '', error: '' });
  const [lookupState, setLookupState] = useState({ status: 'idle', message: '' });
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(560);
  const autoPipelineIds = useRef(new Set());
  const listScrollRef = useRef(null);
  const attachInputRef = useRef(null);
  const attachTargetRef = useRef(null);
  const loadMoreLockRef = useRef(false);
  const PAGE_SIZE = 25;
  const ROW_HEIGHT = 114;

  const selectedDoc = useMemo(
    () => documents.find((document) => document.id === selectedId) || null,
    [documents, selectedId],
  );
  const selectedSummaryStatus = selectedDoc
    ? summaryJobs[`${library.id}:${selectedDoc.id}`]?.status || ''
    : '';
  const groupChatEnabled = Boolean(
    agentHost?.workspaceId && typeof agentHost.connectAgentSession === 'function',
  );
  const groupSessionScope = `${library.id}:${activeGroup}`;
  const groupSessionGeneration = Number(groupSessionGenerations[groupSessionScope]) || 0;
  const groupAgentSessionId = useMemo(() => {
    const clean = (value) => String(value).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'x';
    const base = `pdfkb-group-${clean(library.id)}-${clean(activeGroup)}`;
    return groupSessionGeneration > 0 ? `${base}-g${groupSessionGeneration + 1}` : base;
  }, [activeGroup, groupSessionGeneration, library.id]);
  const startNewGroupAgentSession = useCallback(() => {
    const current = readGroupSessionGenerations();
    const next = { ...current, [groupSessionScope]: (Number(current[groupSessionScope]) || 0) + 1 };
    try {
      window.localStorage.setItem(GROUP_SESSION_GENERATIONS_KEY, JSON.stringify(next));
    } catch {
      // Storage can be unavailable in a sandboxed host; the new session still works in memory.
    }
    setGroupSessionGenerations(next);
  }, [groupSessionScope]);
  const activeGroupLabel = activeGroup === 'all'
    ? '全部文献'
    : activeGroup === 'none'
      ? '未分组'
      : (groups.find((group) => String(group.id) === activeGroup)?.name || '当前分组');
  const activeGroupCount = activeGroup === 'all'
    ? allCount
    : activeGroup === 'none'
      ? unassignedCount
      : (Number(groups.find((group) => String(group.id) === activeGroup)?.count) || total);

  const reload = useCallback(() => {
    setPage(1);
    setDocuments([]);
    setScrollTop(0);
    setRefreshTick((value) => value + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const delay = query ? 180 : 0;
    if (page > 1) setLoadingMore(true);
    const timer = window.setTimeout(async () => {
      setLoading(true);
      setError('');
      try {
        const documentParams = new URLSearchParams({
          id: library.id,
          q: query,
          tag: activeTag,
          groupId: activeGroup,
          page: String(page),
          pageSize: String(PAGE_SIZE),
        });
        const [documentResult, tagResult, groupResult] = await Promise.all([
          libraryFetch(`/libraries/documents?${documentParams.toString()}`),
          libraryFetch(`/libraries/tags?id=${encodeURIComponent(library.id)}`),
          libraryFetch(`/libraries/groups?id=${encodeURIComponent(library.id)}`),
        ]);
        if (!active) return;
        const nextDocuments = documentResult.documents || [];
        setDocuments((previous) => (
          page === 1
            ? nextDocuments
            : [...previous, ...nextDocuments.filter((item) => !previous.some((entry) => entry.id === item.id))]
        ));
        setTotal(Number(documentResult.total) || 0);
        setHasMore(Boolean(documentResult.hasMore));
        setTags(tagResult.tags || []);
        setGroups(groupResult.groups || []);
        setAllCount(Number(groupResult.total) || 0);
        setUnassignedCount(Number(groupResult.unassignedCount) || 0);
      } catch (err) {
        if (!active) return;
        setError(errorText(err, '无法读取知识库。'));
      } finally {
        loadMoreLockRef.current = false;
        if (active) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    }, delay);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [activeGroup, activeTag, library.id, page, query, refreshTick, revision]);

  useEffect(() => {
    // Only a library switch resets the list. Background metadata/summary
    // completions bump `revision`; resetting then would send the reader back
    // to the first page every time one of hundreds of jobs finishes.
    setDocuments([]);
    setPage(1);
    setScrollTop(0);
    loadMoreLockRef.current = false;
    autoPipelineIds.current.clear();
  }, [library.id]);

  useEffect(() => {
    const node = listScrollRef.current;
    if (!node) return undefined;
    const measure = () => setViewportHeight(node.clientHeight || 560);
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [documents.length, loading, selectedId]);

  useEffect(() => {
    let active = true;
    if (!selectedDoc) {
      setDetailSummary({ status: 'idle', text: '', model: '', error: '' });
      return () => { active = false; };
    }
    const summaryAvailable = Boolean(selectedDoc.hasSummary) || selectedSummaryStatus === 'success';
    if (!summaryAvailable) {
      setDetailSummary({ status: 'none', text: '', model: '', error: '' });
      return () => { active = false; };
    }
    setDetailSummary({ status: 'loading', text: '', model: '', error: '' });
    libraryFetch(`/libraries/summary?id=${encodeURIComponent(library.id)}&documentId=${encodeURIComponent(selectedDoc.id)}`)
      .then((result) => {
        if (!active) return;
        if (result.summary?.text) {
          setDetailSummary({
            status: 'success',
            text: result.summary.text,
            model: result.summary.model || '',
            error: '',
          });
        } else {
          setDetailSummary({ status: 'none', text: '', model: '', error: '' });
        }
      })
      .catch((err) => {
        if (active) setDetailSummary({ status: 'error', text: '', model: '', error: errorText(err, '无法读取文章总结。') });
      });
    return () => { active = false; };
  }, [library.id, refreshTick, selectedDoc?.hasSummary, selectedDoc?.id, selectedSummaryStatus]);

  useEffect(() => {
    if (!onEnsureSummary) return;
    let active = true;
    void libraryFetch(`/libraries/work-queue?id=${encodeURIComponent(library.id)}`)
      .then((result) => {
        if (!active) return;
        for (const document of result.documents || []) {
          const isBibliographic = document.source === 'pdf' || document.source === 'citation';
          const isIdentifiedFile = (document.source === 'markdown' || document.source === 'file')
            && Boolean(document.doi || document.pmid);
          if (!isBibliographic && !isIdentifiedFile) continue;
          const needsLookup = !document.metadataCheckedAt && (
            !document.pmid || !document.authors || !document.journal
            || !document.publicationDate || !document.doi || !document.hasAbstract
          );
          const needsSummary = document.hasPdf !== false && !document.hasSummary;
          if (!needsLookup && !needsSummary) continue;
          if (autoPipelineIds.current.has(document.id)) continue;
          autoPipelineIds.current.add(document.id);
          void onEnsureSummary(library.id, document);
        }
      })
      .catch((err) => console.warn('[PDF Studio] 无法读取自动任务队列：', err));
    return () => { active = false; };
  }, [library.id, onEnsureSummary, refreshTick]);

  const handleDocumentChanged = useCallback(() => {
    reload();
    onChanged?.();
  }, [onChanged, reload]);

  const chooseAttachPdf = useCallback((document) => {
    if (workingId || !document || document.hasPdf !== false) return;
    attachTargetRef.current = document.id;
    if (attachInputRef.current) {
      attachInputRef.current.value = '';
      attachInputRef.current.click();
    }
  }, [workingId]);

  const handleAttachPdfFile = useCallback(async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    const targetId = attachTargetRef.current;
    attachTargetRef.current = null;
    if (!file || !targetId) return;
    if (!/\.pdf$/i.test(file.name || '') && file.type !== 'application/pdf') {
      setError('请选择 PDF 文件（.pdf）。');
      return;
    }
    setWorkingId(`attach:${targetId}`);
    setError('');
    try {
      const query = new URLSearchParams({
        id: library.id,
        documentId: targetId,
        filename: file.name || '未命名.pdf',
      });
      const response = await fetch(`${API_ROOT}/libraries/attach-pdf?${query.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': file.type || 'application/pdf' },
        body: await file.arrayBuffer(),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || !body.ok || !body.document) {
        throw new Error(body.error || `添加 PDF 失败（HTTP ${response.status}）。`);
      }
      const updated = body.document;
      setDocuments((previous) => previous.map((item) => (
        item.id === targetId ? { ...item, ...updated } : item
      )));
      if (updated.hasSummary !== true) {
        void onEnsureSummary?.(library.id, updated);
      }
      onChanged?.();
    } catch (err) {
      setError(errorText(err, '无法为这条引文添加 PDF。'));
    } finally {
      setWorkingId('');
    }
  }, [library.id, onChanged, onEnsureSummary]);

  const openDocument = useCallback(async (document, options = {}) => {
    if (workingId) return;
    if (document.source === 'markdown') {
      setSelectedId(null);
      setEditingMarkdown(document);
      setShowMarkdownView(true);
      return;
    }
    setWorkingId(document.id);
    setError('');
    try {
      await onOpenDocument(document, options);
    } catch (err) {
      setError(errorText(err, '无法打开这篇文献。'));
    } finally {
      setWorkingId('');
    }
  }, [onOpenDocument, workingId]);

  const openRagSource = useCallback((source) => {
    const documentId = String(source?.documentId || '');
    if (!documentId) return;
    const document = documents.find((item) => item.id === documentId) || {
      id: documentId,
      title: source.title || '未命名文献',
    };
    void openDocument(document, { initialPage: source.pageStart });
  }, [documents, openDocument]);

  const closeLibrary = useCallback(async () => {
    if (workingId) return;
    setWorkingId('library');
    setError('');
    try {
      await onCloseLibrary();
      // When the library is showing the group chat (not a selected document),
      // closing the library also retires that group conversation. The host
      // drops the library handle here, so reopening the folder gets a new
      // library id and therefore fresh group session ids.
      if (!selectedDoc && groupChatEnabled) {
        await agentHost.archiveAgentSession?.(groupAgentSessionId);
      }
    } catch (err) {
      setError(errorText(err, '无法关闭知识库。'));
    } finally {
      setWorkingId('');
    }
  }, [
    agentHost,
    groupAgentSessionId,
    groupChatEnabled,
    onCloseLibrary,
    selectedDoc,
    workingId,
  ]);

  const resetList = useCallback(() => {
    loadMoreLockRef.current = false;
    setPage(1);
    setDocuments([]);
    setTotal(0);
    setHasMore(false);
    setScrollTop(0);
    setLoading(true);
    setLoadingMore(false);
  }, []);

  const changeFilter = useCallback((setter, value) => {
    setter(value);
    setSelectedId(null);
    resetList();
  }, [resetList]);

  const createGroup = useCallback(async () => {
    const name = newGroupName.trim();
    if (!name || workingId) return;
    setWorkingId('group');
    setError('');
    try {
      await libraryFetch('/libraries/groups', jsonOptions('POST', { id: library.id, name }));
      setNewGroupName('');
      reload();
    } catch (err) {
      setError(errorText(err, '无法新建分组。'));
    } finally {
      setWorkingId('');
    }
  }, [library.id, newGroupName, reload, workingId]);

  const assignGroup = useCallback(async (document, rawValue) => {
    const currentIds = (document.groups || []).map((group) => Number(group.id));
    const targetId = rawValue ? Number(rawValue) : null;
    setError('');
    try {
      for (const groupId of currentIds) {
        if (groupId === targetId) continue;
        const query = new URLSearchParams({ id: library.id, documentId: document.id, groupId: String(groupId) });
        await libraryFetch(`/libraries/document-groups?${query.toString()}`, { method: 'DELETE' });
      }
      if (targetId !== null && !currentIds.includes(targetId)) {
        await libraryFetch('/libraries/document-groups', jsonOptions('POST', {
          id: library.id,
          documentId: document.id,
          groupId: targetId,
        }));
      }
      reload();
    } catch (err) {
      setError(errorText(err, '无法修改分组。'));
    }
  }, [library.id, reload]);

  const handleListScroll = useCallback((event) => {
    const node = event.currentTarget;
    setScrollTop(node.scrollTop);
    if (node.scrollTop + node.clientHeight >= node.scrollHeight - ROW_HEIGHT * 2) {
      if (hasMore && !loading && !loadingMore && !loadMoreLockRef.current) {
        loadMoreLockRef.current = true;
        setPage((value) => value + 1);
      }
    }
  }, [ROW_HEIGHT, hasMore, loading, loadingMore]);

  const virtualStart = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - 4);
  const virtualEnd = Math.min(documents.length, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + 4);
  const visibleDocuments = documents.slice(virtualStart, virtualEnd);

  const selectedSummaryKey = selectedDoc ? `${library.id}:${selectedDoc.id}` : '';
  const selectedSummaryJob = selectedSummaryKey ? summaryJobs[selectedSummaryKey] : null;
  let generatingSummaryCount = 0;
  let queuedSummaryCount = 0;
  for (const [key, job] of Object.entries(summaryJobs)) {
    if (!key.startsWith(`${library.id}:`)) continue;
    if (job?.status === 'loading') generatingSummaryCount += 1;
    if (job?.status === 'queued') queuedSummaryCount += 1;
  }
  let panelSummaryState = detailSummary;
  if (selectedDoc && !selectedDoc.hasSummary && detailSummary.status !== 'success') {
    if (selectedSummaryJob?.status === 'queued') {
      panelSummaryState = { status: 'queued', text: '', model: '', error: '', background: true };
    } else if (selectedSummaryJob?.status === 'loading') {
      panelSummaryState = { status: 'loading', text: '', model: '', error: '', background: true };
    } else if (selectedSummaryJob?.status === 'error') {
      panelSummaryState = {
        status: 'error',
        text: '',
        model: '',
        error: selectedSummaryJob.message || '自动生成文章总结失败，请重试。',
      };
    }
  }

  return (
    <>
    <div className="pdfs-view-slot" hidden={Boolean(editingMarkdown) && showMarkdownView}>
    <main className="pdfs-kb" aria-label="文献知识库">
      <input
        ref={attachInputRef}
        type="file"
        accept=".pdf,application/pdf"
        className="pdfs-kb-attach-pdf-input pdfs-visually-hidden"
        aria-label="选择要补挂的 PDF 文件"
        onChange={(event) => void handleAttachPdfFile(event)}
      />
      <header className="pdfs-kb-toolbar">
        <div className="pdfs-brand">
          <span className="pdfs-brand-mark"><Icon name="file" size={18} /></span>
          <span className="pdfs-brand-name">文献知识库</span>
        </div>
        <div className="pdfs-kb-library-identity">
          <span className={`pdfs-kb-kind${library.kind === 'temporary' ? ' is-temp' : ''}`}>
            {library.kind === 'temporary' ? '临时知识库' : '本地知识库'}
          </span>
          <strong>{library.name}</strong>
          <span className="pdfs-kb-path-label" title={library.path}>{library.path}</span>
        </div>
        <div className="pdfs-kb-toolbar-actions">
          <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={onImportLocal} disabled={Boolean(workingId)}>
            <Icon name="plus" size={15} />导入文件
          </button>
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => void closeLibrary()} disabled={Boolean(workingId)}>
            {workingId === 'library' ? '正在关闭…' : '关闭知识库'}
          </button>
        </div>
      </header>

      <section className="pdfs-kb-searchbar" aria-label="检索和筛选">
        <label className="pdfs-kb-search">
          <Icon name="file" size={15} />
          <input
            type="search"
            value={query}
            onChange={(event) => changeFilter(setQuery, event.target.value)}
            placeholder="检索文件名、标题、作者、摘要、标签或 DOI"
            aria-label="检索知识库"
            spellCheck={false}
          />
          {query ? (
            <button type="button" onClick={() => changeFilter(setQuery, '')} aria-label="清空检索">×</button>
          ) : null}
        </label>
        <div className="pdfs-kb-tag-filter" aria-label="按标签筛选">
          <button
            type="button"
            className={`pdfs-kb-filter-chip${activeTag ? '' : ' is-active'}`}
            onClick={() => changeFilter(setActiveTag, '')}
          >
            全部
          </button>
          {tags.map((tag) => (
            <button
              key={tag.name}
              type="button"
              className={`pdfs-kb-filter-chip${activeTag === tag.name ? ' is-active' : ''}`}
              onClick={() => changeFilter(setActiveTag, activeTag === tag.name ? '' : tag.name)}
            >
              {tag.name}<span>{tag.count}</span>
            </button>
          ))}
        </div>
      </section>

      {error ? (
        <div className="pdfs-kb-error" role="alert">
          <span><Icon name="alert" size={15} />{error}</span>
          <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" onClick={reload}>重新载入</button>
        </div>
      ) : null}

      <div className={`pdfs-kb-body${selectedDoc ? ' has-detail' : groupChatEnabled ? ' has-group-chat' : ''}`}>
      <aside className="pdfs-kb-groups" aria-label="知识库分组">
        <div className="pdfs-kb-groups-head">
          <h2>分组</h2>
          <span>{total} 条</span>
        </div>
        <div className="pdfs-kb-group-list">
          <button
            type="button"
            className={`pdfs-kb-group-item${activeGroup === 'all' ? ' is-active' : ''}`}
            onClick={() => changeFilter(setActiveGroup, 'all')}
          >
            <span>全部文献</span><span>{allCount}</span>
          </button>
          <button
            type="button"
            className={`pdfs-kb-group-item${activeGroup === 'none' ? ' is-active' : ''}`}
            onClick={() => changeFilter(setActiveGroup, 'none')}
          >
            <span>未分组</span><span>{unassignedCount}</span>
          </button>
          {groups.map((group) => (
            <button
              key={group.id}
              type="button"
              className={`pdfs-kb-group-item${activeGroup === String(group.id) ? ' is-active' : ''}`}
              onClick={() => changeFilter(setActiveGroup, String(group.id))}
            >
              <span>{group.name}</span><span>{group.count}</span>
            </button>
          ))}
        </div>
        <form
          className="pdfs-kb-group-create"
          onSubmit={(event) => { event.preventDefault(); void createGroup(); }}
        >
          <input
            value={newGroupName}
            onChange={(event) => setNewGroupName(event.target.value)}
            placeholder="新建分组"
            aria-label="新分组名称"
            maxLength={64}
            disabled={workingId === 'group'}
          />
          <button type="submit" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" disabled={!newGroupName.trim() || workingId === 'group'}>
            新建
          </button>
        </form>
      </aside>
      <section className="pdfs-kb-results" aria-live="polite">
        <div className="pdfs-kb-results-head">
          <div>
            <h2>{query || activeTag ? '检索结果' : '我的文件'}</h2>
            <p>
              {loading && documents.length === 0 ? '正在读取…' : `${total} 个文件 · 已加载 ${documents.length} 条`}
              {activeTag ? ` · 标签「${activeTag}」` : ''}
              {activeGroup !== 'all' ? ` · 分组「${activeGroup === 'none' ? '未分组' : (groups.find((group) => String(group.id) === activeGroup)?.name || '')}」` : ''}
              {generatingSummaryCount || queuedSummaryCount ? (
                <> · 自动补全/总结：{generatingSummaryCount} 篇进行中{queuedSummaryCount ? `，${queuedSummaryCount} 篇排队` : ''}</>
              ) : null}
            </p>
          </div>
          {library.kind === 'temporary' ? (
            <span className="pdfs-kb-temp-note">临时库只在本次页面会话中保留，页面关闭后自动删除。</span>
          ) : (
            <span className="pdfs-kb-temp-note">来源：{library.path}{library.path.includes('\\') ? '\\' : '/'}library.sqlite</span>
          )}
        </div>

        {loading && documents.length === 0 ? (
          <div className="pdfs-kb-loading"><span className="pdfs-spinner" aria-hidden="true" />正在读取知识库…</div>
        ) : documents.length === 0 ? (
          <div className="pdfs-kb-empty">
            <span className="pdfs-kb-empty-icon"><Icon name={query || activeTag || activeGroup !== 'all' ? 'file' : 'stack'} size={30} /></span>
            <h3>{query || activeTag || activeGroup !== 'all' ? '没有符合条件的文件' : '知识库里还没有文件'}</h3>
            <p>
              {query || activeTag || activeGroup !== 'all'
                ? '可以换一个关键词，或者清空筛选条件再试一次。'
                : '导入 PDF、Markdown、Word、Excel，或 PubMed / 文献管理工具导出的引用文件。原件、标题、标签都保存在这个知识库里。'}
            </p>
            {query || activeTag || activeGroup !== 'all' ? (
              <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={() => {
                setQuery('');
                setActiveTag('');
                setActiveGroup('all');
                setSelectedId(null);
                resetList();
              }}>
                清空筛选条件
              </button>
            ) : (
              <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={onImportLocal}>
                <Icon name="plus" size={15} />导入第一个文件
              </button>
            )}
          </div>
        ) : (
          <>
          <div className="pdfs-kb-list-scroll" ref={listScrollRef} onScroll={handleListScroll}>
            <div className="pdfs-kb-list-inner" style={{ height: documents.length * ROW_HEIGHT }}>
            {visibleDocuments.map((document, localIndex) => {
              const rowIndex = virtualStart + localIndex;
              const missingPdf = document.hasPdf === false;
              const isCitation = document.source === 'citation';
              const isMarkdown = document.source === 'markdown';
              const isBibliographic = document.source === 'pdf' || isCitation;
              const selected = selectedId === document.id;
              const summaryJob = summaryJobs[`${library.id}:${document.id}`];
              const summaryAvailable = Boolean(document.hasSummary) || summaryJob?.status === 'success';
              const summaryBadge = isCitation
                ? '仅引用记录'
                : !isBibliographic
                  ? (isMarkdown ? 'Markdown 笔记' : '知识库文件')
                  : summaryAvailable
                    ? '已有文章总结'
                    : summaryJob?.status === 'loading'
                      ? '正在自动补全/总结…'
                      : summaryJob?.status === 'queued'
                        ? '排队等待生成…'
                      : summaryJob?.status === 'error'
                        ? '文章总结生成失败'
                        : '尚未生成文章总结';
              return (
                <article
                  key={document.id}
                  style={{ position: 'absolute', top: rowIndex * ROW_HEIGHT, left: 0, right: 0, height: ROW_HEIGHT - 8 }}
                  className={`pdfs-kb-card pdfs-kb-row${isCitation ? ' is-citation' : ''}${selected ? ' is-selected' : ''}`}
                  onClick={(event) => {
                    if (event.target.closest('button')) return;
                    setSelectedId(document.id);
                  }}
                >
                  <span className="pdfs-kb-card-icon pdfs-kb-row-icon"><Icon name="file" size={18} /></span>
                  <div className="pdfs-kb-row-main">
                    <button
                      type="button"
                      className="pdfs-kb-card-title"
                      onClick={() => setSelectedId(document.id)}
                      disabled={Boolean(workingId)}
                      title="查看文献详情"
                      aria-pressed={selected}
                    >
                      {document.title || document.originalName || '未命名文献'}
                    </button>
                    <p className="pdfs-kb-card-authors">
                      {isBibliographic ? (document.authors || '作者待补充') : (document.mimeType || (isMarkdown ? 'Markdown 笔记' : '知识库文件'))}
                    </p>
                    <div className="pdfs-kb-card-meta">
                      {document.journal ? <span>{document.journal}</span> : null}
                      {document.publicationDate ? <span>{document.publicationDate}</span> : null}
                      {document.doi ? <span>DOI {document.doi}</span> : null}
                      {!missingPdf && document.pageCount ? <span>{document.pageCount} 页</span> : null}
                      {document.addedAt ? <span>收录于 {formatDate(document.addedAt)}</span> : null}
                      {isCitation ? (
                        <span className="pdfs-kb-missing-pdf-box">
                          <Icon name="file" size={12} /><span>仅引用记录，暂无 PDF 文件</span>
                        </span>
                      ) : null}
                      <div className="pdfs-kb-card-tags">
                        {document.tags?.length ? document.tags.map((tag) => (
                          <span key={tag} className="pdfs-kb-card-tag">{tag}</span>
                        )) : <span className="pdfs-kb-muted">暂无标签</span>}
                      </div>
                    </div>
                  </div>
                  <div className="pdfs-kb-row-side">
                    <span className={`pdfs-kb-summary-badge${summaryAvailable ? ' is-ready' : ''}`}>
                      <Icon name={summaryAvailable ? 'check' : 'message'} size={12} /> 
                      {summaryBadge}
                    </span>
                    <select
                      className="pdfs-kb-row-group-select"
                      aria-label={`为 ${document.title || document.originalName || '文件'} 选择分组`}
                      value={document.groups?.length ? String(document.groups[0].id) : ''}
                      onChange={(event) => void assignGroup(document, event.target.value)}
                      onClick={(event) => event.stopPropagation()}
                    >
                      <option value="">未分组</option>
                      {groups.map((group) => (
                        <option key={group.id} value={String(group.id)}>{group.name}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="pdfs-btn pdfs-btn-primary pdfs-btn-small"
                      onClick={() => setSelectedId(document.id)}
                      disabled={Boolean(workingId)}
                    >
                      {selected ? '查看详情中' : '查看详情'}
                    </button>
                  </div>
                </article>
              );
            })}
            </div>
          </div>
          <div className="pdfs-kb-list-foot">
            {loadingMore
              ? <><span className="pdfs-spinner" aria-hidden="true" />正在加载下一页…</>
              : hasMore
                ? `已加载 ${documents.length} / ${total} 条 · 向下滚动加载更多`
                : `已加载全部 ${documents.length} 条`}
          </div>
          </>
        )}
      </section>

      {selectedDoc ? (
        <DocumentDetailPanel
          document={selectedDoc}
          summaryState={panelSummaryState}
          lookupState={lookupState.documentId === selectedDoc.id ? lookupState : { status: 'idle', message: '' }}
          working={workingId === selectedDoc.id}
          attaching={workingId === `attach:${selectedDoc.id}`}
          onClose={() => setSelectedId(null)}
          onOpen={() => void openDocument(selectedDoc)}
          onEdit={() => setEditingDoc(selectedDoc)}
          onAttachPdf={() => chooseAttachPdf(selectedDoc)}
          onRetrySummary={() => {
            void onEnsureSummary?.(library.id, selectedDoc);
          }}
        />
      ) : groupChatEnabled ? (
        <GroupAgentDock
          key={`${library.id}:${activeGroup}`}
          host={agentHost}
          sessionId={groupAgentSessionId}
          libraryId={library.id}
          groupId={activeGroup}
          groupLabel={activeGroupLabel}
          documentCount={activeGroupCount}
          revision={revision}
          onOpenSource={openRagSource}
          onNewConversation={startNewGroupAgentSession}
        />
      ) : null}
      </div>

      {editingDoc ? (
        <DocumentMetaDialog
          libraryId={library.id}
          document={editingDoc}
          onClose={() => setEditingDoc(null)}
          onChanged={handleDocumentChanged}
        />
      ) : null}
    </main>
    </div>

    {editingMarkdown ? (
      <div className="pdfs-view-slot" hidden={!showMarkdownView}>
        <MarkdownEditor
          key={`${library.id}:${editingMarkdown.id}`}
          library={library}
          document={editingMarkdown}
          onBack={() => setShowMarkdownView(false)}
          onClose={() => { setShowMarkdownView(false); setEditingMarkdown(null); onChanged?.(); reload(); }}
          onSaved={onChanged}
        />
      </div>
    ) : null}
    </>
  );
}
