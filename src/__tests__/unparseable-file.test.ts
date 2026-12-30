import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// def0 ships a fixture of a thousand unclosed `Buffer.from(` calls, made to be
// unparseable. TypeScript's parser recursed until the stack ran out, the error
// left the per-file worker, and the run printed nothing at all: one hostile
// file cost the scan of every other file in the repository (the grafana Code
// health scan recorded def0 as skipped on 2026-12-29). The file now loses its
// AST rules only, the other rules still run on it, and the report names it.
//
// The built command line, like editor-parity: importing src/index.ts runs it.
const CLI = path.join(__dirname, '..', '..', 'dist', 'index.js');

describe('a file the parser cannot take', () => {
    let sandbox = '';
    beforeAll(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'slopless-unparseable-'));
        fs.writeFileSync(path.join(sandbox, 'slopless.config.json'), '{}\n');
        fs.writeFileSync(path.join(sandbox, 'deep.js'), 'var first = 1;\n' + 'Buffer.from(\n'.repeat(5000));
        fs.writeFileSync(path.join(sandbox, 'ok.js'), 'var other = 2;\n');
    });
    afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

    const run = () => cp.spawnSync(process.execPath, [
        CLI, '-f', 'json', '--no-cache', '--link-budget', '1',
        '-c', path.join(sandbox, 'slopless.config.json'),
        path.join(sandbox, 'deep.js'), path.join(sandbox, 'ok.js'),
    ], { cwd: sandbox, encoding: 'utf8' });

    it('costs that file its AST rules, not the run', () => {
        expect(fs.existsSync(CLI), `${CLI} is missing: run npm run build`).toBe(true);
        const result = run();
        expect([0, 1], result.stderr).toContain(result.status);
        const found = (JSON.parse(result.stdout) as { file: string; ruleId: string; line: number }[])
            .map(finding => `${path.basename(finding.file)}:${finding.line} ${finding.ruleId}`);
        // the other file is checked, and so is the hostile one by the regex rules
        expect(found).toContain('ok.js:1 VBC-005');
        expect(found).toContain('deep.js:1 VBC-005');
    });

    it('names the file on stderr, so the JSON on stdout stays an array', () => {
        const result = run();
        // the count, the one file by name, and the parser's own reason
        expect(result.stderr).toContain(
            '1 file could not be parsed, so its AST rules did not run (the other rules did): ');
        expect(result.stderr).toContain('deep.js (Maximum call stack size exceeded)');
        expect(result.stderr).not.toContain('ok.js');
        expect(() => JSON.parse(result.stdout)).not.toThrow();
    });
});

// A 1 GiB test blob in a working tree (youtube's tools/banco-sftp/*.bin) made
// the first checker's readFileSync throw "Cannot create a string longer than
// 0x1fffffe8 characters", and the run printed nothing. This sparse file costs
// no disk and no time, but it is all zero bytes, which the old code survived:
// it proves the size cap and its note, while the crash itself was reproduced
// on that repository (before: no output; after: 5 files named, exit 0).
describe('a file too large to read as a string', () => {
    let sandbox = '';
    beforeAll(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'slopless-too-large-'));
        fs.writeFileSync(path.join(sandbox, 'slopless.config.json'), '{}\n');
        fs.writeFileSync(path.join(sandbox, 'blob.js'), '');
        fs.truncateSync(path.join(sandbox, 'blob.js'), 600 * 1024 * 1024);
        fs.writeFileSync(path.join(sandbox, 'ok.js'), 'var other = 2;\n');
    });
    afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

    it('is skipped and named, and the other files are still checked', () => {
        const result = cp.spawnSync(process.execPath, [
            CLI, '-f', 'json', '--no-cache', '--link-budget', '1',
            '-c', path.join(sandbox, 'slopless.config.json'),
            path.join(sandbox, 'blob.js'), path.join(sandbox, 'ok.js'),
        ], { cwd: sandbox, encoding: 'utf8' });
        expect([0, 1], result.stderr).toContain(result.status);
        const found = (JSON.parse(result.stdout) as { file: string; ruleId: string; line: number }[])
            .map(finding => `${path.basename(finding.file)}:${finding.line} ${finding.ruleId}`);
        expect(found).toContain('ok.js:1 VBC-005');
        expect(found.some(entry => entry.startsWith('blob.js'))).toBe(false);
        expect(result.stderr).toContain('1 file is over 256 MiB, so no rule read it: ');
        expect(result.stderr).toContain('blob.js');
    });
});

// minerva-monitor, a repository with no file yet, made `--format json` print
// nothing with exit 0: not a report, and not an error either.
describe('a repository with no file to check', () => {
    let sandbox = '';
    beforeAll(() => {
        sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'slopless-empty-'));
        fs.writeFileSync(path.join(sandbox, 'slopless.config.json'), '{}\n');
    });
    afterAll(() => fs.rmSync(sandbox, { recursive: true, force: true }));

    const run = (format: string) => cp.spawnSync(process.execPath, [
        CLI, '-f', format, '--no-cache', '-c', path.join(sandbox, 'slopless.config.json'), 'nothing/**/*.js',
    ], { cwd: sandbox, encoding: 'utf8' });

    it('still prints an empty JSON array', () => {
        const result = run('json');
        expect(result.status, result.stderr).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual([]);
        expect(result.stderr).toContain('No files to check.');
    });

    it('still prints a SARIF document with no result', () => {
        const result = run('sarif');
        expect(result.status, result.stderr).toBe(0);
        const sarif = JSON.parse(result.stdout) as { runs: { results: unknown[] }[] };
        expect(sarif.runs[0].results).toEqual([]);
    });
});
