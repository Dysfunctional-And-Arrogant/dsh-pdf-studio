// A local-only browser harness for the client UI. It serves the real built
// client.js and the real host.js routes, without needing a full DSH restart.
// Usage: node tests/ui-harness.mjs [--port 7391] [--hold]
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from '../host.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const PORT = Number(portArg >= 0 ? args[portArg + 1] : 7391);
const HOLD = args.includes('--hold');

const MIME = {
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.map': 'application/json', '.png': 'image/png', '.pdf': 'application/pdf',
  '.svg': 'image/svg+xml', '.html': 'text/html; charset=utf-8',
};

// A deterministic stand-in for the host LLM so UI tests exercise the real
// summary route and loading/success states without a model credential.
const summaryContext = {
  getDefaultModel: () => ({
    currentSelection: () => ({ provider: 'ui-fixture', model: 'summary-fixture' }),
  }),
  getLlm: () => ({
    async prepareCall() {
      return {
        config: {},
        async *stream() {
          yield {
            type: 'text-delta',
            text: '近日，[[A:示例作者]]团队在《示例期刊》发表了题为[[T:PDF 工作室示例文档]]的研究论文。该研究介绍本地编辑、批注与保存流程，[[K:说明文件解析、编辑和导出都在本机完成，原文不会被改动]]。\n\n文档还包含批注练习页和保存前检查清单，供读者练习标记与页面整理。',
          };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      };
    },
  }),
};

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);
    if (url.pathname === '/') {
      const html = await fsp.readFile(path.join(__dirname, 'harness.html'));
      res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (url.pathname === '/client.js') {
      const bytes = await fsp.readFile(path.join(ROOT, 'client.js'));
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
      res.end(bytes);
      return;
    }
    if (url.pathname.startsWith('/__test/')) {
      const name = url.pathname.slice('/__test/'.length);
      const allowed = {
        'react.development.js': path.join(ROOT, 'node_modules/react/umd/react.development.js'),
        'react-dom.development.js': path.join(ROOT, 'node_modules/react-dom/umd/react-dom.development.js'),
      };
      if (!allowed[name]) { res.writeHead(404).end(); return; }
      const bytes = await fsp.readFile(allowed[name]);
      res.writeHead(200, { 'content-type': MIME['.js'], 'cache-control': 'no-store' });
      res.end(bytes);
      return;
    }
    if (url.pathname.startsWith('/tests/')) {
      const name = path.basename(url.pathname);
      const file = path.join(__dirname, name);
      if (!fs.existsSync(file)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(name)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(await fsp.readFile(file));
      return;
    }
    // The queue tests assert the full ten-slot ceiling. Let the test host report
    // a roomy, deterministic memory sample so a busy development PC (or a
    // browser left open by another test) cannot make those tests flaky. The
    // production host still uses the real operating-system sample.
    if (url.pathname === '/api/pdf-studio/libraries/memory' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        totalMemory: 32 * 1024 ** 3,
        freeMemory: 16 * 1024 ** 3,
        processRss: 0,
        processHeapUsed: 0,
        processHeapTotal: 0,
        externalMemory: 0,
      }));
      return;
    }
    if (url.pathname.startsWith('/api/pdf-studio')) {
      await handleApi(req, res, summaryContext);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (error) {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    if (!res.writableEnded) res.end(String(error?.stack || error));
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`HARNESS http://127.0.0.1:${PORT}`);
  if (!HOLD) console.log('Use --hold to keep the server alive interactively.');
});

function close() { server.close(() => process.exit(0)); }
process.on('SIGINT', close);
process.on('SIGTERM', close);
