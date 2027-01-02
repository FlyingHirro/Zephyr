// Bundles entry.js and its CodeMirror dependencies into src/vendor/cm6.js, one
// minified ES module with no imports, and writes the versions and licences it
// holds into the file's header. Run from dev/cm6: npm ci && npm run build.
import { build } from 'esbuild';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const out = here('../../src/vendor/cm6.js');
const result = await build({
    entryPoints: [here('entry.js')],
    bundle: true,
    format: 'esm',
    minify: true,
    target: 'es2022',
    legalComments: 'none',
    metafile: true,
    write: false,
});
// Every package that ended up in the bundle, with its version and licence,
// and the licence text itself: MIT requires the copyright and permission
// notice to travel with the copies (B145), so the build gathers each
// package's licence file into src/vendor/cm6-licenses.txt - frontendDist
// bundles that with the app, and the installers carry it.
const packages = new Map();
const licenses = [];
const kept = Object.values(result.metafile.outputs)[0].inputs;
for (const [input, { bytesInOutput }] of Object.entries(kept)) {
    if (!bytesInOutput) continue;
    const m = /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(input);
    if (!m || packages.has(m[1])) continue;
    const pkg = JSON.parse(readFileSync(here(`node_modules/${m[1]}/package.json`), 'utf8'));
    packages.set(m[1], `${pkg.name}@${pkg.version} (${pkg.license})`);
    const text = ['LICENSE', 'LICENSE.md', 'LICENCE', 'COPYING']
        .map((name) => here(`node_modules/${m[1]}/${name}`))
        .find((p) => existsSync(p));
    licenses.push(`===== ${pkg.name}@${pkg.version} (${pkg.license}) =====\n`
        + (text ? readFileSync(text, 'utf8') : '(no licence file in the package)'));
}
const header = [
    '// CodeMirror 6 for Zephyr, bundled by dev/cm6/build.mjs from dev/cm6/entry.js. Do not edit by hand.',
    '// Contains (MIT licences: https://github.com/codemirror/dev/blob/main/LICENSE and each package);',
    '// the full licence texts ship alongside in src/vendor/cm6-licenses.txt (B145):',
    ...[...packages.values()].sort().map((p) => `//   ${p}`),
    '',
].join('\n');
writeFileSync(out, header + result.outputFiles[0].text);
const licensesOut = here('../../src/vendor/cm6-licenses.txt');
writeFileSync(licensesOut, licenses.sort().join('\n\n') + '\n');
console.log(`${out}: ${(result.outputFiles[0].contents.length / 1024).toFixed(0)} KiB, ${packages.size} packages`);
console.log(`${licensesOut}: ${licenses.length} licence texts`);
