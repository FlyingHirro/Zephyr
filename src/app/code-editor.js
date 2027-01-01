// Zephyr — The note editor: CodeMirror 6 (src/vendor/cm6.js) behind the small, textarea-shaped surface the app was written against.
//
// The rest of the app reads and writes `editor.value`, `selectionStart`/`End` and
// `scrollTop`, and listens for 'input', 'keydown' and friends, as it did when the
// editor was a <textarea>. What changed is underneath:
//   * `editor.value = text` is one undoable edit (only the span that differs), so
//     the app's own edits (formatting, list continuation, task toggles) sit in the
//     same undo history as typing instead of wiping it.
//   * `editor.load(text)` opens a document: a fresh state and a fresh history, so
//     Ctrl+Z never reaches into the note that was open before.
//   * `editor.reload(text)` adopts a version from disk and keeps it out of the
//     history, so Ctrl+Z cannot bring back the text an outside change replaced.
//   * The app's key handlers run before CodeMirror's keymap, as they ran before
//     the textarea's default actions; a key they handle goes no further.
// Markdown is highlighted with classes (md-*) that style.css paints from the
// theme's variables, so every theme applies without touching this file.
import * as CM from '../vendor/cm6.js';
import * as Q from '../qol.js';

// Transactions the app makes itself. They are not reported back as typing: the
// app announces its edits with dispatchEvent(new Event('input')), as before.
const fromApp = CM.Annotation.define();

// B119: find marks every match of the query as a decoration, so the matches
// stay marked whether or not the view has focus - a selection alone is not
// drawn while the find box holds the focus. The query rides in an effect; the
// set is recomputed when the query or the document changes, never on plain
// selection moves, and it uses the same offsets the bar counts with
// (Q.findMatches), so the two can never disagree.
const findQuery = CM.StateEffect.define();
const findMark = CM.Decoration.mark({ class: 'cm-find-match' });
const findField = CM.StateField.define({
    create: () => ({ query: null, set: CM.Decoration.none }),
    update(value, tr) {
        let query = value.query;
        let dirty = false;
        for (const e of tr.effects) {
            if (!e.is(findQuery)) continue;
            const q = e.value;
            if (!query || query.text !== q.text || query.caseSensitive !== q.caseSensitive) {
                query = q;
                dirty = true;
            }
        }
        if (tr.docChanged) dirty = true;
        if (!query || !query.text) return { query, set: CM.Decoration.none };
        if (!dirty) return value;
        const hits = Q.findMatches(tr.state.doc.toString(), query.text,
            { caseSensitive: !!query.caseSensitive });
        const set = hits.length
            ? CM.Decoration.set(hits.map((h) => findMark.range(h.start, h.end)), true)
            : CM.Decoration.none;
        return { query, set };
    },
    provide: (f) => CM.EditorView.decorations.from(f, (v) => v.set),
});

const markdownStyle = CM.HighlightStyle.define([
    { tag: CM.tags.heading, class: 'md-heading' },
    { tag: CM.tags.strong, class: 'md-strong' },
    { tag: CM.tags.emphasis, class: 'md-emphasis' },
    { tag: CM.tags.strikethrough, class: 'md-strike' },
    { tag: [CM.tags.link, CM.tags.url], class: 'md-link' },
    { tag: CM.tags.monospace, class: 'md-code' },
    { tag: CM.tags.quote, class: 'md-quote' },
    { tag: [CM.tags.processingInstruction, CM.tags.contentSeparator, CM.tags.labelName], class: 'md-mark' },
    { tag: CM.tags.meta, class: 'md-meta' },
]);

// YAML frontmatter is one block: dim, foldable, and not what plain Markdown
// makes of it (a rule, a setext heading, a stray link). Same rule as
// split_frontmatter in the vault crate: `---` alone on the first line, closed by
// `---` or `...`. The parser can only look one line ahead, so a block still
// being typed (no closing line yet) leaves the rest of the note unhighlighted
// until it is closed.
const frontmatter = {
    defineNodes: [{ name: 'Frontmatter', block: true, style: CM.tags.meta }],
    props: [CM.foldNodeProp.add({ Frontmatter: (tree, state) => ({ from: state.doc.lineAt(tree.from).to, to: tree.to }) })],
    parseBlock: [{
        name: 'Frontmatter',
        before: 'HorizontalRule',
        parse(cx, line) {
            if (cx.lineStart !== 0 || line.text !== '---') return false;
            while (cx.nextLine()) {
                if (/^(---|\.\.\.)\s*$/.test(line.text)) {
                    const to = cx.lineStart + line.text.length;
                    cx.nextLine();
                    cx.addElement(cx.elt('Frontmatter', 0, to));
                    return true;
                }
            }
            return true;
        },
    }],
};
const markdown = new CM.Language(CM.markdownLanguage.data, CM.markdownLanguage.parser.configure([frontmatter]), [], 'markdown');

