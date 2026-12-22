// Per-tab Agent conversation regression for the built client.
// The harness stands in for DSH's session runtime, but uses the real client
// state, real agent-context host routes and a real PDF text extraction path.
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
await fs.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(__dirname, 'demo.pdf');
const secondPath = path.join(artifacts, 'agent-second.pdf');

async function makeSecondPdf(file) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([420, 595]);
  page.drawText('AGENT SECOND PDF', { x: 36, y: 520, size: 22, font });
  page.drawText('A separate tab, a separate session.', { x: 36, y: 480, size: 12, font });
  await fs.writeFile(file, await doc.save());
}
await makeSecondPdf(secondPath);

const browser = await chromium.launch({
  executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
const contextRequests = [];
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
page.on('request', (request) => {
  if (request.url().includes('/api/pdf-studio/agent-context')) {
    contextRequests.push({
      method: request.method(),
      sessionId: new URL(request.url()).searchParams.get('sessionId'),
      body: request.postDataJSON(),
    });
  }
});

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const state = () => page.evaluate(() => {
  const a = window.__dshPDFTest.agent;
  return {
    created: a.created,
    retained: a.retained,
    released: a.released,
    renamed: a.renamed,
    archived: a.archived,
    unarchived: a.unarchived,
    mutated: a.mutated,
    engaged: [...a.engagedSessions],
    sessions: Object.fromEntries([...a.sessions].map(([id, session]) => [id, { ...session }])),
  };
});
async function waitAgentSlot(sessionId) {
  await page.waitForFunction((id) => (
    document.querySelector('.mock-agent-slot')?.dataset.session === id
    && document.querySelector('.pdfs-agent-inline')?.dataset.agentSession === id
  ), sessionId, { timeout: 30000 });
}
async function waitForContext(method, sessionId, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const hit = contextRequests.find((r) => r.method === method && r.sessionId === sessionId);
    if (hit) return hit;
    await page.waitForTimeout(100);
  }
  throw new Error(`did not observe ${method} agent-context for ${sessionId}`);
}
async function waitTabs(expected, activeName) {
  await page.waitForFunction(({ expected, activeName }) => {
    const tabs = [...document.querySelectorAll('.pdfs-tab')];
    return tabs.length === expected
      && !document.querySelector('.pdfs-opening-mask')
      && document.querySelector('.pdfs-tab.is-active .pdfs-tab-name')?.textContent?.includes(activeName);
  }, { expected, activeName }, { timeout: 120000 });
}
const tab = (name) => page.locator('.pdfs-tab', { hasText: name });

try {
  await page.goto(`${base}/?agent=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-welcome');
  await page.setInputFiles('input[type=file]', demoPath);
  await page.waitForSelector('.pdfs-sheet', { timeout: 60000 });
  await page.waitForFunction(() => window.__dshPDFTest.agent.created.length === 1, null, { timeout: 30000 });
  let snapshot = await state();
  const firstId = snapshot.created[0].sessionId;

  // The summary + conversation live together inside the right-hand insight
  // pane, and the old full-width bottom dock / toolbar toggle are gone.
  assert(await page.locator('.pdfs-props.is-insight .pdfs-summary').count() === 1, 'summary should sit inside the insight sidebar');
  assert(await page.locator('.pdfs-props.is-insight .pdfs-agent-inline').count() === 1, 'Agent dialog should sit inside the insight sidebar');
  assert(await page.locator('.pdfs-agent-toggle').count() === 0, 'old topbar Agent toggle should be removed');
  assert(await page.locator('.pdfs-agent-restore').count() === 0, 'old restore bar should be removed');
  assert(await page.locator('.pdfs-agent-dock').count() === 0, 'old bottom dock should be removed');
  const geometry = await page.evaluate(() => {
    const summary = document.querySelector('.pdfs-summary').getBoundingClientRect();
    const agent = document.querySelector('.pdfs-agent-inline').getBoundingClientRect();
    const panel = document.querySelector('.pdfs-props.is-insight').getBoundingClientRect();
    return { summaryBottom: summary.bottom, agentTop: agent.top, panelBottom: panel.bottom, agentBottom: agent.bottom };
  });
  assert(geometry.summaryBottom <= geometry.agentTop + 1, 'summary should be above the Agent conversation');
  assert(geometry.agentBottom <= geometry.panelBottom + 2, 'Agent conversation should end inside the sidebar');
  await page.waitForSelector('.pdfs-summary-text', { timeout: 30000 });
  assert((await page.locator('.pdfs-summary-text').innerText()).includes('PDF'), 'summary did not render in the insight pane');
  await waitAgentSlot(firstId);
  assert(await page.locator('.mock-agent-slot').isVisible(), 'first tab Agent slot should be visible');
  assert((await page.locator('.pdfs-agent-inline').innerText()).includes('已关联当前 PDF'), 'Agent header should say it is linked to the PDF');
  await page.screenshot({ path: path.join(artifacts, 'agent-inline.png') });

  // A brand-new PDF session is still blank, so it must stay out of the
  // reusable New Chat pool. Never fake the composer's engagement bookkeeping.
  await page.waitForFunction((id) => window.__dshPDFTest.agent.archived.some((entry) => entry.sessionId === id), firstId, { timeout: 30000 });
  snapshot = await state();
  assert(snapshot.created.length === 1, 'opening the first PDF should create exactly one session');
  assert(snapshot.retained.some((r) => r.sessionId === firstId), 'first session was not retained');
  assert(!snapshot.engaged.includes(firstId), 'the plugin must not forge workspace sidebar membership');
  assert(snapshot.sessions[firstId].blank === true, 'a new PDF session should remain blank before any real prompt');
  assert(snapshot.sessions[firstId].archived === true, 'a blank PDF session should be archived while it is provisional');
  assert(snapshot.mutated.length === 0, 'the plugin must not forge an engaged mutation');
  assert(snapshot.sessions[firstId].title === 'PDF · demo.pdf', 'first session should carry the PDF name');

  // Host acceptance of the first prompt flips blank -> false. The plugin then
  // unarchives the now-real conversation so it appears in the sidebar.
  await page.evaluate((id) => window.__dshPDFTest.agent.acceptFirstPrompt(id), firstId);
  await page.waitForFunction((id) => window.__dshPDFTest.agent.unarchived.some((entry) => entry.sessionId === id), firstId, { timeout: 30000 });
  snapshot = await state();
  assert(snapshot.sessions[firstId].blank === false, 'first prompt should make the PDF session non-blank');
  assert(snapshot.sessions[firstId].archived === false, 'a PDF session with a real prompt should be unarchived');
  assert(snapshot.created.length === 1, 'accepting a prompt must reuse the tab session instead of creating another one');

  const firstContext = await waitForContext('PUT', firstId);
  assert(firstContext.body.title === 'demo.pdf', 'agent context should carry the PDF title');
  assert(firstContext.body.pageCount === 3, 'agent context should carry the page count');
  assert(firstContext.body.text.includes('让每一页') && firstContext.body.text.includes('批注练习页'), 'agent context should carry extracted document text');

  // A second PDF gets its own fresh session id and its own document context.
  await page.setInputFiles('input[type=file]', secondPath);
  await waitTabs(2, 'agent-second.pdf');
  await page.waitForFunction(() => window.__dshPDFTest.agent.created.length === 2, null, { timeout: 30000 });
  snapshot = await state();
  const secondId = snapshot.created[1].sessionId;
  assert(firstId !== secondId, 'two PDF tabs must not share a conversation id');
  await waitAgentSlot(secondId);
  await page.waitForFunction((id) => window.__dshPDFTest.agent.archived.some((entry) => entry.sessionId === id), secondId, { timeout: 30000 });
  snapshot = await state();
  assert(await page.locator('.mock-agent-slot').getAttribute('data-session') === secondId, 'second tab should show only its own conversation');
  assert((await page.locator('.pdfs-agent-inline').getAttribute('data-agent-session')) === secondId, 'inline dialog should point at the second tab session');
  assert(snapshot.sessions[secondId].title === 'PDF · agent-second.pdf', 'second session should carry the second PDF name');
  assert(snapshot.sessions[secondId].blank === true, 'the second PDF session should still be blank before its first prompt');
  assert(snapshot.sessions[secondId].archived === true, 'the second blank PDF session should also be archived while provisional');
  const secondContext = await waitForContext('PUT', secondId);
  assert(secondContext.body.title === 'agent-second.pdf', 'second agent context should carry the second PDF title');
  assert(secondContext.body.pageCount === 1, 'second agent context should carry the one-page count');
  assert(secondContext.body.text.includes('AGENT SECOND PDF'), 'second agent context should carry the second PDF text');
  assert(!secondContext.body.text.includes('让每一页'), 'second agent context must not leak the first PDF');

  // Switching tabs restores the correct same session, not a new conversation.
  await tab('demo.pdf').locator('.pdfs-tab-main').click();
  await waitTabs(2, 'demo.pdf');
  await waitAgentSlot(firstId);
  snapshot = await state();
  assert(snapshot.created.length === 2, 'switching back should reuse the original session instead of creating another');
  assert(snapshot.sessions[firstId].archived === false, 'switching back should not archive the started conversation');
  assert(snapshot.archived.filter((entry) => entry.sessionId === firstId).length === 1, 'reconnecting a started PDF session must not archive it again');
  await tab('agent-second.pdf').locator('.pdfs-tab-main').click();
  await waitTabs(2, 'agent-second.pdf');
  await waitAgentSlot(secondId);
  snapshot = await state();
  assert(snapshot.archived.filter((entry) => entry.sessionId === secondId).length === 1, 'reconnecting a still-blank PDF session must not archive it again');

  // Closing a PDF removes its sidebar conversation and its document context.
  const secondArchiveCountBeforeClose = snapshot.archived.filter((entry) => entry.sessionId === secondId).length;
  await tab('agent-second.pdf').locator('.pdfs-tab-close').click();
  await waitTabs(1, 'demo.pdf');
  await page.waitForFunction(({ id, count }) => window.__dshPDFTest.agent.archived.filter((entry) => entry.sessionId === id).length > count, { id: secondId, count: secondArchiveCountBeforeClose });
  snapshot = await state();
  assert(snapshot.archived.filter((entry) => entry.sessionId === secondId).length === secondArchiveCountBeforeClose + 1, 'closing the second tab should archive only its session');
  assert(snapshot.sessions[secondId].archived === true, 'second session should be marked archived');
  assert(snapshot.sessions[firstId].archived !== true, 'first session must remain alive');
  await waitAgentSlot(firstId);
  const deleteSecond = await waitForContext('DELETE', secondId);
  assert(deleteSecond.sessionId === secondId, 'closing the tab should detach its agent context');

  await tab('demo.pdf').locator('.pdfs-tab-close').click();
  await page.waitForSelector('.pdfs-welcome');
  await page.waitForFunction((id) => {
    const a = window.__dshPDFTest.agent;
    return a.sessions.get(id)?.archived === true && a.archived.filter((entry) => entry.sessionId === id).length > 1;
  }, firstId);
  snapshot = await state();
  assert(snapshot.archived.filter((entry) => entry.sessionId === firstId).length === 2, 'closing the first tab should archive its conversation');
  assert(snapshot.sessions[firstId].archived === true, 'first session should be marked archived');
  await waitForContext('DELETE', firstId);

  if (errors.length) throw new Error(`browser errors: ${JSON.stringify(errors)}`);
  console.log('Per-tab Agent context / sidebar / close E2E OK');
} catch (error) {
  await page.screenshot({ path: path.join(artifacts, 'agent-inline-failure.png') }).catch(() => {});
  try {
    console.error('agent debug:', JSON.stringify(await page.evaluate(() => {
      const a = window.__dshPDFTest?.agent;
      return a ? {
        created: a.created, archived: a.archived, retained: a.retained,
        sessions: Object.fromEntries([...a.sessions].map(([id, s]) => [id, { ...s }])),
      } : null;
    })));
  } catch (evaluateError) {
    console.error('agent debug unavailable:', evaluateError);
  }
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
}
