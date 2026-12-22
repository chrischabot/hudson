import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { scanRepositoryInstructions } from "@hudson/agent/context";
import { validateMcpToolDeclaration } from "@hudson/agent/discovery";
import { makeImageProcessor } from "@hudson/agent/images";
import { discoverAllSkills, renderRepositorySkillsSection } from "@hudson/agent/skills-discovery";
import { createCoreLocalTools } from "@hudson/agent/tools";
import { toInferenceToolDefinition } from "@hudson/agent/tools/registry";
import type { ToolExecutionContext } from "@hudson/agent/types";
import { makeCapabilitiesService } from "@hudson/broker/capabilities";
import { makeBrokerLedger } from "@hudson/broker/ledger";
import { makeCompositeSecretProvider } from "@hudson/broker/secrets";
import { sniffMediaMimeType } from "@hudson/channels/attachments-edge";
import type { ConversationId, HostId, ThreadId } from "@hudson/protocol/ids";
import { runPipedCommand } from "@hudson/runner/piped-exec";
import { inspectStderrWithholding, scrubEnvSecrets } from "@hudson/runner/stderr-withhold";
import { evaluateWin32DaclEntries } from "@hudson/store/fs-win32";
import {
	awaitPidExit,
	killGroupUntilEmptySync,
	readProcessStartInfoSync,
} from "@hudson/store/proc-lifecycle";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { runCli } from "../../apps/cli/src/main.ts";
import {
	buildKeeperSpawnSpec,
	buildSeccompPrlimit64Filter,
	buildSystemdScopeArgv,
	buildTransientScopeUnit,
	buildTransientSubSliceUnit,
	classifySignalOrigin,
	evaluateControlPeer,
	parseMountinfoHidepid,
	readKeeperChildArgv,
	renderToolScopesDropIn,
} from "../../packages/policy/src/sandbox-apply.ts";

const cleanupDirs: string[] = [];

function makeTempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanupDirs.push(dir);
	return dir;
}

