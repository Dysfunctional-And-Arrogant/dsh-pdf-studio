import React from 'react';
import App from './app.jsx';
import { AgentSessionPanel } from './agent-dock.jsx';
import { makeId } from './geometry.js';
import styles from './styles.css';

export const PANEL_ID = 'pdf-studio';

// The client bundle is reloaded in place during development. Keep one style
// element and refresh its content so a reload can never leave stale CSS behind.
if (typeof document !== 'undefined') {
  let style = document.getElementById('dsh-pdf-studio-styles');
  if (!style) {
    style = document.createElement('style');
    style.id = 'dsh-pdf-studio-styles';
    style.dataset.dshPlugin = 'dsh-pdf-studio';
    document.head.appendChild(style);
  }
  style.textContent = styles;
}

/**
 * The small mark shown in DSH's left rail. It intentionally mirrors the
 * page + pen language used inside the workspace while staying legible at 18px.
 */
export function SidebarIcon({ size = 18 } = {}) {
  const px = Number(size) || 18;
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={px}
      height={px}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M6.5 3.25h6.9l4.6 4.6v12.4a1 1 0 0 1-1 1H6.5a1 1 0 0 1-1-1V4.25a1 1 0 0 1 1-1Z" />
      <path d="M13.4 3.5v4.35h4.35" />
      <path d="M8.4 12.15h5.6M8.4 15.05h4.5M8.4 17.9h2.45" />
      <path d="m15.4 14.1 2.3-2.3 1.1 1.1-2.3 2.3-1.45.35Z" />
    </svg>
  );
}

class PdfStudioBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="pdfs-root">
          <div className="pdfs-boot" role="alert">
            <div className="pdfs-boot-mark pdfs-boot-mark-error">!</div>
            <strong className="pdfs-boot-title">PDF 知识库遇到了一点问题</strong>
            <p>{this.state.error?.message || '界面渲染失败。'}</p>
            <button type="button" className="pdfs-btn pdfs-btn-primary" onClick={() => this.setState({ error: null })}>
              重新载入界面
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function selectWorkspaceId(state, sessionId) {
  const items = Array.isArray(state) ? state : state?.items;
  if (!Array.isArray(items) || !items.length) return undefined;
  const current = sessionId
    ? items.find((workspace) => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(sessionId))
    : undefined;
  return (current || items[0])?.workspaceId;
}

/**
 * The main slot normally has no session scope, so it receives the session
 * provider and a render function from the child slot declaration below.  Pass
 * them to App as plain props; App keeps its existing standalone test harness
 * path (where these are absent) untouched.
 */
function PdfStudioMain(owner) {
  const useWorkspaces = owner?.useWorkspaces;
  const workspaceState = typeof useWorkspaces === 'function'
    ? useWorkspaces((state) => state)
    : undefined;
  const workspaceId = selectWorkspaceId(workspaceState, owner?.sessionId);
  const agentHost = owner?.SessionProvider && owner?.renderSlot
    ? {
        workspaceId,
        SessionProvider: owner.SessionProvider,
        renderSlot: owner.renderSlot,
        connectAgentSession: owner.connectAgentSession,
        archiveAgentSession: owner.archiveAgentSession,
        unarchiveAgentSession: owner.unarchiveAgentSession,
      }
    : null;
  return React.createElement(
    PdfStudioBoundary,
    null,
    React.createElement(App, { agentHost }),
  );
}

