// Host entry for PDF Studio. It serves the plugin's local web assets and
// contributes the active PDF's text to the matching embedded Agent session.
import crypto from 'node:crypto';
import {
  registerApiRoutes,
  readAgentDocumentContext,
  hasAgentConversationContext,
  buildAgentGroupRagMessage,
} from './host.js';

export const name = 'dsh-pdf-studio';

export function apply(ctx) {
  console.log('[dsh-pdf-studio] host active');
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        registerApiRoutes(scope, {
          getLlm: () => scope.get('llm'),
          getDefaultModel: () => scope.get('agentDefaultModel'),
          getCredentials: () => scope.get('credentials'),
        });
      } catch (error) {
        console.error('[dsh-pdf-studio] route registration failed:', error);
      }
    });
  } catch (error) {
    console.error('[dsh-pdf-studio] webServer injection failed:', error);
  }
  try {
    ctx.inject(['systemPrompt'], (scope) => {
      try {
        const previousOrder = scope.systemPrompt.getContextOrder('WORKING_DIRECTORY');
        scope.systemPrompt.context({
          name: 'pdf-studio:document',
          order: previousOrder + 5,
          required: false,
          interpolate: false,
          // A session id is the only routing key: conversations opened from
          // ordinary DSH chat never receive PDF Studio context.
          text: ({ session, agent }) => readAgentDocumentContext(session?.id || agent?.session?.id),
        });
      } catch (error) {
        console.error('[dsh-pdf-studio] document context registration failed:', error);
      }
    });
  } catch (error) {
    console.error('[dsh-pdf-studio] systemPrompt injection failed:', error);
  }
  try {
    ctx.on('agent/pre-step', async ({ agent, messages, signal, turn, step }, next) => {
      const sessionId = agent?.session?.id;
      let releasedProvisional = false;
      let archivedRegistry = null;
      if (sessionId && !signal?.aborted && hasAgentConversationContext(sessionId)) {
        archivedRegistry = ctx.get('workspaceRegistry');
        try {
          if (archivedRegistry?.archivedSessionIds?.includes(sessionId)
            && typeof archivedRegistry.unarchiveSession === 'function') {
            await archivedRegistry.unarchiveSession(sessionId);
            releasedProvisional = true;
          }
        } catch (error) {
          console.warn('[dsh-pdf-studio] provisional session unarchive failed:', error?.message || error);
        }
      }
      let decision;
      try {
        decision = await next();
      } catch (error) {
        if (releasedProvisional) {
          try { await archivedRegistry.archiveSession(sessionId, { stopActivity: true }); } catch { /* best effort */ }
        }
        throw error;
      }
      if (decision.kind !== 'enter' && releasedProvisional) {
        // A prompt rejected after the gate (for example by another pre-step)
        // must not leave an empty provisional session available to New Chat.
        try { await archivedRegistry.archiveSession(sessionId, { stopActivity: true }); } catch { /* best effort */ }
      }
      if (decision.kind !== 'enter' || signal?.aborted) return decision;
      try {
        if (!sessionId) return decision;
        const evidence = await buildAgentGroupRagMessage(sessionId, messages, {
          getCredentials: () => ctx.get('credentials'),
          getDefaultModel: () => ctx.get('agentDefaultModel'),
          getLlm: () => ctx.get('llm'),
          signal,
          turn,
          step,
        });
        if (!evidence || signal?.aborted) return decision;
        const message = Object.freeze({
          id: crypto.randomUUID(),
          role: 'user',
          content: Object.freeze([Object.freeze({ type: 'text', text: evidence })]),
          source: Object.freeze({ kind: 'pdf-studio-rag' }),
        });
        return { ...decision, messages: [...decision.messages, message] };
      } catch (error) {
        // Retrieval is best-effort: a broken index or embedding API must never
        // block a normal group conversation.
        console.warn('[dsh-pdf-studio] group RAG pre-step failed:', error?.message || error);
        return decision;
      }
    }, { prepend: true });
  } catch (error) {
    console.error('[dsh-pdf-studio] pre-step injection failed:', error);
  }
}