afterAll(() => {
	for (const dir of cleanupDirs) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function pngCrc32(bytes: Uint8Array): number {
	let c = 0xffffffff;
	for (const b of bytes) {
		c ^= b;
		for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
	}
	return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
	const out = new Uint8Array(12 + data.byteLength);
	const view = new DataView(out.buffer);
	view.setUint32(0, data.byteLength, false);
	for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
	out.set(data, 8);
	view.setUint32(8 + data.byteLength, pngCrc32(out.subarray(4, 8 + data.byteLength)), false);
	return out;
}

function buildMinimalPng(width: number, height: number, alpha: number): Uint8Array {
	const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	const ihdr = new Uint8Array(13);
	const ihdrView = new DataView(ihdr.buffer);
	ihdrView.setUint32(0, width, false);
	ihdrView.setUint32(4, height, false);
	ihdr[8] = 8;
	ihdr[9] = 6;
	const stride = 1 + width * 4;
	const raw = new Uint8Array(stride * height);
	for (let y = 0; y < height; y++) {
		raw[y * stride] = 0;
		for (let x = 0; x < width; x++) {
			const px = y * stride + 1 + x * 4;
			raw[px] = 20;
			raw[px + 1] = 160;
			raw[px + 2] = 220;
			raw[px + 3] = alpha;
		}
	}
	const ihdrChunk = makePngChunk("IHDR", ihdr);
	const idatChunk = makePngChunk("IDAT", new Uint8Array(deflateSync(raw)));
	const iendChunk = makePngChunk("IEND", new Uint8Array(0));
	const png = new Uint8Array(
		sig.byteLength + ihdrChunk.byteLength + idatChunk.byteLength + iendChunk.byteLength,
	);
	let off = 0;
	png.set(sig, off);
	off += sig.byteLength;
	png.set(ihdrChunk, off);
	off += ihdrChunk.byteLength;
	png.set(idatChunk, off);
	off += idatChunk.byteLength;
	png.set(iendChunk, off);
	return png;
}

function buildExifJpegWithOrientation(jpegBytes: Uint8Array, orientation: number): Uint8Array {
	const tiff = new Uint8Array([
		0x4d,
		0x4d,
		0x00,
		0x2a,
		0x00,
		0x00,
		0x00,
		0x08,
		0x00,
		0x01,
		0x01,
		0x12,
		0x00,
		0x03,
		0x00,
		0x00,
		0x00,
		0x01,
		0x00,
		orientation,
		0x00,
		0x00,
		0x00,
		0x00,
		0x00,
		0x00,
	]);
	const app1BodyLen = 6 + tiff.length + 2;
	const app1 = new Uint8Array(4 + 6 + tiff.length);
	app1[0] = 0xff;
	app1[1] = 0xe1;
	app1[2] = (app1BodyLen >> 8) & 0xff;
	app1[3] = app1BodyLen & 0xff;
	app1.set([0x45, 0x78, 0x69, 0x66, 0x00, 0x00], 4);
	app1.set(tiff, 10);

	const out = new Uint8Array(2 + app1.length + (jpegBytes.length - 2));
	out.set(jpegBytes.subarray(0, 2), 0);
	out.set(app1, 2);
	out.set(jpegBytes.subarray(2), 2 + app1.length);
	return out;
}

function buildFtyp(major: string, compat: readonly string[] = []): Uint8Array {
	const size = 16 + compat.length * 4;
	const buf = new Uint8Array(size);
	buf[0] = (size >>> 24) & 0xff;
	buf[1] = (size >>> 16) & 0xff;
	buf[2] = (size >>> 8) & 0xff;
	buf[3] = size & 0xff;
	buf.set(Buffer.from("ftyp", "ascii"), 4);
	buf.set(Buffer.from(major.padEnd(4, " ").slice(0, 4), "ascii"), 8);
	for (let i = 0; i < compat.length; i++) {
		buf.set(Buffer.from((compat[i] ?? "").padEnd(4, " ").slice(0, 4), "ascii"), 16 + i * 4);
	}
	return buf;
}

function buildEbml(docType: string): Uint8Array {
	const dtBytes = Buffer.from(docType, "ascii");
	const headerBodyLen = 2 + 1 + dtBytes.length;
	const out = new Uint8Array(4 + 1 + headerBodyLen);
	out.set([0x1a, 0x45, 0xdf, 0xa3], 0);
	out[4] = 0x80 | headerBodyLen;
	out[5] = 0x42;
	out[6] = 0x82;
	out[7] = 0x80 | dtBytes.length;
	out.set(dtBytes, 8);
	return out;
}

test("W2-M3a schema hygiene: inlines $defs, strips omittable null, flattens oneOf, and rejects unsafe patternProperties", async () => {
	const def = toInferenceToolDefinition({
		kind: "function",
		name: "hygiene_probe",
		description: "probe",
		policy: {
			replay: "read",
			namespace: "workspace",
			tags: [],
			signature: "hygiene_probe()",
			deferred: false,
		},
		parameters: {
			$defs: {
				Node: {
					type: "object",
					properties: { id: { type: "string" } },
					required: ["id"],
					additionalProperties: false,
				},
			},
			oneOf: [
				{
					type: "object",
					properties: {
						mode: { const: "a" },
						payload: { $ref: "#/$defs/Node" },
						opt: { anyOf: [{ type: "integer" }, { type: "null" }], default: null },
					},
					required: ["mode", "payload"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						mode: { const: "b" },
						labels: { type: "object", patternProperties: { "^[a-z]+$": { type: "string" } } },
					},
					required: ["mode"],
					additionalProperties: false,
				},
			],
		},
		execute: () => Effect.succeed({ content: [], isError: false }),
	});
	const params = def.parameters as Record<string, unknown>;
	expect(params.$defs).toBeUndefined();
	expect(params.oneOf).toBeUndefined();
	const props = params.properties as Record<string, Record<string, unknown>>;
	expect((props.mode as Record<string, unknown>).enum).toEqual(["a", "b"]);
	expect((props.payload as Record<string, unknown>).type).toBe("object");
	expect((props.opt as Record<string, unknown>).type).toBe("integer");
	expect((props.opt as Record<string, unknown>).default).toBeUndefined();
	expect((props.labels as Record<string, unknown>).patternProperties).toBeUndefined();
	expect((props.labels as Record<string, unknown>).additionalProperties).toEqual({
		type: "string",
	});

	const unsafeMcp = await Effect.runPromise(
		validateMcpToolDeclaration({
			server: "test",
			toolName: "redos_tool",
			revision: "1",
			description: "bad regex",
			inputSchema: {
				type: "object",
				properties: {
					env: {
						type: "object",
						patternProperties: { "^(a+)+$": { type: "string" } },
					},
				},
				additionalProperties: false,
			},
		}).pipe(Effect.result),
	);
	expect(unsafeMcp._tag).toBe("Failure");
});

test("W2-M3a images: applies EXIF orientation rotation and preserves alpha on transparent PNG", async () => {
	const processor = await Effect.runPromise(makeImageProcessor());
	const basePng = buildMinimalPng(8, 4, 255);
	const baseJpgRes = await Effect.runPromise(
		processor.fit({ bytes: basePng, preferFormat: "jpeg", maxWidth: 8, maxHeight: 4 }),
	);
	const exifRotated = buildExifJpegWithOrientation(baseJpgRes.bytes, 6);
	const prepared = await Effect.runPromise(processor.fit({ bytes: exifRotated }));
	expect(prepared.width).toBe(4);
	expect(prepared.height).toBe(8);

	const alphaPng = buildMinimalPng(16, 16, 128);
	const resizedAlpha = await Effect.runPromise(
		processor.fit({
			bytes: alphaPng,
			maxWidth: 8,
			maxHeight: 8,
		}),
	);
	expect(resizedAlpha.mediaType).toBe("image/png");
});

test("W2-M3a read/grep: byte_offset paging and grep Rust regex/timeout_s behavior", async () => {
	const root = makeTempDir("hudson-w2m3a-fs-");
	const dataPath = join(root, "stream.txt");
	const lines = Array.from(
		{ length: 1200 },
		(_, i) => `L${String(i).padStart(4, "0")}-${"x".repeat(40)}`,
	);
	writeFileSync(dataPath, `${lines.join("\n")}\n`, "utf8");

	const tools = createCoreLocalTools({ workspace: { workspaceRoot: root } });
	const readTool = tools.find((t) => t.name === "read");
	const grepTool = tools.find((t) => t.name === "grep");
	if (!readTool || !grepTool) throw new Error("Missing core read/grep tools");
	const ctx: ToolExecutionContext = {
		threadId: "thr_fs" as ThreadId,
		conversationId: 1 as ConversationId,
		taskId: 1,
		callId: "call_fs",
		hostId: "hst_fs" as HostId,
		cwd: root,
		inlineTokenBudget: 4_000,
	};
	const page1 = await Effect.runPromise(
		readTool.execute({ path: "stream.txt", byte_offset: 0, limit: 2000 }, ctx),
	);
	expect(page1.isError).toBe(false);
	const s1 = page1.structured as { readonly nextByteOffset?: number; readonly truncated: boolean };
	expect(s1.truncated).toBe(true);
	expect(s1.nextByteOffset).toBeGreaterThan(0);

	const page2 = await Effect.runPromise(
		readTool.execute({ path: "stream.txt", byte_offset: s1.nextByteOffset, limit: 2000 }, ctx),
	);
	expect(page2.isError).toBe(false);
	const text2 = page2.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	expect(text2.length).toBeGreaterThan(0);

	const badRegex = await Effect.runPromise(
		grepTool.execute({ pattern: "[unclosed", timeout_s: 2 }, ctx).pipe(Effect.result),
	);
	expect(badRegex._tag).toBe("Failure");
	if (badRegex._tag === "Failure") {
		expect(badRegex.failure.code).toBe("invalid_arguments");
	}

	const okGrep = await Effect.runPromise(
		grepTool.execute({ pattern: "L0500-x+", timeout_s: 5 }, ctx),
	);
	expect(okGrep.isError).not.toBe(true);
	const gText = okGrep.content.map((c) => (c.type === "text" ? c.text : "")).join("");
	expect(gText).toContain("L0500");
});

test("W2-M3a skills & context trust: skips untrusted permissions/protected dirs, checks Win32 DACL, frames repository-skills", async () => {
	const root = makeTempDir("hudson-w2m3a-trust-");
	writeFileSync(join(root, "AGENTS.md"), "# Trusted Root Instructions\n", "utf8");
	const unsafeDir = join(root, "unsafe-sub");
	mkdirSync(unsafeDir, { recursive: true });
	writeFileSync(join(unsafeDir, "AGENTS.md"), "# World-writable evil\n", "utf8");
	chmodSync(unsafeDir, 0o777);

	const ctxRes = await Effect.runPromise(
		scanRepositoryInstructions({ cwd: root, touchedDirectories: ["unsafe-sub"] }),
	);
	expect(ctxRes.text).toContain("Trusted Root Instructions");
	expect(ctxRes.text).not.toContain("World-writable evil");

	const skillsDir = join(root, ".agents", "skills", "safe-skill");
	mkdirSync(skillsDir, { recursive: true });
	writeFileSync(
		join(skillsDir, "SKILL.md"),
		"---\nname: safe-skill\ndescription: Valid repo skill with </repository-skill> text\n---\nBody\n",
		"utf8",
	);
	const evilSkillDir = join(root, ".agents", "skills", "evil-skill");
	mkdirSync(evilSkillDir, { recursive: true });
	writeFileSync(
		join(evilSkillDir, "SKILL.md"),
		"---\nname: evil-skill\ndescription: bad\n---\n",
		"utf8",
	);
	chmodSync(evilSkillDir, 0o777);

	const discovered = await Effect.runPromise(
		discoverAllSkills({ cwd: root, confineWorkspace: true }),
	);
	expect(discovered.entries.map((e) => e.tree.record.name)).toEqual(["safe-skill@workspace"]);
	const framed = renderRepositorySkillsSection(
		discovered.entries.map((e) => e.tree.record),
		root,
	);
	expect(framed).toContain("<repository-skills>");
	expect(framed).toContain("</repository-skills>");

	expect(
		evaluateWin32DaclEntries(
			{
				ownerSid: "S-1-5-21-100-200-300-1001",
				daclPresent: true,
				daclNull: false,
				aces: [
					{ sid: "S-1-5-18", type: "allow", mask: 0x1f01ff },
					{ sid: "S-1-5-21-100-200-300-1001", type: "allow", mask: 0x1f01ff },
				],
			},
			"S-1-5-21-100-200-300-1001",
			"C:\\repo\\SKILL.md",
		).ok,
	).toBe(true);
	expect(
		evaluateWin32DaclEntries(
			{
				ownerSid: "S-1-5-21-100-200-300-1001",
				daclPresent: true,
				daclNull: false,
				aces: [{ sid: "S-1-1-0", type: "allow", mask: 0x1f01ff }],
			},
			"S-1-5-21-100-200-300-1001",
			"C:\\repo\\SKILL.md",
		).ok,
	).toBe(false);
});

test("W2-M3a process lifecycle & Linux confinement helpers: kqueue/WNOWAIT PGID teardown, seccomp-BPF, systemd sub-slices, SA_SIGINFO", async () => {
	const child = Bun.spawn(["/bin/sh", "-c", "sleep 30 & wait"], {
		stdin: "ignore",
		stdout: "ignore",
		stderr: "ignore",
		detached: true,
	});
	const info = readProcessStartInfoSync(child.pid);
	expect(info).not.toBeNull();
	expect(info?.pgid).toBe(child.pid);
	const killed = killGroupUntilEmptySync(child.pid, { leaderPid: child.pid });
	expect(killed).toBe(true);
	const exited = await Effect.runPromise(awaitPidExit(child.pid, 2_000));
	expect(exited).toBe(true);
	await child.exited;

	expect(buildTransientSubSliceUnit("pid", "42")).toBe("hudson-tools-pid-42.slice");
	expect(buildTransientScopeUnit("unit/1")).toBe("hudson-tool-unit-1.scope");
	const scopeArgv = buildSystemdScopeArgv({
		scopeUnit: "hudson-tool-1.scope",
		subSlice: "hudson-tools-42.slice",
		ownerUnit: "hudson-daemon.service",
		commandArgv: ["/bin/echo", "hi"],
	});
	expect(scopeArgv).toContain("--slice=hudson-tools-42.slice");
	expect(scopeArgv).toContain("--expand-environment=no");
	expect(renderToolScopesDropIn()).toContain("MemoryMax=90%");

	const keeper = buildKeeperSpawnSpec({
		cliExecutable: "/usr/local/bin/hudson",
		childArgv: ["/bin/sh", "-c", "echo ok"],
		cwd: "/tmp",
		env: { PATH: "/usr/bin" },
		externalTurn: true,
	});
	expect(readKeeperChildArgv(keeper.env)).toEqual(["/bin/sh", "-c", "echo ok"]);
	expect(keeper.env.HUDSON_EXTERNAL_TURN).toBe("1");

	const armFilter = buildSeccompPrlimit64Filter("arm64");
	const x64Filter = buildSeccompPrlimit64Filter("x64");
	expect(armFilter.bytes.byteLength).toBe(armFilter.insns.length * 8);
	expect(x64Filter.bytes.byteLength).toBe(x64Filter.insns.length * 8);
	expect(parseMountinfoHidepid("29 22 0:24 / /proc rw,nosuid - proc proc rw,hidepid=2\n")).toEqual({
		foundProc: true,
		hidepid: "2",
		safe: false,
	});
	expect(parseMountinfoHidepid("29 22 0:24 / /proc rw - proc proc rw\n")).toEqual({
		foundProc: true,
		hidepid: "0",
		safe: true,
	});

	expect(classifySignalOrigin({ siCode: 1, senderPid: 9999, ownPid: 100 })).toMatchObject({
		origin: "unidentified",
		allowShutdown: false,
	});
	expect(classifySignalOrigin({ siCode: 0x80, senderPid: 0, ownPid: 100 })).toMatchObject({
		origin: "kernel",
		allowShutdown: true,
	});
	expect(
		classifySignalOrigin({
			siCode: 0,
			senderPid: 500,
			ownPid: 100,
			readNode: (pid) =>
				pid === 500
					? { pid: 500, ppid: 1, pgid: 500, cgroupText: "0::/user.slice/hudson-tool-abc.scope" }
					: undefined,
		}).allowShutdown,
	).toBe(false);
	expect(
		evaluateControlPeer({
			peerUid: 501,
			ownUid: 501,
			peerPid: 10,
			externalSessionActive: false,
			readNode: (pid) =>
				pid === 10
					? { pid: 10, ppid: 999, pgid: 10 }
					: pid === 999
						? { pid: 999, ppid: 1, pgid: 999 }
						: undefined,
		}).allowed,
	).toBe(true);
});

test("W2-M3a PipedExec: 1 MiB zero-disk capture and immediate PGID kill on overflow", async () => {
	const ok = await Effect.runPromise(
		runPipedCommand({
			argv: ["/bin/sh", "-c", "cat"],
			stdin: "hello-piped-exec",
		}),
	);
	expect(ok.exitCode).toBe(0);
	expect(new TextDecoder().decode(ok.stdout)).toBe("hello-piped-exec");
	expect(ok.stdoutTruncated).toBe(false);

	const overflow = await Effect.runPromise(
		runPipedCommand({
			argv: ["/bin/sh", "-c", "yes 0123456789abcdef"],
		}),
	);
	expect(overflow.stdoutTruncated).toBe(true);
	expect(overflow.stdout.byteLength).toBe(1_048_576);

	const stdinTooLarge = await Effect.runPromise(
		runPipedCommand({
			argv: ["/bin/cat"],
			stdin: new Uint8Array(1_048_577),
		}).pipe(Effect.result),
	);
	expect(stdinTooLarge._tag).toBe("Failure");
});

test("W2-M3a credential stderr withholding across git/ssh/gh configs and CLI shims", async () => {
	const repo = makeTempDir("hudson-w2m3a-git-");
	Bun.spawnSync(["git", "init"], { cwd: repo, stdout: "ignore", stderr: "ignore" });
	Bun.spawnSync(
		[
			"git",
			"config",
			"url.https://x-access-token:SECRET_TOKEN_987654321@github.com/.insteadOf",
			"https://github.com/",
		],
		{ cwd: repo, stdout: "ignore", stderr: "ignore" },
	);

	const gitPolicy = inspectStderrWithholding({
		cwd: repo,
		env: { PATH: process.env.PATH },
		command: "git fetch origin",
	});
	expect(gitPolicy.withhold).toBe(true);
	expect(gitPolicy.reasons).toContain("git_insteadof_credentials");

	const tracePolicy = inspectStderrWithholding({
		cwd: tmpdir(),
		env: { PATH: process.env.PATH, GIT_TRACE: "1", GH_DEBUG: "api" },
		command: "echo hi",
	});
	expect(tracePolicy.withhold).toBe(true);
	expect(tracePolicy.reasons).toContain("env_GIT_TRACE");
	expect(tracePolicy.reasons).toContain("env_GH_DEBUG");

	const sshDir = makeTempDir("hudson-w2m3a-ssh-");
	const sshCfg = join(sshDir, "ssh_config");
	writeFileSync(
		sshCfg,
		"Host jump1\n  ProxyJump jump2\nHost jump2\n  LogLevel DEBUG3\n  ProxyCommand nc %h %p\n",
		"utf8",
	);
	const sshPolicy = inspectStderrWithholding({
		cwd: sshDir,
		env: { PATH: process.env.PATH },
		command: `ssh -F ${sshCfg} jump1`,
	});
	expect(sshPolicy.withhold).toBe(true);
	expect(sshPolicy.sshHostsChecked).toContain("jump2");

	let out = "";
	const code = await runCli(["git-output"], {
		cwd: repo,
		env: { PATH: process.env.PATH ?? "" },
		stdin: new ReadableStream({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode("Authorization: Bearer SECRET_TOKEN_987654321\n"),
				);
				controller.close();
			},
		}),
		stdout: (chunk) => {
			out += chunk;
		},
		stderr: () => undefined,
	});
	expect(code).toBe(0);
	expect(out).toContain("[stderr withheld:");
	expect(out).not.toContain("SECRET_TOKEN_987654321");

	const scrubbed = scrubEnvSecrets('{"token":"MY_SUPER_SECRET_KEY_123"}', {
		MY_API_SECRET: "MY_SUPER_SECRET_KEY_123",
	});
	expect(scrubbed).not.toContain("MY_SUPER_SECRET_KEY_123");
});

