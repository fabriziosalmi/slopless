import * as ts from 'typescript';
import * as fs from 'fs';
import { Rule } from '../engine/schema';
import { PARSED_LANGUAGES, extensionOf } from '../engine/coverage';
import { isExcludedFile } from '../engine/file-scope';
import { testRegionsFor } from '../engine/test-regions';
import { Violation } from './regex-checker';

interface NodeCheckContext {
    rule: Rule;
    sourceFile: ts.SourceFile;
    file: string;
    violations: Violation[];
}

/** True if the body awaits anything itself, ignoring awaits inside nested functions. */
// `this.buf = new Float32Array(n)` under `if (!this.buf || this.buf.length !== n)`
// is a cache being filled, not a getter secretly rewriting state. The signature of
// memoization is that the field written is also the field *tested*: the guard is
// what makes the write idempotent, whether the assignment sits inside that branch
// or after it. A write to a field no condition ever looks at is a real side effect.
function hasUnguardedSelfAssignment(body: ts.Node): boolean {
    const tested: string[] = [];
    const writes: string[] = [];
    const walk = (n: ts.Node) => {
        // A nested function keeps its own name, and its own contract.
        if (n !== body && isFunctionLikeWithBody(n)) return;
        if (ts.isIfStatement(n)) tested.push(n.expression.getText());
        else if (ts.isConditionalExpression(n)) tested.push(n.condition.getText());
        else if (ts.isWhileStatement(n) || ts.isDoStatement(n)) tested.push(n.expression.getText());
        const target = selfAssignmentTarget(n);
        if (target) writes.push(target);
        ts.forEachChild(n, walk);
    };
    walk(body);
    return writes.some(w => !tested.some(g => g.includes(w)));
}

// The `this.x` an expression writes to, or undefined if it writes nowhere.
// `this.a.b = c` returns `this.a`: the guard convention is to test the field.
function selfAssignmentTarget(n: ts.Node): string | undefined {
    let left: ts.Node | undefined;
    if (ts.isBinaryExpression(n) && isAssignmentOperator(n.operatorToken.kind)) left = n.left;
    else if (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) {
        if (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) {
            left = n.operand;
        }
    }
    if (!left || !ts.isPropertyAccessExpression(left)) return undefined;
    // Walk down to the `this.x` at the root of the access chain.
    let base: ts.Expression = left;
    while (ts.isPropertyAccessExpression(base) && !(base.expression.kind === ts.SyntaxKind.ThisKeyword)) {
        base = base.expression;
    }
    if (!ts.isPropertyAccessExpression(base)) return undefined;
    if (base.expression.kind !== ts.SyntaxKind.ThisKeyword) return undefined;
    return base.getText();
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
    return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function containsAwait(body: ts.Node): boolean {
    let found = false;
    const walk = (n: ts.Node) => {
        if (found) return;
        if (ts.isAwaitExpression(n) || ts.isForOfStatement(n) && n.awaitModifier) {
            found = true;
            return;
        }
        // A nested function has its own async contract.
        if (n !== body && isFunctionLikeWithBody(n)) return;
        ts.forEachChild(n, walk);
    };
    walk(body);
    return found;
}

function functionBody(node: ts.Node): ts.Node | undefined {
    if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
        || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
        || ts.isConstructorDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node)) {
        return node.body;
    }
    return undefined;
}

function isFunctionLikeWithBody(node: ts.Node): boolean {
    return functionBody(node) !== undefined;
}

// Methods that tear something down. Calling one on a thing that is already
// closed, gone or never opened throws, and there is nothing left to do about it:
// `try { ws.close(); } catch (e) {}` is the whole of the handling.
const TEARDOWN_METHODS = new Set([
    'abort', 'cancel', 'close', 'destroy', 'disconnect', 'dispose', 'kill',
    'releaseLock', 'removeChild', 'removeEventListener', 'revokeObjectURL',
    'rmSync', 'stop', 'terminate', 'unlink', 'unlinkSync', 'unsubscribe',
]);

// Web Storage throws when the browser refuses it (private mode, a sandboxed
// frame, a full quota), and the only answer is the default the page already has.
const WEB_STORAGE = /^(?:(?:window|globalThis|self)\.)?(?:localStorage|sessionStorage)$/;

/**
 * An empty catch the author visibly chose, which is not an error swallowed by
 * accident. Three shapes, and only these:
 *  - no binding at all, `catch {}`: the syntax exists to say "I do not want it";
 *  - a binding named `_` or starting with `_`, the convention for unused;
 *  - a try block that is one call and nothing else, to a teardown method or to
 *    Web Storage, optionally awaited, assigned, or given an `||`/`??` default.
 * `try { saveOrder(o); } catch (e) {}` is none of these and is still reported.
 */
