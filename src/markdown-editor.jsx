import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Icon from './icons.jsx';
import { MarkdownView } from './markdown-preview.jsx';

const API_ROOT = '/api/pdf-studio';
const AUTOSAVE_DELAY = 900;

function errorText(error, fallback = '操作没有完成，请重试。') {
  return String(error?.message || error || fallback);
}

/**
 * A small, self-contained Markdown editor for notes stored inside a PDF
 * knowledge library. The canonical copy is the .md file on disk; the database
 * row only carries its title, metadata and search/index data.
 */
export default function MarkdownEditor({ library, document, onClose, onBack, onSaved }) {
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState('split');
  const [reloadToken, setReloadToken] = useState(0);
  const textareaRef = useRef(null);
  const savingRef = useRef(false);
  const failedContentRef = useRef(null);
  const mountedRef = useRef(true);

  const query = useMemo(() => new URLSearchParams({ id: library.id, documentId: document.id }), [library.id, document.id]);
  const dirty = content !== savedContent;
  const fileLabel = document.originalName || document.title || '未命名.md';

  useEffect(() => () => { mountedRef.current = false; }, []);

  useEffect(() => {
    let active = true;
    mountedRef.current = true;
    setLoading(true);
    setError('');
    setNotice('');
    setContent('');
    setSavedContent('');
    failedContentRef.current = null;
    fetch(`${API_ROOT}/libraries/file-text?${query.toString()}`, { cache: 'no-store' })
      .then(async (response) => {
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) throw new Error(payload.error || `无法读取 Markdown（HTTP ${response.status}）。`);
        return payload;
      })
      .then((payload) => {
        if (!active) return;
        const text = typeof payload.text === 'string' ? payload.text : '';
        setContent(text);
        setSavedContent(text);
      })
      .catch((err) => { if (active) setError(errorText(err, '无法读取 Markdown 文件。')); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [query, reloadToken]);

  const saveNow = useCallback(async (force = false) => {
    if (loading || savingRef.current) return false;
    if (!force && !dirty) return true;
    const snapshot = content;
    savingRef.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(`${API_ROOT}/libraries/file-text?${query.toString()}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: snapshot }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) throw new Error(payload.error || `保存失败（HTTP ${response.status}）。`);
      if (!mountedRef.current) return true;
      setSavedContent(snapshot);
      failedContentRef.current = null;
      setNotice('已保存到本地 Markdown 文件');
      onSaved?.();
      return true;
    } catch (err) {
      if (mountedRef.current) {
        failedContentRef.current = snapshot;
        setError(errorText(err, '保存 Markdown 失败，内容仍在编辑器中。'));
      }
      return false;
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }, [content, dirty, loading, onSaved, query]);

  // Save after a short pause. A failed snapshot is not retried in a loop; the
  // next edit or an explicit Ctrl+S will try again.
  useEffect(() => {
    if (loading || !dirty || failedContentRef.current === content) return undefined;
    const timer = window.setTimeout(() => { void saveNow(); }, AUTOSAVE_DELAY);
    return () => window.clearTimeout(timer);
  }, [content, dirty, loading, saveNow]);

  useEffect(() => {
    const warn = (event) => {
      if (!dirty) return undefined;
      event.preventDefault();
      event.returnValue = '';
      return '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const closeSafely = useCallback(async () => {
    if (savingRef.current) return;
    if (dirty) {
      const ok = await saveNow(true);
      if (!ok) return;
    }
    onClose?.();
  }, [dirty, onClose, saveNow]);

  const change = (next) => {
    setContent(next);
    setNotice('');
    if (failedContentRef.current !== null && failedContentRef.current !== next) failedContentRef.current = null;
  };

  const onKeyDown = (event) => {
    if (event.key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      const target = event.currentTarget;
      const start = target.selectionStart ?? content.length;
      const end = target.selectionEnd ?? content.length;
      const next = `${content.slice(0, start)}  ${content.slice(end)}`;
      change(next);
      window.requestAnimationFrame(() => {
        if (textareaRef.current) textareaRef.current.setSelectionRange(start + 2, start + 2);
      });
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void saveNow(true);
    }
  };

  if (loading) {
    return (
      <main className="pdfs-kb pdfs-md-editor" aria-label="Markdown 编辑器">
        <div className="pdfs-kb-loading"><span className="pdfs-spinner" aria-hidden="true" />正在读取 Markdown 笔记…</div>
      </main>
    );
  }

  return (
    <main className="pdfs-kb pdfs-md-editor" aria-label="Markdown 编辑器">
      <header className="pdfs-kb-toolbar pdfs-md-toolbar">
        <div className="pdfs-brand">
          <span className="pdfs-brand-mark"><Icon name="file" size={18} /></span>
          <span className="pdfs-brand-name">Markdown 笔记</span>
        </div>
        <div className="pdfs-kb-library-identity">
          <span className="pdfs-kb-kind">知识库文件</span>
          <strong title={fileLabel}>{fileLabel}</strong>
          <span className="pdfs-md-save-state" role="status" aria-live="polite">
            {saving ? '正在保存…' : error && dirty ? '保存失败，内容未丢失' : dirty ? '等待自动保存…' : '已保存'}
          </span>
        </div>
        <div className="pdfs-kb-toolbar-actions">
          <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" onClick={() => void saveNow(true)} disabled={saving || !dirty}>
            保存
          </button>
          <button type="button" className="pdfs-btn pdfs-btn-primary pdfs-btn-small" onClick={() => void closeSafely()} disabled={saving}>
            关闭笔记
          </button>
          {onBack ? (
            <button type="button" className="pdfs-icon-btn pdfs-kb-detail-close pdfs-md-return" onClick={onBack} title="返回上一级：知识库" aria-label="返回上一级：知识库">
              {'<<<'}
            </button>
          ) : null}
        </div>
      </header>

      <div className="pdfs-md-modebar">
        <div className="pdfs-md-modes" role="group" aria-label="Markdown 视图">
          {[['edit', '编辑'], ['split', '分栏'], ['preview', '预览']].map(([value, label]) => (
            <button key={value} type="button" className={`pdfs-btn pdfs-btn-small${mode === value ? ' pdfs-btn-primary' : ' pdfs-btn-ghost'}`} onClick={() => setMode(value)} aria-pressed={mode === value}>
              {label}
            </button>
          ))}
        </div>
        <span className="pdfs-md-hint">自动保存 · Ctrl+S 立即保存 · Tab 插入两个空格</span>
      </div>

      {error ? (
        <div className="pdfs-kb-error" role="alert">
          <span><Icon name="alert" size={15} />{error}</span>
          {loading ? <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" onClick={() => setReloadToken((value) => value + 1)}>重新载入</button> : null}
        </div>
      ) : null}
      {notice ? <div className="pdfs-md-notice" role="status">{notice}</div> : null}

      <div className={`pdfs-md-workspace is-${mode}`}>
        {mode !== 'preview' ? (
          <section className="pdfs-md-pane pdfs-md-edit-pane" aria-label="Markdown 编辑">
            <textarea
              ref={textareaRef}
              className="pdfs-md-textarea"
              value={content}
              onChange={(event) => change(event.target.value)}
              onKeyDown={onKeyDown}
              spellCheck={false}
              aria-label="Markdown 笔记内容"
              placeholder="在这里写 Markdown 笔记…"
            />
          </section>
        ) : null}
        {mode !== 'edit' ? (
          <section className="pdfs-md-pane pdfs-md-preview-pane" aria-label="Markdown 预览">
            {content.trim()
              ? <MarkdownView source={content} />
              : <p className="pdfs-md-preview-empty">还没有内容。切回编辑后输入 Markdown，这里会实时显示预览。</p>}
          </section>
        ) : null}
      </div>
    </main>
  );
}
