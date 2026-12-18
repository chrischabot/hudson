import { expect, test } from "bun:test";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeChannelListener } from "@hudson/channels";
import { acquireNativeListenerRuntime } from "@hudson/channels/listener-native";
import { acquireSqliteChannelStorage } from "@hudson/channels/local";
import { startLocalChannelRuntime } from "@hudson/channels/local-runtime";
import { p256Keygen, p256PublicKeyFromPrivate } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import { startResponses } from "../executive/fixtures/responses.ts";
import {
	connectTelegram,
	createChief,
	startChannelHost,
	startTelegramDouble,
	until,
} from "./driver.ts";

const isConversation = (text: unknown) =>
	text !== "Linked to Hudson" && !String(text).startsWith("Good morning");

test("the Telegram polling listener answers the owner and resumes from its cursor after a crash", async () => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) =>
		JSON.stringify(request.input).includes("Where is the courier")
			? "The courier arrives at noon"
			: "Noted",
	);
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await createChief(host);
	const bindingId = await connectTelegram(host, telegram, 7070);

	telegram.sendText(7070, "Where is the courier");
	await until(() =>
		[...telegram.messages.values()].some((m) => m.text === "The courier arrives at noon")
			? true
			: undefined,
	);
	const status = await host.call("channel.bindings.list", { status: { bindingId } });
	expect((status.bindings as { status: string }[])[0]?.status).toBe("active");
	const modelCalls = model.requests.length;

	await host.crash();
	await host.restart();
	await host.pass(250);
	expect(model.requests.length).toBe(modelCalls);
	expect(
		telegram.calls.filter((c) => c.method === "sendMessage" && isConversation(c.body.text)),
	).toHaveLength(1);
	telegram.sendText(9999, "hello, who is this?");
	const identities = await until(async () => {
		const listed = await host.call("channel.identities.list", { bindingId });
		return (listed.strangers as { platformUserId: string }[]).some(
			(x) => x.platformUserId === "9999",
		)
			? listed
			: undefined;
	});
	expect(
		(identities.identities as { platformUserId: string }[]).map((i) => i.platformUserId),
	).not.toContain("9999");
	await host.pass(250);
	expect(model.requests.length).toBe(modelCalls);
}, 90000);

