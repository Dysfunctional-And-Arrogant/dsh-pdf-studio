// Host entry for PDF Studio. It serves the plugin's local web assets and
// contributes the active PDF's text to the matching embedded Agent session.
import crypto from 'node:crypto';
import { registerApiRoutes, readAgentDocumentContext, buildAgentGroupRagMessage } from './host.js';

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
    ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
      const sessionId = agent?.session?.id;
      const decision = await next();
      if (decision.kind !== 'enter' || signal?.aborted) return decision;
      try {
        if (!sessionId) return decision;
        const evidence = await buildAgentGroupRagMessage(sessionId, messages, {
          getCredentials: () => ctx.get('credentials'),
          getDefaultModel: () => ctx.get('agentDefaultModel'),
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
    });
  } catch (error) {
    console.error('[dsh-pdf-studio] pre-step injection failed:', error);
  }
}
