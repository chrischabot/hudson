import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript-ast";

const root = resolve(import.meta.dir, "..");
const baselineRel = "scripts/test-waits-baseline.json";
const baselinePath = join(root, baselineRel);
const ADVICE =
	"wait for the event with until(), move time with host.advance() or page.clock, or drain the event loop with setImmediate";
const UNITS: Readonly<Record<string, number>> = { milli: 1, second: 1_000, minute: 60_000 };

function literalMs(node: ts.Expression | undefined): number | undefined {
	if (node === undefined) return undefined;
	if (ts.isNumericLiteral(node)) return Number(node.text);
	const [, amount, unit] = ts.isStringLiteralLike(node)
		? (/^(\d+) (milli|second|minute)s?$/u.exec(node.text) ?? [])
		: [];
	return amount && unit ? Number(amount) * (UNITS[unit] ?? 1) : undefined;
}

function waitMs(node: ts.Node): number | undefined {
	if (!ts.isCallExpression(node)) return undefined;
	const callee = node.expression.getText();
	if (/^(?:Bun\.sleep|Effect\.sleep|\w+\.waitForTimeout)$/u.test(callee))
		return literalMs(node.arguments[0]);
	return callee === "setTimeout" &&
		/^(?:resolve|res|r|done)$/u.test(node.arguments[0]?.getText() ?? "")
		? literalMs(node.arguments[1])
		: undefined;
}

function awaitedStraight(node: ts.Node): boolean {
	let awaited = false;
	for (let at = node.parent; at; at = at.parent) {
		if (ts.isWhileStatement(at) || ts.isForStatement(at) || ts.isDoStatement(at)) return false;
		if (ts.isCallExpression(at) && /\.(?:race|any|then|raceFirst)$/u.test(at.expression.getText()))
			return false;
		if (ts.isAwaitExpression(at) || ts.isYieldExpression(at)) awaited = true;
		if (awaited && ts.isFunctionLike(at)) break;
	}
	return awaited;
}

function measure(): Record<string, number> {
	const out: Record<string, number> = {};
	const files = ["e2e/**/*.{ts,mjs}", "{packages,apps}/*/test/**/*.{ts,mjs}"]
		.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: root })])
		.filter((file) => !file.includes("node_modules/"))
		.sort();
	if (files.length === 0) throw new Error("test-waits: found no test files to read");
	for (const file of files) {
		const text = readFileSync(join(root, file), "utf8");
		if (!/sleep|setTimeout|waitForTimeout/u.test(text)) continue;
		let total = 0;
		const visit = (node: ts.Node): void => {
			const ms = waitMs(node);
			if (ms !== undefined && awaitedStraight(node)) total += ms;
			ts.forEachChild(node, visit);
		};
		visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true));
		if (total > 0) out[file] = total;
	}
	return out;
}

const readBaseline = (): Record<string, number> =>
	existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, "utf8")) : {};

const now = measure();
const was = readBaseline();
const grown = Object.entries(now).filter(([file, ms]) => ms > (was[file] ?? 0));
const shrunk = Object.keys(was).filter((file) => (now[file] ?? 0) < (was[file] ?? 0));
const totalMs = Object.values(now).reduce((sum, ms) => sum + ms, 0);
const baselineTotalMs = Object.values(was).reduce((sum, ms) => sum + ms, 0);
const seconds = totalMs / 1_000;
const flags = new Set(process.argv.slice(2));

for (const [file, ms] of existsSync(baselinePath) ? grown : [])
	console.error(
		`test-waits: ${file} now waits ${ms} ms of real time, up from ${was[file] ?? 0}. A fixed wait is slow and still fails on a busy machine; ${ADVICE}.`,
	);
if (existsSync(baselinePath) && baselineTotalMs > 0 && totalMs > baselineTotalMs) {
	console.error(
		`test-waits: total fixed wait ceiling exceeded (${totalMs} ms > ${baselineTotalMs} ms); burn down fixed waits instead of adding new ones.`,
	);
	process.exit(1);
}
if (existsSync(baselinePath) && grown.length > 0) process.exit(1);
if (flags.has("--update-baseline")) {
	writeFileSync(baselinePath, `${JSON.stringify(now, null, "\t")}\n`);
	console.log(`test-waits: baseline written (${seconds} s in ${Object.keys(now).length} files)`);
} else {
	for (const file of shrunk)
		console.error(
			`test-waits: ${file} waits less now; lock it in with bun run test-waits --update-baseline`,
		);
	if (shrunk.length > 0) process.exit(1);
	console.log(`test-waits: ${seconds} s of fixed waits in ${Object.keys(now).length} files`);
}
