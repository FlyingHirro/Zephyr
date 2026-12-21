// Node test suite for the file tree's 0.2.4 rules — the ones that live in
// src/app/sidebar.js and src/app/modals.js. sidebar.js cannot be imported in
// Node (dom.js reads the page at load), so this suite pins the code the way
// test_node_suites.py pins the suites: a claim that disappears from the source
// fails here, and the behaviour each claim describes is probed for real in
// tests/test_file_management.py (Chromium) and src-tauri/src/tests/files.rs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const sidebar = readFileSync(new URL('../src/app/sidebar.js', import.meta.url), 'utf8');
const modals = readFileSync(new URL('../src/app/modals.js', import.meta.url), 'utf8');

const check = (label, condition) => test(label, () => assert.ok(condition, `missing in source: ${label}`));

// B89: the tree is built from the disk, not only the note index.
check('the tree asks the disk for its folders', sidebar.includes("invoke('list_folders'"));
check('folders the disk reports exist even with no notes', /for \(const entry of state\.folders \|\| \[\]\)/.test(sidebar));
check('a selected folder that moved away stops being selected', /state\.selFolder && !folders\.some/.test(sidebar));

// Selection and folding: the row selects, the caret folds.
check('a folder click selects the new-note target', /head\.onclick = \(\) => selectFolder\(dir\)/.test(sidebar));
check('the caret folds without selecting', /caret\.onclick = \(ev\) => \{\s*ev\.stopPropagation\(\)/.test(sidebar));

// Drag-to-move.
check('rows and folder heads both drag', /row\.draggable = true/.test(sidebar) && /head\.draggable = true/.test(sidebar));
check('a drop on a folder header moves into it', /movePathTo\(path, head \? head\.dataset\.dir : ''\)/.test(sidebar));
check('empty tree space means the vault root', /tree\.classList\.toggle\('drop-root'/.test(sidebar));
check('a drop where the item already is changes nothing', /if \(folderOf\(path\) === destDir\) return;/.test(sidebar));
check('a dirty document is saved before it moves', /const result = await writeDocument\(settled, \{ lock: true \}\)/.test(sidebar));
check('pins, recents and the session follow the move', /function followPath\(oldPath, newPath\)/.test(sidebar));

// The one right-click menu.
check('a note gets Rename and trash', /item\('Rename…', \(\) => renameTarget\(target\)\);\s*item\('Move to trash'/.test(sidebar));
check('a folder gets its own subset', sidebar.includes("item('New note here…'") && sidebar.includes("item('New folder here…'"));
check('one Escape closes the menu and nothing below', /menuEv\.key === 'Escape'[\s\S]{0,120}menuEv\.stopPropagation\(\)/.test(sidebar));
check('the open note deletes through deleteFlow', /if \(target\.path === state\.file\) \{ deleteFlow\(\); return; \}/.test(sidebar));

// Targeted creation.
check('the new-note dialog offers every folder', modals.includes('function askTarget(') && modals.includes('ask-folder'));
check('the popup says where the note lands', /The note lands into/.test(modals));
check('joinVault lands the note in the chosen folder', /const dirs = dest \? String\(dest\)\.split\('\/'\)/.test(modals));
check('folders are created through create_folder', sidebar.includes("invoke('create_folder'"));
check('a rename goes through the backend commands', sidebar.includes("invoke('rename_folder'") && sidebar.includes("invoke('rename_note'"));