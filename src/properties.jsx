import React, { useEffect, useRef } from 'react';
import Icon from './icons.jsx';
import { AgentDock } from './agent-dock.jsx';

const TOOL_LABELS = {
  text: '文本',
  ink: '画笔',
  highlight: '荧光笔',
  rect: '矩形',
  ellipse: '椭圆',
  markup: '文字标记',
};

const TOOL_ICONS = {
  text: 'text',
  ink: 'pen',
  highlight: 'highlighter',
  rect: 'square',
  ellipse: 'ellipse',
  markup: 'languages',
};

const TOOL_HINTS = {
  text: '点击页面任意位置添加文本框，随后可在右侧输入内容、调整字号、颜色与宽度。',
  ink: '按住鼠标或触控笔在页面上手写、签名或画线。',
  highlight: '按住并拖过文字区域，用半透明荧光笔做标记。',
  rect: '按住并拖动，绘制矩形框。',
  ellipse: '按住并拖动，绘制椭圆或圆形标注。',
};

// A compact shared palette: monochrome choices stay available, alongside the
// common highlighter/pen colors people expect from a PDF annotator. Keep the
// list at six columns so the two rows stay balanced in the properties panel.
const COMMON_COLORS = [
  '#000000', '#6b7280', '#ffffff', '#dc2626', '#ea580c', '#eab308',
  '#16a34a', '#0ea5e9', '#2563eb', '#7c3aed', '#db2777', '#0d9488',
];
const COLOR_NAMES = {
  '#000000': '黑色',
  '#6b7280': '灰色',
  '#ffffff': '白色',
  '#dc2626': '红色',
  '#ea580c': '橙色',
  '#eab308': '黄色',
  '#16a34a': '绿色',
  '#0ea5e9': '天蓝色',
  '#2563eb': '蓝色',
  '#7c3aed': '紫色',
  '#db2777': '粉色',
  '#0d9488': '青绿色',
};
const TEXT_COLORS = COMMON_COLORS;
const INK_COLORS = COMMON_COLORS;
const HIGHLIGHT_COLORS = COMMON_COLORS;
const SHAPE_STROKES = COMMON_COLORS;
const SHAPE_FILLS = [null, ...COMMON_COLORS.slice(0, 11)];
const MARKUP_KINDS = [
  { kind: 'highlight', label: '高亮', color: '#000000' },
  { kind: 'underline', label: '下划线', color: '#000000' },
  { kind: 'wavy', label: '波浪线', color: '#000000' },
  { kind: 'strike', label: '删除线', color: '#000000' },
];

function colorName(color) {
  return COLOR_NAMES[String(color || '').toLowerCase()] || color;
}

