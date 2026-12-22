// React rendering for the Markdown AST. All note text is rendered as React
// children / text nodes; no HTML strings from notes are ever interpreted.

import React from 'react';
import { parseMarkdown, parseInline } from './markdown.js';

const h = React.createElement;
const WEB_URL = /^(https?:\/\/|mailto:)/i;

function textWithBreaks(value, key) {
  const parts = String(value).split('\n');
  if (parts.length === 1) return parts[0];
  const out = [];
  parts.forEach((part, index) => {
    if (index > 0) out.push(h('br', { key: `${key}-br-${index}` }));
    if (part) out.push(part);
  });
  return out;
}

function renderInline(nodes, onOpenLink, onWikilink, prefix) {
  return nodes.map((node, index) => {
    const key = `${prefix}-i${index}`;
    if (node.type === 'text') return h(React.Fragment, { key }, textWithBreaks(node.text, key));
    if (node.type === 'code') return h('code', { key, className: 'mdn-inline-code' }, node.text || ' ');
    if (node.type === 'strong') return h('strong', { key }, renderInline(node.children, onOpenLink, onWikilink, key));
    if (node.type === 'em') return h('em', { key }, renderInline(node.children, onOpenLink, onWikilink, key));
    if (node.type === 'strike') return h('del', { key }, renderInline(node.children, onOpenLink, onWikilink, key));
    if (node.type === 'wikilink') {
      return h('button', {
        key,
        type: 'button',
        className: 'mdn-wikilink',
        title: node.target ? `打开笔记：${node.target}` : '当前笔记',
        onClick: () => onWikilink(node.target, node.heading),
      }, node.target ? node.label : `回到 ${node.label}`);
    }
    if (node.type === 'link' || node.type === 'imagelink') {
      const label = node.type === 'imagelink' ? `图片 · ${node.text || '未命名'}` : node.text;
      // The preview deliberately does not load local or remote images. Keep
      // images as a quiet label rather than turning a .png path into a note.
      if (node.type === 'imagelink') {
        return h('span', { key, className: 'mdn-link-muted', title: `图片不在此预览中加载：${node.url}` }, label);
      }
      if (WEB_URL.test(node.url)) {
        return h('a', { key, href: node.url, target: '_blank', rel: 'noopener noreferrer', className: 'mdn-link', title: node.url }, label);
      }
      if (node.url.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(node.url)) {
        return h('span', { key, className: 'mdn-link-muted', title: `未在预览中打开：${node.url}` }, label);
      }
      return h('a', {
        key,
        href: '#',
        className: 'mdn-link',
        title: `打开：${node.url}`,
        onClick: (event) => { event.preventDefault(); onOpenLink(node.url); },
      }, label);
    }
    return null;
  });
}

function renderListGroups(items, onOpenLink, onWikilink, prefix) {
  const groups = [];
  items.forEach((item) => {
    const last = groups[groups.length - 1];
    if (last && last.ordered === item.ordered) last.items.push(item);
    else groups.push({ ordered: item.ordered, items: [item] });
  });
  return groups.map((group, groupIndex) => {
    const Tag = group.ordered ? 'ol' : 'ul';
    const props = { key: `${prefix}-list-${groupIndex}`, className: 'mdn-list' };
    if (group.ordered && group.items[0].num !== 1) props.start = group.items[0].num;
    return h(Tag, props, group.items.map((item, itemIndex) => {
      const key = `${prefix}-li-${groupIndex}-${itemIndex}`;
      const task = item.task !== null;
      return h('li', { key, className: task ? 'mdn-task-item' : undefined },
        task ? h('input', {
          type: 'checkbox',
          checked: item.task,
          readOnly: true,
          tabIndex: -1,
          className: 'mdn-task-box',
          'aria-label': item.task ? '已完成' : '未完成',
        }) : null,
        h('span', { className: task ? 'mdn-task-text' : undefined }, renderInline(parseInline(item.text), onOpenLink, onWikilink, key)),
        item.blocks && item.blocks.length ? h('div', { className: 'mdn-list-extra' }, renderBlocks(item.blocks, onOpenLink, onWikilink, `${key}-extra`)) : null,
        item.children.length ? h('div', { className: 'mdn-list-children' }, renderListGroups(item.children, onOpenLink, onWikilink, `${key}-child`)) : null,
      );
    }));
  });
}

