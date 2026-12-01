// Node smoke test for src/markdown.js — no browser, no build step.
// Run: node tests/markdown.test.mjs
globalThis.window = {};
await import(new URL('../src/markdown.js', import.meta.url));
const M = globalThis.window.ZephyrMarkdown;

let fails = 0;
function check(label, condition, detail) {
  if (condition) { console.log(`  ok  ${label}`); }
  else { fails++; console.log(` FAIL ${label}${detail ? ` -> ${detail}` : ''}`); }
}

const src = [
  '# Title',
  '',
  'Link to [[Note Two]] and [[Note Two|alias]].',
  '',
  '- [ ] todo item',
  '- [x] done item',
  '',
  'Inline math $E = mc^2$ and block:',
  '',
  '$$\\frac{a}{b} \\le \\sqrt{c}$$',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '> quoted',
  '',
  '- one',
  '- two',
  '',
  '```js',
  'const x = 1;',
  '```',
  '',
  '```mermaid',
  'graph TD',
  '  A[Start] --> B{Decide}',
  '  B -->|yes| C([Ship])',
  '  B -.-> D((Loop))',
  '  C ==> E[Ship it]',
  '```',
  '',
  '<script>alert("xss")</script>'
].join('\n');

const html = M.parse(src);

check('heading', html.includes('<h1>') && html.includes('Title'));
check('wikilink element', html.includes('class="wikilink"') && html.includes('data-note="Note Two"'));
check('aliased wikilink keeps target', html.includes('alias'));
check('task unchecked', html.includes('<li class=""><span class="task-box ">') && html.includes('todo item'));
check('task checked', html.includes('<li class="done"><span class="task-box done">✓') && html.includes('done item'));
check('inline math rendered', html.includes('math') && html.includes('mc'));
check('block math frac', html.includes('frac'));
check('block math sqrt', html.includes('sqrt'));
check('table', html.includes('<table>') && html.includes('<td>1</td>'));
check('blockquote', html.includes('<blockquote>'));
check('list', html.includes('<li>one</li>') && html.includes('<li>two</li>'));
check('code fence highlighted', html.includes('<pre>') && html.includes('lang-js'));
check('mermaid svg', html.includes('class="mermaid"') && html.includes('<svg'));
check('mermaid edge label', html.includes('yes'));
check('mermaid dashed edge', html.includes('stroke-dasharray'));
check('mermaid thick edge', html.includes('stroke-width="2.2"'));
check('mermaid shapes', html.includes('<polygon') && html.includes('<circle') && html.includes('<rect'));
check('mermaid circle label clean', html.includes('>Loop</text>') && !html.includes('>(Loop)'));
check('script tag escaped', !html.includes('<script>') && html.includes('&lt;script&gt;'));

// Display math written as a $$ fence over several lines. Regression: this
// used to render the raw TeX, delimiters included, inside a paragraph.
const fenced = M.parse('Intro line\n\n$$\n\\frac{\\sqrt{n}}{2} = \\sum_{i=1}^{n} i\n$$\nAfter\n');
check('display math block element', fenced.includes('class="math math-block"'));
check('display math renders frac', fenced.includes('class="frac"'));
check('display math renders sum', fenced.includes('∑'));
check('display math drops the $$ delimiters', !fenced.includes('$$'));
check('paragraph before display math survives', fenced.includes('<p>Intro line</p>'));
check('paragraph after display math survives', fenced.includes('<p>After</p>'));

// Latex subscripts/superscripts + unicode symbols
const tex = M.latex('x_1^2 + \\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}');
check('latex sup/sub', tex.includes('<sup>') && tex.includes('<sub>'));
check('latex sum symbol', tex.includes('∑'));
check('latex le symbol', M.latex('a \\le b').includes('≤'));
check('latex ge/ne symbols', M.latex('a \\ge b').includes('≥') && M.latex('c \\ne d').includes('≠'));

// Empty input must not explode
check('empty input', M.parse('') === '' || M.parse('').trim() === '');

console.log(fails ? `\n${fails} failing check(s)` : '\nall checks passed');
process.exit(fails ? 1 : 0);
