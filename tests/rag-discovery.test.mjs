import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GROUP_SEARCH_MODES,
  normalizeGroupSearchMode,
  isOpenEndedMethodQuestion,
  resolveGroupSearchMode,
  coreConceptQuery,
  buildDiscoveryQueries,
  fuseDiscoveryCandidates,
  buildMethodDiscoveryPrompt,
  parseMethodDiscoveryOutput,
  buildMethodDiscoveryDigest,
  publicMethodDiscovery,
} from '../rag-discovery.js';

test('search modes normalize to auto by default and auto only opens up method questions', () => {
  assert.deepEqual(GROUP_SEARCH_MODES, ['auto', 'targeted', 'discovery']);
  assert.equal(normalizeGroupSearchMode(undefined), 'auto');
  assert.equal(normalizeGroupSearchMode('unexpected'), 'auto');
  assert.equal(normalizeGroupSearchMode(' DISCOVERY '), 'discovery');

  for (const query of ['如何激活 NK 细胞？', '有哪些方法可以扩增 NK 细胞？', 'How can I activate NK cells?']) {
    assert.equal(isOpenEndedMethodQuestion(query), true, query);
    assert.equal(resolveGroupSearchMode('auto', query), 'discovery', query);
    assert.equal(resolveGroupSearchMode('targeted', query), 'targeted', query);
  }
  for (const query of ['这篇论文的结论是什么？', 'CGRP 在 NK 细胞中的作用是什么？', '']) {
    assert.equal(isOpenEndedMethodQuestion(query), false, query);
    assert.equal(resolveGroupSearchMode('auto', query), 'targeted', query);
  }
  assert.equal(resolveGroupSearchMode('discovery', '这篇论文的结论是什么？'), 'discovery');
});

test('concept cleanup strips boilerplate and widens a question with cheap lexical probes', () => {
  assert.equal(coreConceptQuery('如何激活 NK 细胞？'), '激活 nk 细胞');
  assert.equal(coreConceptQuery('What methods can expand NK cells?'), 'expand nk cells');

  const probes = buildDiscoveryQueries('如何激活 NK 细胞？');
  assert.equal(probes[0], '如何激活 NK 细胞？');
  assert.equal(probes.length >= 3 && probes.length <= 6, true);
  assert.equal(probes.includes('激活 nk 细胞'), true);
  assert.equal(probes.some((text) => text.includes('刺激') && text.includes('培养')), true);
  assert.equal(new Set(probes).size, probes.length);
  assert.deepEqual(buildDiscoveryQueries('  '), []);
});

test('discovery fusion merges overlapping probes and rewards direct method language', () => {
  const a = { chunkId: 'a', documentId: 1, chunkIndex: 0, text: '方法 实验 处理 刺激 剂量 浓度 孵育' };
  const b = { chunkId: 'b', documentId: 1, chunkIndex: 1, text: '结果 讨论' };
  const c = { chunkId: 'c', documentId: 2, chunkIndex: 0, text: '结果' };
  const fused = fuseDiscoveryCandidates([
    { label: 'original', hits: [a, b] },
    { label: 'probe-1', hits: [b, c], weight: 0.85 },
  ], { limit: 2 });
  assert.equal(fused.length, 2);
  assert.equal(fused[0].chunkId, 'b');
  assert.deepEqual(fused[0].channels, ['original', 'probe-1']);
  assert.equal(fused[0].retrieval, 'discovery');
  assert.equal(fused[0].rank, 1);
  assert.equal(fused[1].chunkId, 'a');
});

test('method extractor JSON is validated, merged and cited only from supplied sources', () => {
  const sources = [
    { id: 'S1', title: 'Paper A', page: '第 2 页', documentId: 'a', pageStart: 2, pageEnd: 2 },
    { id: 'S2', title: 'Paper B', page: '第 4 页', documentId: 'b', pageStart: 4, pageEnd: 4 },
  ];
  const raw = '```json\n' + JSON.stringify({ methods: [
    {
      name: 'IL-12 + IL-18 联合刺激', action: '用 IL-12 和 IL-18 刺激',
      context: '人 NK 细胞', result: 'IFN-γ 升高', evidence: ['S1'],
    },
    {
      name: 'il-12 + il-18 联合刺激', action: '另一段操作', context: '小鼠 NK 细胞', evidence: ['S2', 'S99'],
    },
    { name: '没有来源', action: '不应保留', evidence: ['S99'] },
  ] }) + '\n```';
  const parsed = parseMethodDiscoveryOutput(raw, sources);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.methods.length, 1);
  assert.equal(parsed.methods[0].label, 'IL-12 + IL-18 联合刺激');
  assert.deepEqual(parsed.methods[0].evidence, ['S1', 'S2']);
  assert.equal(parsed.methods[0].context, '人 NK 细胞');
  assert.equal(parseMethodDiscoveryOutput('not json', sources).ok, false);
  assert.deepEqual(parseMethodDiscoveryOutput('{"methods":[]}', sources).methods, []);
});

test('method digest emits real citation links and the public discovery shape is limited', () => {
  const sources = [
    { id: 'S1', title: 'Paper A', page: '第 2 页', documentId: 'a', pageStart: 2, pageEnd: 2,
      citationUrl: 'dsh-pdf-studio://source?doc=a&page=2&s=S1' },
  ];
  const prompt = buildMethodDiscoveryPrompt({ query: '如何激活 NK 细胞？', groupLabel: 'NK细胞', sources: [
    { ...sources[0], text: '用 IL-12 加 IL-18 刺激原代 NK 细胞。' },
  ] });
  assert.match(prompt, /用户问题：如何激活 NK 细胞？/);
  assert.match(prompt, /\[S1\] Paper A · 第 2 页/);
  assert.match(prompt, /IL-12 加 IL-18/);

  const digest = buildMethodDiscoveryDigest({ sources, methods: [{
    label: 'IL-12 + IL-18 联合刺激', action: '用 IL-12 和 IL-18 刺激', evidence: ['S1'],
  }] });
  assert.match(digest, /\[S1, 第 2 页\]\(dsh-pdf-studio:\/\/source\?doc=a&page=2&s=S1\)/);
  assert.match(digest, /方法族/);

  const publicValue = publicMethodDiscovery({
    requestedMode: 'auto', mode: 'discovery', candidateCount: 12, queryCount: 4,
    methods: [{ label: '方法 A', action: '操作', context: '场景', result: '结果', evidence: ['S1'] }],
  });
  assert.equal(publicValue.mode, 'discovery');
  assert.deepEqual(publicValue.methods[0].evidence, ['S1']);
});
