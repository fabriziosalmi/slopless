import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const repo = path.resolve(__dirname, '../..');
const PACKAGES = ['packages/vscode-slopless/package.json', 'packages/mcp-slopless/package.json'];
const FILES = ['package.json', ...PACKAGES, 'CHANGELOG.md', 'CITATION.cff', 'scripts/sync-versions.js'];

describe('sync-versions', () => {
    let root: string;
    const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
    const edit = (name: string, change: (text: string) => string) => {
        const before = read(name);
        const after = change(before);
        expect(after).not.toBe(before);
        fs.writeFileSync(path.join(root, name), after);
    };
    const run = (...args: string[]) =>
        cp.spawnSync(process.execPath, [path.join(root, 'scripts/sync-versions.js'), ...args], { encoding: 'utf8' });

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-versions-'));
        for (const name of FILES) {
            fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
            fs.copyFileSync(path.join(repo, name), path.join(root, name));
        }
    });
    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const release = () => {
        edit('package.json', text => text.replace(/"version": ".*"/, '"version": "9.8.7"'));
        edit('CHANGELOG.md', text => `# 9.8.7 - 2031-02-03\n\n${text}`);
    };

    it('finds every version of this repository in step', () => {
        expect(run('--check')).toMatchObject({ status: 0, stderr: '' });
    });

    it('moves the packages and the citation to the release, and no other line of the citation', () => {
        const expected = read('CITATION.cff')
            .replace(/^version: .*$/m, 'version: "9.8.7"')
            .replace(/^date-released: .*$/m, 'date-released: "2031-02-03"');
        release();
        expect(run('--check').status).toBe(1);
        expect(run().status).toBe(0);
        expect(read('CITATION.cff')).toBe(expected);
        for (const name of PACKAGES) expect(JSON.parse(read(name)).version).toBe('9.8.7');
        expect(run('--check').status).toBe(0);
    });

    it('reports a citation of another release or of another day', () => {
        edit('CITATION.cff', text => text.replace(/^version: .*$/m, 'version: "0.0.1"'));
        expect(run('--check').stderr).toContain('CITATION.cff says version 0.0.1');
        edit('CITATION.cff', text => text.replace(/^date-released: .*$/m, 'date-released: "2001-01-01"'));
        const result = run('--check');
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('CITATION.cff says date-released 2001-01-01');
    });

    it('fails on a citation without its lines, and on a version without a changelog entry', () => {
        const whole = read('CITATION.cff');
        edit('CITATION.cff', text => text.replace(/^date-released: .*\n/m, ''));
        expect(run('--check').status).toBe(1);
        expect(run().status).toBe(1);
        fs.writeFileSync(path.join(root, 'CITATION.cff'), whole);
        edit('package.json', text => text.replace(/"version": ".*"/, '"version": "9.8.7"'));
        expect(run().stderr).toContain('CHANGELOG.md has no "# 9.8.7');
    });
});
