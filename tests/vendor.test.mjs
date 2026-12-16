// src/vendor/cm6.js is the editor's CodeMirror bundle, built by dev/cm6 from the
// versions pinned there. CI never rebuilds it, so these checks catch a bundle
// that no longer matches its pins, its entry list or the declarations the type
// check reads, and an editor module reaching for a name the bundle lacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const bundle = read('../src/vendor/cm6.js');
const pins = JSON.parse(read('../dev/cm6/package.json')).devDependencies;
const lock = JSON.parse(read('../dev/cm6/package-lock.json')).packages;
const held = [...bundle.matchAll(/^\/\/ {3}((?:@[^/\s]+\/)?[^@\s]+)@(\S+) \(([^)]+)\)$/gm)]
    .map(([, name, version, licence]) => ({ name, version, licence }));
const names = (text, pattern) => [...text.matchAll(pattern)].flatMap((m) => m[1].split(',')).map((n) => n.trim()).filter(Boolean).sort();

test('the bundle says what it holds', () => {
    assert.ok(held.length >= 5, 'the header lists no packages');
});

test('every pinned CodeMirror package is in the bundle at its pinned version', () => {
    for (const [name, version] of Object.entries(pins)) {
        if (name === 'esbuild') continue;
        const hit = held.find((p) => p.name === name);
        assert.ok(hit, `${name} is pinned but not in the bundle`);
        assert.equal(hit.version, version, `${name}: the bundle holds ${hit.version}, dev/cm6 pins ${version}`);
    }
});

test('every package in the bundle is the locked version, under the MIT licence', () => {
    for (const p of held) {
        const locked = lock[`node_modules/${p.name}`];
        assert.ok(locked, `${p.name} is in the bundle but not in dev/cm6/package-lock.json`);
        assert.equal(p.version, locked.version, `${p.name}: bundle ${p.version}, lock ${locked.version}`);
        assert.equal(p.licence, 'MIT', `${p.name} is ${p.licence}`);
    }
});

test('the bundle exports exactly what entry.js lists and cm6.d.ts declares', async () => {
    const exported = Object.keys(await import('../src/vendor/cm6.js')).sort();
    const listed = names(read('../dev/cm6/entry.js'), /export \{([^}]+)\}/g);
    const declared = names(read('../src/vendor/cm6.d.ts'), /^export const (\w+)/gm);
    assert.deepEqual(exported, listed, 'rebuild src/vendor/cm6.js (dev/cm6: npm ci && npm run build)');
    assert.deepEqual(declared, listed, 'src/vendor/cm6.d.ts and dev/cm6/entry.js name different exports');
});

test('the editor only uses names the bundle exports', async () => {
    const exported = new Set(Object.keys(await import('../src/vendor/cm6.js')));
    const used = [...new Set([...read('../src/app/code-editor.js').matchAll(/\bCM\.(\w+)/g)].map((m) => m[1]))];
    const missing = used.filter((n) => !exported.has(n));
    assert.deepEqual(missing, [], `src/app/code-editor.js uses names the bundle lacks: ${missing.join(', ')}`);
});
