// Node test suite for src/qol.js — the pure logic behind the interface niceties.
// No browser, no build step: run `node --test tests/`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/qol.js', import.meta.url)), 'utf8');
globalThis.window = {};
const Q = await import(new URL('../src/qol.js', import.meta.url));

// The condition is evaluated where the check is written, so a probe that mutates
// state between checks keeps its meaning when node:test runs the bodies later.
function check(label, cond, detail) {
  test(label, () => { assert.ok(cond, detail ? `${label} -> ${detail}` : label); });
}

// ---------- heading anchors ----------

check('slug lowercases and hyphenates', Q.slug('Some Heading') === 'some-heading', Q.slug('Some Heading'));
check('slug keeps unicode letters', Q.slug('Déjà Vu!') === 'déjà-vu', Q.slug('Déjà Vu!'));
check('slug drops markup noise', Q.slug('**Bold** `code` title') === 'bold-code-title', Q.slug('**Bold** `code` title'));
check('slug of an empty heading is a placeholder', Q.slug('') === 'heading');

const used = new Map();
check('first heading takes the plain slug', Q.uniqueSlug('Section', used) === 'section');
check('second copy gets -2', Q.uniqueSlug('Section', used) === 'section-2');
check('third copy gets -3', Q.uniqueSlug('Section', used) === 'section-3');

const doc = [
  '---',
  'title: Plan',
  'tags: [work]',
  '---',
  '# Top',
  '',
  '```js',
  '# not a heading',
  '```',
  '',
  '## Second',
  '### Third'
].join('\n');
const heads = Q.outline(doc);
check('frontmatter is skipped', heads[0].text === 'Top' && heads[0].line === 5, JSON.stringify(heads[0]));
check('code fences are skipped', heads.length === 3 && !heads.some(h => h.text === 'not a heading'), JSON.stringify(heads));
check('levels and ids', heads[1].level === 2 && heads[1].id === 'second' && heads[2].line === 12, JSON.stringify(heads[2]));
// The outline reads prose the way the vault crate's index does: the shared cases
// in tests/fixtures/text-rules.json ("prose") give the same headings here.
const textRules = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/text-rules.json', import.meta.url)), 'utf8'));
for (const c of textRules.prose) {
    const got = Q.outline(c.content).map((h) => h.text);
    check(`outline skips code and frontmatter like the index: ${c.why}`,
        JSON.stringify(got) === JSON.stringify(c.headings), JSON.stringify(got));
    // The Links panel reads links the way extract_links does.
    const links = Q.wikiLinks(c.content);
    check(`wiki-links skip code and frontmatter like the index: ${c.why}`,
        JSON.stringify(links) === JSON.stringify(c.links), JSON.stringify(links));
}
{
    const note = readFileSync(fileURLToPath(new URL('./fixtures/notes/Project plan.md', import.meta.url)), 'utf8');
    const links = Q.wikiLinks(note);
    check('the complex note links where the index says it does',
        JSON.stringify(links) === JSON.stringify(['Grace', 'Specs', 'RFC 12', 'Callout Link']), JSON.stringify(links));
}
check('outline line numbers count the fenced lines it skipped',
    Q.outline('~~~\n# no\n~~~\n# yes').map((h) => h.line).join() === '4');
check('outline caps its length', Q.outline('# a\n'.repeat(300), 50).length === 50);
// B129: a fence may open on the list marker line; the index, the outline and
// the preview share this one rule (tests/fixtures/text-rules.json "prose").
check('fenceOpen sees a fence behind a list marker', Q.fenceOpen('- ```py') === '```' && Q.fenceOpen('1. ~~~') === '~~~');
check('fenceOpen still ignores prose and rules', Q.fenceOpen('- item') === null && Q.fenceOpen('---') === null && Q.fenceOpen('***') === null && Q.fenceOpen('- ```a`b') === null);

// ---------- B122: key events that follow the layout ----------

check('letterOf reads the character when the layout agrees', Q.letterOf({ key: 't', code: 'KeyT' }) === 't');
check('letterOf falls back to the code on other layouts', Q.letterOf({ key: 'е', code: 'KeyT' }) === 't' && Q.letterOf({ key: 'T', code: '' }) === 't');
check('letterOf gives up without a letter', Q.letterOf({ key: '&', code: 'Digit1' }) === '' && Q.letterOf({}) === '' && Q.letterOf(null) === '');
check('digitOf reads the digit when the layout agrees', Q.digitOf({ key: '1', code: 'Digit1' }) === '1');
check('digitOf falls back to the code on an AZERTY row', Q.digitOf({ key: '&', code: 'Digit2' }) === '2' && Q.digitOf({ key: '', code: 'Numpad3' }) === '3');
check('digitOf gives up without a digit', Q.digitOf({ key: 'a', code: 'KeyQ' }) === '' && Q.digitOf({}) === '');

// ---------- B125: Enter, prefixes and wraps that toggle ----------

const cl1 = Q.continueList('- a\n- b', 7, 7);
check('continueList adds the next bullet', cl1.text === '- a\n- b\n- ' && cl1.caret === 10, JSON.stringify(cl1));
const cl2 = Q.continueList('- a\n- ', 6, 6);
check('continueList on an empty item ends the list', cl2.text === '- a\n' && cl2.caret === 4, JSON.stringify(cl2));
const cl3 = Q.continueList('1. a\n1. b', 9, 9);
check('continueList counts an ordered item up', cl3.text === '1. a\n1. b\n2. ' && cl3.caret === 13, JSON.stringify(cl3));
const cl4 = Q.continueList('1) a', 4, 4);
check('continueList counts a paren style up', cl4.text === '1) a\n2) ' && cl4.caret === 8, JSON.stringify(cl4));
const cl5 = Q.continueList('- [x] a', 7, 7);
check('continueList keeps a task open', cl5.text === '- [x] a\n- [ ] ' && cl5.caret === 14, JSON.stringify(cl5));
const cl6 = Q.continueList('  - a', 5, 5);
check('continueList keeps the indent', cl6.text === '  - a\n  - ' && cl6.caret === 10, JSON.stringify(cl6));
check('continueList leaves a plain line alone', Q.continueList('plain', 5, 5) === null);
check('continueList leaves a caret before the marker alone', Q.continueList('  - x', 2, 2) === null);
const cl7 = Q.continueList('1. [ ] a', 8, 8);
check('continueList counts a numbered task up with its box',
  cl7.text === '1. [ ] a\n2. [ ] ' && cl7.caret === 16, JSON.stringify(cl7));

check('wrap takes markers off the text around the selection',
    JSON.stringify(Q.wrap('say **hi**', 6, 8, '**', '**')) === JSON.stringify({ text: 'say hi', selStart: 4, selEnd: 6 }));
const b1 = Q.wrap('say hi', 4, 6, '**', '**');
const b2 = Q.wrap(b1.text, b1.selStart, b1.selEnd, '**', '**');
check('wrap twice toggles back instead of stacking four stars',
    b2.text === 'say hi' && b2.selStart === 4 && b2.selEnd === 6, JSON.stringify(b2));

const rp1 = Q.reprefixLines('alpha\nbeta', 0, 10, '- ');
check('reprefixLines prefixes every touched line', rp1.text === '- alpha\n- beta' && rp1.selStart === 0, rp1.text);
const rp2 = Q.reprefixLines('- [ ] x\nplain', 0, 13, '- ');
check('reprefixLines keeps a task checkbox', rp2.text === '- [ ] x\n- plain', rp2.text);
const rp3 = Q.reprefixLines('# Head\n> q', 0, 9, '- ');
check('reprefixLines swaps a heading or quote prefix', rp3.text === '- Head\n- q', rp3.text);
const rp4 = Q.reprefixLines('a\n\nb', 0, 4, '- ');
check('reprefixLines leaves an empty line alone', rp4.text === '- a\n\n- b', rp4.text);
const rp5 = Q.reprefixLines('a\nb', 0, 2, '- ');
check('reprefixLines stops at a selection end on the newline', rp5.text === '- a\nb', rp5.text);

// ---------- B124: the compare dialog marks what differs ----------

check('diffLines finds the changed middle',
    JSON.stringify(Q.diffLines('a\nb\nc', 'a\nx\nc')) === JSON.stringify({ pre: 1, suf: 1 }));
check('diffLines on a pure end insertion',
    JSON.stringify(Q.diffLines('a\nb', 'a\nb\nc')) === JSON.stringify({ pre: 2, suf: 0 }));
check('diffLines on wholly different text',
    JSON.stringify(Q.diffLines('one', 'two')) === JSON.stringify({ pre: 0, suf: 0 }));
check('diffLines never overlaps the suffix with the prefix',
    JSON.stringify(Q.diffLines('x\ny\nz', 'x\nz')) === JSON.stringify({ pre: 1, suf: 1 }));
check('diffLines on identical text leaves no changed region', (() => {
    const d = Q.diffLines('a\nb', 'a\nb');
    return d.pre === 2 && d.suf === 0;
})());

// ---------- B127: a date move names the date it replaced ----------

check('dueMoveNote names a cleared date',
    Q.dueMoveNote('2026-03-15', '') === 'Due date cleared — was 📅 2026-03-15');
check('dueMoveNote names a replaced date',
    Q.dueMoveNote('2026-03-15', '2026-12-22') === 'Due date set to 2026-12-22 — was 📅 2026-03-15');
check('dueMoveNote names a first date',
    Q.dueMoveNote(null, '2026-12-22') === 'Due date set to 2026-12-22 — it had no date');
check('dueMoveNote is silent when the date is untouched',
    Q.dueMoveNote('2026-03-15', undefined) === null && Q.dueMoveNote('2026-03-15', '2026-03-15') === null
    && Q.dueMoveNote(null, '') === null);

// ---------- fuzzy matching ----------

