import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = new URL("../../../", import.meta.url).pathname;

import { cases } from "./cases.ts";

const evidence = await mkdtemp(join(tmpdir(), "hudson-executive-traces-"));
const results: Array<{ name: string; passed: boolean; elapsedMs: number }> = [];
console.log(evidence);
for (const { name, file, pattern } of cases) {
	const dir = join(evidence, name);
	await mkdir(dir, { mode: 0o700 });
	const start = performance.now();
	const proc = Bun.spawn([process.execPath, "test", "--test-name-pattern", pattern, file], {
		cwd: root,
		env: {
			HOME: process.env.HOME,
			PATH: process.env.PATH,
			TMPDIR: process.env.TMPDIR,
			LANG: "en_US.UTF-8",
			HUDSON_EXECUTIVE_TRACE_DIR: dir,
		},
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [out, err, exit] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const log = out + err;
	const result = {
		name,
		passed: exit === 0 && /^\s*1 pass\s*$/m.test(log) && /^\s*0 fail\s*$/m.test(log),
		elapsedMs: Math.round(performance.now() - start),
	};
	await writeFile(join(dir, "output.log"), log, { mode: 0o600 });
	await writeFile(
		join(dir, "case.json"),
		`${JSON.stringify({ ...result, file, pattern, exit, signal: proc.signalCode })}\n`,
		{ mode: 0o600 },
	);
	results.push(result);
	console.log(name, result.passed ? "pass" : "FAIL", result.elapsedMs);
}
await writeFile(join(evidence, "summary.json"), `${JSON.stringify(results, null, 2)}\n`, {
	mode: 0o600,
});
if (results.some((r) => !r.passed)) process.exitCode = 1;
