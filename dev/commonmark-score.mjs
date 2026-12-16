// How close the preview's renderer (src/markdown.js) is to CommonMark: runs the
// spec's examples and counts the ones whose output matches, section by section.
//
//   npm pack commonmark-spec && mkdir -p /tmp/cm && tar xzf commonmark-spec-*.tgz -C /tmp/cm
//   node dev/commonmark-score.mjs /tmp/cm/package
//
// A dev measure, not a test: Zephyr departs from CommonMark on purpose in
// places (a line break is a <br>, as in Obsidian; raw HTML is shown, never run;
// lists stay tight), so 100% is not the goal. See "Markdown" in
// docs/ARCHITECTURE.md for the evaluation it was written for.
import { createRequire } from 'node:module';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node dev/commonmark-score.mjs <unpacked commonmark-spec package>');
  process.exit(2);
}
const require = createRequire(import.meta.url);
const { tests } = require(path.resolve(dir, 'index.js'));
globalThis.window = {};
const M = await import(new URL('../src/markdown.js', import.meta.url));

// Structure and text, not markup details: tag names in order, href and src,
// text with whitespace collapsed.
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&#x27;': "'" };
const norm = (html) => html
  .replace(/<(\/?)([a-zA-Z0-9]+)([^>]*)>/g, (_, close, tag, attrs) => {
    const keep = [...attrs.matchAll(/\s(href|src)="([^"]*)"/g)].map((m) => ` ${m[1]}="${m[2]}"`).join('');
    return `<${close}${tag.toLowerCase()}${close ? '' : keep}>`;
  })
  .replace(/&(amp|lt|gt|quot|#39|#x27);/g, (m) => ENT[m])
  .replace(/\s+/g, ' ').replace(/> </g, '><').trim();

const sections = new Map();
let ok = 0;
for (const t of tests) {
  let got;
  try { got = M.parse(t.markdown); } catch (e) { got = `threw ${e.message}`; }
  const pass = norm(got) === norm(t.html);
  ok += pass;
  const s = sections.get(t.section) || { n: 0, ok: 0 };
  s.n++; s.ok += pass;
  sections.set(t.section, s);
}
console.log(`markdown.js: ${ok}/${tests.length} examples (${(100 * ok / tests.length).toFixed(1)}%)`);
for (const [name, s] of sections) console.log(`  ${name.padEnd(42)} ${String(s.ok).padStart(3)}/${s.n}`);