test("the Mac Messages listener links the owner over imsg rpc and sends the Chief's reply back to the chat", async () => {
	await using clean = new AsyncDisposableStack();
	const directory = mkdtempSync(join(tmpdir(), "hh-imsg-"));
	clean.defer(() => rmSync(directory, { recursive: true, force: true }));
	const model = startResponses((request) =>
		JSON.stringify(request.input).includes("What is on today")
			? "Two meetings and a dentist visit"
			: "Noted",
	);
	clean.defer(() => model.endpoint.stop(true));
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`, {
		imsgDirectory: directory,
	});
	clean.defer(host.stop);
	await createChief(host);
	const created = await host.call("channel.binding.create", {
		platform: "imessage",
		label: "Owner Mac",
		runtime: "local",
		secrets: {},
	});
	const bindingId = String((created.binding as { bindingId: string }).bindingId);
	const chat = "iMessage;-;+15550001";
	let rowid = 100;
	const incoming = (text: string) =>
		appendFileSync(
			join(directory, "inbox.jsonl"),
			`${JSON.stringify({
				id: ++rowid,
				guid: `guid-${rowid}`,
				sender: "+15550001",
				chat_guid: chat,
				text,
				is_from_me: false,
				is_group: false,
			})}\n`,
		);
	const sent = () =>
		existsSync(join(directory, "sent.jsonl"))
			? readFileSync(join(directory, "sent.jsonl"), "utf8")
					.split("\n")
					.filter(Boolean)
					.map((line) => JSON.parse(line) as { chat_guid: string; text: string })
			: [];

	const link = await host.call("channel.link.begin", { bindingId });
	incoming(String(link.code));
	await until(() => (sent().some((m) => m.text === "Linked to Hudson") ? true : undefined));
	incoming("What is on today");
	const reply = await until(() => sent().find((m) => m.text.includes("Two meetings")));
	expect(reply.chat_guid).toBe(chat);
	expect(reply.text).toBe("Two meetings and a dentist visit");
	const identities = await host.call("channel.identities.list", { bindingId });
	expect(
		(identities.identities as { platformUserId: string; principalKind: string }[]).some(
			(i) => i.principalKind === "owner",
		),
	).toBe(true);
}, 90000);

test("the native listener staging runtime blocks dot-segment and symlink escapes while preserving valid staging", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "hh-native-listener-e2e-"));
	const outsideDir = join(tempDir, "outside");
	const filesDir = join(tempDir, "native-files");
	const parentSentinel = join(tempDir, "parent-sentinel.txt");
	const outsideFile = join(outsideDir, "secret.txt");
	mkdirSync(outsideDir, { recursive: true });
	writeFileSync(parentSentinel, "parent-ok", "utf8");
	writeFileSync(outsideFile, "outside-ok", "utf8");

	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const storage = yield* acquireSqliteChannelStorage(join(tempDir, "channels.sqlite"));
					const listener = makeChannelListener(storage);
					const runtime = yield* acquireNativeListenerRuntime({
						filesDirectory: filesDir,
						listener,
					});

					const payload = new Uint8Array([10, 20, 30]);
					const dotStage = yield* Effect.result(runtime.stageTransientFile("..", "a.txt", payload));
					expect(dotStage._tag).toBe("Failure");
					expect(existsSync(join(tempDir, "a.txt"))).toBe(false);

					yield* runtime.cleanupOutboundDir("..");
					yield* runtime.cleanupOutboundDir(".");
					expect(readFileSync(parentSentinel, "utf8")).toBe("parent-ok");
					expect(existsSync(filesDir)).toBe(true);

					symlinkSync(outsideDir, join(filesDir, "out_sym"));
					const symStage = yield* Effect.result(
						runtime.stageTransientFile("out_sym", "escape.txt", payload),
					);
					expect(symStage._tag).toBe("Failure");
					expect(existsSync(join(outsideDir, "escape.txt"))).toBe(false);
					yield* runtime.cleanupOutboundDir("out_sym");
					expect(readFileSync(outsideFile, "utf8")).toBe("outside-ok");

					const staged = yield* runtime.stageTransientFile("out_valid", "..notes.md", payload);
					expect(new Uint8Array(readFileSync(staged))).toEqual(payload);
					yield* runtime.cleanupOutboundDir("out_valid");
					expect(existsSync(join(filesDir, "out_valid"))).toBe(false);
				}),
			),
		);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

test("Plan 029: imessageLoop decodes split multi-byte UTF-8 without corruption, respawns exited imsg for inbound and outbound delivery, and cleans up children", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "hh-imsg-respawn-"));
	const scriptPath = join(tempDir, "imsg-split-double.ts");
	const spawnsPath = join(tempDir, "spawns.txt");
	const pidsPath = join(tempDir, "pids.txt");
	const inboxPath = join(tempDir, "inbox.jsonl");
	const sentPath = join(tempDir, "sent.jsonl");

	writeFileSync(
		scriptPath,
		`import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("missing dir");
const spawns = join(dir, "spawns.txt");
const pids = join(dir, "pids.txt");
const inbox = join(dir, "inbox.jsonl");
const sent = join(dir, "sent.jsonl");
const emittedPath = join(dir, "emitted.txt");
appendFileSync(spawns, "spawn\\n");
appendFileSync(pids, String(process.pid) + "\\n");

let watching = false;
let sinceRowid = 0;
let nextGuid = 1;
const readEmitted = () =>
	existsSync(emittedPath) ? new Set(readFileSync(emittedPath, "utf8").split("\\n").filter(Boolean)) : new Set<string>();
const writeLine = (frame: Record<string, unknown>) =>
	process.stdout.write(JSON.stringify(frame) + "\\n");

const timer = setInterval(async () => {
	if (!watching || !existsSync(inbox)) return;
	const emitted = readEmitted();
	const lines = readFileSync(inbox, "utf8").split("\\n").filter(Boolean);
	for (const raw of lines) {
		const msg = JSON.parse(raw) as Record<string, unknown> & {
			id: number;
			splitUtf8?: boolean;
			exitAfter?: boolean;
		};
		if (msg.id <= sinceRowid || emitted.has(String(msg.id))) continue;
		appendFileSync(emittedPath, String(msg.id) + "\\n");
		const payload = { jsonrpc: "2.0", method: "message", params: { message: msg } };
		if (msg.splitUtf8) {
			const bytes = Buffer.from(JSON.stringify(payload) + "\\n", "utf8");
			let splitAt = -1;
			for (let i = 0; i < bytes.length - 3; i++) {
				if (bytes[i] === 0xf0 && bytes[i + 1] === 0x9f && bytes[i + 2] === 0x98 && bytes[i + 3] === 0x80) {
					splitAt = i + 2;
					break;
				}
			}
			const cut = splitAt > 0 ? splitAt : Math.floor(bytes.length / 2);
			process.stdout.write(bytes.subarray(0, cut));
			await Bun.sleep(15);
			process.stdout.write(bytes.subarray(cut));
		} else {
			writeLine(payload);
		}
		if (msg.exitAfter) {
			await Bun.sleep(20);
			clearInterval(timer);
			process.exit(1);
		}
	}
}, 25);

let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
	buffered += new TextDecoder().decode(chunk);
	for (let newline = buffered.indexOf("\\n"); newline >= 0; newline = buffered.indexOf("\\n")) {
		const req = JSON.parse(buffered.slice(0, newline)) as {
			id: number;
			method: string;
			params: Record<string, unknown>;
		};
		buffered = buffered.slice(newline + 1);
		if (req.method === "watch.subscribe") {
			sinceRowid = typeof req.params.since_rowid === "number" ? req.params.since_rowid : 0;
			watching = true;
			writeLine({ jsonrpc: "2.0", id: req.id, result: { subscription: 1 } });
		} else if (req.method === "send") {
			const guid = "sent-guid-" + String(process.pid) + "-" + String(nextGuid++);
			appendFileSync(sent, JSON.stringify({ guid, ...req.params }) + "\\n");
			writeLine({ jsonrpc: "2.0", id: req.id, result: { guid } });
		} else {
			writeLine({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown" } });
		}
	}
}
`,
		"utf8",
	);

	try {
		const kx = p256Keygen();
		const inboundPublicKey = p256PublicKeyFromPrivate(kx.privateKey, false);
		const inboundPrivateKey = kx.privateKey;
		const deliveries: { text: string }[] = [];
		const chat = "iMessage;-;+15550002";
		let rowid = 0;

		const pushInbox = (text: string, extra?: { splitUtf8?: boolean; exitAfter?: boolean }) => {
			rowid += 1;
			appendFileSync(
				inboxPath,
				`${JSON.stringify({
					id: rowid,
					guid: `guid-respawn-${rowid}`,
					sender: "+15550002",
					chat_guid: chat,
					text,
					is_from_me: false,
					is_group: false,
					...(extra ?? {}),
				})}\n`,
			);
		};
		const readSent = () =>
			existsSync(sentPath)
				? readFileSync(sentPath, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as { chat_guid: string; text: string })
				: [];

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rt = yield* startLocalChannelRuntime({
						accountId: "acct_imsgrespawn00000000000",
						hostId: "host_imsgrespawn0000000000",
						directory: tempDir,
						inboundPublicKey,
						inboundPrivateKey,
						imsgCommand: ["bun", "run", scriptPath, tempDir],
						sweepIntervalMs: 50,
						home: {
							epochFor: () => Effect.succeed(1),
							threadFor: () => Effect.succeed("thr_01J9CHAN000000000000000997"),
							managerNamed: () => Effect.succeed(null),
							insertDelivery: ({
								rendered,
							}: {
								readonly rendered: { readonly envelope: string };
							}) =>
								Effect.sync(() => {
									deliveries.push({ text: rendered.envelope });
									return { submissionId: `sub_${deliveries.length}`, settled: true };
								}),
						},
					});

					yield* Effect.promise(async () => {
						const created = await Effect.runPromise(
							rt.upsertBinding({
								bindingId: "bnd_imsg_respawn",
								platform: "imessage",
								label: "Mac respawn test",
								secrets: {},
							}),
						);
						await until(() =>
							existsSync(spawnsPath) &&
							readFileSync(spawnsPath, "utf8").split("\n").filter(Boolean).length >= 1
								? true
								: undefined,
						);

						const link = await Effect.runPromise(
							rt.gateway.contacts.issueLinkCode({
								bindingId: created.bindingId,
								requestId: "req-imsg-respawn-link",
								principalId: "p_imsgrespawn000000000",
							}),
						);
						pushInbox(`link ${link.code}`);
						await until(() =>
							readSent().some((m) => m.text === "Linked to Hudson") ? true : undefined,
						);

						pushInbox("Hello 😀 world", { splitUtf8: true, exitAfter: true });
						await Effect.runPromise(
							rt.upsertBinding({
								bindingId: "bnd_paused_decoder_check",
								platform: "telegram",
								label: "Concurrent decoder",
								status: "paused",
								secrets: { botToken: "000:unused" },
							}),
						);

						const emojiDelivery = await until(() =>
							deliveries.find((d) => d.text.includes("Hello")),
						);
						expect(emojiDelivery.text).toContain("Hello 😀 world");
						expect(emojiDelivery.text).not.toContain("\uFFFD");

						await until(() =>
							readFileSync(spawnsPath, "utf8").split("\n").filter(Boolean).length >= 2
								? true
								: undefined,
						);

						pushInbox("After respawn inbound");
						await until(() =>
							deliveries.some((d) => d.text.includes("After respawn inbound")) ? true : undefined,
						);

						await Effect.runPromise(
							rt.deliver({
								bindingId: created.bindingId,
								frame: {
									t: "post",
									outboundId: "out_imsg_respawn_1",
									conversationId: `imessage:${chat}`,
									markdown: "Reply after respawn",
								},
							}),
						);
						const outbound = await until(() =>
							readSent().find((m) => m.text === "Reply after respawn"),
						);
						expect(outbound.chat_guid).toBe(chat);
					});
				}),
			),
		);

		const spawnedPids = readFileSync(pidsPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((raw) => Number(raw));
		expect(spawnedPids.length).toBeGreaterThanOrEqual(2);
		await until(() => {
			for (const pid of spawnedPids) {
				try {
					process.kill(pid, 0);
					return undefined;
				} catch {}
			}
			return true;
		}, 5_000);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}, 60_000);

test("Plan 029: imessageLoop fails outbound call promptly during dead-child race before finalizer and respawns", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "hh-imsg-race-"));
	const scriptPath = join(tempDir, "imsg-race-double.ts");
	const spawnsPath = join(tempDir, "spawns.txt");
	const pidsPath = join(tempDir, "pids.txt");
	const inboxPath = join(tempDir, "inbox.jsonl");
	const sentPath = join(tempDir, "sent.jsonl");

	writeFileSync(
		scriptPath,
		`import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("missing dir");
const spawns = join(dir, "spawns.txt");
const pids = join(dir, "pids.txt");
const inbox = join(dir, "inbox.jsonl");
const sent = join(dir, "sent.jsonl");
const emittedPath = join(dir, "emitted.txt");
appendFileSync(spawns, "spawn\\n");
appendFileSync(pids, \`\${process.pid}\\n\`);

let watching = false;
let sinceRowid = 0;
let nextGuid = 1;
const readEmitted = () =>
	existsSync(emittedPath) ? new Set(readFileSync(emittedPath, "utf8").split("\\n").filter(Boolean)) : new Set<string>();
const writeLine = (frame: Record<string, unknown>) =>
	process.stdout.write(\`\${JSON.stringify(frame)}\\n\`);

const timer = setInterval(() => {
	if (!watching || !existsSync(inbox)) return;
	const emitted = readEmitted();
	const lines = readFileSync(inbox, "utf8").split("\\n").filter(Boolean);
	for (const raw of lines) {
		const msg = JSON.parse(raw) as Record<string, unknown> & {
			id: number;
			exitImmediately?: boolean;
		};
		if (msg.id <= sinceRowid || emitted.has(String(msg.id))) continue;
		appendFileSync(emittedPath, \`\${msg.id}\\n\`);
		const payload = { jsonrpc: "2.0", method: "message", params: { message: msg } };
		if (msg.exitImmediately) {
			clearInterval(timer);
			process.stdout.write(\`\${JSON.stringify(payload)}\\n\`, () => {
				process.exit(1);
			});
			return;
		}
		writeLine(payload);
	}
}, 25);

let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
	buffered += new TextDecoder().decode(chunk);
	for (let newline = buffered.indexOf("\\n"); newline >= 0; newline = buffered.indexOf("\\n")) {
		const req = JSON.parse(buffered.slice(0, newline)) as {
			id: number;
			method: string;
			params: Record<string, unknown>;
		};
		buffered = buffered.slice(newline + 1);
		if (req.method === "watch.subscribe") {
			sinceRowid = typeof req.params.since_rowid === "number" ? req.params.since_rowid : 0;
			watching = true;
			writeLine({ jsonrpc: "2.0", id: req.id, result: { subscription: 1 } });
		} else if (req.method === "send") {
			const guid = \`sent-guid-\${process.pid}-\${nextGuid++}\`;
			appendFileSync(sent, \`\${JSON.stringify({ guid, ...req.params })}\\n\`);
			writeLine({ jsonrpc: "2.0", id: req.id, result: { guid } });
		} else {
			writeLine({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown" } });
		}
	}
}
`,
		"utf8",
	);

	const releaseEpoch = Promise.withResolvers<void>();
	try {
		const kx = p256Keygen();
		const inboundPublicKey = p256PublicKeyFromPrivate(kx.privateKey, false);
		const inboundPrivateKey = kx.privateKey;
		const deliveries: { text: string }[] = [];
		const chat = "iMessage;-;+15550003";
		let rowid = 0;
		let pauseArmed = false;
		const epochPauseStarted = Promise.withResolvers<void>();

		const pushInbox = (text: string, extra?: { exitImmediately?: boolean }) => {
			rowid += 1;
			appendFileSync(
				inboxPath,
				`${JSON.stringify({
					id: rowid,
					guid: `guid-race-${rowid}`,
					sender: "+15550003",
					chat_guid: chat,
					text,
					is_from_me: false,
					is_group: false,
					...(extra ?? {}),
				})}\n`,
			);
		};
		const readSent = () =>
			existsSync(sentPath)
				? readFileSync(sentPath, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as { chat_guid: string; text: string })
				: [];

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rt = yield* startLocalChannelRuntime({
						accountId: "acct_imsgrace0000000000000000",
						hostId: "host_imsgrace00000000000000",
						directory: tempDir,
						inboundPublicKey,
						inboundPrivateKey,
						imsgCommand: ["bun", "run", scriptPath, tempDir],
						sweepIntervalMs: 50,
						home: {
							epochFor: () => {
								if (pauseArmed) {
									pauseArmed = false;
									epochPauseStarted.resolve();
									return Effect.promise(() => releaseEpoch.promise.then(() => 1));
								}
								return Effect.succeed(1);
							},
							threadFor: () => Effect.succeed("thr_01J9CHAN000000000000000998"),
							managerNamed: () => Effect.succeed(null),
							insertDelivery: ({
								rendered,
							}: {
								readonly rendered: { readonly envelope: string };
							}) =>
								Effect.sync(() => {
									deliveries.push({ text: rendered.envelope });
									return { submissionId: `sub_${deliveries.length}`, settled: true };
								}),
						},
					});

					yield* Effect.promise(async () => {
						const created = await Effect.runPromise(
							rt.upsertBinding({
								bindingId: "bnd_imsg_race",
								platform: "imessage",
								label: "Mac race test",
								secrets: {},
							}),
						);
						await until(() =>
							existsSync(spawnsPath) &&
							readFileSync(spawnsPath, "utf8").split("\n").filter(Boolean).length >= 1
								? true
								: undefined,
						);

						const link = await Effect.runPromise(
							rt.gateway.contacts.issueLinkCode({
								bindingId: created.bindingId,
								requestId: "req-imsg-race-link",
								principalId: "p_imsgrace000000000000",
							}),
						);
						pushInbox(`link ${link.code}`);
						await until(() =>
							readSent().some((m) => m.text === "Linked to Hudson") ? true : undefined,
						);

						const pid1 = Number(readFileSync(pidsPath, "utf8").split("\n").filter(Boolean)[0]);
						pauseArmed = true;
						pushInbox("Race trigger", { exitImmediately: true });

						await epochPauseStarted.promise;
						await until(() => {
							try {
								process.kill(pid1, 0);
								return undefined;
							} catch {
								return true;
							}
						}, 5_000);

						const adapter = await Effect.runPromise(rt.gateway.adapters.get(created.bindingId));
						if (!adapter) throw new Error("Expected imessage adapter");
						const performOutcome = await Promise.race([
							Effect.runPromise(
								Effect.result(
									adapter.perform({
										kind: "post",
										bindingId: created.bindingId,
										generation: adapter.generation,
										conversation: `imessage:${chat}`,
										cause: "out_imsg_race_during_exit",
										markdown: "Should fail promptly",
										files: [],
									}),
								),
							),
							Bun.sleep(1_000).then(() => "HUNG" as const),
						]);
						expect(performOutcome).not.toBe("HUNG");
						if (performOutcome === "HUNG") throw new Error("Expected prompt failure");
						expect(performOutcome._tag).toBe("Failure");
						if (performOutcome._tag !== "Failure") throw new Error("Expected Failure result");
						expect(performOutcome.failure._tag).toBe("CarrierFailure");

						releaseEpoch.resolve();
						await until(() =>
							deliveries.some((d) => d.text.includes("Race trigger")) ? true : undefined,
						);
						await until(() =>
							readFileSync(spawnsPath, "utf8").split("\n").filter(Boolean).length >= 2
								? true
								: undefined,
						);

						await Effect.runPromise(
							rt.deliver({
								bindingId: created.bindingId,
								frame: {
									t: "post",
									outboundId: "out_imsg_race_respawn_1",
									conversationId: `imessage:${chat}`,
									markdown: "After race respawn",
								},
							}),
						);
						const outbound = await until(() =>
							readSent().find((m) => m.text === "After race respawn"),
						);
						expect(outbound.chat_guid).toBe(chat);
					});
				}),
			),
		);

		const spawnedPids = readFileSync(pidsPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((raw) => Number(raw));
		expect(spawnedPids.length).toBeGreaterThanOrEqual(2);
		await until(() => {
			for (const pid of spawnedPids) {
				try {
					process.kill(pid, 0);
					return undefined;
				} catch {}
			}
			return true;
		}, 5_000);
	} finally {
		releaseEpoch.resolve();
		rmSync(tempDir, { recursive: true, force: true });
	}
}, 60_000);

