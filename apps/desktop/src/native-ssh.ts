import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import {
	type DesktopNativeContext,
	fail,
	idOf,
	type NativeHandlers,
	toBytes,
	writeFileAtomic,
} from "./native.ts";
import { type ClockTimerHandle, scheduleClockTimeout } from "./whiteboard/session-gate.ts";

interface SshHostRecord {
	readonly alias: string;
	readonly hostId?: string;
	readonly platform?: string;
	readonly installedVersion?: string;
}

interface SshRun {
	readonly code: number;
	readonly stdout: string;
	readonly stderr: string;
}

const SAFE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,127}$/u;
const REMOTE_HUDSON = '"$HOME/.hudson/bin/hudson"';

function listSshConfigAliases(text: string): string[] {
	const aliases = new Set<string>();
	for (const line of text.split("\n")) {
		const match = /^\s*Host\s+(.+)$/iu.exec(line);
		if (!match?.[1]) continue;
		for (const alias of match[1].trim().split(/\s+/u))
			if (SAFE_ALIAS.test(alias) && !/[*?!]/u.test(alias)) aliases.add(alias);
	}
	return [...aliases].sort();
}

function classifySshProblem(stderr: string): string {
	if (/REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed/iu.test(stderr))
		return "host-key";
	if (/Permission denied|Too many authentication failures/iu.test(stderr)) return "authentication";
	if (/penalty|Connection reset by peer|exceeded MaxStartups/iu.test(stderr))
		return "server-penalty";
	return "unreachable";
}

