import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSummaryMarkup } from '../src/summary-format.js';
import { SUMMARY_MAX_TOKENS, SUMMARY_SYSTEM_PROMPT } from '../host.js';

test('parses title, author and key emphasis into typed runs', () => {
  const summary = [
    '近日，[[A:Ada Lovelace 与 Grace Hopper]]团队在《Journal of Tests》发表了题为[[T:Imaging [18F]FDG uptake in sample 7]]的研究论文。该研究[[K:在 128 份样本中观察到 X 与 Y 的强关联（P < 0.001）]]。',
    '',
    '最后一段。',
  ].join('\n');

  assert.deepEqual(parseSummaryMarkup(summary), [
    [
      { kind: 'text', text: '近日，' },
      { kind: 'authors', text: 'Ada Lovelace 与 Grace Hopper' },
      { kind: 'text', text: '团队在《Journal of Tests》发表了题为' },
      { kind: 'title', text: 'Imaging [18F]FDG uptake in sample 7' },
      { kind: 'text', text: '的研究论文。该研究' },
      { kind: 'key', text: '在 128 份样本中观察到 X 与 Y 的强关联（P < 0.001）' },
      { kind: 'text', text: '。' },
    ],
    [{ kind: 'text', text: '最后一段。' }],
  ]);
});

test('keeps legacy plain-text summaries readable', () => {
  assert.deepEqual(parseSummaryMarkup('第一段。\n\n第二段第一行。\n第二行。'), [
    [{ kind: 'text', text: '第一段。' }],
    [{ kind: 'text', text: '第二段第一行。\n第二行。' }],
  ]);
  assert.deepEqual(parseSummaryMarkup(''), []);
  assert.deepEqual(parseSummaryMarkup(null), []);
});

test('malformed and unknown markers stay literal text, never HTML', () => {
  const malformed = '<strong>不是标签</strong> [[X:未知]] [[T:未闭合 [[K:   ]]';
  assert.deepEqual(parseSummaryMarkup(malformed), [
    [{ kind: 'text', text: malformed }],
  ]);
  assert.deepEqual(parseSummaryMarkup('<script>alert(1)</script>'), [
    [{ kind: 'text', text: '<script>alert(1)</script>' }],
  ]);
});

test('summary prompt requires the three inline emphasis tags and source fidelity', () => {
  for (const marker of ["[[T:", "[[A:", "[[K:"]) {
    assert.ok(SUMMARY_SYSTEM_PROMPT.includes(marker), `prompt should document ${marker}`);
  }
  assert.match(SUMMARY_SYSTEM_PROMPT, /蓝色加粗、正体/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /黑色加粗/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /红色加粗/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /只依据提供的文本/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /不要使用 Markdown/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /机构\/团队 \+ 主要作者 \+ 团队/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /不要自行写出“共同第一作者”/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /原文没有明说的剂量高低/);
  assert.match(SUMMARY_SYSTEM_PROMPT, /建议 30–60 个汉字/);
});

test('summary token budget leaves room for reasoning and the visible reply', () => {
  // With 1800 tokens, DeepSeek could spend the entire budget on reasoning and
  // finish with max-tokens before emitting any summary text.
  assert.ok(SUMMARY_MAX_TOKENS >= 4096);
});
