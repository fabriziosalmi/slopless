#!/usr/bin/env node

import { Command } from 'commander';
import { globSync } from 'glob';
import ignore from 'ignore';
import * as fs from 'fs';
import * as path from 'path';
import * as cp from 'child_process';
import * as os from 'os';

import { RuleLoader } from './engine/loader';
import { Rule } from './engine/schema';
import { loadConfig, SloplessConfig } from './engine/config';
import { RegexChecker, Violation } from './checkers/regex-checker';
import { GitChecker } from './checkers/git-checker';
import { AstChecker } from './checkers/ast-checker';
import { HeuristicChecker } from './checkers/heuristic-checker';
import { SemanticChecker } from './checkers/semantic-checker';
import { TypeCheckerEngine } from './checkers/type-checker';
import { formatJson, formatSarif } from './engine/formatters';
import { AnalysisCache } from './engine/cache';
import { fixWouldBreak } from './engine/fix-guard';
import { writeAtomically } from './engine/atomic-write';
import { linkVerifier } from './engine/link-verifier';
import { runWithConcurrencyLimit } from './engine/utils';
import { applyPrecedence } from './engine/precedence';
import { applySuppressions } from './engine/suppressions';
import { compileVocabulary } from './engine/vocabulary';
import { coverageOf, describeCoverage, uncovered } from './engine/coverage';
import { isGeneratedFile } from './engine/generated';
import * as ts from 'typescript';

const RULES_DIR = path.join(__dirname, '..', 'rules');
// Every checker reads the file whole, as one string, and V8 cannot hold a string
// over 512 MiB: a 1 GiB test blob left in a working tree ended the run for the
// whole repository. Nothing this size is source code; the largest file a real
// repository had scanned was a 132 MB parquet.
const MAX_SCANNED_BYTES = 256 * 1024 * 1024;

function getStagedFiles(): string[] {
    try {
        const output = cp.execSync('git diff --cached --name-only', { encoding: 'utf8' });
        return output.split('\n').filter(f => f.trim().length > 0);
    } catch (e) {
        return [];
    }
}

/** Rewrites one line in place. Returns true when the line actually changed. */
function applyFixToLine(lines: string[], viol: Violation, file: string): boolean {
    if (viol.line <= 0 || viol.line > lines.length) return false;
    const lineIndex = viol.line - 1;
    const originalLine = lines[lineIndex];
    try {
        const regex = new RegExp(viol.fix!.pattern, 'g');
        const newLine = originalLine.replace(regex, viol.fix!.replacement);
        if (originalLine === newLine) return false;
        lines[lineIndex] = newLine;
        return true;
    } catch (e) {
        console.error(`Failed to apply fix for ${viol.ruleId} on ${file}:${viol.line}`);
        return false;
    }
}

function applyFixesToFile(file: string, items: Violation[]): number {
    if (!fs.existsSync(file)) return 0;
    const original = fs.readFileSync(file, 'utf8');
    const lines = original.split('\n');

    let fixCount = 0;
    for (const viol of items) {
        if (applyFixToLine(lines, viol, file)) fixCount++;
    }
    if (fixCount === 0) return 0;

    // A fix is a regex applied to a line, and a regex does not know what it is
    // standing in. Writing the file is the last step, so it is the one that gets
    // to refuse.
    const updated = lines.join('\n');
    const broken = fixWouldBreak(file, original, updated);
    if (broken) {
        console.error(
            `Left alone: ${file}. Applying ${fixCount} fix${fixCount === 1 ? '' : 'es'} would have ` +
            `left it unparseable — ${broken}`,
        );
        return 0;
    }

    // Write-then-rename, not truncate-in-place: an interrupted write here would
    // destroy source nobody can regenerate, and there is no copy of it anywhere.
    writeAtomically(file, updated);
    return fixCount;
}

