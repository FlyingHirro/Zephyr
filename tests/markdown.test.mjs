// Node test suite for src/markdown.js — no browser, no build step.
// Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
globalThis.window = {};
// markdown.js imports qol.js itself (Q.slug for heading anchors).
const M = await import(new URL('../src/markdown.js', import.meta.url));

function check(label, condition, detail) {
  test(label, () => { assert.ok(condition, detail ? `${label} -> ${detail}` : label); });
}

// 0.2.4: the two CommonMark gaps the milestone named, each pinned by the spec's
// own examples (dev/commonmark-score.mjs measures the whole spec; these are the
// ones the fix ships with).
const spec = (md) => M.parse(md).trim();
check('spec: an escaped asterisk is not emphasis', spec('\\*not emphasized*') === '<p>*not emphasized*</p>', spec('\\*not emphasized*'));
check('spec: a backslash before a letter stays a backslash', spec('foo\\bar') === '<p>foo\\bar</p>', spec('foo\\bar'));
check('spec: a doubled backslash is one backslash', spec('\\\\') === '<p>\\</p>', spec('\\\\'));
check('spec: an escaped ampersand is not a character reference',
  spec('\\&#42;') === '<p>&amp;#42;</p>', spec('\\&#42;'));
check('spec: &amp; shows as & once', spec('AT&amp;T') === '<p>AT&amp;T</p>', spec('AT&amp;T'));
check('spec: &lt;title&gt; shows as <title>', spec('&lt;title&gt;') === '<p>&lt;title&gt;</p>', spec('&lt;title&gt;'));
check('spec: numeric references decode, upper or lower x',
  spec('&#35;') === '<p>#</p>' && spec('&#X22;') === '<p>&quot;</p>' && spec('&#1234;') === '<p>Ӓ</p>',
  spec('&#X22; &#1234;'));
