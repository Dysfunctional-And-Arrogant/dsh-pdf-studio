// Whole-group Agent conversation in the library workspace.
// Reuses the real client build, real host routes, and the DSH session stub
// from tests/harness.html. The selected-document pane must still replace the
// group conversation, and closing it must restore the same group session.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const artifacts = path.join(__dirname, 'artifacts');
await fsp.mkdir(artifacts, { recursive: true });
const base = process.env.PDF_STUDIO_TEST_URL || 'http://127.0.0.1:7391';
const demoPath = path.join(__dirname, 'demo.pdf');
const testRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'dsh-pdf-group-agent-e2e-'));
const libraryName = '分组对话测试';

const assert = (condition, message) => { if (!condition) throw new Error(message); };
const browser = await chromium.launch({
  executablePath: process.env.PDF_STUDIO_BROWSER || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  headless: true,
  args: ['--no-sandbox'],
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const errors = [];
const failedResponses = [];
const contextRequests = [];
const ragIndexRequests = [];
let latestLibraryId = '';
let evidenceStub = null;
page.on('pageerror', (error) => errors.push(String(error?.stack || error)));
page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
page.on('response', (response) => {
  if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
});
page.on('request', (request) => {
  try {
    const parsed = new URL(request.url());
    if (parsed.pathname.startsWith('/api/pdf-studio/libraries/')) {
      const id = parsed.searchParams.get('id');
      if (id) latestLibraryId = id;
    }
  } catch { /* ignore malformed URL */ }
  if (request.url().includes('/api/pdf-studio/agent-context')) {
    let body = null;
    try { body = request.postDataJSON(); } catch { /* DELETE has no body */ }
    contextRequests.push({
      method: request.method(),
      sessionId: new URL(request.url()).searchParams.get('sessionId'),
      body,
    });
  }
  if (request.method() === 'POST' && request.url().includes('/api/pdf-studio/libraries/rag/index')) {
    ragIndexRequests.push(request.url());
  }
});
// Keep this UI test offline. The normal enrich route gets exercised elsewhere;
// here we only need the status transition to settle quickly.
let enrichRequests = 0;
await page.route('**/api/pdf-studio/libraries/enrich', async (route) => {
  enrichRequests += 1;
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ ok: true, matched: false, document: { id: 'stub-document' } }),
  });
});
// Retrieval itself is covered by the RAG unit tests and the real DSH check.
// Here the harness only needs a deterministic last-round source record to
// verify how the UI presents it and jumps into the cited PDF page.
await page.route('**/api/pdf-studio/libraries/rag/evidence**', async (route) => {
  if (!evidenceStub) return route.continue();
  await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(evidenceStub) });
});

async function waitUntil(predicate, timeout = 10000, label = 'condition') {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function waitForContext(method, sessionId, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const hit = contextRequests.find((request) => request.method === method && request.sessionId === sessionId);
    if (hit) return hit;
    await page.waitForTimeout(100);
  }
  throw new Error(`did not observe ${method} agent-context for ${sessionId}`);
}
async function groupSessionId() {
  await page.waitForFunction(() => {
    const dock = document.querySelector('.pdfs-kb-group-chat .pdfs-agent-inline');
    const slot = document.querySelector('.mock-agent-slot');
    return dock && slot && slot.dataset.session === dock.dataset.agentSession;
  }, null, { timeout: 30000 });
  return page.locator('.pdfs-kb-group-chat .pdfs-agent-inline').getAttribute('data-agent-session');
}