function applyFixes(violations: Violation[]): number {
    const fixableViolations = violations.filter(v => v.fix);
    if (fixableViolations.length === 0) return 0;

    const byFile: Record<string, Violation[]> = {};
    for (const viol of fixableViolations) {
        if (!byFile[viol.file]) byFile[viol.file] = [];
        byFile[viol.file].push(viol);
    }

    let fixCount = 0;
    for (const [file, items] of Object.entries(byFile)) {
        fixCount += applyFixesToFile(file, items);
    }

    return fixCount;
}

/**
 * `ignore` only accepts paths relative to the working directory and throws on
 * anything else, so an absolute path on the command line crashed the whole run.
 * Paths outside the project cannot be matched by a .sloplessignore rule at all,
 * so they pass through untouched.
 */
import { NEVER_YOURS, applyIgnoreRules, partitionIgnored } from './engine/ignore';
export { NEVER_YOURS, applyIgnoreRules, partitionIgnored };


/**
 * Narrows the rule set before anything runs.
 *
 * Across ten instrumented repositories the tool reported 4754 findings, of which
 * 9 were security and 101 were errors of any kind. Everything a person installs
 * this for was buried under style. Selecting up front is cheaper than reading
 * past it, and cheaper than running the rules at all.
 */
export class UsageError extends Error {}

export function selectRules(rules: Rule[], options: { only?: string; minSeverity?: string }): Rule[] {
    let selected = rules;

    if (options.only) {
        const wanted = new Set(options.only.split(',').map(part => part.trim()).filter(Boolean));
        // `--only` names categories. A typo used to select nothing and report a
        // confident "no issues detected", which is the worst possible answer: the
        // run looks clean because nothing ran. Name what does not exist instead.
        const known = new Set(rules.map(rule => rule.category));
        const unknown = [...wanted].filter(name => !known.has(name)).sort();
        if (unknown.length > 0) {
            throw new UsageError(
                `unknown --only ${unknown.length > 1 ? 'categories' : 'category'}: ${unknown.join(', ')}\n`
                + `Available: ${[...known].sort().join(', ')}`);
        }
        selected = selected.filter(rule => wanted.has(rule.category));
    }
    if (options.minSeverity === 'error') {
        selected = selected.filter(rule => rule.severity === 'error');
    }
    return selected;
}

interface LintOptions {
    /** Files removed because nobody in this repository wrote them. */
    vendored?: number;
    only?: string;
    minSeverity?: string;
    format: string;
    shouldFix: boolean;
    useCache: boolean;
    typeCheck: boolean;
    gitMode: boolean;
    /** Seconds the link checker may spend on the network; 0 is no limit. */
    linkBudget: number;
}