test("Plan 029: imessageLoop fails broken-stdin RPC promptly, tears down broken child, respawns, and delivers", async () => {
	const tempDir = mkdtempSync(join(tmpdir(), "hh-imsg-broken-stdin-"));
	const scriptPath = join(tempDir, "imsg-broken-stdin-double.ts");
	const spawnsPath = join(tempDir, "spawns.txt");
	const pidsPath = join(tempDir, "pids.txt");
	const stdinDestroyedPath = join(tempDir, "stdin-destroyed.txt");
	const inboxPath = join(tempDir, "inbox.jsonl");
	const sentPath = join(tempDir, "sent.jsonl");

	writeFileSync(
		scriptPath,
		`import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir) throw new Error("missing dir");
const spawns = join(dir, "spawns.txt");
const pids = join(dir, "pids.txt");
const stdinDestroyed = join(dir, "stdin-destroyed.txt");
const inbox = join(dir, "inbox.jsonl");
const sent = join(dir, "sent.jsonl");
const emittedPath = join(dir, "emitted.txt");
appendFileSync(spawns, "spawn\\n");
appendFileSync(pids, \`\${process.pid}\\n\`);
const spawnIndex = readFileSync(spawns, "utf8").split("\\n").filter(Boolean).length;

let watching = false;
let sinceRowid = 0;
let nextGuid = 1;
const readEmitted = () =>
	existsSync(emittedPath) ? new Set(readFileSync(emittedPath, "utf8").split("\\n").filter(Boolean)) : new Set<string>();
const writeLine = (frame: Record<string, unknown>) =>
	process.stdout.write(\`\${JSON.stringify(frame)}\\n\`);

setInterval(() => {
	if (!watching || !existsSync(inbox)) return;
	const emitted = readEmitted();
	const lines = readFileSync(inbox, "utf8").split("\\n").filter(Boolean);
	for (const raw of lines) {
		const msg = JSON.parse(raw) as Record<string, unknown> & { id: number };
		if (msg.id <= sinceRowid || emitted.has(String(msg.id))) continue;
		appendFileSync(emittedPath, \`\${msg.id}\\n\`);
		writeLine({ jsonrpc: "2.0", method: "message", params: { message: msg } });
	}
}, 25);

let buffered = "";
for await (const chunk of Bun.stdin.stream()) {
	buffered += new TextDecoder().decode(chunk);
	for (let newline = buffered.indexOf("\\n"); newline >= 0; newline = buffered.indexOf("\\n")) {
		const req = JSON.parse(buffered.slice(0, newline)) as {
			id: number;
			method: string;
			params: Record<string, unknown>;
		};
		buffered = buffered.slice(newline + 1);
		if (req.method === "watch.subscribe") {
			sinceRowid = typeof req.params.since_rowid === "number" ? req.params.since_rowid : 0;
			watching = true;
			writeLine({ jsonrpc: "2.0", id: req.id, result: { subscription: 1 } });
			if (spawnIndex === 1) {
				process.stdin.destroy();
				writeFileSync(stdinDestroyed, String(process.pid));
				await Bun.sleep(30_000);
			}
		} else if (req.method === "send") {
			const guid = \`sent-guid-\${process.pid}-\${nextGuid++}\`;
			appendFileSync(sent, \`\${JSON.stringify({ guid, ...req.params })}\\n\`);
			writeLine({ jsonrpc: "2.0", id: req.id, result: { guid } });
		} else {
			writeLine({ jsonrpc: "2.0", id: req.id, error: { code: -32601, message: "unknown" } });
		}
	}
}
`,
		"utf8",
	);

	try {
		const kx = p256Keygen();
		const inboundPublicKey = p256PublicKeyFromPrivate(kx.privateKey, false);
		const inboundPrivateKey = kx.privateKey;
		const chat = "iMessage;-;+15550004";
		let rowid = 0;

		const pushInbox = (text: string) => {
			rowid += 1;
			appendFileSync(
				inboxPath,
				`${JSON.stringify({
					id: rowid,
					guid: `guid-broken-stdin-${rowid}`,
					sender: "+15550004",
					chat_guid: chat,
					text,
					is_from_me: false,
					is_group: false,
				})}\n`,
			);
		};
		const readSent = () =>
			existsSync(sentPath)
				? readFileSync(sentPath, "utf8")
						.split("\n")
						.filter(Boolean)
						.map((line) => JSON.parse(line) as { chat_guid: string; text: string })
				: [];

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const rt = yield* startLocalChannelRuntime({
						accountId: "acct_imsgbroken00000000000000",
						hostId: "host_imsgbroken000000000000",
						directory: tempDir,
						inboundPublicKey,
						inboundPrivateKey,
						imsgCommand: ["bun", "run", scriptPath, tempDir],
						sweepIntervalMs: 50,
						home: {
							epochFor: () => Effect.succeed(1),
							threadFor: () => Effect.succeed("thr_01J9CHAN000000000000000999"),
							managerNamed: () => Effect.succeed(null),
							insertDelivery: () => Effect.succeed({ submissionId: "sub_broken_1", settled: true }),
						},
					});

					yield* Effect.promise(async () => {
						const created = await Effect.runPromise(
							rt.upsertBinding({
								bindingId: "bnd_imsg_broken_stdin",
								platform: "imessage",
								label: "Mac broken stdin test",
								secrets: {},
							}),
						);
						await until(() => (existsSync(stdinDestroyedPath) ? true : undefined));
						const pid1 = Number(readFileSync(stdinDestroyedPath, "utf8").trim());

						const adapter = await Effect.runPromise(rt.gateway.adapters.get(created.bindingId));
						if (!adapter) throw new Error("Expected imessage adapter");
						const performOutcome = await Promise.race([
							Effect.runPromise(
								Effect.result(
									adapter.perform({
										kind: "post",
										bindingId: created.bindingId,
										generation: adapter.generation,
										conversation: `imessage:${chat}`,
										cause: "out_imsg_broken_stdin",
										markdown: "Broken stdin probe",
										files: [],
									}),
								),
							),
							Bun.sleep(2_500).then(() => "HUNG" as const),
						]);
						expect(performOutcome).not.toBe("HUNG");
						if (performOutcome === "HUNG") throw new Error("Expected broken stdin timeout failure");
						expect(performOutcome._tag).toBe("Failure");
						if (performOutcome._tag !== "Failure") throw new Error("Expected Failure result");
						expect(performOutcome.failure._tag).toBe("CarrierFailure");

						await until(() => {
							try {
								process.kill(pid1, 0);
								return undefined;
							} catch {
								return true;
							}
						}, 5_000);
						await until(() =>
							readFileSync(spawnsPath, "utf8").split("\n").filter(Boolean).length >= 2
								? true
								: undefined,
						);

						const link = await Effect.runPromise(
							rt.gateway.contacts.issueLinkCode({
								bindingId: created.bindingId,
								requestId: "req-imsg-broken-link",
								principalId: "p_imsgbroken0000000000",
							}),
						);
						pushInbox(`link ${link.code}`);
						await until(() =>
							readSent().some((m) => m.text === "Linked to Hudson") ? true : undefined,
						);

						await Effect.runPromise(
							rt.deliver({
								bindingId: created.bindingId,
								frame: {
									t: "post",
									outboundId: "out_imsg_broken_respawn_1",
									conversationId: `imessage:${chat}`,
									markdown: "After broken stdin respawn",
								},
							}),
						);
						const outbound = await until(() =>
							readSent().find((m) => m.text === "After broken stdin respawn"),
						);
						expect(outbound.chat_guid).toBe(chat);
					});
				}),
			),
		);

		const spawnedPids = readFileSync(pidsPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((raw) => Number(raw));
		expect(spawnedPids.length).toBeGreaterThanOrEqual(2);
		await until(() => {
			for (const pid of spawnedPids) {
				try {
					process.kill(pid, 0);
					return undefined;
				} catch {}
			}
			return true;
		}, 5_000);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}, 60_000);