const direct = Q.fuzzy('alpha', 'Alpha Project');
check('direct hit scores high and starts at 0', direct && direct.score > 1000 && direct.marks.length === 0, JSON.stringify(direct));
const sub = Q.fuzzy('apr', 'Alpha Project');
check('subsequence still matches', sub && sub.marks.length === 3, JSON.stringify(sub));
check('impossible query is null', Q.fuzzy('zzz', 'Alpha Project') === null);
check('empty query matches everything', Q.fuzzy('', 'anything').score === 1);
check('prefix beats a late direct hit', Q.fuzzy('note', 'note one').score > Q.fuzzy('note', 'the note').score);

// ---------- the editor's minimal change ----------
// `editor.value = text` becomes one undoable edit: the span that differs.
{
    const apply = (a, c) => a.slice(0, c.from) + c.insert + a.slice(c.to);
    const cases = [
        ['', ''], ['', 'abc'], ['abc', ''], ['abc', 'abc'], ['- milk', '- milk\n- '],
        ['one two three', 'one TWO three'], ['aaaa', 'aa'], ['aa', 'aaaa'], ['abcabc', 'abc'],
        ['x**word**y', 'xwordy'], ['\u{1F600}a', '\u{1F601}a'], ['a\u{1F600}', 'a\u{1F601}'],
    ];
    for (const [a, b] of cases) {
        const c = Q.textChange(a, b);
        check(`textChange ${JSON.stringify(a)} -> ${JSON.stringify(b)} rebuilds the new text`, apply(a, c) === b, JSON.stringify(c));
    }
    const c = Q.textChange('one two three', 'one TWO three');
    check('textChange touches only what differs', c.from === 4 && c.to === 7 && c.insert === 'TWO', JSON.stringify(c));
    check('textChange of equal texts is empty', (({ from, to, insert }) => from === to && insert === '')(Q.textChange('same', 'same')));
    const pair = Q.textChange('\u{1F600}', '\u{1F601}');
    check('textChange never splits a surrogate pair', pair.from === 0 && pair.to === 2, JSON.stringify(pair));
}

// ---------- find and replace ----------

const body = 'one two THREE four two';
check('find is case-insensitive by default', Q.findMatches(body, 'two').length === 2);
check('case-sensitive keeps only the matching case', Q.findMatches(body, 'two', { caseSensitive: true }).length === 2 && Q.findMatches(body, 'Two', { caseSensitive: true }).length === 0);
check('case-insensitive finds both spellings', Q.findMatches(body, 'three').length === 1);
check('empty needle finds nothing', Q.findMatches(body, '').length === 0);
check('hits carry exact offsets', Q.findMatches(body, 'THREE')[0].start === 8, JSON.stringify(Q.findMatches(body, 'THREE')));
check('find honours its limit', Q.findMatches('a a a a', 'a', { limit: 2 }).length === 2);

const hits = Q.findMatches(body, 'two');
check('forward step picks the next match', Q.matchAround(hits, 0, 1) === 0);
check('forward step wraps at the end', Q.matchAround(hits, 25, 1) === 0);
check('backward step picks the previous match', Q.matchAround(hits, 25, -1) === 1);
check('backward step wraps at the start', Q.matchAround(hits, 2, -1) === 1);
check('no match means nothing to step to', Q.matchAround([], 5, 1) === -1);

const one = Q.replaceOne(body, hits[0], '2');
check('replaceOne swaps just that hit', one.text === 'one 2 THREE four two', one.text);
check('replaceOne leaves the caret after the new text', one.caret === 5, String(one.caret));
const all = Q.replaceAll(body, 'two', '2');
check('replaceAll counts every hit', all.count === 2, String(all.count));
check('replaceAll rewrites the whole note', all.text === 'one 2 THREE four 2', all.text);
check('replaceAll with no hits changes nothing', Q.replaceAll(body, 'zzz', 'x').text === body);

// B95: a case-insensitive match must not change the text's length. The Turkish
// dotted capital I lowercases to two code units, so the old "lowercase the
// whole text and indexOf" shifted every offset after it by one, and Replace
// wrote a letter off for every match behind it.
test('B95: findMatches offsets survive a letter that grows when lowercased', () => {
    const note = 'İstanbul eski otel';
    const found = Q.findMatches(note, 'otel');
    assert.equal(found.length, 1);
    assert.equal(note.slice(found[0].start, found[0].end), 'otel', JSON.stringify(found));
    const done = Q.replaceAll(note, 'otel', 'OTEL');
    assert.equal(done.text, 'İstanbul eski OTEL', done.text);
    assert.equal(done.count, 1);
});

test('B95: a dotted capital I still matches its plain lowercase', () => {
    const found = Q.findMatches('İstanbul', 'istanbul');
    assert.equal(found.length, 1);
    assert.equal(found[0].start, 0);
});

// ---------- editor text edits ----------

const text = 'alpha\nbeta\ngamma';
check('lineBounds finds the enclosing line', Q.lineBounds(text, 7).start === 6 && Q.lineBounds(text, 7).end === 10, JSON.stringify(Q.lineBounds(text, 7)));
check('lineBounds on the last line stops at the end', Q.lineBounds(text, 11).end === 16, JSON.stringify(Q.lineBounds(text, 11)));
check('caretPosition counts lines and columns', Q.caretPosition(text, 7).line === 2 && Q.caretPosition(text, 7).col === 2, JSON.stringify(Q.caretPosition(text, 7)));
check('caretPosition clamps past the end', Q.caretPosition(text, 999).line === 3);
check('lineOffset walks to the requested line', Q.lineOffset(text, 3) === 11 && Q.lineOffset(text, 1) === 0);
check('lineOffset past the last line is the end', Q.lineOffset(text, 9) === 16, String(Q.lineOffset(text, 9)));
check('selectionWords counts the selection', Q.selectionWords(' three words here ') === 3);

const bolded = Q.wrap('say hi', 4, 6, '**', '**');
check('wrap marks the selection', bolded.text === 'say **hi**', bolded.text);
check('wrap keeps the inner text selected', bolded.selStart === 6 && bolded.selEnd === 8, JSON.stringify(bolded));
check('wrap on already-marked text takes it off', Q.wrap(bolded.text, bolded.selStart - 2, bolded.selEnd + 2, '**', '**').text === 'say hi');
check('wrap on an empty selection lands the caret between the markers', Q.wrap('a b', 2, 2, '`', '`').text === 'a ``b', Q.wrap('a b', 2, 2, '`', '`').text);

const ind = Q.indentLines('one\ntwo\nthree', 4, 13, '  ');
check('Tab indents every touched line', ind.text === 'one\n  two\n  three', ind.text);
check('indent keeps the selection over the new block', ind.selStart === 4 && ind.selEnd === 17, JSON.stringify(ind));
const out = Q.outdentLines(ind.text, 4, 17);
check('Shift+Tab takes the indent back off', out.text === 'one\ntwo\nthree', out.text);
check('outdent takes off a single space', Q.outdentLines(' deep', 0, 5).text === 'deep', Q.outdentLines(' deep', 0, 5).text);
check('outdent takes off a tab', Q.outdentLines('\tdeep', 0, 5).text === 'deep', Q.outdentLines('\tdeep', 0, 5).text);

check('toggleTaskAt ticks an open task', Q.toggleTaskAt('- [ ] ship', 2).text === '- [x] ship');
check('toggleTaskAt unticks a done task', Q.toggleTaskAt('- [x] ship', 2).text === '- [ ] ship');
check('toggleTaskAt makes a plain line a task', Q.toggleTaskAt('ship it', 3).text === '- [ ] ship it');
check('toggleTaskAt tasks a numbered item', Q.toggleTaskAt('1. ship', 0).text === '1. [ ] ship');
check('toggleTaskAt leaves a blank line alone', Q.toggleTaskAt('', 0).changed === false);
check('toggleTaskAt reports the caret after the line', Q.toggleTaskAt('- [ ] ship', 2).caret === 10);

// ---------- wiki-link completion ----------

check('linkRequest sees an unfinished link', Q.linkRequest('see [[Alp', 9), JSON.stringify(Q.linkRequest('see [[Alp', 9)));
check('linkRequest returns the typed query', Q.linkRequest('see [[Alp', 9).query === 'Alp');
check('linkRequest points at the opening brackets', Q.linkRequest('see [[Alp', 9).from === 4);
check('a finished link is not a request', Q.linkRequest('see [[Alpha]]', 13) === null);
check('a stray bracket is not a request', Q.linkRequest('a [ b', 5) === null);

const notes = [
  { name: 'Alpha', path: 'Alpha.md', words: 300 },
  { name: 'Alpaca', path: 'Alpaca.md', words: 12 },
  { name: 'Beta', path: 'Beta.md', words: 90 }
];
const c = Q.completeLinks('alp', notes, 8);
check('completion drops non-matching notes', c.length === 2, JSON.stringify(c.map(x => x.name)));
check('completion ranks by score', c[0].name === 'Alpha' && c[1].name === 'Alpaca', JSON.stringify(c.map(x => x.name)));
check('completion honours the limit', Q.completeLinks('a', notes, 1).length === 1);
check('completion carries marks for highlighting', Q.completeLinks('aph', notes, 8)[0].marks.length === 3, JSON.stringify(Q.completeLinks('aph', notes, 8)));

// ---------- vault index queries ----------

const index = {
  files: [
    { path: 'Alpha.md', name: 'Alpha.md', words: 300, tags: ['work', 'work/deep'] },
    { path: 'Beta.md', name: 'Beta.md', words: 40, tags: ['play'] },
    { path: 'Sub/Gamma.md', name: 'Sub/Gamma.md', words: 10, tags: [] }
  ],
  nodes: [
    { id: 'Alpha.md', name: 'Alpha', resolved: true, degree: 2 },
    { id: 'Beta.md', name: 'Beta', resolved: true, degree: 0 },
    { id: 'Sub/Gamma.md', name: 'Sub/Gamma', resolved: true, degree: 1 },
    { id: 'Missing.md', name: 'Missing', resolved: false, degree: 3 }
  ],
  edges: [
    { from: 'Alpha.md', to: 'Sub/Gamma.md' },
    { from: 'Sub/Gamma.md', to: 'Alpha.md' },
    { from: 'Alpha.md', to: 'Missing.md' }
  ],
  tasks: [
    { file: 'Alpha.md', line: 4, text: 'ship', done: false },
    { file: 'Alpha.md', line: 9, text: 'review', done: true },
    { file: 'Beta.md', line: 2, text: 'buy milk', done: false }
  ],
  tags: [{ tag: 'work', count: 2 }, { tag: 'play', count: 1 }]
};

