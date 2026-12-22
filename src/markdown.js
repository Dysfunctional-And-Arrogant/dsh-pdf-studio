// A small, dependency-free Markdown reader. It produces an AST only — the
// preview never injects HTML, so raw HTML in a note is shown as plain text.

const LIST_LINE = /^(\s*)([-+*]|\d+[.)])\s+(.*)$/;
const HEADING_LINE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const HR_LINE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;

function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

function isTableDelimiter(line) {
  if (!line || !line.includes('|') || !line.includes('-')) return false;
  const cells = splitTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s/g, '')));
}

function alignmentOf(cell) {
  const value = cell.replace(/\s/g, '');
  const left = value.startsWith(':');
  const right = value.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
}

function parseList(lines, start) {
  const root = [];
  const stack = [{ indent: -1, children: root }];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let next = i + 1;
      while (next < lines.length && !lines[next].trim()) next += 1;
      if (next < lines.length && LIST_LINE.test(lines[next])) { i = next; continue; }
      break;
    }
    const match = LIST_LINE.exec(line);
    if (!match) {
      const continuationIndent = line.match(/^[ \t]*/)[0].replace(/\t/g, '    ').length;
      let frameIndex = stack.length - 1;
      while (frameIndex > 0 && continuationIndent <= stack[frameIndex].indent) frameIndex -= 1;
      const item = frameIndex > 0 ? stack[frameIndex].node : null;
      if (item) {
        // A fenced block indented under a list item is still that item's
        // content. Keeping it as a child block preserves code lines and
        // fences instead of flattening or silently discarding them.
        const fence = /^(`{3,}|~{3,})\s*([^`\s]*)/.exec(line.trimStart());
        if (fence) {
          const marker = fence[1];
          const closing = new RegExp(`^\\s*${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
          const stripAtMost = Math.min(line.length - line.trimStart().length, 8);
          const strip = new RegExp(`^[ \\t]{0,${stripAtMost}}`);
          const code = [];
          i += 1;
          while (i < lines.length && !closing.test(lines[i])) {
            code.push(lines[i].replace(strip, ''));
            i += 1;
          }
          if (i < lines.length) i += 1;
          item.blocks.push({ type: 'code', lang: fence[2] || '', text: code.join('\n') });
          continue;
        }
        item.text += `\n${line.trim()}`;
        i += 1;
        continue;
      }
      break;
    }
    const indent = match[1].replace(/\t/g, '    ').length;
    const marker = match[2];
    const ordered = /^\d/.test(marker);
    const num = ordered ? Number.parseInt(marker, 10) : 1;
    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop();
    let text = match[3];
    let task = null;
    const taskMatch = /^\[([ xX])\]\s+(.*)$/.exec(text);
    if (taskMatch) {
      task = taskMatch[1].toLowerCase() === 'x';
      text = taskMatch[2];
    }
    const node = { text, task, ordered, num, children: [], blocks: [] };
    stack[stack.length - 1].children.push(node);
    stack.push({ indent, node, children: node.children });
    i += 1;
  }
  return { items: root, i };
}

function startsBlock(lines, index) {
  const line = lines[index];
  if (!line || !line.trim()) return true;
  if (/^ {0,3}(`{3,}|~{3,})/.test(line)) return true;
  if (HEADING_LINE.test(line) && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) return true;
  if (HR_LINE.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  if (LIST_LINE.test(line)) return true;
  if (line.includes('|') && index + 1 < lines.length && isTableDelimiter(lines[index + 1])) return true;
  return false;
}

export function parseMarkdown(input) {
  const lines = String(input ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  if (lines.length > 1 && /^---\s*$/.test(lines[0])) {
    for (let j = 1; j < lines.length; j += 1) {
      if (/^(---|\.\.\.)\s*$/.test(lines[j])) {
        blocks.push({ type: 'frontmatter', raw: lines.slice(1, j).join('\n') });
        i = j + 1;
        break;
      }
    }
  }
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i += 1; continue; }

    const fence = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)/.exec(line);
    if (fence) {
      const marker = fence[1];
      const closePattern = new RegExp(`^ {0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
      const buf = [];
      i += 1;
      while (i < lines.length && !closePattern.test(lines[i])) { buf.push(lines[i]); i += 1; }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang: fence[2] || '', text: buf.join('\n') });
      continue;
    }

    const heading = HEADING_LINE.exec(line);
    if (heading && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
      blocks.push({ type: 'heading', level: heading[1].length, text: (heading[2] || '').replace(/[ \t]+#+[ \t]*$/, '') });
      i += 1;
      continue;
    }

    if (HR_LINE.test(line)) { blocks.push({ type: 'hr' }); i += 1; continue; }

    if (/^ {0,3}>/.test(line)) {
      const inner = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        inner.push(lines[i].replace(/^ {0,3}> ?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', children: parseMarkdown(inner.join('\n')) });
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
      const head = splitTableRow(line);
      const delimiters = splitTableRow(lines[i + 1]);
      const align = head.map((_, index) => alignmentOf(delimiters[index] || '---'));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const cells = splitTableRow(lines[i]);
        rows.push(head.map((_, index) => cells[index] || ''));
        i += 1;
      }
      blocks.push({ type: 'table', head, align, rows });
      continue;
    }

    if (LIST_LINE.test(line)) {
      const list = parseList(lines, i);
      blocks.push({ type: 'list', items: list.items });
      i = list.i;
      continue;
    }

    const paragraph = [line];
    i += 1;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) {
      paragraph.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paragraph.join('\n') });
  }
  return blocks;
}

function appendText(nodes, value) {
  if (!value) return;
  const last = nodes[nodes.length - 1];
  if (last && last.type === 'text') last.text += value;
  else nodes.push({ type: 'text', text: value });
}

// Inline ranges are tokenised into a small AST, never into HTML. The React
// layer maps these nodes to elements, so a note cannot inject markup/scripts.
export function parseInline(value) {
  const text = String(value ?? '');
  const nodes = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (ch === '\\' && i + 1 < text.length && /[\\`*_[\]{}()#+\-.!~|>]/.test(text[i + 1])) {
      appendText(nodes, text[i + 1]);
      i += 2;
      continue;
    }

    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      const marker = '`'.repeat(run);
      let end = text.indexOf(marker, i + run);
      while (end >= 0 && (text[end - 1] === '`' || text[end + run] === '`')) {
        end = text.indexOf(marker, end + 1);
      }
      if (end >= 0) {
        let code = text.slice(i + run, end);
        if (code.length > 1 && code.startsWith(' ') && code.endsWith(' ')) code = code.slice(1, -1);
        nodes.push({ type: 'code', text: code });
        i = end + run;
        continue;
      }
    }

    if (text.startsWith('[[', i)) {
      const end = text.indexOf(']]', i + 2);
      if (end > i + 2) {
        const raw = text.slice(i + 2, end).trim();
        const [targetPart, alias] = raw.split('|');
        const [target, heading] = targetPart.split('#');
        nodes.push({
          type: 'wikilink',
          target: target.trim(),
          heading: (heading || '').trim(),
          label: (alias || raw).trim(),
        });
        i = end + 2;
        continue;
      }
    }

    if (ch === '[' || (ch === '!' && text[i + 1] === '[')) {
      const match = /^(!?)\[([^\]\n]+)\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/.exec(text.slice(i));
      if (match) {
        nodes.push({ type: match[1] ? 'imagelink' : 'link', text: match[2], url: match[3] });
        i += match[0].length;
        continue;
      }
    }

    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const delim = text.slice(i, i + 2);
      const blocked = delim === '__' && i > 0 && /[A-Za-z0-9]/.test(text[i - 1]);
      const end = blocked ? -1 : text.indexOf(delim, i + 2);
      if (end > i + 2 && text[end - 1] !== ' ') {
        nodes.push({ type: 'strong', children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        nodes.push({ type: 'strike', children: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }

    if (ch === '*' || ch === '_') {
      const blocked = ch === '_' && ((i > 0 && /[A-Za-z0-9]/.test(text[i - 1])) || text[i + 1] === '_');
      let end = blocked ? -1 : text.indexOf(ch, i + 1);
      if (end >= 0 && (/\s/.test(text[i + 1]) || end === i + 1)) end = -1;
      if (end >= 0 && ch === '_' && /[A-Za-z0-9]/.test(text[end + 1] || '')) end = -1;
      if (end > i + 1) {
        nodes.push({ type: 'em', children: parseInline(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }

    appendText(nodes, ch);
    i += 1;
  }
  return nodes;
}
