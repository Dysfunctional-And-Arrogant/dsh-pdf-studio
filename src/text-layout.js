// Deterministic line wrapping shared by the live preview and PDF export.
// `measurePx` should return the width of a string at 100px in the chosen font.

const CJK = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/;
const TOKEN = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]|[^\s\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]+|\s+/g;

function tokenize(paragraph) {
  return paragraph.match(TOKEN) || [];
}

function breakLongToken(token, fits) {
  const out = [];
  let chunk = '';
  for (const ch of token) {
    if (chunk && !fits(chunk + ch)) {
      out.push(chunk);
      chunk = ch;
    } else {
      chunk += ch;
    }
  }
  if (chunk) out.push(chunk);
  return out;
}

/**
 * @param {string} text
 * @param {(text: string) => number} measurePx width at 100px font size
 * @param {number} fontSize PDF points
 * @param {number} width PDF points available for the longest line
 * @returns {string[]}
 */
export function wrapText(text, measurePx, fontSize, width) {
  const source = String(text ?? '').replace(/\r\n?/g, '\n');
  const size = Math.max(4, Number(fontSize) || 16);
  const maxWidth = Math.max(24, Number(width) || 120);
  const fits = (candidate) => (measurePx(candidate) / 100) * size <= maxWidth + 0.01;
  const lines = [];

  for (const paragraph of source.split('\n')) {
    const tokens = tokenize(paragraph);
    if (tokens.length === 0) {
      lines.push('');
      continue;
    }
    let line = '';
    for (const rawToken of tokens) {
      const isSpace = /^\s+$/.test(rawToken);
      if (isSpace) {
        if (line && fits(line + ' ')) line += ' ';
        continue;
      }
      if (fits(line + rawToken)) {
        line += rawToken;
        continue;
      }
      if (line.trim()) {
        lines.push(line.replace(/\s+$/, ''));
        line = '';
      }
      if (fits(rawToken)) {
        line = rawToken;
      } else {
        const chunks = breakLongToken(rawToken, fits);
        if (chunks.length > 0) {
          lines.push(...chunks.slice(0, -1));
          line = chunks[chunks.length - 1];
        }
      }
    }
    lines.push(line.replace(/\s+$/, ''));
  }

  // A trailing newline should still display an empty editable line.
  if (lines.length === 0) lines.push('');
  return lines;
}

/** Estimate width for tests and non-canvas fallbacks (Noto Sans CJK ~1em). */
export function approximateMeasurePx(text) {
  let units = 0;
  for (const ch of String(text)) {
    if (CJK.test(ch)) units += 1;
    else if (ch === ' ') units += 0.28;
    else if (/[ilI.,:;'!|]/.test(ch)) units += 0.3;
    else if (/[mwMW@#%&]/.test(ch)) units += 0.82;
    else units += 0.56;
  }
  return units * 100;
}