try {
  await page.goto(`${base}/?agent=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.pdfs-kb-home');

  // Create a real persistent library through the folder dialog.
  await page.locator('.pdfs-kb-home button', { hasText: '新建知识库' }).click();
  await page.waitForSelector('.pdfs-kb-folder-dialog');
  const dialog = page.locator('.pdfs-kb-folder-dialog');
  await page.waitForFunction(() => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    return root?.querySelector('.pdfs-kb-path-status') && !root.querySelector('.pdfs-spinner');
  });
  await dialog.locator('input[aria-label="文件夹路径"]').fill(testRoot);
  await page.waitForFunction((parent) => (
    document.querySelector('.pdfs-kb-folder-dialog .pdfs-kb-path-input')?.value === parent
  ), testRoot);
  await dialog.locator('button', { hasText: '前往' }).click();
  await page.waitForFunction((parent) => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    return root
      && root.querySelector('.pdfs-kb-path-input')?.value === parent
      && root.querySelector('.pdfs-kb-path-status')
      && !root.querySelector('.pdfs-spinner');
  }, testRoot);
  await dialog.locator('input[placeholder="例如：神经免疫文献"]').fill(libraryName);
  await dialog.locator('button', { hasText: '在这里新建' }).click();
  await page.waitForSelector('.pdfs-kb');
  await page.waitForSelector('.pdfs-kb-empty');

  // With no document selected, the third column is the whole-group chat.
  const allSession = await groupSessionId();
  assert(allSession.startsWith('pdfkb-group-'), `expected a deterministic group session id, got ${allSession}`);
  let request = await waitForContext('PUT', allSession);
  assert(request.body?.kind === 'group' && request.body?.groupId === 'all', 'the initial group chat should attach the "all documents" context');
  assert(request.body?.searchMode === 'auto', 'the group chat should start in auto search mode');
  let title = await page.locator('.pdfs-kb-group-chat .pdfs-agent-inline').innerText();
  assert(title.includes('已关联当前分组「全部文献」 · 0 篇文献'), `the empty group chat should name the group and count: ${title}`);
  assert(await page.locator('.pdfs-kb-detail').count() === 1, 'the group chat should reuse the detail column styling');
  const groupGeometry = await page.evaluate(() => {
    const chat = document.querySelector('.pdfs-kb-group-chat').getBoundingClientRect();
    const body = document.querySelector('.pdfs-kb-body').getBoundingClientRect();
    return { width: chat.width, right: chat.right, bodyRight: body.right };
  });
  assert(groupGeometry.width >= 300, `the group chat should use the right detail width, got ${groupGeometry.width}`);
  assert(Math.abs(groupGeometry.right - groupGeometry.bodyRight) <= 2, 'the group chat should sit at the right edge of the body');
  let state = await page.evaluate(() => {
    const a = window.__dshPDFTest.agent;
    return { created: [...a.created], sessions: Object.fromEntries([...a.sessions].map(([id, s]) => [id, { ...s }])) };
  });
  assert(state.created.length === 1 && state.created[0].sessionId === allSession, 'entering the library should create exactly one group session');
  assert(state.sessions[allSession].title.startsWith('知识库 · 全部文献 · '), 'the group session should carry a knowledge-base title prefix');

  // A new group gets its own group session. Put the imported document in it
  // through the same select control a user sees on the list row.
  const chooserPromise = page.waitForEvent('filechooser');
  await page.locator('.pdfs-kb-toolbar button', { hasText: '导入文件' }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles(demoPath);
  await page.waitForSelector('.pdfs-kb-card', { timeout: 30000 });
  await page.locator('.pdfs-kb-group-create input').fill('NK细胞');
  await page.locator('.pdfs-kb-group-create button', { hasText: '新建' }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('.pdfs-kb-group-item')].some((el) => el.textContent.includes('NK细胞')));
  await page.locator('.pdfs-kb-row-group-select').selectOption({ label: 'NK细胞' });
  await page.waitForFunction(() => {
    const item = [...document.querySelectorAll('.pdfs-kb-group-item')].find((el) => el.textContent.includes('NK细胞'));
    return item && /NK细胞\s*1\s*$/.test(item.textContent.trim());
  }, null, { timeout: 30000 });
  const nkGroupId = await page.locator('.pdfs-kb-row-group-select option', { hasText: 'NK细胞' }).getAttribute('value');
  await page.locator('.pdfs-kb-group-item', { hasText: 'NK细胞' }).click();
  await page.waitForFunction(() => document.querySelector('.pdfs-kb-group-item.is-active')?.textContent?.includes('NK细胞'));
  const nkSession = await groupSessionId();
  assert(nkSession !== allSession, 'each group should own a different DSH session');
  assert(nkSession.endsWith(`-${nkGroupId}`), 'the session id should include the selected group key');
  request = await waitForContext('PUT', nkSession);
  assert(request.body?.kind === 'group' && request.body?.groupId === nkGroupId,
    'the new group session should receive that group, not the all-documents snapshot');
  await waitUntil(async () => (
    (await page.locator('.pdfs-kb-group-chat .pdfs-agent-inline').innerText()).includes('已关联当前分组「NK细胞」 · 1 篇文献')
  ), 15000, 'the group subtitle to report one document');
  await page.waitForFunction(() => document.querySelectorAll('.pdfs-kb-card').length === 1, null, { timeout: 30000 });
  assert(await page.locator('.pdfs-kb-card').count() === 1, 'the selected group should show its one document');
  const ragBar = page.locator('.pdfs-kb-rag');
  await ragBar.waitFor({ state: 'visible' });
  assert(await ragBar.locator('button').count() === 0,
    'the group chat must not require a manual index button');
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-rag')?.textContent?.replace(/\s+/g, '') === '原文索引100%'
  ), null, { timeout: 30000 });
  const ragText = (await ragBar.innerText()).replace(/\s+/g, '');
  assert(/^原文索引\d+%$/.test(ragText),
    `the RAG status should only show a percentage, got: ${ragText}`);
  assert(ragText === '原文索引100%',
    `opening the group chat should complete its index automatically, got: ${ragText}`);
  assert(ragIndexRequests.length >= 1,
    'opening the group chat should automatically request its original-paper index');
  const listed = await page.evaluate(async (libraryId) => {
    const response = await fetch(
      `/api/pdf-studio/libraries/documents?id=${encodeURIComponent(libraryId)}`
      + '&q=&tag=&groupId=all&page=1&pageSize=25',
    );
    return (await response.json()).documents || [];
  }, latestLibraryId);
  assert(listed.length === 1, 'the UI fixture should list the imported PDF');
  evidenceStub = {
    ok: true,
    evidence: {
      turn: 1,
      step: 1,
      query: 'perforin granule trafficking',
      sources: [{
        id: 'S1', chunkId: 'e2e-source-chunk', documentId: listed[0].id,
        title: listed[0].title, page: '第 2 页', pageStart: 2, pageEnd: 2,
        section: '结果', retrieval: 'fulltext', channels: ['fts5'], text: 'A short excerpt.',
      }],
      usedChars: 600, at: Date.now(), indexPending: false, reason: '', warning: '',
    },
  };
  // Selecting a document swaps in its detail/summary. Closing that pane must
  // restore the exact same group session (same id, no duplicate create).
  const beforeDetail = await page.evaluate(() => window.__dshPDFTest.agent.created.length);
  await page.locator('.pdfs-kb-card-title').click();
  await page.waitForSelector('.pdfs-kb-detail-close');
  assert((await page.locator('.pdfs-kb-detail-close').innerText()).trim() === '<<<',
    'the top-right close button should show <<< instead of an X icon');
  assert(await page.locator('.pdfs-kb-detail-close').getAttribute('aria-label') === '关闭详情页',
    'the top-right <<< button should be labelled 关闭详情页');
  assert(await page.locator('.pdfs-kb-group-chat').count() === 0, 'selecting a document should hide the group chat');
  assert(await page.locator('.pdfs-kb-detail').count() === 1, 'the selected document detail should replace the group chat');
  const detailWidth = await page.evaluate(() => document.querySelector('.pdfs-kb-detail').getBoundingClientRect().width);
  assert(Math.abs(detailWidth - groupGeometry.width) <= 2,
    `group chat and document detail should share the same right-pane width (${groupGeometry.width} vs ${detailWidth})`);
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent-detail.png') });
  await page.locator('.pdfs-kb-detail-close').click();
  await page.waitForSelector('.pdfs-kb-group-chat');
  const restored = await groupSessionId();
  assert(restored === nkSession, 'closing document detail should restore the same group conversation');
  assert(await page.evaluate(() => window.__dshPDFTest.agent.created.length) === beforeDetail,
    'restoring the group chat should not create another DSH session');
  state = await page.evaluate(() => {
    const a = window.__dshPDFTest.agent;
    return { released: [...a.released], created: a.created.length };
  });
  assert(state.released.includes(nkSession), 'the selected document pane should have released the group session reference before restoring it');
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent.png') });

  // “新对话” clears the group's context by moving it to a fresh DSH session.
  // The old transcript remains in its session, and only this group moves.
  const createdBeforeClear = await page.evaluate(() => window.__dshPDFTest.agent.created.length);
  await page.locator('.pdfs-kb-group-chat button', { hasText: '新对话' }).click();
  await page.waitForFunction((oldId) => {
    const dock = document.querySelector('.pdfs-kb-group-chat .pdfs-agent-inline');
    const slot = document.querySelector('.mock-agent-slot');
    return dock && slot
      && dock.dataset.agentSession !== oldId
      && slot.dataset.session === dock.dataset.agentSession;
  }, nkSession, { timeout: 30000 });
  const clearedSession = await groupSessionId();
  assert(clearedSession.startsWith(`${nkSession}-g`),
    `新对话 should point the group to a new generation session, got ${clearedSession}`);
  state = await page.evaluate(() => {
    const a = window.__dshPDFTest.agent;
    return { created: a.created.length, lastCreated: a.created.at(-1), sessions: [...a.sessions.keys()] };
  });
  assert(state.created === createdBeforeClear + 1 && state.lastCreated?.sessionId === clearedSession,
    '新对话 should create exactly one new DSH session');
  assert(state.sessions.includes(nkSession), 'the cleared conversation should stay recoverable in its old session');
  request = await waitForContext('PUT', clearedSession);
  assert(request.body?.kind === 'group' && request.body?.groupId === nkGroupId,
    'the fresh group session should receive the same group context');
  assert((await page.locator('.pdfs-kb-group-chat .pdfs-agent-inline').innerText())
    .includes('已关联当前分组「NK细胞」 · 1 篇文献'),
    'the fresh group conversation should still name its group and document count');
  const storedGenerations = await page.evaluate(() => (
    JSON.parse(localStorage.getItem('dsh-pdf-studio.group-session-generations.v1') || '{}')
  ));
  assert(storedGenerations[`${latestLibraryId}:${nkGroupId}`] === 1,
    'the new group session generation should survive a reload');

  // Switching groups must not leak the generation into other groups, and
  // returning to this group must reuse the session just created.
  await page.locator('.pdfs-kb-group-item', { hasText: '全部文献' }).click();
  const allAgain = await groupSessionId();
  assert(allAgain === allSession, `another group should keep its original session, got ${allAgain}`);
  await page.locator('.pdfs-kb-group-item', { hasText: 'NK细胞' }).click();
  const clearedAgain = await groupSessionId();
  assert(clearedAgain === clearedSession, `returning to the group should reuse ${clearedSession}, got ${clearedAgain}`);

  // Retrieval mode is a per-group choice. Auto stays conservative for normal
  // questions; method discovery is explicit and sends the chosen mode to the
  // group context before the next question.
  const modeButtons = page.locator('.pdfs-kb-search-mode-button');
  assert(await modeButtons.count() === 3, 'the group chat should expose auto, targeted and discovery search modes');
  assert(await modeButtons.nth(0).getAttribute('aria-pressed') === 'true',
    'auto mode should be selected by default for a fresh group');
  assert((await page.locator('.pdfs-kb-search-mode-hint').innerText()).includes('定向检索'),
    'the selected mode should have a visible explanation');
  await modeButtons.filter({ hasText: '方法发现' }).click();
  await waitUntil(async () => contextRequests.some((entry) => (
    entry.method === 'PUT' && entry.sessionId === clearedAgain && entry.body?.searchMode === 'discovery'
  )), 10000, 'switching to method-discovery search mode to update the group context');
  assert(await modeButtons.filter({ hasText: '方法发现' }).getAttribute('aria-pressed') === 'true',
    'the method-discovery button should be pressed after switching');
  evidenceStub.evidence.searchMode = 'discovery';
  evidenceStub.evidence.requestedMode = 'discovery';
  evidenceStub.evidence.discovery = {
    requestedMode: 'discovery',
    mode: 'discovery',
    candidateCount: 16,
    queryCount: 4,
    extraction: 'model',
    warning: '',
    methods: [{
      label: 'IL-12 + IL-18 联合刺激',
      action: '用 IL-12 与 IL-18 联合刺激 NK 细胞',
      context: '体外原代 NK 细胞',
      result: 'IFN-γ 与细胞毒性升高',
      evidence: ['S1'],
    }],
  };
  const discoveryDetails = page.locator('.pdfs-kb-rag-discovery');
  await discoveryDetails.waitFor({ state: 'visible', timeout: 15000 });
  assert((await discoveryDetails.locator('summary').innerText())
    .includes('方法发现 · 1 个候选方法族 · 扫描 16 个片段'),
  'the group chat should show a discovery summary with the candidate count');
  await discoveryDetails.locator('summary').click();
  const discoveryItem = discoveryDetails.locator('.pdfs-kb-rag-discovery-item');
  await discoveryItem.waitFor({ state: 'visible' });
  const discoveryItemText = await discoveryItem.innerText();
  assert(discoveryItemText.includes('IL-12 + IL-18 联合刺激')
    && discoveryItemText.includes('操作：') && discoveryItemText.includes('证据：[S1]'),
  'the discovery summary should show the method family, conditions and source badges');
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent-discovery.png') });
  assert(await page.evaluate((key) => (
    localStorage.getItem(`dsh-pdf-studio.group-search-mode.v1:${key}`)
  ), `${latestLibraryId}:${nkGroupId}`) === 'discovery',
  'the group search mode should persist in local browser storage');
  console.log('Method-discovery mode and candidate method summary are visible');

  // The evidence list is the shortcut from an answer back to its cited page.
  const evidenceDetails = page.locator('.pdfs-kb-rag-evidence:not(.pdfs-kb-rag-discovery)');
  await evidenceDetails.waitFor({ state: 'visible', timeout: 15000 });
  assert((await evidenceDetails.locator('summary').innerText()).includes('本轮检索来源 · 1 个原文片段'),
    'the group chat should surface the last retrieval sources');
  await evidenceDetails.locator('summary').click();
  const evidenceItem = page.locator('.pdfs-kb-rag-evidence-item');
  await evidenceItem.waitFor({ state: 'visible' });
  const evidenceItemText = await evidenceItem.innerText();
  assert(evidenceItemText.includes('[S1]') && evidenceItemText.includes('第 2 页')
    && evidenceItemText.includes('结果'), 'the source item should show its citation badge, page and section');
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent-evidence.png') });

  // An answer's plain [S#] citations are real links too. The harness appends
  // the same assistant-step DOM shape DSH produces (with its turn marker).
  const insertedAnswer = await page.evaluate(() => {
    const slot = document.querySelector('.mock-agent-slot');
    if (!slot) return false;
    const answer = document.createElement('div');
    answer.setAttribute('data-chat-flow-kind', 'assistant-step');
    answer.setAttribute('data-chat-turn', '1');
    answer.textContent = '模拟回答：囊泡转运 [S1, 第 2 页] 支持这一结论；[S9] 没有对应来源。';
    slot.appendChild(answer);
    return true;
  });
  assert(insertedAnswer, 'the group chat should still contain the mock DSH transcript');
  const answerCitation = page.locator('.mock-agent-slot [data-chat-flow-kind="assistant-step"] a.pdfs-rag-citation');
  await answerCitation.waitFor({ state: 'visible', timeout: 10000 });
  assert(await answerCitation.count() === 1, 'a matching S# citation should be the only linkified source label');
  assert((await answerCitation.innerText()) === '[S1, 第 2 页]',
    'the link text should retain the source number and cited page');
  assert((await answerCitation.getAttribute('href'))?.startsWith('dsh-pdf-studio://source?'),
    'the citation should use the in-app PDF source link scheme');
  assert((await page.locator('.mock-agent-slot [data-chat-flow-kind="assistant-step"]').innerText()).includes('[S9]'),
    'an S# label without a retrieved source must stay plain text');
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent-citation-link.png') });
  await answerCitation.click();
  await page.waitForSelector('.pdfs-app', { timeout: 20000 });
  await page.waitForFunction(() => (
    document.querySelector('input[aria-label="当前页码"]')?.value === '2'
  ), null, { timeout: 20000 });
  assert(await page.locator('.pdfs-page-canvas').count() >= 1,
    'clicking an answer citation should open the real PDF viewer at the cited page');
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent-source-page.png') });
  console.log('Citation link opened the cited PDF at page 2');
  const pdfTabSession = await page.locator('.pdfs-app .pdfs-agent-inline').getAttribute('data-agent-session');
  assert(pdfTabSession, 'the opened PDF tab should have its own DSH conversation session');

  // Going back to the library is not closing the tab. Keep the PDF open in
  // the background, then close the library from the library list/groupe chat.
  // It must close the PDF tab itself and archive its DSH conversation too.
  await page.locator('.pdfs-props-return').click();
  await page.waitForSelector('.pdfs-kb-group-chat', { timeout: 15000 });

  // A later retrieval round must not repoint an older answer's plain [S1].
  // Update the stubbed latest evidence to another page, then give turn 1 and
  // turn 2 the same source label. Each label resolves to its own round.
  evidenceStub = {
    ok: true,
    evidence: {
      turn: 2,
      step: 1,
      query: 'new context',
      sources: [{
        id: 'S1', chunkId: 'e2e-source-turn-2', documentId: listed[0].id,
        title: listed[0].title, page: '第 1 页', pageStart: 1, pageEnd: 1,
        section: '首页', retrieval: 'fulltext', channels: ['fts5'], text: 'Another excerpt.',
      }],
      usedChars: 600, at: Date.now(), indexPending: false, reason: '', warning: '',
    },
  };
  await page.waitForFunction(() => (
    document.querySelector('.pdfs-kb-rag-evidence-item')?.textContent?.includes('第 1 页')
  ), null, { timeout: 15000 });
  await page.evaluate(() => {
    const slot = document.querySelector('.mock-agent-slot');
    // This mock is only the static transcript shell; reset it before giving
    // it the two turns needed for the isolation check.
    slot.replaceChildren();
    for (const [turn, text] of [['1', '旧回答 [S1]'], ['2', '新回答 [S1]']]) {
      const answer = document.createElement('div');
      answer.setAttribute('data-chat-flow-kind', 'assistant-step');
      answer.setAttribute('data-chat-turn', turn);
      answer.textContent = text;
      slot.appendChild(answer);
    }
  });
  await page.waitForFunction(() => (
    document.querySelectorAll('.mock-agent-slot [data-chat-flow-kind="assistant-step"] a.pdfs-rag-citation').length === 2
  ), null, { timeout: 10000 });
  const turnCitationHrefs = await page.evaluate(() => (
    [...document.querySelectorAll('.mock-agent-slot [data-chat-flow-kind="assistant-step"] a.pdfs-rag-citation')]
      .map((anchor) => anchor.getAttribute('href'))
  ));
  assert(turnCitationHrefs[0].includes('page=2') && turnCitationHrefs[1].includes('page=1'),
    `each turn's citation should point to its own sources, got ${JSON.stringify(turnCitationHrefs)}`);
  await page.screenshot({ path: path.join(artifacts, 'kb-group-agent-citation-turns.png') });
  console.log('Old and new answers kept their own turn-specific citation links');

  await page.evaluate((sessionId) => window.__dshPDFTest.agent.acceptFirstPrompt(sessionId), clearedSession);
  await waitUntil(() => page.evaluate((sessionId) => (
    window.__dshPDFTest.agent.unarchived.some((entry) => entry.sessionId === sessionId)
  ), clearedSession), 5000, 'the first prompt to unarchive the group session');
  const archivedBeforeClose = await page.evaluate(() => window.__dshPDFTest.agent.archived.length);
  await page.locator('.pdfs-kb-toolbar button', { hasText: '关闭知识库' }).click();
  await page.waitForSelector('.pdfs-kb-home', { timeout: 15000 });
  await waitUntil(() => page.evaluate((count) => (
    window.__dshPDFTest.agent.archived.length > count
  ), archivedBeforeClose), 5000, 'closing the library to archive its group conversation');
  const archivedOnClose = await page.evaluate(() => (
    window.__dshPDFTest.agent.archived.at(-1)?.sessionId
  ));
  assert(archivedOnClose === clearedSession,
    `closing the library should retire the visible group conversation, got ${archivedOnClose}`);
  const archivedAfterClose = await page.evaluate(() => (
    window.__dshPDFTest.agent.archived.map((entry) => entry.sessionId)
  ));
  assert(archivedAfterClose.includes(pdfTabSession),
    `closing the library should also archive the PDF tab conversation, got ${pdfTabSession}`);
  assert(await page.locator('.pdfs-app .pdfs-tabs').count() === 0,
    'closing the library should close the background PDF tab, not only hide the library');
  await waitUntil(() => page.workers().filter((worker) => /pdf\.worker/i.test(worker.url())).length === 0,
    10000, 'closing the library to release background PDF.js workers');
  let generations = await page.evaluate(() => (
    JSON.parse(localStorage.getItem('dsh-pdf-studio.group-session-generations.v1') || '{}')
  ));
  assert(generations[`${latestLibraryId}:${nkGroupId}`] === 1,
    'closing the library should archive the old group conversation without pretending to start a new same-handle conversation');
  const createdBeforeReopen = await page.evaluate(() => window.__dshPDFTest.agent.created.length);

  // Reopen the same library. Its group chat must be a usable new session.
  await page.locator('.pdfs-kb-home button', { hasText: '打开知识库' }).click();
  await page.waitForSelector('.pdfs-kb-folder-dialog');
  await page.waitForFunction(() => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    return root?.querySelector('.pdfs-kb-path-status') && !root.querySelector('.pdfs-spinner');
  });
  const libraryDir = path.join(testRoot, libraryName);
  await dialog.locator('input[aria-label="文件夹路径"]').fill(libraryDir);
  await page.waitForFunction((folder) => (
    document.querySelector('.pdfs-kb-folder-dialog .pdfs-kb-path-input')?.value === folder
  ), libraryDir);
  await dialog.locator('button', { hasText: '前往' }).click();
  await page.waitForFunction(() => {
    const root = document.querySelector('.pdfs-kb-folder-dialog');
    const status = root?.querySelector('.pdfs-kb-path-status');
    const open = [...(root?.querySelectorAll('button') || [])]
      .find((button) => button.textContent.includes('打开这个知识库'));
    return status?.textContent.includes('包含知识库') && open && !open.disabled;
  });
  await dialog.locator('button', { hasText: '打开这个知识库' }).click();
  await page.waitForSelector('.pdfs-kb', { timeout: 15000 });
  const reopenedNkGroup = page.locator('.pdfs-kb-group-item', { hasText: 'NK细胞' });
  await reopenedNkGroup.waitFor({ state: 'visible', timeout: 15000 });
  await reopenedNkGroup.click();
  await page.waitForFunction(() => document.querySelector('.pdfs-kb-group-item.is-active')?.textContent?.includes('NK细胞'));
  const reopenedNk = await groupSessionId();
  assert(reopenedNk !== clearedSession
    && reopenedNk === `pdfkb-group-${latestLibraryId}-${nkGroupId}`,
  `reopening the library should allocate a fresh library id and group session, got ${reopenedNk}`);
  const createdAfterReopen = await page.evaluate(() => window.__dshPDFTest.agent.created.length);
  assert(createdAfterReopen > createdBeforeReopen && reopenedNk !== clearedSession,
    'the reopened group must not reuse the retired archived conversation');
  request = await waitForContext('PUT', reopenedNk);
  assert(request.body?.kind === 'group' && request.body?.groupId === nkGroupId,
    'the fresh group conversation should receive the same group context');

  // A blank session was never a real conversation: closing the library keeps
  // its generation unchanged so repeatedly opening and closing does not churn ids.
  await page.locator('.pdfs-kb-toolbar button', { hasText: '关闭知识库' }).click();
  await page.waitForSelector('.pdfs-kb-home', { timeout: 15000 });
  generations = await page.evaluate(() => (
    JSON.parse(localStorage.getItem('dsh-pdf-studio.group-session-generations.v1') || '{}')
  ));
  assert(generations[`${latestLibraryId}:${nkGroupId}`] === undefined,
    'closing a still-blank group conversation should not advance its generation');

  // This spec stays focused on the new group conversation. Background
  // enrichment and summary generation are covered by the library/summary E2E
  // suites; here the enrich route is only stubbed to keep the flow offline.
  await fsp.rm(testRoot, { recursive: true, force: true }).catch(() => {});
  assert(errors.length === 0, `page errors: ${errors.join('\n')} | failed: ${failedResponses.join(' | ')}`);
  console.log(`Knowledge-library group Agent E2E OK (${allSession} -> ${nkSession})`);
} finally {
  await browser.close();
}