export function apply(ctx) {
  // A PDF tab owns its session from the moment the file opens, but that
  // session is still a blank DSH session until the first prompt is accepted.
  // DSH's "New Chat" intentionally reuses the first unarchived blank session
  // in the workspace, so a provisional PDF session must stay archived while
  // it is blank. Once a real prompt turns blank=false, unarchive it so the
  // conversation takes its proper place in the sidebar. This keeps the blank
  // session pool for ordinary New Chat sessions only.
  const provisionalSessions = new Map();

  const watchProvisionalSession = (sessions, uiWorkspace, sessionId) => {
    if (provisionalSessions.has(sessionId)) return;
    const list = sessions.list;
    if (!list?.subscribe || !list?.getSnapshot) return;

    let active = true;
    let unsubscribed = false;
    let restoring = false;
    let unsubscribe = null;

    const stop = () => {
      if (unsubscribed) return;
      unsubscribed = true;
      active = false;
      try {
        if (typeof unsubscribe === 'function') unsubscribe();
        else unsubscribe?.dispose?.();
      } catch { /* ignore */ }
      if (provisionalSessions.get(sessionId) === stop) provisionalSessions.delete(sessionId);
    };

    const onChange = () => {
      if (!active || restoring) return;
      const row = list.getSnapshot()?.byId?.[sessionId];
      if (!row || row.blank !== false) return;
      restoring = true;
      Promise.resolve()
        .then(() => {
          if (typeof uiWorkspace?.unarchiveSession !== 'function') {
            throw new Error('DSH 工作区服务不支持取消归档');
          }
          return uiWorkspace.unarchiveSession(sessionId);
        })
        .then(() => { if (active) stop(); })
        .catch((error) => {
          // Keep listening: a later list update can retry a transient failure.
          console.warn('[PDF Studio] 取消归档 PDF 会话失败：', error);
        })
        .finally(() => { restoring = false; });
    };

    try {
      unsubscribe = list.subscribe(onChange);
    } catch (error) {
      console.warn('[PDF Studio] 无法监听 PDF 会话状态：', error);
      return;
    }
    provisionalSessions.set(sessionId, stop);
    onChange();
  };

  const stopWatchingProvisionalSession = (sessionId) => {
    try { provisionalSessions.get(sessionId)?.(); } catch { /* ignore */ }
  };

  /**
   * A PDF tab owns a normal DSH session. Reuse that id when the tab is
   * reopened; otherwise create it. While it is still blank, keep it archived
   * so it cannot be mistaken for a reusable New Chat session. The first real
   * prompt unarchives it through watchProvisionalSession.
   */
  const connectAgentSession = async (options = {}) => {
    const uiWorkspace = ctx.get?.('uiWorkspace') || ctx.uiWorkspace;
    const sessions = ctx.get?.('sessions') || ctx.sessions;
    if (!sessions?.create || !sessions?.retain) throw new Error('DSH 会话服务不可用');
    let { workspaceId, sessionId, title, titlePrefix = 'PDF' } = options || {};
    if (!sessionId) {
      // Never take uiWorkspace.connectWorkspace here: it deliberately returns
      // a reusable blank session, which is exactly the wrong owner for a PDF.
      sessionId = makeId('agent');
    }

    let existed = Boolean(sessions.list?.getSnapshot?.()?.byId?.[sessionId]);
    if (!existed) {
      try {
        await sessions.create({ workspaceId, sessionId });
        existed = true;
      } catch (error) {
        // The plugin can reload while its sessions survive. If the old row
        // is still being indexed, refresh before deciding this was a real
        // creation failure.
        try { await sessions.refresh?.(); } catch { /* ignore */ }
        if (!sessions.list?.getSnapshot?.()?.byId?.[sessionId]) throw error;
        existed = true;
      }
    }

    const reference = await sessions.retain(sessionId, {
      source: 'pdfStudio',
      facets: { conversation: true },
    });
    await reference.ready;

    const summary = sessions.list?.getSnapshot?.()?.byId?.[sessionId];
    if (summary?.blank === true && !provisionalSessions.has(sessionId)) {
      if (typeof uiWorkspace?.archiveSession === 'function') {
        try {
          await uiWorkspace.archiveSession(sessionId, { stopActivity: true });
          watchProvisionalSession(sessions, uiWorkspace, sessionId);
        } catch (error) {
          console.warn('[PDF Studio] 暂存空白 PDF 会话失败：', error);
        }
      } else {
        console.warn('[PDF Studio] DSH 工作区服务不支持归档，无法保护空白 PDF 会话。');
      }
    }

    if (title) {
      try {
        const prefix = String(titlePrefix || '').trim();
        const result = await reference.binding.session.rename(prefix ? `${prefix} · ${title}` : title);
        if (result && result.ok === false) console.warn('[PDF Studio] 会话改名失败：', result.error);
      } catch (error) {
        console.warn('[PDF Studio] 会话改名失败：', error);
      }
    }
    return { sessionId, reference };
  };

  const archiveAgentSession = async (sessionId) => {
    const uiWorkspace = ctx.get?.('uiWorkspace') || ctx.uiWorkspace;
    const sessions = ctx.get?.('sessions') || ctx.sessions;
    const wasBlank = sessions?.list?.getSnapshot?.()?.byId?.[sessionId]?.blank === true;
    stopWatchingProvisionalSession(sessionId);
    if (typeof uiWorkspace?.archiveSession !== 'function') return { ok: false, wasBlank };
    try {
      await uiWorkspace.archiveSession(sessionId, { stopActivity: true });
      return { ok: true, wasBlank };
    } catch (error) {
      console.warn('[PDF Studio] 关闭 PDF 会话失败：', error);
      return { ok: false, wasBlank };
    }
  };

  // DSH's archived-session gate runs before the first prompt reaches the agent
  // loop. A provisional PDF/group session is deliberately archived while it is
  // blank, so unarchive it from the composer's pre-submit hook before the host
  // sees that first prompt. The sessions-list watcher still handles prompts
  // submitted without going through our composer wrapper.
  const unarchiveAgentSession = async (sessionId) => {
    const activeUiWorkspace = ctx.get?.('uiWorkspace') || ctx.uiWorkspace;
    if (!sessionId || !provisionalSessions.has(sessionId)) return;
    const uiWorkspace = activeUiWorkspace;
    if (typeof uiWorkspace?.unarchiveSession !== 'function') return;
    await uiWorkspace.unarchiveSession(sessionId);
    stopWatchingProvisionalSession(sessionId);
  };

  // Register both endpoints in the same injection scope. Releasing the scope
  // (disable, uninstall, hot reload) automatically removes the left-rail entry
  // and the main workspace together.
  ctx.inject(['slots'], (scope) => {
    const slots = scope.slots;
    slots.inject('sidebar.panellist', function* registerPdfStudio() {
      yield slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 5,
          label: () => 'PDF 知识库',
          locale: '',
        },
        (owner) => React.createElement(SidebarIcon, owner || {}),
      );
      yield slots.register(
        {
          name: 'main',
          key: PANEL_ID,
          inject: () => ({}),
          // A session-scoped child declaration makes the slot renderer hand
          // us SessionProvider + renderSlot. They let the embedded Agent
          // conversation render with the same live hooks as the normal chat.
          children: {
            'pdfStudio.agentSession': { kind: 'single', scope: 'session' },
          },
        },
        (owner) => React.createElement(PdfStudioMain, {
          ...(owner || {}),
          connectAgentSession,
          archiveAgentSession,
          unarchiveAgentSession,
        }),
      );
      yield slots.register(
        { name: 'pdfStudio.agentSession' },
        (owner) => React.createElement(AgentSessionPanel, owner || {}),
      );
    });
  });
}

export default { inject: [], apply };
