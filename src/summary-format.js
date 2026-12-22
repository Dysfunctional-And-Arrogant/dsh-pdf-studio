// Inline emphasis markup emitted by the document-summary model.
// Only these three semantic kinds are rendered; everything else stays text.
// A tag body may contain ordinary brackets (for example "[18F]FDG"), but the
// start of another tag ends the match so a malformed opener cannot swallow a
// later valid marker.
const SUMMARY_TAG = /\[\[\s*(T|A|K)\s*:\s*((?:(?!\[\[)[\s\S])*?)\s*\]\]/g;
const SUMMARY_TAG_KIND = {
  T: 'title',
  A: 'authors',
  K: 'key',
};

function tokenizeParagraph(block) {
  const runs = [];
  let cursor = 0;
  const pushText = (text) => {
    if (!text) return;
    const previous = runs[runs.length - 1];
    if (previous?.kind === 'text') previous.text += text;
    else runs.push({ kind: 'text', text });
  };
  for (const match of block.matchAll(SUMMARY_TAG)) {
    const start = match.index ?? 0;
    if (start > cursor) pushText(block.slice(cursor, start));
    const text = match[2].trim();
    if (text) {
      runs.push({ kind: SUMMARY_TAG_KIND[match[1]], text });
    } else {
      // Keep an empty marker visible rather than silently swallowing text.
      pushText(match[0]);
    }
    cursor = start + match[0].length;
  }
  if (cursor < block.length) pushText(block.slice(cursor));
  return runs;
}

/**
 * Convert the summary's inline markup into plain paragraphs of typed runs.
 * Unknown or malformed markers remain literal text, and no HTML is evaluated.
 *
 * @param {unknown} value
 * @returns {{ kind: 'text' | 'title' | 'authors' | 'key', text: string }[][]}
 */
export function parseSummaryMarkup(value) {
  const source = String(value ?? '').replace(/\r\n?/g, '\n').trim();
  if (!source) return [];

  return source
    .split(/\n[ \t]*\n+/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map(tokenizeParagraph)
    .filter((runs) => runs.length > 0);
}