check('tags nest under their parent', Q.tagMatches('work/deep', 'work') && !Q.tagMatches('work', 'work/deep'));
check('tagIndex maps files to tags', Q.tagIndex(index).get('Alpha.md').length === 2);
check('notesByTag finds nested tags too', Q.notesByTag(index, 'work').map(f => f.path).join(' ') === 'Alpha.md');
check('notesByTag with no tag finds nothing', Q.notesByTag(index, null).length === 0);
check('unresolvedLinks sorts by how often they are asked for', Q.unresolvedLinks(index)[0].name === 'Missing', JSON.stringify(Q.unresolvedLinks(index)));
check('orphanNotes lists notes nobody links to', Q.orphanNotes(index).map(n => n.name).join(' ') === 'Beta');
check('orphanNotes ignores unresolved ghosts', !Q.orphanNotes(index).some(n => n.name === 'Missing'));

const allSub = Q.graphSubset(index, {});
check('graph subset keeps every node by default', allSub.nodes.length === 4 && allSub.edges.length === 3);
check('unresolved nodes can be dropped', Q.graphSubset(index, { showUnresolved: false }).nodes.length === 3);
const tagged = Q.graphSubset(index, { tag: 'play' });
check('tag filter keeps the tagged note and its ghosts', tagged.nodes.map(n => n.id).join(' ') === 'Beta.md Missing.md', JSON.stringify(tagged.nodes.map(n => n.id)));
check('the tag filter drops untagged notes', !tagged.nodes.some(n => n.id === 'Alpha.md' || n.id === 'Sub/Gamma.md'), JSON.stringify(tagged.nodes.map(n => n.id)));
check('edges outside the subset are dropped', Q.graphSubset(index, { tag: 'play' }).edges.length === 0);
check('a subset with no index is empty', Q.graphSubset(null, {}).nodes.length === 0);

// ---------- task panel ----------

check('task filter keeps everything by default', Q.taskFilter(index.tasks, {}).length === 3);
check('open mode drops done tasks', Q.taskFilter(index.tasks, { mode: 'open' }).length === 2);
check('done mode keeps only finished tasks', Q.taskFilter(index.tasks, { mode: 'done' }).map(t => t.text).join(' ') === 'review');
check('note mode keeps one file', Q.taskFilter(index.tasks, { mode: 'all', note: 'Beta.md' }).length === 1);
check('grouping collects tasks per file', Q.groupTasks(index.tasks).map(([p, l]) => `${p}:${l.length}`).join(' ') === 'Alpha.md:2 Beta.md:1');
check('grouping is sorted by path', Q.groupTasks(index.tasks)[0][0] === 'Alpha.md');

const hit = { file: 'Alpha.md', name: 'Alpha', score: 4, matches: [{ line: 3, text: 'Work plan' }, { line: 8, text: 'more work' }, { line: 11, text: 'third' }] };
const shown = Q.matchLines(hit, 'work', 2);
check('matchLines trims to the limit', shown.length === 2, JSON.stringify(shown));
check('matchLines keeps the line number', shown[0].line === 3);
check('matchLines finds where the term sits', shown[0].idx === 0 && shown[1].idx === 5, JSON.stringify(shown));
check('matchLines reports -1 when the term is absent', Q.matchLines({ matches: [{ line: 1, text: 'nothing' }] }, 'zzz', 3)[0].idx === -1);

// ---------- prefs, recents, pins, session ----------

function fakeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v))
  };
}
const defaults = { theme: 'dark', autosaveMs: 700, editorSize: 13.5, collapsed: [], treeSort: 'name' };

const emptyStore = Q.createStore(fakeStorage());
check('prefs fall back to the defaults', Q.loadPrefs(emptyStore, defaults).theme === 'dark');
const junkStore = Q.createStore(fakeStorage({ 'zephyr:prefs': '{"theme":"light","collapsed":"nope","editorSize":"big"}' }));
const merged = Q.loadPrefs(junkStore, defaults);
check('saved prefs override the defaults', merged.theme === 'light');
check('a broken collapsed list falls back to []', Array.isArray(merged.collapsed) && merged.collapsed.length === 0);
check('a broken editor size falls back to a number', typeof merged.editorSize === 'number');
check('unreadable storage does not throw', Q.loadPrefs(Q.createStore(null), defaults).theme === 'dark');

const store = Q.createStore(fakeStorage());
check('savePrefs round-trips', Q.loadPrefs(store, defaults).treeSort === 'name');
Q.savePrefs(store, { theme: 'light' });
check('savePrefs keeps what it was given', Q.loadPrefs(store, defaults).theme === 'light');

check('pushRecent puts the newest first', Q.pushRecent(store, 'Vault', 'B.md').join(' ') === 'B.md');
Q.pushRecent(store, 'Vault', 'A.md');
check('pushRecent dedupes and keeps order', Q.recentPaths(store, 'Vault').join(' ') === 'A.md B.md');
check('pushRecent caps the list', Q.pushRecent(store, 'Vault', 'C.md', 2).length === 2);
check('recents are per vault', Q.recentPaths(store, 'Other').length === 0);
check('recentPaths survives junk in storage', Q.recentPaths(Q.createStore(fakeStorage({ 'zephyr:vault:vault:recent': 'nope' })), 'Vault').length === 0);

check('togglePin pins and returns true', Q.togglePin(store, 'Vault', 'A.md') === true);
check('pins are readable as a set', Q.pins(store, 'Vault').has('A.md'));
check('togglePin unpins and returns false', Q.togglePin(store, 'Vault', 'A.md') === false);
check('pins are per vault', !Q.pins(store, 'Other').has('A.md'));

Q.saveSession(store, 'Vault', { file: 'A.md', view: 'split', tab: 'tasks' });
check('session round-trips', Q.loadSession(store, 'Vault').view === 'split');
check('no vault means no session', Q.loadSession(store, null) === null);
check('a junk session is ignored', Q.loadSession(Q.createStore(fakeStorage({ 'zephyr:vault:vault:session': '"text"' })), 'Vault') === null);

check('readingTime rounds words to minutes', Q.readingTime(440) === 2 && Q.readingTime(10) === 1 && Q.readingTime(0) === 1);

// ---------- folder colours for the graph ----------