// Folding a heading folds its section: everything up to the next heading of the
// same or a higher level. (lang-markdown's markdown() helper adds the same rule,
// but it also bundles the HTML, CSS and JavaScript languages.) Lists, quotes,
// code blocks and tables fold by the language's own rules.
const headingLevel = (node) => {
    const m = /^(?:ATX|Setext)Heading(\d)$/.exec(node.name);
    return m ? Number(m[1]) : null;
};
const sectionFold = CM.foldService.of((state, start, end) => {
    for (let node = CM.syntaxTree(state).resolveInner(end, -1); node; node = node.parent) {
        if (node.from < start) break;
        const level = headingLevel(node);
        if (level === null) continue;
        let last = node;
        for (let next = last.nextSibling; next; next = next.nextSibling) {
            const other = headingLevel(next);
            if (other !== null && other <= level) break;
            last = next;
        }
        if (last.to > end) return { from: end, to: last.to };
    }
    return null;
});

// CodeMirror's standard keys, minus anything the app already owns: Enter is a
// plain newline (the app continues lists itself), and redo is Ctrl+Y only,
// because Ctrl+Shift+Z is zen. Folding: Ctrl+Shift+[ and ], Ctrl+Alt+[ and ].
const editorKeys = [
    ...CM.standardKeymap.filter((binding) => binding.key !== 'Enter'),
    { key: 'Enter', run: CM.insertNewline, shift: CM.insertNewline },
    { key: 'Mod-z', run: CM.undo, preventDefault: true },
    { key: 'Mod-y', run: CM.redo, preventDefault: true },
    ...CM.foldKeymap,
];

// Events that go through CodeMirror's own handling, so the app's listeners run
// first and can stop CodeMirror from acting on them; 'input' is raised by the
// editor itself. Every other type is a plain DOM listener.
const ROUTED = new Set(['input', 'keydown', 'paste', 'drop']);

/** @typedef {{ left: number, right: number, top: number, bottom: number }} Rect */

class TextEditor {
    /** @param {HTMLElement} host */
    constructor(host) {
        this.host = host;
        /** @type {Map<string, Array<(ev: any) => void>>} */
        this.listeners = new Map();
        this.access = new CM.Compartment();
        this.hint = new CM.Compartment();
        this.flags = { readOnly: false, disabled: false, placeholder: '' };
        this.cachedDoc = null;
        this.cachedText = '';
        this.reveal = false;
        this.view = new CM.EditorView({ parent: host, state: this.fresh('') });
        // Tests reach the editor here, the way they reach the graph on its canvas.
        /** @type {any} */ (host).editor = this;
    }

    /** @param {string} doc */
    fresh(doc) {
        const route = (ev) => { this.emit(ev.type, ev); return ev.defaultPrevented; };
        return CM.EditorState.create({
            doc,
            extensions: [
                CM.history(),
                CM.Prec.highest(CM.EditorView.domEventHandlers({ keydown: route, paste: route, drop: route })),
                CM.keymap.of(editorKeys),
                new CM.LanguageSupport(markdown, [sectionFold]),
                CM.syntaxHighlighting(markdownStyle),
                findField,
                CM.codeFolding({ placeholderText: '…' }),
                CM.foldGutter(),
                CM.EditorView.lineWrapping,
                CM.EditorView.contentAttributes.of({ id: 'editor', spellcheck: 'false', 'aria-label': 'Note text' }),
                CM.EditorView.updateListener.of((update) => {
                    if (!update.docChanged || update.transactions.some((tr) => tr.annotation(fromApp))) return;
                    // Outside the update: a listener may edit the document in turn.
                    queueMicrotask(() => this.emit('input', new Event('input')));
                }),
                this.access.of(this.accessRules()),
                this.hint.of(this.hintRules()),
            ],
        });
    }

    accessRules() {
        const { readOnly, disabled } = this.flags;
        return [CM.EditorState.readOnly.of(readOnly || disabled), CM.EditorView.editable.of(!disabled)];
    }

    hintRules() {
        return this.flags.placeholder ? CM.placeholder(this.flags.placeholder) : [];
    }

    /** @param {string} type @param {any} ev */
    emit(type, ev) {
        for (const fn of this.listeners.get(type) || []) fn(ev);
    }

    // ---------- the textarea-shaped surface ----------

    get value() {
        const doc = this.view.state.doc;
        if (doc !== this.cachedDoc) { this.cachedDoc = doc; this.cachedText = doc.toString(); }
        return this.cachedText;
    }

    set value(text) { this.replace(text, true); }

    /** Opens a document: new text, new history, caret at the top. @param {string} text */
    load(text) {
        this.reveal = false;
        this.view.setState(this.fresh(String(text)));
        this.view.scrollDOM.scrollTop = 0;
    }

    /** Adopts a version from disk without making it an undo step. @param {string} text */
    reload(text) { this.replace(text, false); }

