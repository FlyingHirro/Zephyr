// The CodeMirror 6 pieces src/app/code-editor.js uses, re-exported from one
// module. build.mjs bundles this into src/vendor/cm6.js; src/vendor/cm6.d.ts
// declares the same names (tests/vendor.test.mjs keeps the three in step).
export { EditorState, Compartment, Annotation, Prec, Transaction, StateField, StateEffect } from '@codemirror/state';
export { EditorView, keymap, placeholder, Decoration } from '@codemirror/view';
export { history, isolateHistory, standardKeymap, insertNewline, undo, redo } from '@codemirror/commands';
export {
    Language, LanguageSupport, syntaxHighlighting, HighlightStyle, codeFolding, foldGutter, foldKeymap, foldService,
    foldNodeProp, syntaxTree
} from '@codemirror/language';
export { markdownLanguage } from '@codemirror/lang-markdown';
export { tags } from '@lezer/highlight';
