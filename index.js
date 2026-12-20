// Host entry for PDF Studio. It serves the plugin's local web assets and
// contributes the active PDF's text to the matching embedded Agent session.
import { registerApiRoutes, readAgentDocumentContext } from './host.js';

export const name = 'dsh-pdf-studio';

export function apply(ctx) {
  console.log('[dsh-pdf-studio] host active');
  try {
    ctx.inject(['webServer'], (scope) => {
      try {
        registerApiRoutes(scope, {
          getLlm: () => scope.get('llm'),
          getDefaultModel: () => scope.get('agentDefaultModel'),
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
          text: ({ agent }) => readAgentDocumentContext(agent?.session?.id),
        });
      } catch (error) {
        console.error('[dsh-pdf-studio] document context registration failed:', error);
      }
    });
  } catch (error) {
    console.error('[dsh-pdf-studio] systemPrompt injection failed:', error);
  }
}