    /** @param {string} text @param {boolean} undoable */
    replace(text, undoable) {
        // The document holds LF only, as the textarea did; the file's own line
        // endings are the document engine's business.
        const change = Q.textChange(this.value, String(text).replace(/\r\n?/g, '\n'));
        if (change.from === change.to && !change.insert) return;
        this.view.dispatch({
            changes: change,
            annotations: [fromApp.of(true), undoable ? CM.isolateHistory.of('full') : CM.Transaction.addToHistory.of(false)],
        });
    }

    get selectionStart() { return this.view.state.selection.main.from; }
    get selectionEnd() { return this.view.state.selection.main.to; }
    set selectionStart(n) { const a = this.clamp(n); this.select(a, Math.max(a, this.selectionEnd)); }
    set selectionEnd(n) { const b = this.clamp(n); this.select(Math.min(this.selectionStart, b), b); }
    /** @param {number} start @param {number} end */
    setSelectionRange(start, end) { const a = this.clamp(start); this.select(a, Math.max(a, this.clamp(end))); }

    /** @param {number} n */
    clamp(n) { return Math.max(0, Math.min(this.view.state.doc.length, Math.floor(Number(n) || 0))); }

    /** @param {number} anchor @param {number} head */
    select(anchor, head) {
        this.view.dispatch({ selection: { anchor, head }, annotations: fromApp.of(true) });
        // A focused textarea brought a caret the app moved into view. Unless the
        // same task sets scrollTop (restoring a place), so does this.
        if (!this.view.hasFocus) return;
        this.reveal = true;
        queueMicrotask(() => {
            if (!this.reveal) return;
            this.reveal = false;
            this.view.dispatch({ effects: CM.EditorView.scrollIntoView(this.view.state.selection.main.head) });
        });
    }

    get scrollTop() { return this.view.scrollDOM.scrollTop; }
    set scrollTop(px) { this.reveal = false; this.view.scrollDOM.scrollTop = px; }
    get scrollHeight() { return this.view.scrollDOM.scrollHeight; }
    get clientHeight() { return this.view.scrollDOM.clientHeight; }
    get clientWidth() { return this.view.scrollDOM.clientWidth; }
    get classList() { return this.host.classList; }
    get lineHeight() { return this.view.defaultLineHeight; }

    /** Puts a line 40% of the way down the pane, as find and outline jumps expect. @param {number} line */
    scrollToLine(line) {
        this.reveal = false;
        const doc = this.view.state.doc;
        const at = doc.line(Math.max(1, Math.min(doc.lines, Math.floor(line) || 1))).from;
        this.view.dispatch({
            effects: CM.EditorView.scrollIntoView(at, { y: 'start', yMargin: this.view.scrollDOM.clientHeight * 0.4 }),
        });
    }

    /**
     * Where a position is drawn, in viewport pixels; null when it is off screen.
     * @param {number} pos @param {number} [side]
     * @returns {Rect | null}
     */
    coordsAt(pos, side) { return this.view.coordsAtPos(this.clamp(pos), side || 1); }

    /** The offset in the note at a point on screen, or null off the text.
     * @param {number} x @param {number} y */
    posAtCoords(x, y) { return this.view.posAtCoords({ x, y }); }

    get readOnly() { return this.flags.readOnly; }
    set readOnly(on) { this.setFlag('readOnly', !!on); }
    get disabled() { return this.flags.disabled; }
    set disabled(on) { this.setFlag('disabled', !!on); }
    get placeholder() { return this.flags.placeholder; }
    set placeholder(text) {
        if (this.flags.placeholder === String(text)) return;
        this.flags.placeholder = String(text);
        this.view.dispatch({ effects: this.hint.reconfigure(this.hintRules()) });
    }

    /** @param {'readOnly' | 'disabled'} name @param {boolean} on */
    setFlag(name, on) {
        if (this.flags[name] === on) return;
        this.flags[name] = on;
        this.view.dispatch({ effects: this.access.reconfigure(this.accessRules()) });
    }

    /** B119: the query the find decorations mark; empty text clears the marks.
     * @param {string} text @param {boolean} caseSensitive */
    setFindQuery(text, caseSensitive) {
        this.view.dispatch({ effects: findQuery.of({ text: String(text || ''), caseSensitive: !!caseSensitive }) });
    }

    focus() { this.view.focus(); }
    blur() { this.view.contentDOM.blur(); }

    /** @param {string} type @param {(ev: any) => void} fn */
    addEventListener(type, fn) {
        if (ROUTED.has(type)) {
            if (!this.listeners.has(type)) this.listeners.set(type, []);
            this.listeners.get(type).push(fn);
            return;
        }
        (type === 'scroll' ? this.view.scrollDOM : this.view.contentDOM).addEventListener(type, fn);
    }

    /** @param {Event} ev */
    dispatchEvent(ev) {
        if (ROUTED.has(ev.type)) { this.emit(ev.type, ev); return !ev.defaultPrevented; }
        return this.view.contentDOM.dispatchEvent(ev);
    }
}

/** @param {HTMLElement} host */
function createEditor(host) {
    return new TextEditor(host);
}

export { TextEditor, createEditor };