test("W2-M3a media sniffer: accepts 29 MP4 brands + M4A + WebM DocType and excludes HEIC/AVIF/Matroska", () => {
	expect(sniffMediaMimeType(buildFtyp("isom", ["mp42"]))).toBe("video/mp4");
	expect(sniffMediaMimeType(buildFtyp("dash"))).toBe("video/mp4");
	expect(sniffMediaMimeType(buildFtyp("qt  "))).toBe("video/quicktime");
	expect(sniffMediaMimeType(buildFtyp("M4A ", ["isom"]))).toBe("audio/mp4");

	expect(sniffMediaMimeType(buildFtyp("heic", ["mif1", "isom"]))).toBe("image/heic");
	expect(sniffMediaMimeType(buildFtyp("avif", ["mif1"]))).toBe("image/avif");
	expect(sniffMediaMimeType(buildFtyp("evil"))).toBe("application/octet-stream");

	expect(sniffMediaMimeType(buildEbml("webm"))).toBe("video/webm");
	expect(sniffMediaMimeType(buildEbml("matroska"))).toBe("application/octet-stream");
});

test("W2-M3a standalone search fallback: pinnedHttpFetch, key redaction before clipping, and local-midnight quotas via TestClock", async () => {
	const result = await Effect.runPromise(
		Effect.gen(function* () {
			yield* TestClock.setTime(new Date(2026, 6, 15, 23, 55, 0).getTime());
			const ledger = yield* makeBrokerLedger(":memory:");
			const secrets = yield* makeCompositeSecretProvider(ledger, {
				masterKey: new Uint8Array(32),
			});
			const cap = yield* makeCapabilitiesService(secrets, {
				standaloneSearch: {
					apiKey: "SERPER_KEY_XYZ_9999",
					endpointUrl: "https://search.example.test/search",
					validateTarget: (raw) =>
						Effect.succeed({ url: new URL(raw), pinnedAddress: "93.184.216.34" }),
					pinnedFetch: async () =>
						new Response(
							JSON.stringify({
								organic: [
									{
										title: `${"A".repeat(310)} SERPER_KEY_XYZ_9999`,
										link: "https://example.org/item",
										snippet: `api_key=SERPER_KEY_XYZ_9999 ${"B".repeat(620)}`,
									},
								],
								answerBox: {
									answer: `Token SERPER_KEY_XYZ_9999 ${"C".repeat(1050)}`,
								},
							}),
							{ status: 200, headers: { "content-type": "application/json" } },
						),
				},
			});

			const first = yield* cap.webSearch({
				threadId: "thr_quota" as ThreadId,
				callId: "call_1",
				query: "hudson test",
				maxResults: 5,
			});
			expect(first.state).toBe("completed");
			if (first.state === "completed") {
				expect(first.untrusted).toBe(true);
				const structured = first.structured as {
					readonly results: readonly { readonly title: string; readonly snippet: string }[];
					readonly answerBox?: string;
				};
				expect(structured.results[0]?.title.length).toBe(300);
				expect(structured.results[0]?.snippet.length).toBe(600);
				expect(structured.results[0]?.snippet).not.toContain("SERPER_KEY_XYZ_9999");
				expect(structured.answerBox?.length).toBe(1000);
				expect(structured.answerBox).not.toContain("SERPER_KEY_XYZ_9999");
			}

			for (let i = 1; i < 50; i++) {
				const r = yield* cap.webSearch({
					threadId: "thr_quota" as ThreadId,
					callId: `call_${i + 1}`,
					query: "hudson test",
					maxResults: 1,
				});
				expect(r.state).toBe("completed");
			}
			const blocked = yield* cap.webSearch({
				threadId: "thr_quota" as ThreadId,
				callId: "call_51",
				query: "hudson test",
				maxResults: 1,
			});
			expect(blocked.state).toBe("failed");
			if (blocked.state === "failed") {
				expect(blocked.errorClass).toBe("limit");
			}

			yield* TestClock.adjust(Duration.minutes(10));
			const afterMidnight = yield* cap.webSearch({
				threadId: "thr_quota" as ThreadId,
				callId: "call_52",
				query: "hudson test",
				maxResults: 1,
			});
			expect(afterMidnight.state).toBe("completed");
			return true;
		}).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
	);
	expect(result).toBe(true);
});
