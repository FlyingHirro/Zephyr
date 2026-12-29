// Zephyr — the entry point. Vanilla ES modules over the Rust/Tauri commands; no frameworks, no build step.
// Each module under app/ only declares; this file runs their setup and wiring in the order the page needs.
import * as dom from './app/dom.js';
import * as codeEditor from './app/code-editor.js';
import * as state from './app/state.js';
import * as ipc from './app/ipc.js';
import * as layout from './app/layout.js';
import * as modals from './app/modals.js';
import * as sidebar from './app/sidebar.js';
import * as editor from './app/editor.js';
import * as preview from './app/preview.js';
import * as views from './app/views.js';
import * as tabs from './app/tabs.js';
import * as editing from './app/editing.js';
import * as commandPalette from './app/command-palette.js';
import * as settings from './app/settings.js';
import * as trash from './app/trash.js';
import * as events from './app/events.js';

for (const mod of [views, editing, commandPalette, settings]) mod.setup();
for (const mod of [sidebar, preview, views, editing, commandPalette, events]) mod.init();