async function runLint(files: string[], config: SloplessConfig, options: LintOptions) {
    const ruleDirs = [RULES_DIR];
    if (config.customRulesPaths) {
        for (const p of config.customRulesPaths) {
            ruleDirs.push(path.resolve(process.cwd(), p));
        }
    }
    let rules = RuleLoader.loadRules(ruleDirs);

    if (config.rules) {
        rules = rules.map(rule => {
            const override = config.rules![rule.id];
            if (override) {
                return { ...rule, severity: override as any };
            }
            return rule;
        }).filter(rule => (rule as any).severity !== 'off');
    }

    // An opt-in rule runs only when the config names it, which the block above
    // has already applied, so its severity is whatever the user asked for.
    const named = new Set(Object.keys(config.rules ?? {}));
    rules = rules.filter(rule => !rule.opt_in || named.has(rule.id));

    rules = selectRules(rules, options);

    // An empty repository still gets a report: a caller parsing stdout read
    // nothing at all with exit 0, which is neither "clean" nor an error.
    if (files.length === 0) {
        if (options.format === 'json') {
            console.log(formatJson([]));
            console.error('No files to check.');
        } else if (options.format === 'sarif') {
            console.log(formatSarif([], ruleDirs));
            console.error('No files to check.');
        } else {
            console.log('No files to check.');
        }
        return;
    }

    let allViolations: Violation[] = [];
    // A word the project has claimed silences findings wherever it appears, so
    // the run counts them and says how many.
    const vocabulary = compileVocabulary(config.vocabulary);
    const cacheManager = new AnalysisCache(options.useCache && !options.shouldFix); // Disable cache read if fixing

    let tsProgram: ts.Program | null = null;
    let checker: ts.TypeChecker | null = null;
    if (options.typeCheck) {
        if (options.format === 'default') console.log('⏳ Initializing TypeScript Program for Deep Semantic Typechecking...');
        const tsFiles = files.filter(f => f.endsWith('.ts') || f.endsWith('.tsx'));
        if (tsFiles.length > 0) {
            tsProgram = ts.createProgram(tsFiles, {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.CommonJS,
                moduleResolution: ts.ModuleResolutionKind.NodeJs,
                lib: ['lib.es2022.d.ts', 'lib.dom.d.ts']
            });
            checker = tsProgram.getTypeChecker();
        }
    }

    if (options.gitMode) {
        allViolations = allViolations.concat(GitChecker.checkFiles(files, rules));
    } else {
        // The git checks read the staged files, which exist only on the
        // pre-commit path. A key that was committed long ago is still committed,
        // so that one check is asked on every run instead.
        allViolations = allViolations.concat(GitChecker.checkTracked(rules));
    }

    // The link checker's clock starts at its first request, not here.
    linkVerifier.startRun(options.linkBudget * 1000);

    // Analyze files concurrently with a CPU core boundary
    let generatedCount = 0;
    // A file the TypeScript parser cannot take (def0's fixture of a thousand
    // unclosed `Buffer.from(` overflows its recursion) used to throw out of the
    // whole run, so one hostile file cost every finding of the repository.
    // It now costs that file its AST rules, and the report names it.
    const unparsedFiles: string[] = [];
    const tooLargeFiles: string[] = [];
    const results = await runWithConcurrencyLimit(files, os.cpus().length, async (file) => {
        if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) {
            return [];
        }
        if (fs.statSync(file).size > MAX_SCANNED_BYTES) {
            tooLargeFiles.push(file);
            return [];
        }

        // A minified bundle sets off every rule and none of it is actionable.
        if (isGeneratedFile(file)) {
            generatedCount++;
            return [];
        }

        const currentHash = cacheManager.calculateHash(file);
        if (currentHash) {
            const cached = cacheManager.getCachedViolations(file, currentHash);
            if (cached) {
                return cached;
            }
        }

        let fileViolations: Violation[] = [];
        fileViolations = fileViolations.concat(RegexChecker.check(file, rules, undefined, vocabulary));
        let isParsed = true;
        try {
            fileViolations = fileViolations.concat(AstChecker.check(file, rules));
        } catch (e) {
            isParsed = false;
            unparsedFiles.push(`${file} (${e instanceof Error ? e.message : String(e)})`);
        }
        fileViolations = fileViolations.concat(await HeuristicChecker.check(file, rules));
        if (isParsed) {
            fileViolations = fileViolations.concat(SemanticChecker.check(file, rules));
        }

        if (tsProgram && checker) {
            fileViolations = fileViolations.concat(TypeCheckerEngine.check(file, rules, tsProgram, checker));
        }

        // Not cached when the parse failed: the next run must say so again.
        if (currentHash && isParsed) {
            cacheManager.setCachedViolations(file, currentHash, fileViolations);
        }

        return fileViolations;
    });

    for (const fileResults of results) {
        allViolations = allViolations.concat(fileResults);
    }

    allViolations = applyPrecedence(allViolations, rules);
    // After every tier, so one directive covers all of them: a rule the AST found
    // and a rule a regex found are the same annoyance on the same line.
    allViolations = applySuppressions(allViolations);

    cacheManager.saveCache();

    if (options.shouldFix) {
        const fixCount = applyFixes(allViolations);
        if (options.format === 'default' && fixCount > 0) {
            console.log(`\n🛠️  Applied ${fixCount} auto-fixes.`);
        }
        allViolations = allViolations.filter(v => !v.fix);
    }

    const errors = allViolations.filter(v => v.severity === 'error');
    const warnings = allViolations.filter(v => v.severity === 'warning');

    // What was actually read, and by how many rules. A file whose extension no
    // rule covers is examined by nothing, and reporting nothing about it looks
    // exactly like reporting that it is fine.
    const coverage = coverageOf(files, rules);
    const blind = uncovered(coverage);

    // A link nobody asked about must not read as a link that passed. Saying so
    // is the same discipline as the coverage line above.
    const skippedLinks = linkVerifier.skipped;
    const unchecked = skippedLinks > 0
        ? `${skippedLinks} link${skippedLinks === 1 ? ' was' : 's were'} not checked: the `
            + `${options.linkBudget}s link budget ran out, or the host stopped answering. `
            + 'Raise it with --link-budget, or turn VBC-401 off.'
        : '';

    const notParsed = unparsedFiles.length > 0
        ? `${unparsedFiles.length} file${unparsedFiles.length === 1 ? '' : 's'} could not be parsed, so `
            + `${unparsedFiles.length === 1 ? 'its' : 'their'} AST rules did not run (the other rules did): `
            + unparsedFiles.sort().join('; ')
        : '';
    const isOneTooLarge = tooLargeFiles.length === 1;
    const tooLarge = tooLargeFiles.length > 0
        ? `${tooLargeFiles.length} file${isOneTooLarge ? ' is' : 's are'} over `
            + `${MAX_SCANNED_BYTES / (1024 * 1024)} MiB, so no rule read ${isOneTooLarge ? 'it' : 'them'}: `
            + tooLargeFiles.sort().join('; ')
        : '';

    if (options.format === 'json') {
        console.log(formatJson(allViolations));
        // stderr, so the report on stdout stays a parseable array.
        console.error(describeCoverage(coverage, rules.length));
        if (unchecked) console.error(unchecked);
        if (notParsed) console.error(notParsed);
        if (tooLarge) console.error(tooLarge);
    } else if (options.format === 'sarif') {
        console.log(formatSarif(allViolations, ruleDirs));
        console.error(describeCoverage(coverage, rules.length));
        if (unchecked) console.error(unchecked);
        if (notParsed) console.error(notParsed);
        if (tooLarge) console.error(tooLarge);
    } else {
        if (allViolations.length > 0) {
            console.log(`\n🚫 Static Analysis found ${allViolations.length} issues:\n`);

            allViolations.forEach(v => {
                const icon = v.severity === 'error' ? '❌' : '⚠️';
                const fixIcon = v.fix ? ' 🔧 (fixable)' : '';
                console.log(`${icon} [${v.ruleId}] ${v.file}:${v.line} - ${v.message}${fixIcon}`);
            });

            console.log(`\nSummary: ${errors.length} errors, ${warnings.length} warnings.`);
        } else if (blind.length === coverage.length) {
            // Nothing could be checked at all. Saying "clean" here would be a
            // confident answer to a question no rule was asked.
            console.log('No rule applies to any of these files, so nothing was checked.');
        } else {
            console.log('✅ No static analysis issues detected. Clean architecture!');
        }
        console.log(`\n${describeCoverage(coverage, rules.length)}`);
        if (unchecked) console.log(unchecked);
        if (notParsed) console.log(notParsed);
        if (tooLarge) console.log(tooLarge);
        if (vocabulary && vocabulary.excused > 0) {
            console.log(`${vocabulary.excused} finding${vocabulary.excused === 1 ? '' : 's'} `
                + `excused by the project vocabulary: ${(config.vocabulary ?? []).join(', ')}.`);
        }
        if (blind.length > 0 && blind.length < coverage.length) {
            const named = blind.map(c => `.${c.ext || '(no extension)'} (${c.files})`).join(', ');
            console.log(`No rule covers ${named}: those files were read by nothing.`);
        }
        if (options.vendored) {
            console.log(`\nSkipped ${options.vendored} file${options.vendored === 1 ? '' : 's'} `
                + 'nobody here wrote (vendor, node_modules, collected static files).');
        }
        if (generatedCount > 0) {
            console.log(`\nSkipped ${generatedCount} generated file${generatedCount === 1 ? '' : 's'} `
                + '(minified or bundled output).');
        }
    }

    if (errors.length > 0) {
        if (options.format === 'default') console.log('\nCommit/Run blocked. Please fix the errors above or run with --fix.');
        // Setting the code rather than calling process.exit lets Node drain stdout
        // first. Exiting here truncated JSON and SARIF at the 64KB pipe buffer, so
        // any project large enough to fill it got an unparseable report.
        process.exitCode = 1;
    }
}