check('hslHex makes a 6-digit hex', /^#[0-9a-f]{6}$/.test(Q.hslHex(120, 45, 55)), Q.hslHex(120, 45, 55));
check('hslHex wraps the hue', Q.hslHex(400, 45, 55) === Q.hslHex(40, 45, 55));
check('hslHex clamps lightness',
    Q.hslHex(200, 50, 130) === '#ffffff' && Q.hslHex(200, 50, -20) === '#000000',
    `${Q.hslHex(200, 50, 130)} / ${Q.hslHex(200, 50, -20)}`);

check('folderHash is stable', Q.folderHash('work/deep') === Q.folderHash('work/deep'));
check('different folders hash differently', Q.folderHash('work') !== Q.folderHash('play'));

const realFolders = ['work', 'work/deep', 'work/deep/nested', 'play', 'notes', 'notes/2024',
    'projects/zephyr', 'projects/verna', 'inbox', 'archive/2023', 'drafts', '', 'templates'];
const auto = (folder, seed) => Q.folderColorFor(folder, {}, seed || 0);
check('an unpicked folder gets an automatic colour', /^#[0-9a-f]{6}$/.test(auto('work')), auto('work'));
check('a folder keeps its colour between calls', auto('work') === auto('work'));
check('the vault root is a folder too', /^#[0-9a-f]{6}$/.test(auto('')));
check('a picked colour beats the automatic one', Q.folderColorFor('work', { work: '#ff7a5c' }, 0) === '#ff7a5c');
check('a picked colour survives a shuffle', Q.folderColorFor('work', { work: '#ff7a5c' }, 41) === '#ff7a5c');
check('colouring one folder leaves its neighbours alone', auto('play') !== '#ff7a5c');
check('a nested folder has its own colour', auto('work/deep') !== auto('work'));
check('folders that differ by their path get different colours',
    new Set(realFolders.map((f) => auto(f))).size === realFolders.length,
    realFolders.map((f) => `${f}=${auto(f)}`).join(' '));
check('every automatic colour reads on both themes',
    realFolders.every((f) => Q.luminance(auto(f)) > 0.4 && Q.luminance(auto(f)) < 0.82),
    realFolders.map((f) => `${f}:${auto(f)}:${Q.luminance(auto(f)).toFixed(2)}`).join(' '));
check('shuffling gives unpicked folders new colours',
    realFolders.every((f) => auto(f, 41) !== auto(f, 0)),
    `${auto('work')} -> ${auto('work', 41)}`);
check('a hex survives odd spacing and case', Q.normalizeColor(' #FF7A5C ') === '#ff7a5c');
check('a short hex is expanded', Q.normalizeColor('#abc') === '#aabbcc');
check('anything not a hex is refused',
    Q.normalizeColor('rgb(1,2,3)') === '' && Q.normalizeColor('#ff7a5cxy') === '' && Q.normalizeColor('') === '');
check('a folder with a junk saved colour falls back to the automatic one',
    Q.folderColorFor('work', { work: 'hot pink' }, 0) === auto('work'));

const folders = Q.folderList([
    { folder: '', count: 2 }, { folder: 'work', count: 5 }, { folder: 'work/deep', count: 3 },
    { folder: 'work', count: 1 }, { folder: 'play', count: 4 }
]);
check('folderList gives each folder once', folders.length === 4, folders.join(' '));
check('folderList puts the busiest folder first', folders[1] === 'work' && folders[2] === 'play', folders.join(' '));
check('folderList keeps the vault root first', folders[0] === '', folders.join(' '));

const colorStore = Q.createStore(fakeStorage({ 'zephyr:vault:vault:colors': JSON.stringify({ work: '#ff7a5c' }) }));
const noColors = (store, vault) => Object.keys(Q.folderColors(store, vault)).length === 0;
check('saved folder colours round-trip', Q.folderColors(colorStore, 'Vault').work === '#ff7a5c');
check('a vault name is matched case-insensitively', Q.folderColors(colorStore, 'vault').work === '#ff7a5c');
check('no vault means no colours', noColors(colorStore, null));
Q.setFolderColor(colorStore, 'Vault', 'play', '#3fa874');
check('a picked colour is saved', Q.folderColors(colorStore, 'Vault').play === '#3fa874');
Q.setFolderColor(colorStore, 'Vault', 'play', 'not a colour');
check('a bad colour is refused', Q.folderColors(colorStore, 'Vault').play === '#3fa874');
Q.clearFolderColor(colorStore, 'Vault', 'work');
check('clearing a colour drops just that folder',
    Q.folderColors(colorStore, 'Vault').work === undefined && Q.folderColors(colorStore, 'Vault').play === '#3fa874');
Q.setFolderColor(colorStore, 'Vault', 'work', '#ff7a5c');
Q.resetFolderColors(colorStore, 'Vault');
check('resetting drops every picked colour', noColors(colorStore, 'Vault'));
check('colours are kept per vault', noColors(colorStore, 'Other') && Q.folderColors(colorStore, 'Vault').work === undefined);

const colourDefaults = { theme: 'dark', autosaveMs: 700, editorSize: 13.5, collapsed: [],
    treeSort: 'name', graphFolderColors: true, paletteSeed: 0, suggest: true };
const colourPrefs = Q.loadPrefs(Q.createStore(fakeStorage({
    'zephyr:prefs': '{"theme":"light","autosaveMs":"700","paletteSeed":"9","graphFolderColors":false,"suggest":false}'
})), colourDefaults);
check('a string autosave delay becomes a number', colourPrefs.autosaveMs === 700, String(colourPrefs.autosaveMs));
check('a string palette seed becomes a number', colourPrefs.paletteSeed === 9, String(colourPrefs.paletteSeed));
check('a saved setting of "off" is not overwritten by the default',
    colourPrefs.graphFolderColors === false && colourPrefs.suggest === false);
check('folder colours and suggestions default to on',
    Q.loadPrefs(emptyStore, colourDefaults).graphFolderColors === true
    && Q.loadPrefs(emptyStore, colourDefaults).suggest === true);

// ---------- the wiring must match the markup it drives ----------

const html = readFileSync(fileURLToPath(new URL('../src/index.html', import.meta.url)), 'utf8');
// The app is src/main.js plus the modules under src/app/; the checks below read
// them as one text, the way they once read the single app.js.
const appDir = fileURLToPath(new URL('../src/app/', import.meta.url));
const appModules = readdirSync(appDir).filter((f) => f.endsWith('.js')).sort();
const mainSrc = readFileSync(fileURLToPath(new URL('../src/main.js', import.meta.url)), 'utf8');
const appSrc = [mainSrc, ...appModules.map((f) => readFileSync(appDir + f, 'utf8'))].join('\n');
const css = readFileSync(fileURLToPath(new URL('../src/style.css', import.meta.url)), 'utf8');

const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const reached = [...new Set([...appSrc.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
const missing = reached.filter((id) => !ids.has(id));
check('every id the app reaches for exists in index.html', missing.length === 0, missing.join(' '));
// B112: the dialog elements are captured once in dom.js, before any note is
// previewed, and used by reference. A heading whose slug is "modal" must not be
// able to shadow them through a call-time getElementById, so the dialog modules
// never look them up again.
for (const f of ['modals.js', 'events.js']) {
    check(`B112: ${f} uses the captured dialog references`,
        !/\$\('modal/.test(readFileSync(appDir + f, 'utf8')));
}
check('index.html loads one ES module and nothing else',
    (html.match(/<script\b/g) || []).length === 1 && html.includes('<script type="module" src="main.js"></script>'));
check('the app imports qol.js as a module', /^import \* as Q from '\.\.\/qol\.js';$/m.test(appSrc));
check('main.js imports every module under src/app/',
    appModules.every((f) => mainSrc.includes(`from './app/${f}';`)), appModules.join(' '));
for (const f of appModules) {
    const mod = readFileSync(appDir + f, 'utf8');
    // Wiring runs from main.js, after every module has loaded: a module's own top
    // level only declares, so a cycle between modules can never meet a binding
    // that is not initialised yet.
    const loose = mod.split('\n').filter((line) => /^[a-zA-Z$_][\w$.]*(\(|\.addEventListener|\.onclick\s*=)/.test(line)
        && !/^(import|export|function|async function|const|let|var)\b/.test(line));
    check(`src/app/${f} only declares at its top level`, loose.length === 0, loose.join(' | '));
}
for (const cls of ['suggest', 'suggest-item', 'result-line', 'result-ln', 'task-jump', 'zen', 'light']) {
    check(`style.css styles .${cls}`, css.includes('.' + cls), `.${cls}`);
}
check('the palette, find bar and outline tab are in the markup',
    ids.has('palette') && ids.has('find-bar') && ids.has('panel-outline') && ids.has('stat-sel') && ids.has('stat-disk'));
check('the graph and canvas chips that stayed are in the markup',
    ids.has('graph-tag') && ids.has('canvas-duplicate') && ids.has('canvas-link') && ids.has('canvas-color'));
check('zen, pin and folder folding are in the markup',
    ids.has('toggle-zen') && ids.has('pin-file') && ids.has('tree-collapse'));
check('the controls that moved into Settings are gone',
    !html.includes('id="tree-sort"') && !html.includes('id="tree-expand"')
    && !html.includes('id="toggle-theme"') && !html.includes('id="graph-labels"')
    && !html.includes('id="graph-unresolved"') && !html.includes('id="canvas-snap"'),
    [...ids].filter((id) => ['tree-sort', 'tree-expand', 'toggle-theme', 'graph-labels',
        'graph-unresolved', 'canvas-snap'].includes(id)).join(' '));
check('the settings page is in the markup',
    ids.has('open-settings') && ids.has('settings') && ids.has('settings-body') && ids.has('settings-close'));
check('app.js drives the settings page',
    appSrc.includes('function renderSettings') && appSrc.includes('openSettings') && appSrc.includes('folderColorFor'));
check('the settings page closes on its backdrop',
    appSrc.includes('settingsOverlay.onclick'));
check('folder colours are saved per vault, not per session',
    appSrc.includes('Q.setFolderColor(store, state.root') && appSrc.includes('Q.folderColors(store, state.root)'));
check('style.css styles the settings rows',
    css.includes('.settings-row') && css.includes('.settings-select') && css.includes('.swatch-input') && css.includes('.folder-dot'));
check('both overlay inputs are styled', css.includes('#palette-input') && css.includes('#switcher-input'));
check('the delete dialog colours itself through .primary-btn.danger',
    css.includes('.primary-btn.danger') && appSrc.includes("'primary-btn' + (danger ? ' danger' : '')")
    && !appSrc.includes('ok.style.color'), 'a hex painted in app.js ignores the theme');
check('the status bar groups its counts instead of stringing them across the bar',
    html.includes('class="stat-group"') && css.includes('.stat-group'));
check('a settings hint sits under its label, not elbowing the control',
    /settings-label\s*\{[^}]*flex-direction:\s*column/.test(css));

// ---------- spacing: nothing sits flush against its border ----------

// The spacing scale declared in :root. Rows and boxes quote these instead of
// inventing a number of their own.
const tokens = {};
for (const m of css.matchAll(/--([a-z-]+):\s*([^;]+)/g)) tokens[m[1]] = m[2].trim();
const SCALE = ['gutter', 'row-y', 'row-x', 'gap', 'gap-sm', 'pad', 'radius'];
check('style.css declares a spacing scale',
    SCALE.every(t => /^\d+(\.\d+)?px$/.test(tokens[t] || '')),
    SCALE.filter(t => !tokens[t]).join(' '));

// Selector and body of every plain rule in style.css, in file order. Parsing the
// file beats guessing where a selector starts.
const rules = [];
for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = m[1].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\s+/g, ' ').trim();
    for (const part of sel.split(',')) rules.push({ sel: part.trim(), body: m[2] });
}

function rule(selector) {
    const found = rules.find((r) => r.sel === selector);
    assert.ok(found, `style.css has no rule for ${selector}`);
    return found.body;
}

// One length, with var() resolved: "var(--row-x)" means 11px, not a mystery.
function pxOf(part) {
    const v = part.match(/^var\(--([a-z-]+)\)$/);
    const raw = v ? tokens[v[1]] : part;
    const n = parseFloat(raw);
    assert.ok(Number.isFinite(n), `${part} is not a length`);
    return n;
}

// Vertical padding (top/bottom) and horizontal padding, from a padding shorthand.
function paddingOf(selector) {
    const p = /padding:\s*([^;]+)/.exec(rule(selector));
    assert.ok(p, `${selector} has no padding`);
    const parts = p[1].trim().split(/\s+/).map(pxOf);
    return { y: parts[0], x: parts.length > 1 ? parts[1] : parts[0] };
}

function gapOf(selector) {
    const g = /gap:\s*([^;]+)/.exec(rule(selector));
    assert.ok(g, `${selector} has no gap`);
    return Math.min(...g[1].trim().split(/\s+/).map(pxOf));
}

// Every box that holds text a person can click, and the air it must have around it.
const ROOM = {
    '.panel': { y: 12, x: 14 },
    '.tab': { y: 8, x: 10 },
    '.tree-item': { y: 6, x: 9 },
    '.link-item': { y: 6, x: 9 },
    '.task-row': { y: 6, x: 9 },
    '.outline-item': { y: 6, x: 9 },
    '.result-item': { y: 8, x: 10 },
    '.switch-item': { y: 8, x: 10 },
    '.suggest-item': { y: 5, x: 8 },
    '.settings-row': { y: 8, x: 10 },
    '.chip-btn': { y: 4, x: 8 },
    '.ghost-btn': { y: 5, x: 9 },
    '.find-bar': { y: 8, x: 10 },
    '.pane-tip': { y: 5, x: 9 },
    '.vault-bar': { y: 12, x: 14 },
    '.sidebar-footer': { y: 10, x: 14 },
    '#editor-header': { y: 10, x: 14 },
    '#status-bar': { y: 7, x: 12 },
    '.overlay-head': { y: 12, x: 14 },
    '.overlay-foot': { y: 9, x: 14 },
    '.modal-body': { y: 14, x: 14 },
    '.modal-actions': { y: 10, x: 14 }
};
for (const [sel, room] of Object.entries(ROOM)) {
    const got = paddingOf(sel);
    check(`${sel} leaves room around its text`, got.y >= room.y && got.x >= room.x,
        `${sel} is ${got.y}x${got.x}, needs at least ${room.y}x${room.x}`);
}
for (const sel of ['.panel-tabs', '.editor-actions', '.vault-bar', '.settings-actions', '.find-bar']) {
    check(`${sel} keeps its neighbours apart`, gapOf(sel) >= 5, `${sel} gap is ${gapOf(sel)}px`);
}
check('the header action row is clustered, not one long fence',
    (html.match(/class="action-sep[ "]/g) || []).length >= 3,
    String((html.match(/class="action-sep[ "]/g) || []).length));
check('list rows quote the scale instead of inventing numbers',
    (css.match(/padding:\s*var\(--row-y\) var\(--row-x\)/g) || []).length >= 4,
    String((css.match(/padding:\s*var\(--row-y\) var\(--row-x\)/g) || []).length));

// ---------- every class the interface puts on a node must be styled ----------

const mdSrc = readFileSync(fileURLToPath(new URL('../src/markdown.js', import.meta.url)), 'utf8');
const classesOnScreen = new Set();
for (const m of html.matchAll(/class="([^"]+)"/g)) for (const c of m[1].split(/\s+/)) classesOnScreen.add(c);
// The views split out of app.js (src/views/*.js) build nodes the same way.
const viewSrcs = readdirSync(fileURLToPath(new URL('../src/views/', import.meta.url)))
    .filter((f) => f.endsWith('.js'))
    .map((f) => readFileSync(fileURLToPath(new URL(`../src/views/${f}`, import.meta.url)), 'utf8'));
for (const src of [appSrc, ...viewSrcs])
    for (const m of src.matchAll(/el\('[a-z]+',\s*'([^']+)'/g)) for (const c of m[1].split(/\s+/)) classesOnScreen.add(c);
check('the board view is among the scanned sources', viewSrcs.some((v) => v.includes("'board-card")));
// markdown.js builds its classes in template strings; ${...} parts are dynamic.
for (const m of mdSrc.matchAll(/class="([^"]+)"/g))
    for (const c of m[1].replace(/\$\{[^}]*\}/g, '').split(/\s+/)) classesOnScreen.add(c);
const named = [...classesOnScreen].filter(c => /^[a-z][a-z0-9-]*$/.test(c) && !c.endsWith('-'));
check('the markup, app.js and markdown.js put classes on screen', named.length > 40, String(named.length));
// Every class a selector mentions, with any pseudo-class suffix dropped.
const styled = new Set();
for (const r of rules) {
    for (const token of r.sel.split(/\s+/)) {
        for (const m of token.split(':')[0].matchAll(/\.([a-zA-Z0-9_-]+)/g)) styled.add(m[1]);
    }
}
const unstyled = named.filter(c => !styled.has(c));
check('every class the interface uses has a rule', unstyled.length === 0, unstyled.join(' '));



// ---------- themes ----------

const makeStore = (obj) => Q.createStore(fakeStorage(obj));
const graphSrc = readFileSync(fileURLToPath(new URL('../src/graph.js', import.meta.url)), 'utf8');
const canvasSrc = readFileSync(fileURLToPath(new URL('../src/canvas.js', import.meta.url)), 'utf8');

// The colour keys each painter actually reads. A palette key that is not in this
// set is dead weight: the override silently keeps the dark default instead.
const themeKeysRead = (src) => new Set([...src.matchAll(/\btheme\.([A-Za-z]+)\b/g)].map(m => m[1]));

// Body of a top-level function in the app, by brace matching. Enough to assert
// what a function does without running it.
function fnBody(src, name) {
    const at = src.indexOf(`function ${name}`);
    assert.ok(at >= 0, `the app has no function ${name}`);
    const open = src.indexOf('{', at);
    let depth = 0;
    for (let j = open; j < src.length; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}') { depth--; if (depth === 0) return src.slice(open, j + 1); }
    }
    return '';
}

const hexVar = (block, name) => {
    const m = new RegExp(`${block}\\s*\\{[^}]*--${name}:\\s*(#[0-9a-f]{6})`).exec(css);
    assert.ok(m, `style.css ${block} has no --${name}`);
    return m[1];
};

// WCAG relative luminance, gamma-correct, so the ratio means something a real eye
// can read: a linear average treats deep blue as much brighter than it is.
const relLum = (hex) => {
    const n = parseInt(hex.slice(1), 16);
    const lin = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * lin(n >> 16) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
const contrast = (a, b) => {
    const l1 = relLum(a), l2 = relLum(b);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

test('three themes, and Ctrl+Shift+T walks all of them', () => {
    assert.deepEqual(Q.THEMES, ['dark', 'void', 'light']);
    assert.equal(Q.nextTheme('dark'), 'void');
    assert.equal(Q.nextTheme('void'), 'light');
    assert.equal(Q.nextTheme('light'), 'dark');
    assert.equal(Q.nextTheme('bogus'), 'dark');      // an unknown theme restarts the cycle
    assert.ok(Q.isTheme('void') && !Q.isTheme('neon'));
});

test('dark hands the painters null, so their own defaults stand', () => {
    assert.equal(Q.graphPalette('dark'), null);
    assert.equal(Q.canvasPalette('dark'), null);
    assert.equal(Q.graphPalette('nonsense'), null);
});

test('theme palettes use the keys the painters read, and cover all of them', () => {
    const graphKeys = themeKeysRead(graphSrc);
    const canvasKeys = themeKeysRead(canvasSrc);
    assert.ok(graphKeys.size >= 8 && canvasKeys.size >= 10, 'expected the painters to read real theme keys');
    for (const theme of ['void', 'light']) {
        const g = Q.graphPalette(theme), c = Q.canvasPalette(theme);
        assert.ok(g && c, `no palette for ${theme}`);
        for (const k of Object.keys(g)) assert.ok(graphKeys.has(k), `graph ${theme} sets ${k}, graph.js never reads it`);
        for (const k of Object.keys(c)) assert.ok(canvasKeys.has(k), `canvas ${theme} sets ${k}, canvas.js never reads it`);
        for (const k of graphKeys) assert.ok(k in g, `graph ${theme} is missing ${k}: a dark colour leaks through`);
        for (const k of canvasKeys) assert.ok(k in c, `canvas ${theme} is missing ${k}: a dark colour leaks through`);
    }
    // Two themes that paint the same ink are one theme wearing two coats.
    assert.notEqual(Q.canvasPalette('void').bg, Q.canvasPalette('light').bg, 'light and void must not share an ink');
    assert.notEqual(Q.graphPalette('void').bg, Q.graphPalette('light').bg);
});

test('void really is void, and still readable', () => {
    const ink = hexVar('html.void', 'ink');
    const text = hexVar('html.void', 'text');
    const muted = hexVar('html.void', 'muted');
    const surface = hexVar('html.void', 'surface');
    assert.ok(Q.luminance(ink) < Q.luminance(hexVar(':root', 'ink')), 'void ink must be darker than dark ink');
    assert.ok(Q.luminance(ink) < 0.03, 'void ink should be near black');
    assert.ok(contrast(text, ink) > 7, 'void body text must be readable');
    assert.ok(contrast(muted, surface) > 3.5, 'void muted text must be readable');
    assert.ok(contrast(hexVar('html.void', 'accent'), ink) > 4.5, 'void links must survive on near-black');
    assert.ok(contrast(hexVar('html.light', 'text'), hexVar('html.light', 'ink')) > 7);
    assert.ok(contrast(hexVar(':root', 'text'), hexVar(':root', 'ink')) > 7);
    // The canvas paints the same ink the page uses, so the pane has no seam.
    assert.equal(Q.canvasPalette('void').bg, ink);
    assert.equal(Q.graphPalette('void').bg, ink);
});

test('nothing paints itself dark by hardcoding a hex', () => {
    assert.ok(!/background:\s*#0e1116/.test(css), 'canvas background should follow --ink');
    assert.ok(!/background:\s*rgba\(14, 17, 22/.test(css), 'pane chips should use --tip-bg');
    assert.ok(!/background:\s*rgba\(8, 11, 15/.test(css), 'overlay backdrop should use --overlay-bg');
    assert.ok(!/border:\s*1px solid rgba\(255, 255, 255/.test(css), 'swatch border should use --swatch-border');
    assert.ok(css.includes('html.void'), 'style.css must carry the void theme');
    assert.ok(appSrc.includes("classList.toggle('void'"), 'app.js must toggle the void class');
    assert.ok(!appSrc.includes('LIGHT_CANVAS') && !appSrc.includes('LIGHT_GRAPH'),
        'palettes belong in qol.js, where a test can check them');
    assert.ok(appSrc.includes('graph.setTheme(Q.graphPalette(prefs.theme))'));
    assert.ok(appSrc.includes('drawing.setTheme(Q.canvasPalette(prefs.theme))'));
});

test('loadPrefs refuses a theme nobody defined', () => {
    const junk = makeStore({ 'zephyr:prefs': JSON.stringify({ theme: 'neon', autosaveMs: '1200' }) });
    assert.equal(Q.loadPrefs(junk, defaults).theme, 'dark');
    assert.equal(Q.loadPrefs(junk, { theme: 'void' }).theme, 'void');
    assert.equal(Q.loadPrefs(makeStore({ 'zephyr:prefs': JSON.stringify({ theme: 'void' }) }), defaults).theme, 'void');
});

// ---------- bugs the interface used to shoot itself in the foot ----------

test('every icon the app references exists in the sprite', () => {
    const defs = new Set([...html.matchAll(/<symbol id="(i-[a-z-]+)"/g)].map(m => m[1]));
    assert.ok(defs.size > 10);
    for (const m of appSrc.matchAll(/icon\('(i-[a-z-]+)'\)/g)) {
        assert.ok(defs.has(m[1]), `app.js uses ${m[1]}, index.html has no such symbol: the row renders blank`);
    }
});

test('a dialog can be cancelled with Esc or the backdrop', () => {
    assert.ok(appSrc.includes('let closeDialog = null'), 'modal must keep a cancel handle');
    assert.ok(appSrc.includes("if (o.id === 'modal')"), 'backdrop click on the dialog should cancel, not just hide');
    assert.ok(/if \(!modalBox\.classList\.contains\('hidden'\)\) \{/.test(appSrc), 'Esc should resolve the dialog');
    // Hiding it without resolving would leave deleteFlow / ask awaiting forever.
    assert.ok(appSrc.includes('closeDialog = () => close(null)'), 'the modal must hand the backdrop and Esc a cancel');
    assert.ok(appSrc.includes('closeDialog = null'), 'the handle is cleared once the dialog resolves');
});

test('a successful replace reports in the status bar, not in a modal', () => {
    const body = fnBody(appSrc, 'replaceAllMatches');
    assert.ok(body.includes('notice('), 'success should be a quiet line');
    assert.ok(!body.includes("fail(`Replaced"), 'a modal is for problems, not for successes');
    assert.ok(html.includes('id="stat-notice"'), 'the notice needs a slot in the status bar');
});

test('one navigation path opens a note or a canvas and refreshes every panel', () => {
    // There is no second open routine: whatever the caller was, the destination is
    // rendered by applyDocument, which repaints every panel it owns.
    assert.ok(!/function openFile\s*\(/.test(appSrc), 'a second open path would drift from the first');
    assert.ok(!/function openCanvas\s*\(/.test(appSrc), 'canvas opening must not be a separate route');
    const nav = fnBody(appSrc, 'navigate');
    assert.ok(nav.includes('docs.open('), 'navigate must hand the read to the save engine');
    assert.ok(nav.includes('applyDocument('), 'navigate must render what it read');
    const body = fnBody(appSrc, 'applyDocument');
    // The tree's highlight moves (markTreeActive redraws it when the order depends on it).
    for (const render of ['markTreeActive()', 'renderLinks()', 'renderTasks()', 'renderTags()', 'renderOutline()', 'renderGraph()']) {
        assert.ok(body.includes(render), `applyDocument leaves ${render} showing the previous file`);
    }
    assert.ok(body.includes('view.setReadOnly(session.readOnly)'), 'a board nobody can write must be shown read-only');
    assert.ok(body.includes('saveSession()'), 'where you are is remembered as you move');
});

test('re-picking the same vault puts you back where you left off', () => {
    // The switch's body lives in adoptVault (B101/B115: the picker's answer and
    // the remembered vault both go through it); pickVault must reach it.
    assert.ok(fnBody(appSrc, 'adoptVault').includes('await restoreSession()'));
    assert.ok(fnBody(appSrc, 'pickVault').includes('await adoptVault(chosen)'));
    assert.ok(fnBody(appSrc, 'setView').includes('saveSession()'), 'the view must be remembered too');
});

test('autosave toggling keeps the delay you chose', () => {
    const body = fnBody(appSrc, 'toggleAutosave');
    assert.ok(body.includes('autosaveMemory'), 'off then on should return the old delay, not 700ms');
    assert.ok(!body.includes('prefs.autosaveMs ? 0 : 700'));
});

test('renaming updates the window title', () => {
    // The rename closes the old document and re-opens the new one through the same
    // navigation path, so the title, the panels and the save session all follow.
    const rename = fnBody(appSrc, 'renameCurrent');
    assert.ok(rename.includes('docs.close('), 'the renamed-away document must not stay open');
    assert.ok(rename.includes('await navigate('), 'the rename re-opens through navigate');
    assert.ok(fnBody(appSrc, 'applyDocument').includes("document.title = 'Zephyr — '"));
});

test('the vault button does not lie about its shortcut', () => {
    const title = /id="open-folder"[^>]*title="([^"]+)"/.exec(html)[1];
    assert.ok(!/^\s*Open vault folder \(Ctrl\+O\)/.test(title), 'Ctrl+O opens the switcher once a vault is set');
});

// ---------- the pane, the chrome and the two bars ----------

test('the note fills the pane instead of dropping into an implicit grid row', () => {
    assert.ok(/#editor-wrapper \{[^}]*grid-template-rows:\s*minmax\(0, 1fr\)/.test(css));
    // Without an explicit cell the editor auto-places into a second row: a strip at
    // the bottom of the pane, with the find bar and the chips floating over blank space.
    assert.ok(/#editor-host \{[^}]*grid-area:\s*1 \/ 1/.test(css), 'the editor has no grid-area');
    assert.ok(/#preview \{[^}]*grid-area:\s*1 \/ 1/.test(css), 'the preview has no grid-area');
    assert.ok(/#editor-wrapper\.split #preview \{[^}]*grid-area:\s*1 \/ 2/.test(css), 'split needs the preview in the second column');
    assert.ok(/#editor-wrapper\.split \{[^}]*grid-template-columns:\s*1fr 1fr/.test(css));
});

test('zen really strips the chrome', () => {
    const zenRules = rules.filter((r) => r.sel.startsWith('body.zen'));
    assert.ok(zenRules.length >= 4, 'barely anything is hidden in zen');
    for (const id of ['#sidebar', '#right-panel', '#status-bar', '.pane-resizer']) {
        assert.ok(zenRules.some((r) => r.sel.includes(id) && /display:\s*none/.test(r.body)), `${id} stays on screen in zen`);
    }
    assert.ok(/body\.zen #app \{[^}]*grid-template-columns:\s*0 minmax/.test(css), 'zen must collapse both side columns');
    assert.ok(appSrc.includes("document.body.classList.toggle('zen'"), 'app.js never sets the zen class');
    const zen = fnBody(appSrc, 'toggleZen');
    assert.ok(zen.includes('prefs.zen = !prefs.zen') && zen.includes('applyChrome()'), 'toggleZen must flip the pref and repaint');
    assert.ok(/if \(prefs\.zen\) \{ toggleZen\(\); return; \}/.test(appSrc), 'Esc should leave zen');
    assert.ok(/body\.zen #editor-host \{[^}]*--pad-x: max\(34px, calc\(\(100% - 860px\) \/ 2\)\)/.test(css),
        'a wide zen window stretches the text to a wall');
});

test('Ctrl+Shift+Z reaches zen, like the button promises', () => {
    const title = /id="toggle-zen"[^>]*title="([^"]+)"/.exec(html)[1];
    assert.ok(title.includes('Ctrl+Shift+Z'), title);
    // B122: the binding reads the key's position through letterOf, not the
    // character the layout prints, so the regex follows the new rule.
    assert.ok(/letter === 'z'[^}]*toggleZen/.test(appSrc), 'the shortcut the title promises is not bound');
});

test('the brand name never spills onto the vault buttons', () => {
    assert.ok(/\.brand \{[^}]*overflow:\s*hidden/.test(css), 'the name can run past its box');
    assert.ok(/\.brand > span \{[^}]*text-overflow:\s*ellipsis/.test(css), 'a squeezed name needs an ellipsis');
    assert.ok(/\.vault-bar \.ghost-btn \{[^}]*flex:\s*none/.test(css), 'a shrinking button slides under the name');
});

test('the header hairlines sit level with the buttons they split', () => {
    assert.ok(/\.editor-actions \{[^}]*align-items:\s*center/.test(css), 'the separators sit at the top of the row');
});

test('the two side bars are resizable', () => {
    assert.ok(ids.has('resize-sidebar') && ids.has('resize-panel'), 'no dividers in the markup');
    assert.ok(/--sidebar-w:\s*272px/.test(css) && /--panel-w:\s*334px/.test(css), 'no width tokens');
    assert.ok(/#app \{[^}]*grid-template-columns:\s*var\(--sidebar-w\) minmax\(0, 1fr\) var\(--panel-w\)/.test(css), 'the columns ignore the tokens');
    assert.ok(/body\.no-panel #app \{[^}]*var\(--sidebar-w\)/.test(css), 'preview mode hardcodes the sidebar');
    assert.ok(/#resize-sidebar \{[^}]*left:\s*calc\(var\(--sidebar-w\) - 4px\)/.test(css), 'the divider does not track the sidebar');
    assert.ok(/#resize-panel \{[^}]*right:\s*calc\(var\(--panel-w\) - 4px\)/.test(css), 'the divider does not track the panel');
    assert.ok(/body\.no-panel #resize-panel \{[^}]*display:\s*none/.test(css), 'a divider is offered over a hidden panel');
    assert.ok(/@media \(max-width: 980px\)[^{]*\{[^}]*min\(var\(--sidebar-w\), 224px\)/.test(css), 'a narrow window must still clamp the bars');
    assert.ok(appSrc.includes("attachResizer($('resize-sidebar'), 'sidebar')"), 'nothing drags the sidebar');
    assert.ok(appSrc.includes("attachResizer($('resize-panel'), 'panel')"), 'nothing drags the panel');
    const attach = fnBody(appSrc, 'attachResizer');
    for (const need of ['pointerdown', 'pointermove', 'pointerup', 'setPointerCapture', 'dblclick', 'ArrowLeft']) {
        assert.ok(attach.includes(need), `the divider ignores ${need}`);
    }
    assert.ok(fnBody(appSrc, 'applyChrome').includes('applyPanelWidths()'), 'the saved width never reaches the layout');
    assert.ok(fnBody(appSrc, 'applyPanelWidths').includes("setProperty('--sidebar-w'"), 'the width token is never written');
    assert.ok(fnBody(appSrc, 'applyPanelWidths').includes("setProperty('--panel-w'"), 'the width token is never written');
    assert.ok(fnBody(appSrc, 'setPanelWidth').includes('graph.resize()'), 'the graph keeps painting the old box');
});

test('each bar owns its grid column, so hiding one does not slide the others', () => {
    // Auto-placement was why zen looked like nothing happened: with the bars hidden,
    // the pane slid into the first (0px) column.
    assert.ok(/#sidebar \{[^}]*grid-column:\s*1 \/ 2/.test(css));
    assert.ok(/#editor-container \{[^}]*grid-column:\s*2 \/ 3/.test(css), 'the pane slides into the sidebar column');
    assert.ok(/#right-panel \{[^}]*grid-column:\s*3 \/ 4/.test(css));
    assert.ok(/\.brand \{[^}]*min-width:\s*26px/.test(css), 'a squeezed sidebar erases the logo');
    assert.ok(/\.vault-bar \{[^}]*container-type:\s*inline-size/.test(css), 'a narrow bar cannot decide what fits in it');
    assert.ok(/@container \(max-width: 240px\) \{ \.vault-bar \.ghost-btn span \{[^}]*display:\s*none/.test(css));
    assert.ok(/@container \(max-width: 180px\) \{ \.brand > span \{[^}]*display:\s*none/.test(css));
});

test('Settings offers both bar widths', () => {
    const body = fnBody(appSrc, 'renderSettings');
    assert.ok(body.includes("'Sidebar width'") && body.includes("'Side panel width'"), 'no width rows in Settings');
    assert.ok(body.includes('setPanelWidth('), 'the width chips do nothing');
});

// ---------- panel width maths ----------

test('panel widths clamp, junk values included', () => {
    assert.equal(Q.clampPanelWidth('sidebar', 272), 272);
    assert.equal(Q.clampPanelWidth('sidebar', 40), Q.PANEL_LIMITS.sidebar.min);
    assert.equal(Q.clampPanelWidth('sidebar', 9000), Q.PANEL_LIMITS.sidebar.max);
    assert.equal(Q.clampPanelWidth('panel', '380'), 380);
    assert.equal(Q.clampPanelWidth('panel', 'wide'), Q.PANEL_LIMITS.panel.default);
    assert.equal(Q.clampPanelWidth('sidebar', NaN), Q.PANEL_LIMITS.sidebar.default);
    assert.equal(Q.clampPanelWidth('nope', 300), 0, 'an unknown bar gets no width');
    assert.equal(Q.panelWidth({ panelWidth: 400 }, 'panel'), 400);
    assert.equal(Q.panelWidth({}, 'sidebar'), Q.PANEL_LIMITS.sidebar.default);
    assert.equal(Q.panelWidth(null, 'panel'), Q.PANEL_LIMITS.panel.default);
    assert.ok(Q.PANEL_LIMITS.sidebar.max + Q.PANEL_LIMITS.panel.max < 1600, 'both bars at max would eat a whole window');
});

test('a dragged width survives a reload, and junk is repaired', () => {
    const saved = Q.loadPrefs(makeStore({ 'zephyr:prefs': '{"sidebarWidth":350,"panelWidth":260}' }), defaults);
    assert.equal(saved.sidebarWidth, 350);
    assert.equal(saved.panelWidth, 260);
    const junk = Q.loadPrefs(makeStore({ 'zephyr:prefs': '{"sidebarWidth":"wide","panelWidth":-40}' }), defaults);
    assert.equal(junk.sidebarWidth, Q.PANEL_LIMITS.sidebar.default);
    assert.equal(junk.panelWidth, Q.PANEL_LIMITS.panel.min);
    assert.equal(Q.loadPrefs(emptyStore, defaults).sidebarWidth, Q.PANEL_LIMITS.sidebar.default);
    assert.equal(Q.loadPrefs(emptyStore, defaults).panelWidth, Q.PANEL_LIMITS.panel.default);
});

// ---------- markdown table cells ----------
const tableDoc = '| a | b |\n|---|---|\n| 1 | 2 |\n';

test('TABLE_LINE matches a row', () => {
    assert.ok(Q.TABLE_LINE.test('| a | b |'));
    assert.ok(!Q.TABLE_LINE.test('not a table'));
    assert.ok(Q.TABLE_SEPARATOR.test('|:---|---:|'));
    assert.ok(!Q.TABLE_SEPARATOR.test('| a | b |'));
});

test('tableCells gives each cell with its offsets', () => {
    const cells = Q.tableCells('| a | b |');
    assert.equal(cells.length, 2);
    assert.deepEqual(cells[0], { raw: ' a ', start: 1, end: 4 });
    assert.deepEqual(cells[1], { raw: ' b ', start: 5, end: 8 });
    assert.equal(Q.tableCells('| a |').length, 1);   // a closing pipe is not a cell
});

test('tableBlockAt finds the cell under the caret', () => {
    const cell = Q.tableBlockAt(tableDoc, 6);
    assert.ok(cell);
    assert.equal(cell.column, 1);
    assert.equal(cell.columns, 2);
    assert.equal(cell.value, 'b');
    assert.equal(cell.line, 1);
    assert.equal(cell.start, 5);
    assert.equal(cell.end, 8);
    assert.equal(Q.tableBlockAt(tableDoc, 12), null);      // the separator row
    assert.equal(Q.tableBlockAt('just prose\n', 3), null);
    assert.equal(Q.tableBlockAt('| only one cell |', 4), null);
});

test('replaceTableCell swaps one cell and keeps the pipes', () => {
    const cell = Q.tableBlockAt(tableDoc, 6);
    assert.equal(Q.replaceTableCell(tableDoc, cell.start, cell.end, 'three'), '| a | three |\n|---|---|\n| 1 | 2 |\n');
    assert.equal(Q.replaceTableCell(tableDoc, cell.start, cell.end, 'three|four'), '| a | three\\|four |\n|---|---|\n| 1 | 2 |\n');
    assert.equal(Q.replaceTableCell(tableDoc, cell.start, cell.end, 'two\nlines'), '| a | two lines |\n|---|---|\n| 1 | 2 |\n');
});

// B94: the caret offset is a document offset; the cell offsets live inside the
// line. Comparing them directly made every table below the first line answer
// "not a table cell", and a row with an escaped pipe gained a column.
const tableBelow = 'intro text\n| a | b |\n|---|---|\n| 1 | 2 |\n';

test('B94: tableBlockAt finds the cell below the first line', () => {
    const cell = Q.tableBlockAt(tableBelow, 17);   // the 'b' of the second line
    assert.ok(cell, 'the caret is inside a cell');
    assert.equal(cell.column, 1);
    assert.equal(cell.value, 'b');
    assert.equal(cell.start, 16);
    assert.equal(cell.end, 19);
    assert.equal(cell.line, 2);
});

test('B94: an escaped pipe stays inside its cell', () => {
    const cells = Q.tableCells('| a \\| b | c |');
    assert.equal(cells.length, 2);
    assert.equal(cells[0].raw, ' a \\| b ');
    assert.equal(cells[1].raw, ' c ');
    const cell = Q.tableBlockAt('| a \\| b | c |\n', 11);   // the 'c'
    assert.ok(cell);
    assert.equal(cell.column, 1);
    assert.equal(cell.value, 'c');
});

test('tableAt reports the whole table around the caret', () => {
    const block = Q.tableAt(tableDoc, 6);
    assert.ok(block);
    assert.deepEqual(block.header, ['a', 'b']);
    assert.deepEqual(block.rows, [['1', '2']]);
    assert.equal(block.start, 0);
    assert.equal(block.end, 3);
    assert.equal(Q.tableAt('| a | b |\n| 1 | 2 |\n', 6), null);   // no separator row
});

// ---------- database rows ----------
const rows = [
    { path: 'v/Alpha.md', name: 'Alpha.md', folder: 'Projects', words: 30, mtime_ms: 500,
      tags: ['work'], fields: [{ key: 'status', value: 'doing' }, { key: 'owner', value: 'hiro' }] },
    { path: 'v/Beta.md', name: 'Beta.md', folder: '', words: 12, mtime_ms: 900,
      tags: ['idea'], fields: [{ key: 'status', value: 'done' }] }
];

test('metaValue reads frontmatter and the built-in columns', () => {
    assert.equal(Q.metaValue(rows[0], 'status'), 'doing');
    assert.equal(Q.metaValue(rows[1], 'owner'), '');
    assert.equal(Q.metaValue(rows[0], Q.META_NAME_KEY), 'Alpha.md');
    assert.equal(Q.metaValue(rows[1], '__folder'), '');
    assert.equal(Q.metaValue(rows[0], '__words'), '30');
    assert.equal(Q.metaValue(rows[0], '__modified'), '500');
    assert.equal(Q.metaValue(rows[0], '__tags'), 'work');
});

test('metaColumns lists the most-used keys first', () => {
    assert.deepEqual(Q.metaColumns(rows, 8), ['status', 'owner']);
    assert.deepEqual(Q.metaColumns(rows, 1), ['status']);
    assert.deepEqual(Q.metaColumns([], 4), []);
});

test('metaSort sorts numbers and text, either direction', () => {
    assert.equal(Q.metaSort(rows, '__words', 1)[0].name, 'Beta.md');
    assert.equal(Q.metaSort(rows, '__words', -1)[0].name, 'Alpha.md');
    assert.equal(Q.metaSort(rows, 'status', 1)[0].name, 'Alpha.md');   // 'doing' < 'done'
    assert.equal(Q.metaSort(rows, 'status', -1)[0].name, 'Beta.md');
    assert.equal(Q.metaSort(rows, '__modified', 1)[0].name, 'Alpha.md');
});

test('metaFilter searches names, folders, tags and columns', () => {
    assert.equal(Q.metaFilter(rows, 'hiro', ['status', 'owner']).length, 1);
    assert.equal(Q.metaFilter(rows, 'idea', []).length, 1);
    assert.equal(Q.metaFilter(rows, 'projects', []).length, 1);
    assert.equal(Q.metaFilter(rows, '', []).length, 2);
    assert.equal(Q.metaFilter(rows, 'nothing', []).length, 0);
});

// ---------- Kanban columns ----------
const KANBAN_DAY = '2026-12-11';
const tasks = [
    { file: 'a.md', line: 1, text: 'late', done: false, due: '2026-12-09' },
    { file: 'a.md', line: 2, text: 'now', done: false, due: '2026-12-11' },
    { file: 'a.md', line: 3, text: 'soon', done: false, due: '2026-12-14' },
    { file: 'a.md', line: 4, text: 'someday', done: false, due: '2027-05-02' },
    { file: 'a.md', line: 5, text: 'none', done: false, due: '' },
    { file: 'a.md', line: 6, text: 'finished 📅 2026-12-01', done: true, due: '2026-12-01' }
];

test('kanbanColumns sorts tasks into the five columns', () => {
    const cols = Q.kanbanColumns(tasks, KANBAN_DAY);
    assert.deepEqual(cols.overdue.map((t) => t.text), ['late']);
    assert.deepEqual(cols.today.map((t) => t.text), ['now']);
    assert.deepEqual(cols.upcoming.map((t) => t.text), ['soon']);
    assert.deepEqual(cols.backlog.map((t) => t.text), ['none', 'someday']);
    assert.deepEqual(cols.done.map((t) => t.text), ['finished 📅 2026-12-01']);
});

test('kanbanColumns ignores a date on a finished task', () => {
    assert.equal(Q.kanbanColumns(tasks, KANBAN_DAY).overdue.length, 1);
});

test('dueDate reads the calendar token', () => {
    assert.equal(Q.dueDate('ship it 📅 2026-12-11'), '2026-12-11');
    assert.equal(Q.dueDate('no date here'), '');
    assert.equal(Q.dueDate('broken 📅 2026-13'), '');
});

test('taskLabel drops the date a card already shows on its own', () => {
    assert.equal(Q.taskLabel('ship it 📅 2026-12-11'), 'ship it');
    assert.equal(Q.taskLabel('call 📅 2026-12-11 after lunch'), 'call after lunch');
    assert.equal(Q.taskLabel('no date here'), 'no date here');
    // An invalid date is shown nowhere else, so it stays in the text.
    assert.equal(Q.taskLabel('broken 📅 2026-13'), 'broken 📅 2026-13');
});

test('daySlice covers the week ahead, inclusive', () => {
    assert.ok(Q.daySlice('2026-12-18', KANBAN_DAY, 7));
    assert.ok(!Q.daySlice('2026-12-19', KANBAN_DAY, 7));
});

test('KANBAN_COLUMNS carries a tone for each column', () => {
    assert.equal(Q.KANBAN_COLUMNS.length, 5);
    assert.equal(Q.KANBAN_COLUMNS[0].id, 'overdue');
    assert.equal(Q.KANBAN_COLUMNS[0].tone, 'danger');
    assert.equal(Q.KANBAN_COLUMNS[4].tone, 'success');
});

// ---------- link resolution: the shared fixture ----------
// The same cases run against lib.rs (the vault crate's own test).

const linkFixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/link-resolution.json', import.meta.url)), 'utf8'));
{
  const root = '/vault';
  const abs = (rel) => `${root}/${rel}`;
  const table = Q.linkTable(linkFixture.files.map(abs), (p) => p.slice(root.length + 1));
  for (const c of linkFixture.resolve) {
    const got = table.resolve(c.link);
    test(`link ${JSON.stringify(c.link)} resolves like lib.rs`, () => {
      assert.equal(got.path, c.path === null ? null : abs(c.path), c.why || '');
      assert.deepEqual(got.candidates, c.candidates.map(abs));
    });
  }
  test('an absolute path resolves to itself', () => {
    assert.equal(table.resolve(abs('Projects/Gamma.md')).path, abs('Projects/Gamma.md'));
  });
  for (const c of linkFixture.extract) {
    test(`wiki-links in ${JSON.stringify(c.text)}`, () => assert.deepEqual(Q.wikiLinks(c.text), c.links));
  }
}

// ---------- a rename carries the remembered places ----------
{
  const mem = new Map();
  const store = Q.createStore({ getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v) });
  const vault = '/v';
  Q.pushRecent(store, vault, '/v/B.md');
  Q.pushRecent(store, vault, '/v/Alpha.md');
  Q.togglePin(store, vault, '/v/Alpha.md');
  Q.saveSession(store, vault, { file: '/v/Alpha.md', view: 'preview' });
  const changed = Q.renamePath(store, vault, '/v/Alpha.md', '/v/Release 1.2.md');
  test('a rename moves the recent entry in place', () => {
    assert.deepEqual(Q.recentPaths(store, vault), ['/v/Release 1.2.md', '/v/B.md']);
  });
  test('a rename moves the pin', () => {
    assert.deepEqual([...Q.pins(store, vault)], ['/v/Release 1.2.md']);
  });
  test('a rename moves the remembered session and keeps the rest of it', () => {
    assert.deepEqual(Q.loadSession(store, vault), { file: '/v/Release 1.2.md', view: 'preview' });
  });
  test('renamePath reports what it touched', () => assert.deepEqual(changed, { recent: true, pinned: true, session: true }));
}

// ---------- the database view: numbers, empties and folders ----------
{
  const row = (path, rank) => ({ path, name: path, fields: rank === null ? [] : [{ key: 'rank', value: rank }] });
  const rows = [row('c.md', ''), row('a.md', '10'), row('b.md', '2'), row('d.md', null)];
  const order = (dir) => Q.metaSort(rows, 'rank', dir).map((r) => r.path);
  test('a numeric column sorts 2, 10, then the empties, ascending', () => {
    assert.deepEqual(order(1), ['b.md', 'a.md', 'c.md', 'd.md']);
  });
  test('and 10, 2, then the empties, descending', () => {
    assert.deepEqual(order(-1), ['a.md', 'b.md', 'c.md', 'd.md']);
  });
  test('a column with any non-number sorts as text', () => {
    const text = [row('a.md', 'v10'), row('b.md', 'v2')];
    assert.deepEqual(Q.metaSort(text, 'rank', 1).map((r) => r.path), ['a.md', 'b.md']);
  });
  test('equal values fall back to the path, the same order every time', () => {
    const tie = [row('z.md', '1'), row('m.md', '1'), row('a.md', '1')];
    assert.deepEqual(Q.metaSort(tie, 'rank', -1).map((r) => r.path), ['a.md', 'm.md', 'z.md']);
  });
  test('vaultFolders lists every folder with a note, ancestors included', () => {
    assert.deepEqual(Q.vaultFolders(['Alpha.md', 'Projects/Beta.md', 'Work/Projects/Gamma.md', 'Work/Delta.md']), [
      { folder: 'Projects', count: 1 },
      { folder: 'Work', count: 2 },
      { folder: 'Work/Projects', count: 1 },
    ]);
  });
  test('vaultFolders has no blank entry for the root', () => {
    assert.deepEqual(Q.vaultFolders(['Alpha.md', 'Beta.md']), []);
  });
}

// The preview's image cache: bounded by total length, least recently used out first.
{
  test('a sized cache keeps what fits', () => {
    const c = Q.sizedCache(10);
    c.set('a', 'xxxx'); c.set('b', 'yyyy');
    assert.equal(c.get('a'), 'xxxx');
    assert.equal(c.size, 8);
  });
  test('past its limit it drops the least recently used entry first', () => {
    const c = Q.sizedCache(10);
    c.set('a', 'xxxx'); c.set('b', 'yyyy');
    c.get('a');                       // a is now the most recent
    c.set('c', 'zzzz');               // 12 > 10: b goes, not a
    assert.equal(c.has('b'), false);
    assert.equal(c.get('a'), 'xxxx');
    assert.equal(c.get('c'), 'zzzz');
    assert.equal(c.size, 8);
  });
  test('replacing an entry counts its new length, not both', () => {
    const c = Q.sizedCache(10);
    c.set('a', 'xxxxxx'); c.set('a', 'xx');
    assert.equal(c.size, 2);
    assert.equal(c.count, 1);
  });
  test('one entry larger than the limit is still kept, alone', () => {
    const c = Q.sizedCache(10);
    c.set('a', 'xx'); c.set('big', 'y'.repeat(50));
    assert.equal(c.has('a'), false);
    assert.equal(c.get('big').length, 50);
    c.clear();
    assert.equal(c.size, 0);
  });
}

// ---------- B103: which task a dropped card means ----------
// The bug: a drop trusted the old line number. A line added above the task
// outside Zephyr moved it, the board redrew, and the drop ticked whatever now
// sat at that line. The fix: the drag carries the card's own text, and the
// drop resolves by text first — a line number is only a fallback for a card
// that has no text to carry.

const dropTasks = [
  { file: '/v/A.md', line: 3, text: 'delete the backups', done: false },
  { file: '/v/A.md', line: 7, text: 'pay rent', done: false },
  { file: '/v/B.md', line: 7, text: 'pay rent', done: false }
];
check('B103 the carried text wins over a stale line number',
  Q.taskForDrop(dropTasks, '/v/A.md', 3, 'pay rent').line === 7);
check('B103 text that matches nothing is stale, not a guess',
  Q.taskForDrop(dropTasks, '/v/A.md', 3, 'pay the electric bill') === null);
check('B103 a card without text falls back to the line',
  Q.taskForDrop(dropTasks, '/v/A.md', 3, '').line === 3);
check('B103 the fallback never leaves the file',
  Q.taskForDrop(dropTasks, '/v/C.md', 3, null) === null);
check('B103 the text match never leaves the file either',
  Q.taskForDrop(dropTasks, '/v/C.md', 7, 'pay rent') === null);