check('spec: an unknown reference stays text', spec('&NotAnEntity;') === '<p>&amp;NotAnEntity;</p>', spec('&NotAnEntity;'));
check('spec: a bare ampersand is still an ampersand', spec('R&D') === '<p>R&amp;D</p>', spec('R&D'));
// B129: a fence opening on the list marker line is code; the notes after it
// still render. The index shares this rule (text-rules.json "prose").
{
  const out = spec('- ```py\nprint(1)\n```\n\n# Real');
  check('spec: a list-marker fence renders as code with its language',
    out.includes('<pre><code class="lang-py"') && out.includes('print'), out);
  check('spec: the heading after a list-marker fence survives',
    /<h1[^>]*>Real<\/h1>/.test(out), out);
}
// B131: a link name's own emphasis can not leak into the note it names, and
// an embed (![[photo.png]]) is text, not a link offering to create a note.
{
  const out = spec('[[My __strong init__]] and ![[photo.png]] [[What is Rust?]]');
  check('spec: B131 bold inside a link name stays out of data-note',
    out.includes('data-note="My __strong init__"'), out);
  check('spec: B131 an embed is not a clickable wikilink',
    (out.match(/class="wikilink"/g) || []).length === 2, out);
  check('spec: B131 a question mark stays in the link name',
    out.includes('data-note="What is Rust?"'), out);
}
// B126: the preview draws the checkbox exactly for the lines the index reports
// (tests/fixtures/text-rules.json "task_extract"), and for nothing else.
{
  const fx = JSON.parse((await import('node:fs')).readFileSync(
    new URL('./fixtures/text-rules.json', import.meta.url), 'utf8'));
  for (const c of fx.task_extract) {
    const out = spec(c.line + '\n');
    const boxes = (out.match(/class="task-box/g) || []).length;
    check(`spec: B126 preview box for ${JSON.stringify(c.line)}`, boxes === (c.task ? 1 : 0), out);
    if (c.task) {
      check(`spec: B126 preview state for ${JSON.stringify(c.line)}`,
        out.includes(c.task.done ? 'class="task-box done"' : 'class="task-box "'), out);
    }
  }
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

check('heading', /<h1[^>]*id="title"[^>]*>Title<\/h1>/.test(html), html.slice(0, 120));
check('wikilink element', html.includes('class="wikilink"') && html.includes('data-note="Note Two"'));
check('aliased wikilink keeps target', html.includes('alias'));
check('task unchecked', /<li class="" data-line="\d+"><span class="task-box ">/.test(html) && html.includes('todo item'), html.slice(0, 200));
check('task checked', /<li class="done" data-line="\d+"><span class="task-box done">✓/.test(html) && html.includes('done item'), html.slice(0, 240));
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

// Links and images: only web, mail and relative targets survive.
const link = (md) => M.parse(md);
check('http link kept', link('[site](https://example.com/a?b=1&c=2)').includes('<a href="https://example.com/a?b=1&amp;c=2">site</a>'));
check('mailto link kept', link('[mail](mailto:me@example.com)').includes('href="mailto:me@example.com"'));
check('relative link kept', link('[other](Projects/Alpha.md)').includes('href="Projects/Alpha.md"'));
check('anchor link kept', link('[up](#top)').includes('href="#top"'));
for (const bad of ['javascript:alert(1)', 'JavaScript:alert(1)', ' javascript:alert(1)', 'java\tscript:alert(1)',
                   'data:text/html,<script>alert(1)</script>', 'vbscript:msgbox', 'file:///etc/passwd']) {
  const out = link(`[x](${bad})`);
  check(`unsafe link dropped: ${JSON.stringify(bad)}`, !out.includes('<a ') && out.includes('x'), out);
}
check('https image kept', link('![cat](https://example.com/cat.png)').includes('<img src="https://example.com/cat.png" alt="cat" />'));
check('data png image kept', link('![dot](data:image/png;base64,AAAA)').includes('<img src="data:image/png;base64,AAAA"'));
const svgImg = link('![s](data:image/svg+xml;base64,AAAA)');
check('data svg image dropped', !svgImg.includes('<img') && svgImg.includes('s'), svgImg);
const jsImg = link('![pic](javascript:alert(1))');
check('javascript image dropped', !jsImg.includes('<img'), jsImg);
check('quote cannot break out of href', !link('[x](a"onmouseover="alert(1))').includes('" onmouseover'));
check('wikilink label escaped once', link('[[A & B]]').includes('>A &amp; B</a>'));

// Tags: inline and in frontmatter, same rules as the backend index.
const tagged = M.parse('A #Work note, (#paren), #nested/deep, #café, #123, mid#word, [[N#Sec]], `#code`');
check('inline tag carries its normalized name', tagged.includes('<span class="tag" data-tag="work">#Work</span>'));
check('tag after a paren', tagged.includes('data-tag="paren"'));
check('nested tag', tagged.includes('data-tag="nested/deep"'));
check('unicode tag', tagged.includes('data-tag="café"'));
check('all-digit #123 is not a tag', !tagged.includes('data-tag="123"') && tagged.includes('#123'));
check('mid-word # is not a tag', !tagged.includes('data-tag="word"'));
check('wikilink heading is not a tag', !tagged.includes('data-tag="sec"'));
check('code span is not a tag', !tagged.includes('data-tag="code"'));
const fmList = M.parse('---\ntitle: Plan\ntags:\n  - Work\n  - "idea"\n---\n# Body');
check('frontmatter list tags become chips', fmList.includes('data-tag="work"') && fmList.includes('data-tag="idea"'), fmList);
check('frontmatter other keys still shown', fmList.includes('<b>title</b> Plan'));
check('frontmatter is not rendered as a heading', !fmList.includes('<h2') && /<h1[^>]*>Body<\/h1>/.test(fmList), fmList);
const fmFlow = M.parse('---\ntags: [a, "#B", 2024]\n...\ntext');
check('flow-list tags and ... closer', fmFlow.includes('data-tag="a"') && fmFlow.includes('data-tag="b"') && !fmFlow.includes('data-tag="2024"'), fmFlow);
check('no frontmatter without a closer', M.parse('---\ntags: a\ntext').includes('<hr'));
check('normalizeTag matches the backend', M.normalizeTag('#Project/Alpha/') === 'project/alpha' && M.normalizeTag('a!b') === null);

// Empty input must not explode
check('empty input', M.parse('') === '' || M.parse('').trim() === '');

// QoL: headings carry anchor ids, so [[Note#Heading]] and (#heading) land on the
// block they name, and repeated headings get distinct ids instead of colliding.
const anchored = M.parse('# Same heading\n\n## Section One\n\n## Section One\n\n[[Other#Section One]] and [up](#section-one)');
check('heading gets a slug id', anchored.includes('id="section-one"'), anchored.slice(0, 240));
check('a repeated heading gets a distinct id', anchored.includes('id="section-one-2"'), anchored.slice(0, 240));
check('[[Note#Heading]] carries the anchor', anchored.includes('data-note="Other" data-anchor="section-one"'), anchored);
check('slug matches the outline rule', M.slug('Déjà Vu!') === 'déjà-vu' && M.slug('**Bold** title') === 'bold-title', M.slug('Déjà Vu!'));
const taskHtml = M.parse('- [ ] a\n- [x] b');
check('task lines carry their line number', taskHtml.includes('data-line="1"') && taskHtml.includes('data-line="2"'), taskHtml);

// ---------- ```kanban and ```calendar embeds ----------
// Dates far in the future keep the columns stable whatever day the suite runs.
const boardHtml = M.parse('```kanban\n- [ ] ship the table 📅 2099-05-06\n- [x] write the parser\n\nplain line\n```');
check('kanban embed renders a board', boardHtml.includes('embed-board') && boardHtml.includes('board-col'), boardHtml.slice(0, 160));
check('kanban has all five columns', (boardHtml.match(/class="board-col/g) || []).length === 5, String((boardHtml.match(/class="board-col/g) || []).length));
check('kanban cards keep their text', boardHtml.includes('ship the table') && boardHtml.includes('write the parser'));
check('kanban shows the due date', boardHtml.includes('2099-05-06'));
check('kanban shows the due date once', boardHtml.split('2099-05-06').length - 1 === 1, boardHtml);
check('kanban marks a finished card', boardHtml.includes('board-card done'));
check('kanban counts each column', /class="board-count">\d+</.test(boardHtml), boardHtml.slice(0, 200));
check('an undated line is still a card', boardHtml.includes('plain line'));
check('an empty kanban stays a code block', M.parse('```kanban\n').includes('<pre>'));

const calHtml = M.parse('```calendar\n- [ ] thing 📅 2099-05-06\n- [x] other 📅 2099-11-20\n- [ ] no date\n```');
check('calendar renders month grids', calHtml.includes('embed-cal') && calHtml.includes('cal-grid'), calHtml.slice(0, 160));
check('calendar shows both months', calHtml.includes('data-month="2099-05"') && calHtml.includes('data-month="2099-11"'));
check('calendar marks the days that have a task', calHtml.includes('cal-has') && calHtml.includes('thing') && calHtml.includes('other'));
check('calendar drops undated tasks', !calHtml.includes('no date'));
check('a day cell does not repeat its own date', !calHtml.includes('2099-05-06</span>') && calHtml.includes('>thing</span>'), calHtml);
check('calendar marks finished tasks', calHtml.includes('cal-task done'));
check('calendar fills a whole month of day cells', (calHtml.match(/class="cal-day( cal-\w+)?"/g) || []).length >= 42, String((calHtml.match(/class="cal-day/g) || []).length));
check('calendar escapes task text', !M.parse('```calendar\n- [ ] <b>bold</b> 📅 2099-05-06\n```').includes('<b>'));



// tests/fixtures/frontmatter.json: the preview's chips read frontmatter as the
// table (Rust, YAML) does. Valid YAML as YAML, anything else folded by line.
{
  const { readFileSync } = await import('node:fs');
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/frontmatter.json', import.meta.url), 'utf8'));
  for (const c of fixture.cases) {
    test(`frontmatter: ${c.why}`, () => {
      const fm = M.readFrontmatter(c.frontmatter);
      assert.equal(fm.yaml, c.yaml, 'read as YAML?');
      assert.deepEqual(M.frontmatterFields(fm), c.fields);
      assert.deepEqual([...new Set(M.frontmatterTags(fm))].sort(), c.tags);
      // And the chips the preview draws say the same.
      const html = M.parse(`---\n${c.frontmatter}---\nbody`);
      for (const tag of c.tags) assert.ok(html.includes(`data-tag="${tag}"`), `chip for ${tag}: ${html}`);
    });
  }
}

// tests/fixtures/notes/Project plan.md: a note shaped like real ones, with
// multiline YAML, a table, nested lists with tasks, a fence inside a fence, a
// callout, raw HTML and links with titles. The index reads the same note
// (crates/vault/src/tests.rs).
{
  const { readFileSync } = await import('node:fs');
  const note = readFileSync(new URL('./fixtures/notes/Project plan.md', import.meta.url), 'utf8');
  const html = M.parse(note);
  const lineOf = (text) => note.split('\n').findIndex((l) => l.includes(text)) + 1;
  const between = (from, to) => html.slice(html.indexOf(from), html.indexOf(to, html.indexOf(from)));

  check('complex: a fence inside a longer fence stays code',
    html.includes('<pre><code class="lang-markdown">') && !html.includes('data-note="Not a link"')
      && !html.includes('data-tag="not-a-tag"') && html.includes('const s = &quot;[[Not a link]]&quot;; // #not-a-tag'), html);
  check('complex: a task inside a fence is not a task', !/data-line="\d+"><span class="task-box "><\/span>not a task/.test(html));
  check('complex: table alignment from the delimiter row',
    html.includes('<th style="text-align:left">Area</th><th style="text-align:center">Owner</th><th style="text-align:right">Notes</th>'), html);
  check('complex: a pipe in code or escaped does not split a cell',
    /<tr><td[^>]*>Index<\/td><td[^>]*>Ada<\/td><td[^>]*>uses <code>a\|b<\/code> and \| pipes<\/td><\/tr>/.test(html), html);
  check('complex: a nested list stays inside its item',
    /<ol><li>Design<ul>/.test(html) && /Review with .*?<ol><li>nested ordered<\/li><li>second<\/li><\/ol><\/li><\/ul><\/li><li>Build/.test(html), html);
  check('complex: a nested task reports its own line',
    html.includes(`data-line="${lineOf('Draft [[RFC 12]]')}"`) && html.includes(`data-line="${lineOf('Review with')}"`), html);
  check('complex: a paragraph indented under an item belongs to it',
    /<li>Build<ul>.*?Ship.*?<\/ul><p>A paragraph that belongs to item 2.<\/p><\/li><\/ol>/.test(between('<li>Build', '</ol>') + '</ol>'), between('<li>Build', '</ol>'));
  check('complex: a link title is a title, not part of the address',
    html.includes('<a href="https://example.com" title="Title">ok</a>'), html);
  check('complex: a dropped javascript: link leaves its label and nothing else',
    html.includes(' and bad and ') && !html.includes('javascript'), html);
  check('complex: raw HTML is shown, never run', html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') && !html.includes('<script'));
}
check('table: an unclosed backtick does not swallow the row',
  /<td>a `b<\/td><td>c<\/td>/.test(M.parse('| x | y |\n|---|---|\n| a `b | c |')), M.parse('| x | y |\n|---|---|\n| a `b | c |'));
check('a block inside an item or a quote is never frontmatter',
  !M.parse('- item\n  ---\n  a: b\n  ---\n').includes('class="frontmatter"')
    && !M.parse('> ---\n> a: b\n> ---\n').includes('class="frontmatter"'),
  M.parse('> ---\n> a: b\n> ---\n'));
check('items that drift by a space or two stay one list',
  M.parse('- a\n - b\n  - c\n - d\n') === '<ul><li>a</li><li>b</li><li>c</li><li>d</li></ul>', M.parse('- a\n - b\n  - c\n - d\n'));

// ---------- 2026-12-19 review: setext headings, reference links, indented code, Mermaid ----------

// B52: a diagram the subset cannot draw used to vanish. It shows its source
// under a note instead, so nothing the person wrote disappears.
{
  const seq = M.parse('```mermaid\nsequenceDiagram\n  Alice->>Bob: Hi <b>\n```');
  check('B52: an unsupported Mermaid diagram shows a note and its source',
    seq.includes('class="mermaid mermaid-unsupported"') && seq.includes('not supported')
      && seq.includes('<pre><code>sequenceDiagram\n  Alice-&gt;&gt;Bob: Hi &lt;b&gt;</code></pre>'), seq);
  const empty = M.parse('```mermaid\ngraph TD\n```');
  check('B52: a flowchart with no nodes shows its source too', empty.includes('mermaid-unsupported') && empty.includes('graph TD'), empty);
  check('B52: a supported flowchart is still drawn', M.parse('```mermaid\ngraph TD\nA-->B\n```').includes('<svg'));
}

check('setext: === under a paragraph makes an h1',
  M.parse('Title\n=====\n\ntext') === '<h1 id="title">Title</h1><p>text</p>', M.parse('Title\n=====\n\ntext'));
check('setext: --- under a paragraph makes an h2, every line of it',
  M.parse('Two\nlines\n---') === '<h2 id="two-lines">Two<br />lines</h2>', M.parse('Two\nlines\n---'));
check('setext: --- after a blank line is still a rule',
  M.parse('text\n\n---') === '<p>text</p><hr />', M.parse('text\n\n---'));

{
  const md = '[Zephyr][home], [collapsed][] and [Home].\n\n![logo][img]\n\n[home]: https://example.com/z "The site"\n[collapsed]: <https://example.com/c>\n[img]: https://example.com/l.png\n';
  const html = M.parse(md);
  check('reference: [text][id] links to its definition, with the title',
    html.includes('<a href="https://example.com/z" title="The site">Zephyr</a>'), html);
  check('reference: [text][] and [text] use the text as the label, case-insensitively',
    html.includes('<a href="https://example.com/c">collapsed</a>') && html.includes('<a href="https://example.com/z" title="The site">Home</a>'), html);
  check('reference: an image reference', html.includes('<img src="https://example.com/l.png" alt="logo" />'), html);
  check('reference: definition lines are not shown', !html.includes('[home]:') && !html.includes('example.com/c&gt;'), html);
  const undef = M.parse('See [nothing] and [x][missing].');
  check('reference: an undefined label stays text', undef === '<p>See [nothing] and [x][missing].</p>', undef);
  const unsafe = M.parse('[bad][b]\n\n[b]: javascript:alert(1)');
  check('reference: an unsafe address leaves only the label', unsafe === '<p>bad</p>', unsafe);
  const fenced = M.parse('```\n[a]: https://example.com\n```\n\n[a]');
  check('reference: a definition inside a fence is code, not a definition',
    fenced.startsWith('<pre><code>[a]: https:') && fenced.endsWith('<p>[a]</p>'), fenced);
  check('reference: wiki-links and tasks are untouched by definitions',
    M.parse('[[Home]]\n\n- [x] done\n\n[home]: https://e.com\n[x]: https://e.com').includes('data-note="Home"')
      && M.parse('- [x] done\n\n[x]: https://e.com').includes('task-box done'));
}

check('indented code: four spaces after a blank line is a code block',
  M.parse('text\n\n    let a = 1;\n      b <c>\n\nafter') === '<p>text</p><pre><code>let a = 1;\n  b &lt;c&gt;</code></pre><p>after</p>',
  M.parse('text\n\n    let a = 1;\n      b <c>\n\nafter'));
check('indented code: a tab counts as four spaces',
  M.parse('\tx = 1') === '<pre><code>x = 1</code></pre>', M.parse('\tx = 1'));
check('indented code: it cannot interrupt a paragraph',
  M.parse('text\n    more') === '<p>text<br />    more</p>', M.parse('text\n    more'));
check('indented code: a blank line inside the block stays in it',
  M.parse('    a\n\n    b') === '<pre><code>a\n\nb</code></pre>', M.parse('    a\n\n    b'));
check('indented code: a nested list under an item is still a list',
  M.parse('- a\n    - b') === '<ul><li>a<ul><li>b</li></ul></li></ul>', M.parse('- a\n    - b'));
check('indented code: a # line inside it is not a heading',
  !M.parse('    # not a heading').includes('<h1'), M.parse('    # not a heading'));

// B110: a crafted fence language cannot break out of the class attribute and
// inject markup — only letters, digits and hyphens survive; anything else gets
// no class at all.
check('B110: a fence language cannot inject an attribute',
  !M.parse('```" onmouseover="alert(1)\nsecret\n```').includes('onmouseover'),
  M.parse('```" onmouseover="alert(1)\nsecret\n```'));
check('B110: a plain fence language still gets its class',
  M.parse('```js\nlet x\n```').includes('class="lang-js"'),
  M.parse('```js\nlet x\n```'));

// B113: deeply nested fractions are capped — beyond the depth the source shows
// instead of parsing, so a tiny note cannot freeze the preview. Uncapped this
// is exponential (the review measured 134 bytes at 5.7 s).
const deepFrac = '$' + '\\frac{'.repeat(20) + 'x' + '}'.repeat(20) + '$';
const deepStart = Date.now();
const deepHtml = M.parse(deepFrac);
const deepMs = Date.now() - deepStart;
check('B113: nested fractions are capped, not exponential', deepMs < 1000, `took ${deepMs}ms`);
check('B113: beyond the cap the fraction source shows', deepHtml.includes('\\frac'), deepHtml.slice(0, 120));

// B114: a backslash-escaped colon in a link address is resolved before the
// scheme check, so `javascript\:` cannot become a live javascript: link.
check('B114: an escaped colon cannot make a javascript: link',
  !M.parse('[x](javascript\\:alert(1))').includes('href="javascript'),
  M.parse('[x](javascript\\:alert(1))'));
check('B114: an https link still works',
  M.parse('[x](https://example.com)').includes('href="https://example.com"'),
  M.parse('[x](https://example.com)'));

// B137: a list indented with tabs nests like the same list indented with
// spaces. Before, a tab counted as one column, so a tab-indented sub-item was
// eaten as the parent's wrap text and the list went flat.
check('B137: a tab-indented sub-item nests', spec('- a\n\t- b') === '<ul><li>a<ul><li>b</li></ul></li></ul>', spec('- a\n\t- b'));
check('B137: a space-indented sub-item still nests', spec('- a\n    - b') === '<ul><li>a<ul><li>b</li></ul></li></ul>', spec('- a\n    - b'));
check('B137: a tab-indented ordered sub-item nests', spec('1. a\n\t1. b') === '<ol><li>a<ol><li>b</li></ol></li></ol>', spec('1. a\n\t1. b'));

// B136: two prices on a line are not maths. The closing $ of a math span may
// not be followed by a digit, so a price pair keeps its dollar signs.
check('B136: a price pair is not maths', !spec('It costs $5 and $10').includes('math'), spec('It costs $5 and $10'));
check('B136: a price pair keeps its dollars', spec('It costs $5 and $10') === '<p>It costs $5 and $10</p>', spec('It costs $5 and $10'));
check('B136: real inline maths still renders', spec('area $x$ here').includes('class="math"'), spec('area $x$ here'));

// B136: a mermaid diagram the preview cannot fully read shows its source
// instead of drawing part of it as if it were complete.
const mmBad = '```mermaid\ngraph TD\nA --> B\nnot a valid line\n```';
const mmGood = '```mermaid\ngraph TD\nA --> B\n```';
check('B136: an unreadable mermaid line shows the source', M.parse(mmBad).includes('mermaid-unsupported'), M.parse(mmBad));
check('B136: a readable mermaid diagram still renders', M.parse(mmGood).includes('<svg') && !M.parse(mmGood).includes('mermaid-unsupported'), M.parse(mmGood));
// B138: a bare URL standing in the text becomes a link (a GFM autolink), while
// a URL already used as a link address is not linked a second time.
check('B138: a bare URL becomes a link', M.parse('see https://example.com now').includes('<a href="https://example.com">https://example.com</a>'), M.parse('see https://example.com now'));
check('B138: trailing punctuation is not part of the link', M.parse('go to https://example.com.').includes('<a href="https://example.com">https://example.com</a>.'), M.parse('go to https://example.com.'));
check('B138: an explicit link is not doubled', M.parse('[x](https://example.com)') === '<p><a href="https://example.com">x</a></p>', M.parse('[x](https://example.com)'));

// B136 (the rest): star and dash lines with spaces are rules, as CommonMark
// says - `* * *`, `- - -` and cron-style `* * * * *` are horizontal rules,
// not lists whose stars vanish into nested emphasis.
check('B136: spaced stars are a rule', M.parse('* * *') === '<hr />', M.parse('* * *'));
check('B136: cron-style stars are a rule', M.parse('* * * * *') === '<hr />', M.parse('* * * * *'));
check('B136: spaced dashes are a rule', M.parse('- - -') === '<hr />', M.parse('- - -'));
check('B136: a rule interrupts a paragraph', M.parse('text\n* * *\nafter') === '<p>text</p><hr /><p>after</p>', M.parse('text\n* * *\nafter'));
check('B136: a plain star list still is one', M.parse('* one\n* two').includes('<li>one</li>'), M.parse('* one\n* two'));
// B136: a dash-only row past the header is a row, not a second delimiter.
check('B136: a dash-only data row survives', M.parse('| a | b |\n| --- | --- |\n| 1 | 2 |\n| - | - |').includes('<td>-</td>'), M.parse('| a | b |\n| --- | --- |\n| 1 | 2 |\n| - | - |'));
// B138: a table without outer pipes is a table - the header above the
// delimiter row, the rows below it.
check('B138: a pipe-less table renders', M.parse('Name | Age\n--- | ---\nBob | 30') === '<table><tr><th>Name</th><th>Age</th></tr><tr><td>Bob</td><td>30</td></tr></table>', M.parse('Name | Age\n--- | ---\nBob | 30'));
check('B138: pipe-less alignment reads', M.parse('a | b\n:--- | ---:\nx | y').includes('text-align:left') && M.parse('a | b\n:--- | ---:\nx | y').includes('text-align:right'), M.parse('a | b\n:--- | ---:\nx | y'));
check('B138: prose with a pipe is not a table', !M.parse('a | b\nc | d').includes('<table'), M.parse('a | b\nc | d'));
// B138: emphasis and links that wrap the line break are one construct.
check('B138: bold wrapping the line break', M.parse('**whole\nline bold** end') === '<p><strong>whole line bold</strong> end</p>', M.parse('**whole\nline bold** end'));
check('B138: emphasis wrapping the line break', M.parse('*whole\nline em* end') === '<p><em>whole line em</em> end</p>', M.parse('*whole\nline em* end'));
check('B138: a link that wraps', M.parse('See [long link\ntext](Alpha.md) here.') === '<p>See <a href="Alpha.md">long link text</a> here.</p>', M.parse('See [long link\ntext](Alpha.md) here.'));
// B138: footnotes - the reference links, the definition collects at the end.
const fnOut = M.parse('See [^1].\n\n[^1]: the note.');
check('B138: a footnote reference links', fnOut.includes('<sup') && fnOut.includes('href="#fn-1"'), fnOut);
check('B138: the definition collects', fnOut.includes('id="fn-1"') && fnOut.includes('the note'), fnOut);
check('B138: the definition line is not shown as text', !fnOut.includes('[^1]:'), fnOut);
check('B138: an undefined footnote stays text', M.parse('See [^9].').includes('[^9]'), M.parse('See [^9].'));