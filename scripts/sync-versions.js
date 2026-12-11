#!/usr/bin/env node
/**
 * The packages carry a version each, and they are the same version: the
 * extension and the MCP server are built from this engine, out of this commit.
 * Keeping them by hand meant they drifted the moment anything shipped — both
 * said 1.14.0 while the root had moved on twice.
 *
 * CITATION.cff, which GitHub's "Cite this repository" reads, names the same
 * version and the day of its CHANGELOG entry.
 *
 * Run by `npm version`, so the bump reaches them. With `--check` it says whether
 * they agree instead of writing, which is what CI asks.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

const packages = ['packages/vscode-slopless/package.json', 'packages/mcp-slopless/package.json'];
const checking = process.argv.includes('--check');
const wrong = [];

for (const relative of packages) {
    const file = path.join(root, relative);
    const text = fs.readFileSync(file, 'utf8');
    const manifest = JSON.parse(text);
    if (manifest.version === version) continue;

    if (checking) {
        wrong.push(`${relative} says ${manifest.version}, the root says ${version}`);
        continue;
    }
    // Rewritten as text so the file keeps its own key order and formatting
    // rather than being reshaped by a round trip through JSON.parse.
    fs.writeFileSync(
        file,
        text.replace(/^(\s*"version":\s*")[^"]+(")/m, `$1${version}$2`),
        'utf8',
    );
    console.log(`${relative}: ${manifest.version} -> ${version}`);
}

const changelog = fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8').split('\n');
const entry = changelog.find(line => line.startsWith(`# ${version} - `));
const day = entry?.slice(`# ${version} - `.length).trim();
if (!/^\d{4}-\d{2}-\d{2}$/.test(day ?? '')) {
    console.error(`CHANGELOG.md has no "# ${version} - YYYY-MM-DD" entry, so CITATION.cff has no day to name.`);
    process.exit(1);
}

const citation = path.join(root, 'CITATION.cff');
const cited = fs.readFileSync(citation, 'utf8');
let moved = cited;
for (const [field, value] of [['version', version], ['date-released', day]]) {
    const line = new RegExp(`^${field}: "(.*)"$`, 'gm');
    const found = [...cited.matchAll(line)].map(match => match[1]);
    if (found.length !== 1) {
        console.error(`CITATION.cff has ${found.length} lines like ${field}: "...", expected 1.`);
        process.exit(1);
    }
    if (found[0] === value) continue;
    if (checking) wrong.push(`CITATION.cff says ${field} ${found[0]}, the release is ${value}`);
    else console.log(`CITATION.cff ${field}: ${found[0]} -> ${value}`);
    moved = moved.replace(line, () => `${field}: "${value}"`);
}
if (!checking && moved !== cited) fs.writeFileSync(citation, moved, 'utf8');

if (wrong.length) {
    console.error('Versions have drifted apart:');
    for (const line of wrong) console.error(`  ${line}`);
    console.error('Run: node scripts/sync-versions.js');
    process.exit(1);
}
if (checking) console.log(`every package and CITATION.cff say ${version}`);