function useDarkCheck(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(String(color || ''));
  if (!match) return false;
  const value = parseInt(match[1], 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return (r * 0.299 + g * 0.587 + b * 0.114) / 255 > 0.68;
}

function ColorRow({ label, value, colors, onChange }) {
  const normalized = String(value || '').toLowerCase();
  return (
    <div className="pdfs-field">
      <span className="pdfs-field-label">{label}</span>
      <div className="pdfs-color-row" role="group" aria-label={label}>
        {colors.map((color) => (
          <button
            key={color}
            type="button"
            className={`pdfs-swatch${normalized === color.toLowerCase() ? ' is-active' : ''}`}
            style={{ backgroundColor: color, color: useDarkCheck(color) ? '#111111' : '#ffffff' }}
            onClick={() => onChange(color)}
            data-color={color}
            aria-label={`${label} ${colorName(color)}`}
            aria-pressed={normalized === color.toLowerCase()}
            title={colorName(color)}
          >
            {normalized === color.toLowerCase() ? <Icon name="check" size={12} strokeWidth={2.6} /> : null}
          </button>
        ))}
      </div>
    </div>
  );
}

function FillRow({ value, onChange }) {
  return (
    <div className="pdfs-field">
      <span className="pdfs-field-label">填充颜色</span>
      <div className="pdfs-color-row" role="group" aria-label="填充颜色">
        {SHAPE_FILLS.map((color) => {
          const active = color === null ? !value : String(value).toLowerCase() === color.toLowerCase();
          return (
            <button
              key={color || 'none'}
              type="button"
              className={`pdfs-swatch pdfs-swatch-none${active ? ' is-active' : ''}`}
              style={color ? { backgroundColor: color, color: useDarkCheck(color) ? '#111111' : '#ffffff' } : undefined}
              onClick={() => onChange(color)}
              data-color={color || 'none'}
              aria-label={color ? `填充颜色 ${colorName(color)}` : '无填充'}
              aria-pressed={active}
              title={color ? colorName(color) : '无填充'}
            >
              {active ? <Icon name="check" size={12} strokeWidth={2.6} /> : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function RangeRow({ label, value, min, max, step = 1, suffix = '', onChange }) {
  const current = Number(value);
  const safe = Number.isFinite(current) ? current : min;
  const pct = Math.max(0, Math.min(100, ((safe - min) / (max - min)) * 100));
  const display = step < 1 ? Number(safe.toFixed(2)).toString() : Math.round(safe).toString();
  return (
    <div className="pdfs-field">
      <div className="pdfs-field-head">
        <span className="pdfs-field-label">{label}</span>
        <span className="pdfs-field-value">{display}{suffix}</span>
      </div>
      <input
        type="range"
        className="pdfs-range"
        min={min}
        max={max}
        step={step}
        value={safe}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={label}
        style={{ '--pdfs-range-pct': pct + '%' }}
      />
    </div>
  );
}

function Segmented({ label, value, options, onChange }) {
  return (
    <div className="pdfs-field">
      <span className="pdfs-field-label">{label}</span>
      <div className="pdfs-segmented" role="group" aria-label={label}>
        {options.map((option) => (
          <button
            key={String(option.value)}
            type="button"
            className={option.value === value ? 'is-active' : ''}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function Section({ title, children }) {
  return (
    <section className="pdfs-prop-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function AnnotationControls({
  type,
  annotation,
  selected,
  onSelectedPatch,
}) {
  if (type === 'text') {
    return (
      <>
        <ColorRow label="文字颜色" value={annotation.color} colors={TEXT_COLORS}
          onChange={(color) => onSelectedPatch({ color }, 'text:color')} />
        <RangeRow label="字号" value={annotation.fontSize} min={8} max={72} step={1} suffix=" pt"
          onChange={(fontSize) => onSelectedPatch({ fontSize }, 'text:fontSize')} />
        <RangeRow label="文本框宽度" value={annotation.width} min={80} max={1200} step={10} suffix=" pt"
          onChange={(width) => onSelectedPatch({ width }, 'text:width')} />
        <Segmented label="字重" value={Boolean(annotation.bold)}
          options={[{ value: false, label: '常规' }, { value: true, label: '粗体' }]}
          onChange={(bold) => onSelectedPatch({ bold }, 'text:bold')} />
      </>
    );
  }
  if (type === 'ink' || type === 'highlight') {
    const isHighlight = type === 'highlight';
    return (
      <>
        <ColorRow label={isHighlight ? '荧光笔颜色' : '笔迹颜色'} value={annotation.color}
          colors={isHighlight ? HIGHLIGHT_COLORS : INK_COLORS}
          onChange={(color) => onSelectedPatch({ color }, `${type}:color`)} />
        <RangeRow label={isHighlight ? '荧光笔宽度' : '笔迹粗细'} value={annotation.width}
          min={isHighlight ? 8 : 1} max={isHighlight ? 40 : 12} step={isHighlight ? 2 : 0.5} suffix=" pt"
          onChange={(width) => onSelectedPatch({ width }, `${type}:width`)} />
        {isHighlight ? (
          <RangeRow label="不透明度" value={annotation.opacity ?? 0.22} min={0.15} max={0.65} step={0.05}
            onChange={(opacity) => onSelectedPatch({ opacity }, `${type}:opacity`)} />
        ) : null}
      </>
    );
  }
  if (type === 'markup') {
    const isHighlight = annotation.kind === 'highlight';
    return (
      <>
        <div className="pdfs-field">
          <span className="pdfs-field-label">标记类型</span>
          <div className="pdfs-markup-kinds" role="group" aria-label="标记类型">
            {MARKUP_KINDS.map((item) => (
              <button
                key={item.kind}
                type="button"
                className={annotation.kind === item.kind ? 'is-active' : ''}
                aria-pressed={annotation.kind === item.kind}
                onClick={() => onSelectedPatch({
                  kind: item.kind,
                  color: item.color,
                  opacity: item.kind === 'highlight' ? 0.22 : 1,
                }, 'markup:kind')}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
        <ColorRow label="标记颜色" value={annotation.color}
          colors={isHighlight ? HIGHLIGHT_COLORS : TEXT_COLORS}
          onChange={(color) => onSelectedPatch({ color }, 'markup:color')} />
        {isHighlight ? (
          <RangeRow label="不透明度" value={annotation.opacity ?? 0.22} min={0.15} max={0.65} step={0.05}
            onChange={(opacity) => onSelectedPatch({ opacity }, 'markup:opacity')} />
        ) : (
          <RangeRow label="线条粗细" value={annotation.strokeWidth ?? 1.4} min={0.5} max={3.5} step={0.25} suffix=" pt"
            onChange={(strokeWidth) => onSelectedPatch({ strokeWidth }, 'markup:strokeWidth')} />
        )}
        <p className="pdfs-field-note">选中的文字已成为真正的 PDF 标记；可整体拖动位置，保存后仍可看到。</p>
      </>
    );
  }
  return (
    <>
      <ColorRow label="描边颜色" value={annotation.stroke} colors={SHAPE_STROKES}
        onChange={(stroke) => onSelectedPatch({ stroke }, `${type}:stroke`)} />
      <FillRow value={annotation.fill}
        onChange={(fill) => onSelectedPatch({ fill }, `${type}:fill`)} />
      <RangeRow label="线条粗细" value={annotation.strokeWidth} min={0.5} max={10} step={0.5} suffix=" pt"
        onChange={(strokeWidth) => onSelectedPatch({ strokeWidth }, `${type}:strokeWidth`)} />
    </>
  );
}

function DocumentSummaryPanel({ state, onRefresh }) {
  const status = state?.status || 'idle';
  const loading = status === 'loading';
  const paragraphs = String(state?.text || '')
    .split(/\n\s*\n/)
    .map((item) => item.trim())
    .filter(Boolean);

  return (
    <section className={`pdfs-summary${loading ? ' is-loading' : ''}`} aria-label="文档摘要" aria-busy={loading}>
      <div className="pdfs-summary-head">
        <span className="pdfs-summary-icon"><Icon name="message" size={18} /></span>
        <div className="pdfs-summary-heading">
          <h3>全文概述</h3>
          <p>基于 PDF 正文自动生成，不修改文档</p>
        </div>
        <button
          type="button"
          className="pdfs-icon-btn pdfs-summary-refresh"
          onClick={onRefresh}
          disabled={loading}
          title={loading ? '正在生成摘要' : '重新生成摘要'}
          aria-label="重新生成文档摘要"
        >
          <Icon name="refresh" size={15} />
        </button>
      </div>

      {loading ? (
        <div className="pdfs-summary-loading" role="status" aria-live="polite">
          <span className="pdfs-spinner" aria-hidden="true" />
          <span>正在阅读正文并生成摘要…</span>
        </div>
      ) : null}

      {status === 'idle' ? (
        <p className="pdfs-summary-muted">打开可提取文字的 PDF 后，会自动在这里生成简要概述。</p>
      ) : null}

      {status === 'error' ? (
        <div className="pdfs-summary-error" role="alert">
          <div>
            <Icon name="alert" size={15} />
            <span>暂时无法生成摘要</span>
          </div>
          <p>{state.error}</p>
          <button type="button" className="pdfs-btn pdfs-btn-ghost pdfs-summary-retry" onClick={onRefresh}>
            重试
          </button>
        </div>
      ) : null}

      {status === 'success' ? (
        <>
          <div className="pdfs-summary-text">
            {paragraphs.map((paragraph, index) => <p key={index}>{paragraph}</p>)}
          </div>
          <div className="pdfs-summary-foot">
            <span>{state.model ? `由 ${state.model} 生成` : '由当前 DSH 模型生成'}</span>
            <span>仅作阅读参考</span>
          </div>
        </>
      ) : null}
    </section>
  );
}

export default function PropertyPanel({
  edit,
  selected,
  tool,
  styles,
  onClose,
  focusTextId,
  onFocusTextConsumed,
  onStyleChange,
  onSelectedPatch,
  onDeleteSelected,
  onDuplicateSelected,
  onMetaChange,
  summaryState,
  onRefreshSummary,
  agentHost,
  agentSessionId,
  agentTitle,
  agentAsk,
  onAgentAskHandled,
}) {
  const textAreaRef = useRef(null);
  const commentAreaRef = useRef(null);

  useEffect(() => {
    if (!focusTextId || !selected || selected.id !== focusTextId) return;
    if (selected.type !== 'text' && selected.type !== 'markup') return;
    const el = selected.type === 'markup' ? commentAreaRef.current : textAreaRef.current;
    if (el) {
      el.focus();
      try { el.select(); } catch { /* select is best-effort */ }
    }
    onFocusTextConsumed();
  }, [focusTextId, selected, onFocusTextConsumed]);

  const patchDefault = (kind, patch) => onStyleChange(kind, patch);
  // Shape tools share one style bucket. Text, ink and highlight each have
  // their own controls. Passing the type explicitly keeps the labels and the
  // state write target aligned even when nothing is selected yet.
  const defaultStyleKey = tool === 'text' || tool === 'ink' || tool === 'highlight' ? tool : 'shape';
  let editor = null;

  if (selected) {
    if (selected.type === 'text') {
      editor = (
        <>
          <div className="pdfs-field">
            <label className="pdfs-field-label" htmlFor="pdfs-annotation-text">批注文字</label>
            <textarea
              id="pdfs-annotation-text"
              ref={textAreaRef}
              className="pdfs-textarea"
              rows={4}
              value={selected.text}
              placeholder="输入文字…"
              spellCheck={false}
              onChange={(event) => onSelectedPatch({ text: event.target.value }, `text:content:${selected.id}`)}
            />
          </div>
          <AnnotationControls type={selected.type} annotation={selected} selected onSelectedPatch={onSelectedPatch} />
          <p className="pdfs-field-note">文字会随页面一起旋转；拖动右侧蓝色小方块可调整换行宽度。</p>
        </>
      );
    } else if (selected.type === 'ink' || selected.type === 'highlight') {
      editor = (
        <>
          <AnnotationControls type={selected.type} annotation={selected} selected onSelectedPatch={onSelectedPatch} />
          <p className="pdfs-field-note">选中这条批注后拖动即可调整位置，按 Delete 删除。</p>
        </>
      );
    } else if (selected.type === 'markup') {
      editor = (
        <>
          <AnnotationControls type="markup" annotation={selected} selected onSelectedPatch={onSelectedPatch} />
          <div className="pdfs-field pdfs-markup-comment">
            <label className="pdfs-field-label" htmlFor="pdfs-markup-comment">评论</label>
            <textarea
              id="pdfs-markup-comment"
              ref={commentAreaRef}
              className="pdfs-textarea"
              rows={3}
              value={selected.comment || ''}
              placeholder="写在这条标记上的评论…"
              aria-label="这条标记的评论"
              spellCheck={false}
              onChange={(event) => onSelectedPatch({ comment: event.target.value }, `markup:comment:${selected.id}`)}
            />
            <p className="pdfs-field-note">双击页面上的高亮、下划线、波浪线或删除线即可回到这里；评论会随 PDF 一起保存。</p>
          </div>
        </>
      );
    } else {
      editor = (
        <>
          <AnnotationControls type={selected.type} annotation={selected} selected onSelectedPatch={onSelectedPatch} />
          <p className="pdfs-field-note">拖动可移动图形；删除后可随时用撤销恢复。</p>
        </>
      );
    }
  } else if (tool !== 'select') {
    const defaultAnnotation = tool === 'text'
      ? styles.text
      : tool === 'ink'
        ? styles.ink
        : tool === 'highlight'
          ? styles.highlight
          : styles.shape;
    editor = (
      <AnnotationControls
        type={tool}
        annotation={tool === 'ink' || tool === 'highlight' || tool === 'text' ? defaultAnnotation : { type: tool, ...defaultAnnotation }}
        selected={false}
        onSelectedPatch={(patch) => patchDefault(defaultStyleKey, patch)}
      />
    );
  }

  const hasSelection = Boolean(selected);
  const panelTitle = hasSelection
    ? `${TOOL_LABELS[selected.type] || '批注'} · 已选中`
    : tool === 'select'
      ? '文档摘要'
      : `工具 · ${TOOL_LABELS[tool] || '工具'}`;
  const insightMode = tool === 'select' && !selected && Boolean(agentHost);

  return (
    <aside className={`pdfs-props${insightMode ? ' is-insight' : ''}`} aria-label="属性面板">
      <div className="pdfs-props-head">
        <div>
          <div className="pdfs-props-kicker">属性</div>
          <h2>{panelTitle}</h2>
        </div>
        <div className="pdfs-props-actions">
          {hasSelection ? (
            <>
              <button type="button" className="pdfs-icon-btn" onClick={onDuplicateSelected} title="复制一份" aria-label="复制选中的批注">
                <Icon name="copy" size={16} />
              </button>
              <button type="button" className="pdfs-icon-btn pdfs-icon-btn-danger" onClick={onDeleteSelected} title="删除批注" aria-label="删除选中的批注">
                <Icon name="trash" size={16} />
              </button>
            </>
          ) : null}
          <button type="button" className="pdfs-icon-btn pdfs-props-close" onClick={onClose} title="关闭属性面板" aria-label="关闭属性面板">
            <Icon name="x" size={16} />
          </button>
        </div>
      </div>

      <div className="pdfs-props-scroll">
        {tool === 'select' && !selected ? (
          <DocumentSummaryPanel state={summaryState} onRefresh={onRefreshSummary} />
        ) : null}

        {tool === 'select' && !selected && agentHost && agentSessionId ? (
          <AgentDock
            key={agentSessionId}
            host={agentHost}
            sessionId={agentSessionId}
            title={agentTitle}
            ask={agentAsk}
            onAskHandled={onAgentAskHandled}
          />
        ) : null}

        {editor ? (
          <section className="pdfs-prop-section">
            <h3>{hasSelection ? '样式' : '新批注样式'}</h3>
            {editor}
            {!hasSelection ? <p className="pdfs-field-note">{TOOL_HINTS[tool]}</p> : null}
          </section>
        ) : null}

        <section className="pdfs-prop-section pdfs-meta-section">
          <h3>文档信息</h3>
          <label className="pdfs-field">
            <span className="pdfs-field-label">标题</span>
            <input className="pdfs-text-input" value={edit?.meta?.title || ''} placeholder="未设置标题"
              onChange={(event) => onMetaChange('title', event.target.value)} spellCheck={false} />
          </label>
          <label className="pdfs-field">
            <span className="pdfs-field-label">作者</span>
            <input className="pdfs-text-input" value={edit?.meta?.author || ''} placeholder="未设置作者"
              onChange={(event) => onMetaChange('author', event.target.value)} spellCheck={false} />
          </label>
          <label className="pdfs-field">
            <span className="pdfs-field-label">主题</span>
            <input className="pdfs-text-input" value={edit?.meta?.subject || ''} placeholder="未设置主题"
              onChange={(event) => onMetaChange('subject', event.target.value)} spellCheck={false} />
          </label>
          <label className="pdfs-field">
            <span className="pdfs-field-label">关键词</span>
            <input className="pdfs-text-input" value={edit?.meta?.keywords || ''} placeholder="用逗号分隔"
              onChange={(event) => onMetaChange('keywords', event.target.value)} spellCheck={false} />
          </label>
          <p className="pdfs-field-note">这些信息会在保存时写入 PDF 属性。当前编辑会保留原文件，除非你明确保存。</p>
        </section>
      </div>
    </aside>
  );
}