function isDeliberateIgnore(clause: ts.CatchClause): boolean {
    const binding = clause.variableDeclaration;
    if (!binding) return true;
    if (ts.isIdentifier(binding.name) && binding.name.text.startsWith('_')) return true;
    const statements = clause.parent.tryBlock.statements;
    if (statements.length !== 1) return false;
    const call = singleCall(statements[0]);
    if (!call) return false;
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) return false;
    if (TEARDOWN_METHODS.has(callee.name.text)) return true;
    return WEB_STORAGE.test(callee.expression.getText());
}

/** The one call a statement makes, looking through await, assignment and a default. */
function singleCall(statement: ts.Statement): ts.CallExpression | undefined {
    let expr: ts.Expression | undefined;
    if (ts.isExpressionStatement(statement)) expr = statement.expression;
    else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
        expr = statement.declarationList.declarations[0].initializer;
    }
    if (expr && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        expr = expr.right;
    }
    if (expr && ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken
        || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
        && !containsCall(expr.right)) {
        expr = expr.left;
    }
    while (expr && (ts.isAwaitExpression(expr) || ts.isVoidExpression(expr) || ts.isParenthesizedExpression(expr))) {
        expr = expr.expression;
    }
    if (!expr || !ts.isCallExpression(expr)) return undefined;
    // `a.close(b.save())` and `open().close()` are not one call.
    if (containsCall(expr.expression) || expr.arguments.some(containsCall)) return undefined;
    return expr;
}

function containsCall(node: ts.Node): boolean {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isFunctionLike(node)) return true;
    return ts.forEachChild(node, child => containsCall(child) || undefined) ?? false;
}

/** Lines of a file that are not part of a test block inside it. */
function countLinesOutsideTests(source: string, ext: string): number {
    // A trailing newline ends the last line, it does not start another: counting
    // the split parts reported an 830-line file as 831.
    const total = source.split('\n').length - (source.endsWith('\n') ? 1 : 0);
    const regions = testRegionsFor(ext, source);
    if (regions.length === 0) return total;
    const tested = regions.reduce((sum, r) =>
        sum + source.slice(r.start, r.end).split('\n').length - 1, 0);
    return total - tested;
}

/** Checks that read the file as text, so every language gets them. */
export const TEXT_ONLY_CHECKS = new Set(['empty-file', 'file-length-limit']);

export class AstChecker {
    static check(file: string, rules: Rule[], content?: string): Violation[] {
        const violations: Violation[] = [];
        const sourceCode = content !== undefined ? content : fs.readFileSync(file, 'utf8');

        // Two of these never needed a parser: an empty file and a long file are
        // counted, not parsed. They sat behind the language gate for no reason,
        // and so said nothing about Python, Go or anything else.
        for (const rule of rules) {
            const type = rule.match.ast_check?.type;
            if (!type || !TEXT_ONLY_CHECKS.has(type)) continue;
            if (isExcludedFile(file, rule)) continue;
            if (rule.match.file_types && !rule.match.file_types.includes(extensionOf(file))) continue;
            violations.push(...this.checkByCounting(type, sourceCode, {
                rule, file,
                threshold: rule.match.threshold ?? rule.match.ast_check?.threshold,
            }));
        }

        // Same source as the coverage report: a rule counted as covering this
        // file has to be a rule that can actually run on it.
        if (!PARSED_LANGUAGES.has(extensionOf(file))) {
            return violations;
        }

        const sourceFile = ts.createSourceFile(
            file,
            sourceCode,
            ts.ScriptTarget.Latest,
            true
        );

        for (const rule of rules) {
            if (!rule.match.ast_check) continue;
            if (isExcludedFile(file, rule)) continue;

            const type = rule.match.ast_check.type;
            const threshold = rule.match.threshold ?? rule.match.ast_check.threshold;
            const ctx: NodeCheckContext = { rule, sourceFile, file, violations };

            if (TEXT_ONLY_CHECKS.has(type)) continue;   // already counted above

            this.traverse(sourceFile, (node) => {
                if (type === 'function-params-limit' && threshold) {
                    this.checkFunctionParams(node, threshold, ctx);
                }
                if (type === 'function-length-limit' && threshold) {
                    this.checkFunctionLength(node, threshold, ctx);
                }
                if (type === 'empty-catch') {
                    this.checkEmptyCatch(node, ctx);
                }
                if (type === 'nested-blocks-limit' && threshold) {
                    this.checkNestedBlocks(node, threshold, ctx);
                }
                if (type === 'empty-block') {
                    this.checkEmptyBlock(node, ctx);
                }
                if (type === 'one-liner-limit') {
                    this.checkOneLiner(node, ctx);
                }
                if (type === 'redundant-if-true') {
                    this.checkRedundantIfTrue(node, ctx);
                }
                if (type === 'lying-function-names') {
                    this.checkLyingFunctionName(node, ctx);
                }
                if (type === 'empty-interface') {
                    this.checkEmptyInterface(node, ctx);
                }
                if (type === 'async-without-await') {
                    this.checkAsyncWithoutAwait(node, ctx);
                }
            });
        }

        return violations;
    }

