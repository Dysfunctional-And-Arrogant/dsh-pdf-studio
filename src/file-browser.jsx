import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import Icon from './icons.jsx';

const API_ROOT = '/api/pdf-studio';

function joinPath(dir, name) {
  if (!dir) return name;
  if (dir.endsWith('/') || dir.endsWith('\\')) return dir + name;
  return dir + '\\' + name;
}

function samePath(a, b) {
  if (!a || !b) return false;
  const normalize = (value) => value.replace(/[\\/]+$/, '').toLowerCase();
  return normalize(a) === normalize(b);
}

export function DialogShell({
  title,
  icon = 'file',
  onClose,
  children,
  footer,
  className = '',
  width = 540,
}) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return undefined;
    const previous = document.activeElement;
    const focusTimer = window.setTimeout(() => {
      if (dialog.contains(document.activeElement)) return;
      const target = dialog.querySelector('[autofocus], input:not([disabled]), button:not([disabled])');
      target?.focus?.();
    }, 0);

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusable = Array.from(
        dialog.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'),
      ).filter((el) => el.getClientRects().length > 0);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', handleKeyDown, true);
      if (previous && previous.isConnected && typeof previous.focus === 'function') previous.focus();
    };
  }, []);

  return (
    <div
      className="pdfs-modal-layer"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose?.();
      }}
    >
      <div
        ref={dialogRef}
        className={`pdfs-modal ${className}`}
        style={{ width }}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="pdfs-modal-head">
          <div className="pdfs-modal-title">
            <span className="pdfs-modal-title-icon"><Icon name={icon} size={18} /></span>
            <h2 id={titleId}>{title}</h2>
          </div>
          <button type="button" className="pdfs-icon-btn" onClick={onClose} aria-label="关闭">
            <Icon name="x" size={18} />
          </button>
        </header>
        <div className="pdfs-modal-body">{children}</div>
        {footer ? <footer className="pdfs-modal-footer">{footer}</footer> : null}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  message,
  details,
  confirmLabel = '继续',
  cancelLabel = '取消',
  tone = 'default',
  onConfirm,
  onClose,
}) {
  return (
    <DialogShell
      title={title}
      icon={tone === 'danger' ? 'alert' : 'info'}
      width={470}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onClose} autoFocus>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`pdfs-btn ${tone === 'danger' ? 'pdfs-btn-danger' : 'pdfs-btn-primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </>
      )}
    >
      <p className="pdfs-dialog-text">{message}</p>
      {details ? <p className="pdfs-dialog-details">{details}</p> : null}
    </DialogShell>
  );
}

export function CloseUnsavedDialog({ fileName, onSave, onDiscard, onClose }) {
  return (
    <DialogShell
      title="关闭 PDF 前保存修改？"
      icon="alert"
      width={540}
      onClose={onClose}
      footer={(
        <div className="pdfs-dialog-actions">
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onClose} autoFocus>
            取消
          </button>
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onDiscard}>
            不保存并关闭
          </button>
          <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={onSave}>
            保存并关闭
          </button>
        </div>
      )}
    >
      <p className="pdfs-dialog-text">
        {fileName ? `“${fileName}”有尚未保存的修改。` : '当前 PDF 有尚未保存的修改。'}
      </p>
      <p className="pdfs-dialog-details">
        保存并关闭会把修改写回当前文件；如果还没有保存位置，会先让你选择保存位置。
        不保存并关闭会丢失这些修改。
      </p>
    </DialogShell>
  );
}

export function ConflictDialog({ title, message, path, onOverwrite, onSaveAs, onClose }) {
  return (
    <DialogShell
      title={title}
      icon="alert"
      width={500}
      onClose={onClose}
      footer={(
        <>
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onClose} autoFocus>
            取消
          </button>
          <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onSaveAs}>
            另存为…
          </button>
          <button type="button" className="pdfs-btn pdfs-btn-danger" onClick={onOverwrite}>
            覆盖保存
          </button>
        </>
      )}
    >
      <p className="pdfs-dialog-text">{message}</p>
      {path ? <div className="pdfs-conflict-path"><Icon name="file" size={15} /><span>{path}</span></div> : null}
      <p className="pdfs-dialog-details">
        覆盖会替换磁盘上的这个文件，无法在 PDF 工作室中自动恢复它的旧版本。
      </p>
    </DialogShell>
  );
}

function entryIcon(entry) {
  if (entry.type === 'dir') return 'folder';
  if (/\.pdf$/i.test(entry.name)) return 'file';
  return 'file';
}

export function FileBrowser({
  mode,
  meta,
  initialPath,
  initialFileName = '未命名.pdf',
  onClose,
  onPickOpen,
  onPickSave,
  onSystemPick,
}) {
  const startPath = initialPath || meta?.cwd || meta?.homedir || '';
  const [current, setCurrent] = useState(startPath);
  const [address, setAddress] = useState(startPath);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(null);
  const [fileName, setFileName] = useState(initialFileName);
  const requestRef = useRef(0);
  const listRef = useRef(null);
  const addressDirtyRef = useRef(false);

  const load = useCallback(async (target) => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API_ROOT}/browse?path=${encodeURIComponent(target || '')}`, { cache: 'no-store' });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || '无法读取这个文件夹');
      if (requestId !== requestRef.current) return;
      setData(body);
      setCurrent(body.path);
      // The first directory listing can finish after the user has already
      // started typing a path. Don't overwrite that in-progress input.
      if (!addressDirtyRef.current) setAddress(body.path);
      setSelected(null);
      if (listRef.current) listRef.current.scrollTop = 0;
    } catch (err) {
      if (requestId !== requestRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (requestId === requestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(startPath);
    // Only the initial location is loaded on mount; subsequent changes are
    // explicit loads from the address bar, folders or shortcuts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => () => {
    requestRef.current += 1;
  }, []);

  const dirs = (data?.entries || []).filter((entry) => entry.type === 'dir');
  const files = (data?.entries || []).filter((entry) => entry.type === 'file');

  const openFolder = (path) => {
    if (loading) return;
    addressDirtyRef.current = false;
    void load(path);
  };

  const clickEntry = (entry) => {
    if (entry.type === 'dir') {
      openFolder(entry.path);
      return;
    }
    setSelected(entry);
    if (mode === 'saveAs') setFileName(entry.name);
  };

  const doubleClickEntry = (entry) => {
    if (entry.type === 'dir') {
      openFolder(entry.path);
      return;
    }
    if (mode === 'open') onPickOpen(entry.path);
    else setFileName(entry.name);
  };

  const primaryDisabled = loading || (mode === 'open' ? !(selected && selected.type === 'file') : !fileName.trim());
  const primary = () => {
    if (primaryDisabled) return;
    if (mode === 'open') {
      onPickOpen(selected.path);
      return;
    }
    let finalName = fileName.trim();
    if (!/\.pdf$/i.test(finalName)) finalName += '.pdf';
    onPickSave(joinPath(current, finalName));
  };

  const up = data?.parent;
  const isWindows = meta?.platform === 'win32' || (meta?.separator === '\\');
  const title = mode === 'open' ? '打开 PDF' : '另存为 PDF';

  return (
    <DialogShell
      title={title}
      icon={mode === 'open' ? 'folderOpen' : 'save'}
      width={840}
      className="pdfs-file-browser"
      onClose={onClose}
      footer={(
        <div className="pdfs-browser-footer">
          <div className="pdfs-browser-footer-main">
            {mode === 'saveAs' ? (
              <label className="pdfs-browser-name-field">
                <span>文件名</span>
                <input
                  value={fileName}
                  onChange={(event) => setFileName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      primary();
                    }
                  }}
                  spellCheck={false}
                  aria-label="另存为文件名"
                />
              </label>
            ) : (
              <div className="pdfs-browser-selection" title={selected?.path || ''}>
                {selected?.type === 'file' ? (
                  <>
                    <Icon name="file" size={15} />
                    <span>{selected.path}</span>
                  </>
                ) : (
                  <span className="pdfs-muted">在列表中选择一个 PDF 文件</span>
                )}
              </div>
            )}
          </div>
          <div className="pdfs-browser-actions">
            {mode === 'open' ? (
              <button type="button" className="pdfs-link-btn" onClick={onSystemPick}>
                从浏览器选择文件…
              </button>
            ) : null}
            <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={onClose}>取消</button>
            <button type="button" className="pdfs-btn pdfs-btn-primary" disabled={primaryDisabled} onClick={primary}>
              {mode === 'open' ? '打开' : '保存'}
            </button>
          </div>
        </div>
      )}
    >
      <div className="pdfs-browser-layout">
        <aside className="pdfs-browser-side" aria-label="常用位置">
          <div className="pdfs-browser-side-title">位置</div>
          <div className="pdfs-browser-shortcuts">
            {(meta?.shortcuts || []).map((shortcut) => (
              <button
                type="button"
                key={shortcut.path}
                className={`pdfs-browser-shortcut${samePath(shortcut.path, current) ? ' is-active' : ''}`}
                onClick={() => openFolder(shortcut.path)}
                title={shortcut.hint || shortcut.path}
                disabled={loading}
              >
                <Icon name={shortcut.label === '主目录' ? 'home' : shortcut.label === '运行目录' ? 'monitor' : 'folder'} size={15} />
                <span>{shortcut.label}</span>
              </button>
            ))}
          </div>
          {meta?.drives?.length ? (
            <>
              <div className="pdfs-browser-side-title pdfs-browser-side-title-gap">磁盘</div>
              <div className="pdfs-browser-drives">
                {meta.drives.map((drive) => (
                  <button
                    type="button"
                    key={drive}
                    className={`pdfs-browser-drive${samePath(drive, current) ? ' is-active' : ''}`}
                    onClick={() => openFolder(drive)}
                    disabled={loading}
                  >
                    <Icon name="hardDrive" size={14} />
                    <span>{drive}</span>
                  </button>
                ))}
              </div>
            </>
          ) : null}
        </aside>

        <div className="pdfs-browser-main">
          <div className="pdfs-browser-nav">
            <button
              type="button"
              className="pdfs-icon-btn"
              onClick={() => up && openFolder(up)}
              disabled={!up || loading}
              aria-label="上一级文件夹"
              title="上一级"
            >
              <Icon name="chevronLeft" size={17} />
            </button>
            <button
              type="button"
              className="pdfs-icon-btn"
              onClick={() => openFolder(meta?.homedir || startPath)}
              disabled={!meta?.homedir || loading}
              aria-label="主目录"
              title="回到主目录"
            >
              <Icon name="home" size={16} />
            </button>
            <form
              className="pdfs-browser-address"
              onSubmit={(event) => {
                event.preventDefault();
                const target = address.trim();
                if (target) {
                  addressDirtyRef.current = false;
                  void load(target);
                }
              }}
            >
              <input
                value={address}
                onChange={(event) => {
                  addressDirtyRef.current = true;
                  setAddress(event.target.value);
                }}
                spellCheck={false}
                aria-label="文件夹路径"
                placeholder={isWindows ? '输入文件夹路径，例如 D:\\资料' : '输入文件夹路径，例如 /home/name/docs'}
              />
              <button type="submit" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" disabled={loading}>前往</button>
            </form>
          </div>

          <div className="pdfs-browser-list-head">
            <span>{data?.name || '正在读取…'}</span>
            <span className="pdfs-browser-count">
              {loading ? '' : `${dirs.length} 个文件夹 · ${files.length} 个 PDF`}
            </span>
          </div>

          {error ? (
            <div className="pdfs-browser-message pdfs-browser-error" role="alert">
              <Icon name="alert" size={24} />
              <strong>无法读取这个位置</strong>
              <span>{error}</span>
              <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-btn-small" onClick={() => void load(current)}>
                <Icon name="refresh" size={14} /> 重试
              </button>
            </div>
          ) : (
            <div className="pdfs-browser-list" ref={listRef} aria-busy={loading}>
              {loading ? (
                <div className="pdfs-browser-message" role="status">
                  <span className="pdfs-spinner" aria-hidden="true" />
                  <span>正在读取文件夹…</span>
                </div>
              ) : (
                <>
                  {dirs.length > 0 ? (
                    <section aria-label="文件夹">
                      <div className="pdfs-browser-group-title">文件夹</div>
                      {dirs.map((entry) => (
                        <button
                          type="button"
                          key={entry.path}
                          className="pdfs-browser-row"
                          onClick={() => clickEntry(entry)}
                          onDoubleClick={() => doubleClickEntry(entry)}
                          title={entry.path}
                        >
                          <span className="pdfs-browser-row-icon pdfs-browser-row-icon-folder">
                            <Icon name="folder" size={18} />
                          </span>
                          <span className="pdfs-browser-row-name">{entry.name}</span>
                          <Icon name="chevronRight" size={15} className="pdfs-browser-row-chevron" />
                        </button>
                      ))}
                    </section>
                  ) : null}
                  {files.length > 0 ? (
                    <section aria-label="PDF 文件">
                      <div className="pdfs-browser-group-title">PDF 文件</div>
                      {files.map((entry) => (
                        <button
                          type="button"
                          key={entry.path}
                          className={`pdfs-browser-row${selected?.path === entry.path ? ' is-selected' : ''}`}
                          onClick={() => clickEntry(entry)}
                          onDoubleClick={() => doubleClickEntry(entry)}
                          title={entry.path}
                        >
                          <span className="pdfs-browser-row-icon pdfs-browser-row-icon-file">
                            <Icon name="file" size={18} />
                          </span>
                          <span className="pdfs-browser-row-name">{entry.name}</span>
                          {selected?.path === entry.path ? <Icon name="check" size={16} className="pdfs-browser-row-check" /> : null}
                        </button>
                      ))}
                    </section>
                  ) : null}
                  {dirs.length === 0 && files.length === 0 ? (
                    <div className="pdfs-browser-message">
                      <Icon name="folderOpen" size={28} />
                      <strong>这个文件夹是空的</strong>
                      <span>可以回到上一级，或在地址栏里输入另一个文件夹路径。</span>
                    </div>
                  ) : null}
                  {data?.truncated ? (
                    <div className="pdfs-browser-truncated">
                      这里的内容太多，只显示前 1000 项。可直接在地址栏输入目标路径。
                    </div>
                  ) : null}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
