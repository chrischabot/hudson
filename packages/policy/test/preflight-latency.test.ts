import { expect, test } from "bun:test";
import { evaluatePreflightFast, localPolicySnapshot } from "../src/index.ts";

const p99 = (samples: number[]) => {
	const value = samples.sort((a, b) => a - b)[Math.floor(samples.length * 0.99)];
	if (value === undefined) throw new Error("Expected at least one latency sample.");
	return value * 1000;
};

test("W6: unflagged native tool calls preflight under 50µs and shell commands under 150µs at p99", () => {
	const snapshot = localPolicySnapshot({
		rev: 1,
		agent: { id: "thr_01J9MANT000000000000000210", kind: "thread" },
		access: { setting: { level: "workspace" }, selfChange: "allow", absent: [] },
		sandbox: null,
		attached: false,
		localGroups: false,
		interfaceLanguages: ["en"],
	});
	const workspace = "/srv/hudson/threads/thr_01J9MANT000000000000000210/workspace";
	const environment = {
		cwd: workspace,
		workspace,
		home: "/home/owner",
		hudsonHome: "/home/owner/.hudson",
		temp: `${workspace}/../tmp`,
		caches: [],
		mounts: [],
		systemDevices: [],
		host: "owner" as const,
		access: "workspace" as const,
	};
	const tools = ["read", "grep", "apply_patch", "update_plan", "list_files", "view_image"];
	const commands = [
		"ls -la src",
		"bun test packages/host",
		"git status --short",
		"rg -n preflight packages/policy/src",
		"cat package.json | head -20",
		"git diff -- packages/policy",
	];
	const tool: number[] = [];
	const shell: number[] = [];
	for (let i = 0; i < 5000; i++) {
		const name = tools[i % tools.length];
		if (name === undefined) throw new Error("Expected tool name.");
		let start = performance.now();
		const plain = evaluatePreflightFast(snapshot, {
			tool: name,
			source: { kind: "tool" },
			args: { i },
		});
		tool.push(performance.now() - start);
		expect(plain.verdict.kind).toBe("allow");
		const cmd = commands[i % commands.length];
		if (cmd === undefined) throw new Error("Expected shell command.");
		start = performance.now();
		const command = evaluatePreflightFast(snapshot, {
			tool: "exec_command",
			args: { cmd },
			source: { kind: "shell" },
			shell: { source: cmd, environment },
		});
		shell.push(performance.now() - start);
		expect(command.verdict.kind).toBe("allow");
	}
	expect(p99(tool)).toBeLessThan(50);
	expect(p99(shell)).toBeLessThan(150);
});