const program = new Command();

program
    .name('slopless')
    .description('Static Analysis Tool to prevent unstructured coding patterns')
    .version(require('../package.json').version);

program
    .argument('[patterns...]', 'Glob patterns for files to lint. If empty, lints staged files.')
    .option('-c, --config <path>', 'Path to slopless.config.json')
    .option('-f, --format <default|json|sarif>', 'Output format', 'default')
    .option('--fix', 'Automatically fix issues where possible', false)
    .option('--no-cache', 'Disable file caching', false)
    .option('--type-check', 'Enable deep semantic type analysis via ts.createProgram (slower)', false)
    .option('--only <categories>', 'Comma-separated categories to run: security, core, clean-code, ux-dx, docs, git, correctness')
    .option('--min-severity <error|warning>', 'Lowest severity to report', 'warning')
    .option('--link-budget <seconds>', 'Network time VBC-401 may spend checking links, 0 for no limit', '30')
    .option('--init', 'Initialize Slopless configuration files in the current directory')
    .action(async (patterns: string[], options: { config?: string, format: string, fix: boolean, cache: boolean, typeCheck: boolean, init: boolean, only?: string, minSeverity: string, linkBudget: string }) => {
        if (options.init) {
            const configPath = path.join(process.cwd(), 'slopless.config.json');
            const ignorePath = path.join(process.cwd(), '.sloplessignore');

            if (!fs.existsSync(configPath)) {
                fs.writeFileSync(configPath, JSON.stringify({ rules: {}, ignore: [], customRulesPaths: [] }, null, 2));
                console.log('✅ Created slopless.config.json');
            } else {
                console.log('⚠️ slopless.config.json already exists.');
            }

            if (!fs.existsSync(ignorePath)) {
                fs.writeFileSync(ignorePath,
                    // Generated output is not source. Coverage reports in particular
                    // are large, minified and full of patterns nobody wrote by hand.
                    'node_modules/\nvendor/\ndist/\nbuild/\ncoverage/\nout/\n.next/\n.git/\n*.min.js\n');
                console.log('✅ Created .sloplessignore');
            } else {
                console.log('⚠️ .sloplessignore already exists.');
            }
            return;
        }

        const config = loadConfig(options.config);

        let targetFiles: string[] = [];
        let vendored = 0;

        if (patterns.length > 0) {
            targetFiles = globSync(patterns, { ignore: ['node_modules/**'] });
            const partitioned = partitionIgnored(targetFiles, config.ignore);
            targetFiles = partitioned.kept;
            vendored = partitioned.vendored;
        } else {
            if (options.format === 'default') console.log('No patterns provided. Falling back to git staged files...');
            targetFiles = getStagedFiles();
        }

        const shouldTypeCheck = options.typeCheck || config.typeCheck || false;
        await runLint(targetFiles, config, {
            vendored,
            only: options.only,
            minSeverity: options.minSeverity,
            format: options.format,
            shouldFix: options.fix,
            useCache: options.cache,
            typeCheck: shouldTypeCheck,
            gitMode: patterns.length === 0,
            linkBudget: Math.max(0, Number(options.linkBudget) || 0),
        });
    });

program.parseAsync().catch((err: unknown) => {
    // A usage mistake is the user's to fix, not a crash to debug: print the
    // sentence, skip the stack. Exit 2 keeps it distinct from exit 1, which
    // means the run worked and found violations.
    if (err instanceof UsageError) {
        console.error(`Error: ${err.message}`);
        process.exitCode = 2;
        return;
    }
    throw err;
});