    private static checkFunctionParams(node: ts.Node, threshold: number, ctx: NodeCheckContext) {
        if (!ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node) && !ts.isArrowFunction(node)) return;
        if (node.parameters.length <= threshold) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, {
                threshold, count: node.parameters.length, line: line + 1
            }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkFunctionLength(node: ts.Node, threshold: number, ctx: NodeCheckContext) {
        if (!ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node) && !ts.isArrowFunction(node)) return;
        const start = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart()).line;
        const end = ctx.sourceFile.getLineAndCharacterOfPosition(node.getEnd()).line;
        const length = end - start + 1;
        if (length <= threshold) return;
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { threshold, count: length, line: start + 1 }),
            file: ctx.file, line: start + 1,
        });
    }

    private static checkEmptyCatch(node: ts.Node, ctx: NodeCheckContext) {
        if (!ts.isCatchClause(node)) return;
        if (node.block.statements.length > 0) return;
        // `catch { /* already started */ }` is a decision, not an oversight. This is
        // how no-empty has always read a comment, and swallowing is still visible.
        if (/\/\/|\/\*/.test(node.block.getText())) return;
        if (isDeliberateIgnore(node)) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkEmptyBlock(node: ts.Node, ctx: NodeCheckContext) {
        if (!ts.isBlock(node) || node.statements.length > 0) return;
        // Skip catch clauses — handled by checkEmptyCatch
        if (ts.isCatchClause(node.parent)) return;
        // `constructor(private readonly deps: Deps) {}` does its work in the signature.
        if (ts.isConstructorDeclaration(node.parent)) return;
        // A comment in the braces says why nothing happens, as in an empty catch:
        // `play().catch(function () { /* autoplay blocked */ })` is a decision.
        if (/\/\/|\/\*/.test(node.getText())) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkOneLiner(node: ts.Node, ctx: NodeCheckContext) {
        if (!ts.isBlock(node)) return;
        const statementsPerLine = new Map<number, number>();
        node.statements.forEach(statement => {
            const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(statement.getStart());
            statementsPerLine.set(line, (statementsPerLine.get(line) ?? 0) + 1);
        });
        if (node.statements.length <= statementsPerLine.size) return;
        // Report the crammed line itself. Reporting the block's opening brace sent
        // the reader to the `if (...)` above, which is not what needs changing.
        const crammed = [...statementsPerLine.entries()]
            .filter(([, count]) => count > 1)
            .map(([lineNumber]) => lineNumber)
            .sort((a, b) => a - b)[0];
        const line = crammed ?? ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart()).line;
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkRedundantIfTrue(node: ts.Node, ctx: NodeCheckContext) {
        if (!ts.isIfStatement(node)) return;
        const cond = node.expression;
        const isTriviallyTrue = cond.kind === ts.SyntaxKind.TrueKeyword ||
            (ts.isBinaryExpression(cond) &&
                cond.left.kind === ts.SyntaxKind.TrueKeyword &&
                cond.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken);
        if (!isTriviallyTrue) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkLyingFunctionName(node: ts.Node, ctx: NodeCheckContext) {
        if (!ts.isFunctionDeclaration(node) && !ts.isMethodDeclaration(node)) return;
        const fnName = node.name?.getText();
        if (!fnName) return;
        // Getters that silently mutate state are deceptive. `fetch` is not on this
        // list: a name like `fetchFromRemote` promises I/O, and recording what came
        // back is the point of the call, not a hidden side effect.
        const isReadNamePrefix = new RegExp('^(get|is|has|retrieve)', 'i').test(fnName);
        if (!isReadNamePrefix) return;
        const body = node.body?.getText();
        if (!body) return;
        // Match mutating *calls* and assignments, not substrings: plain word matching
        // treated `offset`, `dataset`, `asset` and `reset` as mutations.
        // Only mutations of the receiver count. `const out = []; out.push(x)` is how
        // a getter assembles its return value, not a side effect.
        const mutatingCall = /\bthis\.[\w.]*\.(?:set|delete|remove|update|write|modify|pop|push|shift|unshift|splice|clear|add|sort|reverse)\s*\(/;
        const objectMutation = /\bObject\.assign\s*\(\s*this\b|\bdelete\s+this\./;
        if (!mutatingCall.test(body) && !hasUnguardedSelfAssignment(node.body!)
            && !objectMutation.test(body)) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { name: fnName, line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    /** The two checks that count rather than parse. */
    private static checkByCounting(type: string, source: string,
        ctx: { rule: Rule; file: string; threshold?: number }): Violation[] {
        const { rule, file, threshold } = ctx;
        if (type === 'empty-file' && source.trim().length === 0) {
            return [{
                ruleId: rule.id, name: rule.name, severity: rule.severity,
                message: this.formatMessage(rule.message, { file, line: 0 }), file, line: 0,
            }];
        }
        if (type === 'file-length-limit' && threshold) {
            // Tests that live in the file they test are a convention, not sprawl.
            // Counting them flagged a third of the Rust corpus, where 154 files
            // of 282 carry a `#[cfg(test)] mod tests`.
            const count = countLinesOutsideTests(source, extensionOf(file));
            if (count > threshold) {
                return [{
                    ruleId: rule.id, name: rule.name, severity: rule.severity,
                    message: this.formatMessage(rule.message, { threshold, count }), file, line: 0,
                }];
            }
        }
        return [];
    }

    private static checkEmptyInterface(node: ts.Node, ctx: NodeCheckContext) {
        if (!ts.isInterfaceDeclaration(node) || node.members.length > 0) return;
        // `interface Props extends BaseProps {}` is the standard way to re-export or
        // merge a type, not an unfinished declaration.
        if (node.heritageClauses && node.heritageClauses.length > 0) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkAsyncWithoutAwait(node: ts.Node, ctx: NodeCheckContext) {
        const body = functionBody(node);
        if (!body) return;
        const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
        const isAsync = modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword) ?? false;
        if (!isAsync) return;
        // A function handed straight to a call does not choose its own signature:
        // `vi.fn(async () => undefined)` has to be async to stand in for one, and
        // has nothing to await. Only a declaration the author owns is reported.
        if (ts.isCallExpression(node.parent) && node.parent.arguments.includes(node as ts.Expression)) return;
        // `async f(): Promise<T>` is a stated contract, not a redundancy: the caller
        // gets a Promise even when the body throws, and the interface it implements
        // may require one. Dropping `async` turns a rejection into a thrown error,
        // so "drop it" is advice that changes what the function does. 14% of this
        // rule's findings across 90 repositories had a declared Promise return type.
        const declared = (node as ts.FunctionLikeDeclaration).type;
        if (declared && ts.isTypeReferenceNode(declared)
            && /^(?:Promise|PromiseLike)$/.test(declared.typeName.getText())) return;
        if (containsAwait(body)) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static checkNestedBlocks(node: ts.Node, threshold: number, ctx: NodeCheckContext) {
        if (!isFunctionLikeWithBody(node)) return;
        let maxDepth = 0;
        const calculateDepth = (n: ts.Node, depth: number) => {
            maxDepth = Math.max(maxDepth, depth);
            ts.forEachChild(n, (child) => {
                // A nested function starts its own budget rather than inheriting ours.
                if (isFunctionLikeWithBody(child)) {
                    calculateDepth(child, 0);
                    return;
                }
                // `else if` is an IfStatement in the else branch; counting it as nesting
                // reported a flat five-branch chain as five levels deep.
                const isElseIf = ts.isIfStatement(child) && ts.isIfStatement(n)
                    && n.elseStatement === child;
                const isControlFlow = !isElseIf && (ts.isIfStatement(child) || ts.isForStatement(child) ||
                    ts.isForOfStatement(child) || ts.isForInStatement(child) ||
                    ts.isWhileStatement(child) || ts.isDoStatement(child) ||
                    ts.isSwitchStatement(child) || ts.isTryStatement(child));
                calculateDepth(child, isControlFlow ? depth + 1 : depth);
            });
        };
        calculateDepth(node, 0);
        if (maxDepth <= threshold) return;
        const { line } = ctx.sourceFile.getLineAndCharacterOfPosition(node.getStart());
        ctx.violations.push({
            ruleId: ctx.rule.id, name: ctx.rule.name, severity: ctx.rule.severity,
            message: this.formatMessage(ctx.rule.message, { threshold, count: maxDepth, line: line + 1 }),
            file: ctx.file, line: line + 1,
        });
    }

    private static traverse(node: ts.Node, callback: (node: ts.Node) => void) {
        callback(node);
        ts.forEachChild(node, (child) => this.traverse(child, callback));
    }

    private static formatMessage(message: string, context: Record<string, unknown>): string {
        let fmt = message;
        for (const [key, value] of Object.entries(context)) {
            fmt = fmt.replace(new RegExp(`\\{${key}\\}`, 'g'), String(value));
        }
        return fmt;
    }
}
