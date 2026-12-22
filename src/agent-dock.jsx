import React, { useEffect, useRef, useState } from 'react';
import Icon from './icons.jsx';

/**
 * One PDF tab or one library group = one real DSH session. The dock lives in
 * the right insight column and connects only its own session id. Switching
 * documents or groups unmounts this component, so the previous session is
 * released without losing any of its server-side history.
 */
export function AgentDock({
  host,
  sessionId,
  title,
  ask,
  onAskHandled,
  subtitle = '已关联当前 PDF · 产物保存到默认工作目录',
  ariaLabel = '文档 AI 对话',
  loadingText = '正在连接这份 PDF 的对话…',
  sessionTitlePrefix = 'PDF',
  headerAction = null,
}) {
  const [connection, setConnection] = useState(null);
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const hostRef = useRef(host);
  hostRef.current = host;

  useEffect(() => {
    let cancelled = false;
    let localReference = null;
    setConnection(null);

    if (!sessionId || !hostRef.current) {
      setStatus('idle');
      return undefined;
    }
    const activeHost = hostRef.current;
    if (!activeHost.workspaceId) {
      setStatus('unavailable');
      setError('正在等待默认工作区…');
      return undefined;
    }
    if (typeof activeHost.connectAgentSession !== 'function') {
      setStatus('unavailable');
      setError('这个 DSH 版本没有提供内嵌会话所需的接口。');
      return undefined;
    }

    setStatus('loading');
    setError('');
    Promise.resolve(activeHost.connectAgentSession({
      workspaceId: activeHost.workspaceId,
      sessionId,
      title,
      titlePrefix: sessionTitlePrefix,
    })).then((next) => {
      if (!next?.reference || next.sessionId !== sessionId) {
        try { next?.reference?.release?.(); } catch { /* ignore */ }
        throw new Error('会话连接没有返回当前 PDF 的会话引用。');
      }
      if (cancelled) {
        try { next.reference.release?.(); } catch { /* ignore */ }
        return;
      }
      localReference = next.reference;
      setConnection(next);
      setStatus('ready');
    }).catch((reason) => {
      if (cancelled) return;
      setStatus('error');
      setError(reason?.message || String(reason));
    });

    return () => {
      cancelled = true;
      try { localReference?.release?.(); } catch { /* a disposed session is fine */ }
    };
    // title is intentionally read at connection time; a save-as must not
    // replace the live switch/reference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, attempt, host?.workspaceId]);

  const retry = () => setAttempt((value) => value + 1);
  const readyToRender = Boolean(connection && host?.SessionProvider && host?.renderSlot);
  const beforeSubmit = () => {
    const activeHost = hostRef.current;
    if (typeof activeHost?.unarchiveAgentSession !== 'function') return undefined;
    return activeHost.unarchiveAgentSession(sessionId);
  };

  return (
    <section
      className="pdfs-agent-inline"
      id="pdfs-agent-dock"
      aria-label={ariaLabel}
      data-agent-session={sessionId || ''}
    >
      <header className="pdfs-agent-inline-head">
        <span className="pdfs-agent-mark"><Icon name="message" size={14} /></span>
        <div className="pdfs-agent-inline-heading">
          <strong>AI 对话</strong>
          <span title={title || ''}>{subtitle}</span>
        </div>
        {headerAction}
      </header>
      <div className="pdfs-agent-inline-body">
        {status === 'loading' ? (
          <div className="pdfs-agent-placeholder" role="status">
            <span className="pdfs-spinner" aria-hidden="true" />
            <span>{loadingText}</span>
          </div>
        ) : null}
        {status === 'error' ? (
          <div className="pdfs-agent-placeholder is-error" role="alert">
            <span>{error}</span>
            <button type="button" className="pdfs-btn pdfs-btn-ghost" onClick={retry}>重试</button>
          </div>
        ) : null}
        {status === 'unavailable' ? (
          <div className="pdfs-agent-placeholder"><span>{error}</span></div>
        ) : null}
        {readyToRender ? (
          <host.SessionProvider session={connection.reference}>
            {host.renderSlot('pdfStudio.agentSession', { ask, onAskHandled, onBeforeSubmit: beforeSubmit })}
          </host.SessionProvider>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Occupant of the session-scoped child slot. The slot runtime supplies the
 * same hooks and input actions the normal conversation composer uses, then
 * `conversation.content` renders the real transcript + composer + controls.
 */
export function AgentSessionPanel({
  sessionId,
  useSession,
  useConversation,
  useSessions,
  inputActions,
  renderFactorySlot,
  ask,
  onAskHandled,
  onBeforeSubmit,
}) {
  const [askError, setAskError] = useState('');
  const rootRef = useRef(null);
  const handledAskRef = useRef(null);
  const beforeSubmitRef = useRef(onBeforeSubmit);
  beforeSubmitRef.current = onBeforeSubmit;
  const session = useSession((value) => value);
  const conversation = useConversation((value) => value);
  const active = conversation?.activeTargets?.size > 0
    || (session && !session.blank && !session.awaitingFirstTurn)
    || Boolean(session?.running);
  const shellPhase = active ? 'active' : session?.promptAttempted ? 'engaging' : 'blank';
  const summaryBlank = useSessions((state) => state?.byId?.[sessionId]?.blank);
  const settling = shellPhase === 'blank' && session?.openState === 'loading' && summaryBlank !== true;
  const hero = shellPhase === 'blank' && (session?.openState === 'open' || summaryBlank === true);
  const phase = settling ? 'settling' : hero ? 'hero' : 'active';

  // The normal DSH composer does not call `inputActions.submit`: the send
  // button and Enter go through the runtime's scoped `keyboard.submit`.  Start
  // lifting the provisional archive as soon as the user begins editing, so the
  // unarchive request has already completed before that submit reaches the
  // host's archived-session gate.  (The sessions-list watcher still covers a
  // prompt sent through a path that bypasses this DOM subtree.)
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    let started = false;
    const begin = () => {
      if (started) return;
      started = true;
      Promise.resolve()
        .then(() => beforeSubmitRef.current?.())
        .catch((reason) => {
          started = false;
          console.warn('[PDF Studio] 发送前取消暂存失败：', reason);
        });
    };
    const options = { capture: true };
    root.addEventListener('keydown', begin, options);
    root.addEventListener('beforeinput', begin, options);
    root.addEventListener('input', begin, options);
    root.addEventListener('paste', begin, options);
    return () => {
      root.removeEventListener('keydown', begin, options);
      root.removeEventListener('beforeinput', begin, options);
      root.removeEventListener('input', begin, options);
      root.removeEventListener('paste', begin, options);
    };
  }, [sessionId]);

  useEffect(() => {
    if (!ask?.text || handledAskRef.current === ask.id) return;
    // StrictMode (and a fast follow-up click on the same text) can run this
    // effect twice before the parent clears `ask`. Guard the insertion so one
    // selected passage is quoted exactly once.
    handledAskRef.current = ask.id;
    setAskError('');
    let inserted = false;
    try {
      inserted = Boolean(inputActions?.insertQuote?.(ask.text));
    } catch (reason) {
      handledAskRef.current = null;
      setAskError(reason?.message || '无法把选区插入输入框。');
      return;
    }
    if (!inserted) {
      handledAskRef.current = null;
      setAskError('输入框尚未准备好，请稍后再点一次“询问”。');
      return;
    }
    onAskHandled?.(ask.id);
    const timer = window.setTimeout(() => {
      const editable = rootRef.current?.querySelector('textarea, [contenteditable="true"]');
      try { editable?.focus?.(); } catch { /* optional focus */ }
    }, 50);
    return () => window.clearTimeout(timer);
  }, [ask?.id, ask?.text, inputActions, onAskHandled]);

  return (
    <div className="pdfs-agent-conversation" ref={rootRef}>
      {askError ? (
        <div className="pdfs-agent-ask-error" role="alert">
          {askError}
          <button type="button" className="pdfs-agent-retry-ask" onClick={() => onAskHandled?.(null)}>关闭</button>
        </div>
      ) : null}
      {renderFactorySlot(
        'conversation.content',
        {
          variant: 'embedded',
          phase,
          hero,
          onWorkspaceSelected: () => {},
        },
        {},
      )}
    </div>
  );
}