function renderBlocks(blocks, onOpenLink, onWikilink, prefix) {
  return blocks.map((block, index) => {
    const key = `${prefix}-b${index}`;
    if (block.type === 'heading') {
      const level = Math.max(1, Math.min(6, block.level));
      return h(`h${level}`, { key, className: `mdn-heading mdn-h${level}` },
        renderInline(parseInline(block.text), onOpenLink, onWikilink, key));
    }
    if (block.type === 'paragraph') {
      return h('p', { key, className: 'mdn-paragraph' }, renderInline(parseInline(block.text), onOpenLink, onWikilink, key));
    }
    if (block.type === 'hr') return h('hr', { key, className: 'mdn-hr' });
    if (block.type === 'code') {
      return h('div', { key, className: 'mdn-code-block' },
        block.lang ? h('span', { className: 'mdn-code-lang' }, block.lang) : null,
        h('pre', null, h('code', null, block.text || ' ')),
      );
    }
    if (block.type === 'frontmatter') {
      return h('div', { key, className: 'mdn-frontmatter', title: 'YAML front matter' },
        h('span', { className: 'mdn-frontmatter-label' }, 'PROPERTIES'),
        h('pre', null, block.raw),
      );
    }
    if (block.type === 'blockquote') {
      return h('blockquote', { key, className: 'mdn-blockquote' },
        renderBlocks(block.children, onOpenLink, onWikilink, `${key}-q`));
    }
    if (block.type === 'list') {
      return h('div', { key, className: 'mdn-list-block' }, renderListGroups(block.items, onOpenLink, onWikilink, key));
    }
    if (block.type === 'table') {
      const headRow = h('thead', null,
        h('tr', null, block.head.map((cell, cellIndex) => h('th', {
          key: `${key}-th${cellIndex}`,
          style: block.align[cellIndex] ? { textAlign: block.align[cellIndex] } : undefined,
        }, renderInline(parseInline(cell), onOpenLink, onWikilink, `${key}-th${cellIndex}`)))));
      const bodyRows = block.rows.length ? h('tbody', null,
        block.rows.map((row, rowIndex) => h('tr', { key: `${key}-tr${rowIndex}` },
          row.map((cell, cellIndex) => h('td', {
            key: `${key}-td${rowIndex}-${cellIndex}`,
            style: block.align[cellIndex] ? { textAlign: block.align[cellIndex] } : undefined,
          }, renderInline(parseInline(cell), onOpenLink, onWikilink, `${key}-td${rowIndex}-${cellIndex}`)))))) : null;
      return h('div', { key, className: 'mdn-table-wrap' },
        h('table', { className: 'mdn-table' }, headRow, bodyRows));
    }
    return null;
  });
}

export function MarkdownView({ source, onOpenLink, onWikilink }) {
  const blocks = React.useMemo(() => parseMarkdown(source), [source]);
  const openLink = onOpenLink || ((url) => window.open(url, '_blank', 'noopener,noreferrer'));
  const openWikilink = onWikilink || (() => {});
  if (!blocks.length) {
    return h('div', { className: 'mdn-preview-empty' },
      h('span', { className: 'mdn-empty-mark' }, '¶'),
      h('p', null, '这里会显示排版后的笔记。'),
      h('small', null, '在左侧输入 Markdown，预览会随编辑更新。'),
    );
  }
  return h('article', { className: 'mdn-markdown' }, renderBlocks(blocks, openLink, openWikilink, 'mdn'));
}