function classifyAskpassPrompt(prompt: string): Record<string, unknown> | undefined {
	if (/continue connecting \(yes\/no/iu.test(prompt))
		return { kind: "host-key", fingerprint: /(SHA256:[A-Za-z0-9+/=]+)/u.exec(prompt)?.[1] ?? null };
	if (/^Allow use of key|confirm/iu.test(prompt) && !/presence/iu.test(prompt))
		return { kind: "confirm" };
	if (/user presence/iu.test(prompt)) return { kind: "presence" };
	return undefined;
}

export function makeSshHandlers(
	ctx: DesktopNativeContext & { readonly sshConfigPath?: string },
): NativeHandlers {
	const root = join(ctx.userData, "ssh");
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const registryPath = join(root, "hosts.json");
	// invariant(macOS sun_path is 104 bytes): sockets live in a short private directory, not under userData.
	const runtime = mkdtempSync(
		join(
			process.platform === "linux" && process.env.XDG_RUNTIME_DIR
				? process.env.XDG_RUNTIME_DIR
				: "/tmp",
			"hh-ssh-",
		),
	);
	process.once("exit", () => rmSync(runtime, { recursive: true, force: true }));
	const askpassSocket = join(runtime, "askpass.sock");
	const askpassScript = join(root, "askpass.sh");
	const readRegistry = (): SshHostRecord[] =>
		existsSync(registryPath)
			? (JSON.parse(readFileSync(registryPath, "utf8")) as SshHostRecord[])
			: [];
	const remember = (record: SshHostRecord) => {
		const next = [...readRegistry().filter((entry) => entry.alias !== record.alias), record];
		writeFileAtomic(registryPath, new TextEncoder().encode(JSON.stringify(next)));
		return record;
	};
	const owners = new Map<string, string | undefined>();
	const prompts = new Map<
		string,
		{ readonly windowId: string | undefined; readonly reply: (answer: string | null) => void }
	>();
	const children = new Map<string, Set<ChildProcess>>();
	const signins = new Map<
		string,
		{ readonly windowId: string | undefined; readonly port: number; readonly child: ChildProcess }
	>();
	const lingers = new Map<
		string,
		{
			readonly windowId: string | undefined;
			readonly child: ChildProcess;
			readonly timer: ClockTimerHandle;
		}
	>();

	writeFileSync(
		askpassScript,
		`#!/bin/sh\nexec ${ctx.host.command.map((part) => `'${part.replace(/'/gu, "'\\''")}'`).join(" ")} ssh-askpass "$1"\n`,
	);
	chmodSync(askpassScript, 0o700);
	const askpass = createServer((socket) => {
		let request = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			request += chunk;
			if (!request.includes("\n")) return;
			const prompt = String(
				(JSON.parse(request) as { readonly prompt?: unknown }).prompt ?? "",
			).slice(0, 4096);
			const classified = classifyAskpassPrompt(prompt);
			const alias =
				[...owners.keys()].find((name) => prompt.includes(name)) ?? [...owners.keys()].at(-1);
			if (classified === undefined || alias === undefined) {
				socket.end(JSON.stringify({ accepted: false }));
				return;
			}
			const id = randomUUID();
			const windowId = owners.get(alias);
			prompts.set(id, {
				windowId,
				reply: (answer) =>
					socket.end(
						JSON.stringify(
							answer === null
								? { accepted: false }
								: { accepted: true, answer: classified.kind === "presence" ? "" : answer },
						),
					),
			});
			socket.on("close", () => prompts.delete(id));
			Effect.runFork(
				ctx.emit(
					"hudson:service:ssh-prompt",
					{ id, destination: alias, prompt, ...classified },
					windowId,
				),
			);
		});
	});
	askpass.on("error", () => askpass.close());
	askpass.listen(askpassSocket, () => chmodSync(askpassSocket, 0o600));

	const sshArgs = (alias: string, interactive: boolean, control: readonly string[] = []) => [
		"-o",
		"ControlMaster=auto",
		"-o",
		`ControlPath=${join(runtime, "%C")}`,
		"-o",
		"ControlPersist=600",
		"-o",
		"ConnectTimeout=15",
		...(interactive ? [] : ["-o", "BatchMode=yes"]),
		...(ctx.sshConfigPath !== undefined ? ["-F", ctx.sshConfigPath] : []),
		...control,
		alias,
	];
	const start = (
		alias: string,
		args: readonly string[],
		interactive: boolean,
		stdin?: Uint8Array,
		control: readonly string[] = [],
	) => {
		const child = spawn("ssh", [...sshArgs(alias, interactive, control), ...args], {
			env: {
				...process.env,
				SSH_ASKPASS: askpassScript,
				SSH_ASKPASS_REQUIRE: interactive ? "force" : "never",
				DISPLAY: process.env.DISPLAY ?? ":0",
				HUDSON_SSH_ASKPASS_SOCKET: askpassSocket,
				HUDSON_HOME: ctx.host.home,
			},
			stdio: ["pipe", "pipe", "pipe"],
		});
		const set = children.get(alias) ?? new Set();
		set.add(child);
		children.set(alias, set);
		child.once("close", () => set.delete(child));
		if (stdin !== undefined) child.stdin.end(stdin);
		return child;
	};
	const run = (
		alias: string,
		args: readonly string[],
		interactive = false,
		stdin?: Uint8Array,
		control: readonly string[] = [],
	) =>
		Effect.callback<SshRun, PlatformError>((resume) => {
			if (!SAFE_ALIAS.test(alias)) {
				resume(
					Effect.fail(makePlatformError("permission_denied", "That SSH host alias is not valid.")),
				);
				return;
			}
			const child = start(alias, args, interactive, stdin, control);
			if (stdin === undefined) child.stdin.end();
			let stdout = "";
			let stderr = "";
			child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.once("error", (error) =>
				resume(Effect.fail(makePlatformError("unavailable", error.message))),
			);
			child.once("close", (code) => resume(Effect.succeed({ code: code ?? 255, stdout, stderr })));
			return Effect.sync(() => child.kill("SIGTERM"));
		});
	const owned = <A>(
		alias: string,
		windowId: string | undefined,
		effect: Effect.Effect<A, PlatformError>,
	) =>
		Effect.suspend(() => {
			owners.set(alias, windowId);
			return effect;
		});
	const aliasOf = (hostId: string) =>
		readRegistry().find((record) => record.hostId === hostId)?.alias;

	const assess = (alias: string, interactive: boolean) =>
		Effect.map(
			run(
				alias,
				[
					"--",
					`uname -sm; ${REMOTE_HUDSON} --version 2>/dev/null || hudson --version 2>/dev/null || echo -`,
				],
				interactive,
			),
			(result) => {
				if (result.code !== 0)
					return {
						alias,
						reachable: false as const,
						problem: classifySshProblem(result.stderr),
						detail: result.stderr.trim().slice(-500),
					};
				const [platform = "", version = "-"] = result.stdout.trim().split("\n");
				const known = readRegistry().find((record) => record.alias === alias);
				return {
					alias,
					reachable: true as const,
					platform,
					installed: version === "-" ? null : version.trim(),
					enrolled: known?.hostId !== undefined,
					...(known?.hostId !== undefined ? { hostId: known.hostId } : {}),
					offer: version === "-" ? "install" : known?.hostId === undefined ? "enrol" : "update",
				};
			},
		);

	const install = (alias: string, windowId: string | undefined) =>
		Effect.gen(function* () {
			const assessed = yield* assess(alias, true);
			if (!assessed.reachable) return assessed;
			const local = `${process.platform === "darwin" ? "Darwin" : "Linux"} ${process.arch === "arm64" ? (process.platform === "darwin" ? "arm64" : "aarch64") : "x86_64"}`;
			const binary = ctx.host.command.length === 1 ? ctx.host.command[0] : undefined;
			if (binary === undefined || !existsSync(binary) || assessed.platform !== local)
				return yield* fail(
					"hudson:service:ssh-install",
					`No Hudson build for ${assessed.platform} is bundled with this app.`,
				);
			const bytes = new Uint8Array(readFileSync(binary));
			const total = statSync(binary).size;
			yield* ctx.emit(
				"hudson:service:ssh-progress",
				{ destination: alias, sent: 0, total },
				windowId,
			);
			const copied = yield* run(
				alias,
				[
					"--",
					'mkdir -p "$HOME/.hudson/bin" && cat > "$HOME/.hudson/bin/hudson.part" && chmod 755 "$HOME/.hudson/bin/hudson.part" && mv "$HOME/.hudson/bin/hudson.part" "$HOME/.hudson/bin/hudson"',
				],
				false,
				bytes,
			);
			if (copied.code !== 0)
				return yield* fail(
					"hudson:service:ssh-install",
					copied.stderr.trim() || "Copying Hudson failed.",
				);
			yield* ctx.emit(
				"hudson:service:ssh-progress",
				{ destination: alias, sent: total, total },
				windowId,
			);
			const service = yield* run(alias, ["--", `${REMOTE_HUDSON} service install --json`]);
			if (service.code !== 0)
				return yield* fail(
					"hudson:service:ssh-install",
					service.stderr.trim() || "Installing the Hudson service failed.",
				);
			const after = yield* assess(alias, false);
			remember({
				...readRegistry().find((record) => record.alias === alias),
				alias,
				...(after.reachable && after.installed
					? { installedVersion: after.installed, platform: after.platform }
					: {}),
			});
			return after;
		});

	ctx.onWindowClosed((windowId) => {
		for (const [id, prompt] of prompts)
			if (prompt.windowId === windowId) {
				prompts.delete(id);
				prompt.reply(null);
			}
		for (const signin of signins.values())
			if (signin.windowId === windowId) signin.child.kill("SIGTERM");
		for (const linger of lingers.values())
			if (linger.windowId === windowId) linger.child.kill("SIGTERM");
	});

	const hostAlias = (channel: Parameters<typeof fail>[0], hostId: string) => {
		const alias = aliasOf(hostId);
		return alias === undefined
			? fail(channel, "That host was not added over SSH from this app.")
			: Effect.succeed(alias);
	};

	return {
		"hudson:service:ssh-hosts": () =>
			Effect.sync(() => {
				const path = ctx.sshConfigPath ?? join(homedir(), ".ssh", "config");
				const aliases = existsSync(path) ? listSshConfigAliases(readFileSync(path, "utf8")) : [];
				const registry = readRegistry();
				return [...new Set([...aliases, ...registry.map((record) => record.alias)])].map(
					(alias) => ({
						alias,
						...registry.find((record) => record.alias === alias),
					}),
				);
			}),
		"hudson:service:ssh-assess": (payload, sender) =>
			owned(String(payload), sender.windowId, assess(String(payload), false)),
		"hudson:service:ssh-repair": (payload, sender) =>
			owned(String(payload), sender.windowId, assess(String(payload), true)),
		"hudson:service:ssh-repair-host": (payload, sender) =>
			Effect.flatMap(hostAlias("hudson:service:ssh-repair-host", String(payload)), (alias) =>
				owned(alias, sender.windowId, assess(alias, true)),
			),
		"hudson:service:ssh-close": (payload) =>
			Effect.as(
				Effect.sync(() => {
					for (const child of children.get(String(payload)) ?? []) child.kill("SIGTERM");
					owners.delete(String(payload));
				}).pipe(Effect.andThen(run(String(payload), [], false, undefined, ["-O", "exit"]))),
				undefined,
			),
		"hudson:service:ssh-enrol": (payload, sender) =>
			owned(
				String(payload),
				sender.windowId,
				Effect.flatMap(
					run(String(payload), ["--", `${REMOTE_HUDSON} status --json`], true),
					(result) => {
						const identity =
							result.code === 0
								? (JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}") as {
										readonly hostId?: string;
									})
								: {};
						if (identity.hostId === undefined)
							return fail(
								"hudson:service:ssh-enrol",
								result.stderr.trim() || "Hudson is not installed on that host.",
							);
						return Effect.succeed(
							remember({
								...readRegistry().find((record) => record.alias === String(payload)),
								alias: String(payload),
								hostId: identity.hostId,
							}),
						);
					},
				),
			),
		"hudson:service:ssh-install": (payload, sender) =>
			owned(String(payload), sender.windowId, install(String(payload), sender.windowId)),
		"hudson:service:ssh-update": (payload, sender) =>
			owned(String(payload), sender.windowId, install(String(payload), sender.windowId)),
		"hudson:service:ssh-can-remove": (payload) =>
			Effect.succeed(aliasOf(String(payload)) !== undefined),
		"hudson:service:ssh-remove": (payload, sender) =>
			Effect.flatMap(hostAlias("hudson:service:ssh-remove", String(payload)), (alias) =>
				owned(
					alias,
					sender.windowId,
					Effect.flatMap(
						run(alias, ["--", `${REMOTE_HUDSON} service uninstall --json`], true),
						(result) => {
							if (result.code !== 0 && classifySshProblem(result.stderr) !== "unreachable")
								return fail("hudson:service:ssh-remove", result.stderr.trim());
							writeFileAtomic(
								registryPath,
								new TextEncoder().encode(
									JSON.stringify(readRegistry().filter((record) => record.alias !== alias)),
								),
							);
							return Effect.succeed(undefined);
						},
					),
				),
			),
		"hudson:service:ssh-signin": (payload, sender) => {
			const input = payload as { readonly hostId: string; readonly profileId?: string };
			if ([...signins.values()].some((signin) => signin.windowId === sender.windowId))
				return fail("hudson:service:ssh-signin", "A sign-in is already running in this window.");
			return Effect.flatMap(hostAlias("hudson:service:ssh-signin", input.hostId), (alias) =>
				Effect.callback<Record<string, unknown>, PlatformError>((resume) => {
					owners.set(alias, sender.windowId);
					const child = start(
						alias,
						["--", `${REMOTE_HUDSON} inference login --no-browser --json`],
						true,
					);
					child.stdin.end();
					let stdout = "";
					let stderr = "";
					child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
						stdout += chunk;
					});
					child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
						stderr += chunk;
						const url = /(https:\/\/\S+)/u.exec(stderr)?.[1];
						if (url === undefined || signins.has(input.hostId)) return;
						const redirect = new URL(url).searchParams.get("redirect_uri");
						const port = redirect && URL.canParse(redirect) ? Number(new URL(redirect).port) : 0;
						signins.set(input.hostId, { windowId: sender.windowId, port, child });
						Effect.runFork(
							(port > 0
								? run(alias, [], false, undefined, [
										"-O",
										"forward",
										"-L",
										`${port}:127.0.0.1:${port}`,
									])
								: Effect.void
							).pipe(
								Effect.andThen(Effect.promise(() => ctx.electron.shell.openExternal(url))),
								Effect.andThen(
									ctx.emit(
										"hudson:service:ssh-progress",
										{ destination: alias, phase: "browser", authUrl: url },
										sender.windowId,
									),
								),
								Effect.ignore,
							),
						);
					});
					child.once("close", (code) => {
						const signin = signins.get(input.hostId);
						signins.delete(input.hostId);
						if (signin !== undefined && signin.port > 0)
							Effect.runFork(
								Effect.ignore(
									run(alias, [], false, undefined, [
										"-O",
										"cancel",
										"-L",
										`${signin.port}:127.0.0.1:${signin.port}`,
									]),
								),
							);
						const result = stdout.trim().split("\n").at(-1);
						resume(
							code === 0 && result
								? Effect.succeed({
										hostId: input.hostId,
										...(JSON.parse(result) as Record<string, unknown>),
									})
								: Effect.fail(
										makePlatformError(
											code === null ? "aborted" : "unavailable",
											stderr.trim().split("\n").at(-1) ?? "Sign-in failed.",
											{
												channel: "hudson:service:ssh-signin",
											},
										),
									),
						);
					});
					return Effect.sync(() => child.kill("SIGTERM"));
				}),
			);
		},
		"hudson:service:ssh-callback": (payload, sender) => {
			const input = payload as { readonly hostId: string; readonly callback: string };
			const signin = signins.get(input.hostId);
			const callback = URL.canParse(input.callback) ? new URL(input.callback) : undefined;
			if (signin === undefined || signin.windowId !== sender.windowId)
				return fail(
					"hudson:service:ssh-callback",
					"No sign-in for that host is waiting in this window.",
				);
			if (
				callback === undefined ||
				callback.hostname !== "127.0.0.1" ||
				Number(callback.port) !== signin.port
			)
				return fail(
					"hudson:service:ssh-callback",
					"Paste the full address the browser was sent to.",
				);
			return Effect.tryPromise({
				try: () => fetch(callback, { redirect: "manual" }).then(() => undefined),
				catch: (error) =>
					makePlatformError("unavailable", String(error), {
						channel: "hudson:service:ssh-callback",
					}),
			});
		},
		"hudson:service:ssh-signin-cancel": (payload) =>
			Effect.sync(() => {
				signins.get(String(payload))?.child.kill("SIGTERM");
				return undefined;
			}),
		"hudson:service:ssh-prompt-answer": (payload, sender) => {
			const input = payload as { readonly id: string; readonly answer: string | null };
			const prompt = prompts.get(input.id);
			if (prompt === undefined || prompt.windowId !== sender.windowId)
				return fail("hudson:service:ssh-prompt-answer", "That SSH prompt is no longer waiting.");
			prompts.delete(input.id);
			prompt.reply(
				input.answer === null ? null : (input.answer.slice(0, 1024).split("\n")[0] ?? ""),
			);
			return Effect.succeed(undefined);
		},
		"hudson:service:ssh-linger": (payload, sender) => {
			const input = payload as { readonly id: string; readonly destination: string };
			const existing = lingers.get(input.id);
			if (existing !== undefined) {
				if (existing.windowId !== sender.windowId) {
					return fail("hudson:service:ssh-linger", "That terminal is already open.");
				}
				existing.timer.cancel();
				existing.child.kill("SIGTERM");
				lingers.delete(input.id);
			}
			if (!SAFE_ALIAS.test(input.destination))
				return fail("hudson:service:ssh-linger", "That SSH host alias is not valid.");
			const command = [
				"ssh",
				"-tt",
				...sshArgs(input.destination, true),
				"--",
				'sudo loginctl enable-linger "$USER"',
			];
			const child = spawn(
				"script",
				process.platform === "darwin"
					? ["-q", "/dev/null", ...command]
					: [
							"-qfec",
							command.map((part) => `'${part.replace(/'/gu, "'\\''")}'`).join(" "),
							"/dev/null",
						],
				{
					stdio: ["pipe", "pipe", "pipe"],
					env: { ...process.env, HUDSON_SSH_ASKPASS_SOCKET: askpassSocket },
				},
			);
			const timer = scheduleClockTimeout(300_000, () => child.kill("SIGTERM"));
			lingers.set(input.id, { windowId: sender.windowId, child, timer });
			let settled = false;
			const cleanup = () => {
				timer.cancel();
				if (lingers.get(input.id)?.child === child) lingers.delete(input.id);
			};
			const forward = (chunk: Uint8Array) =>
				Effect.runFork(
					ctx.emit(
						"hudson:service:ssh-linger-output",
						{ id: input.id, chunk: new Uint8Array(chunk) },
						sender.windowId,
					),
				);
			child.stdout?.on("data", forward);
			child.stderr?.on("data", forward);
			child.once("error", (err) => {
				cleanup();
				if (settled) return;
				settled = true;
				Effect.runFork(
					ctx.emit(
						"hudson:service:ssh-progress",
						{
							destination: input.destination,
							phase: "linger",
							id: input.id,
							exitCode: 1,
							error: err.message,
						},
						sender.windowId,
					),
				);
			});
			child.once("close", (code) => {
				cleanup();
				if (settled) return;
				settled = true;
				Effect.runFork(
					ctx.emit(
						"hudson:service:ssh-progress",
						{ destination: input.destination, phase: "linger", id: input.id, exitCode: code },
						sender.windowId,
					),
				);
			});
			return Effect.succeed(undefined);
		},
		"hudson:service:ssh-linger-input": (payload, sender) => {
			const input = payload as { readonly id: string; readonly text: string };
			const linger = lingers.get(input.id);
			if (linger === undefined || linger.windowId !== sender.windowId)
				return fail("hudson:service:ssh-linger-input", "That terminal is not open in this window.");
			linger.child.stdin?.write(toBytes(input.text.slice(0, 8192)));
			return Effect.succeed(undefined);
		},
		"hudson:service:ssh-linger-cancel": (payload, sender) => {
			const id = idOf(payload);
			const linger = lingers.get(id);
			if (linger !== undefined && linger.windowId !== sender.windowId) {
				return fail(
					"hudson:service:ssh-linger-cancel",
					"That terminal is not open in this window.",
				);
			}
			if (linger !== undefined) {
				linger.timer.cancel();
				linger.child.kill("SIGTERM");
				lingers.delete(id);
			}
			return Effect.succeed(undefined);
		},
	};
}
