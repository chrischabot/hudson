import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { classifySshPrompt, matchesSshFingerprint, openSshAskpassSocket } from "./environments.ts";
import { HostCallError, SshProblem } from "./errors.ts";

interface SshOwnerPrompt {
	readonly promptId: string;
	readonly host: string;
	readonly kind: "host_key" | "password" | "passphrase";
	readonly message: string;
	readonly fingerprint: string | null;
	readonly createdMs: number;
}

export interface SshPromptService {
	readonly foreground: (
		host: string,
		dir: string,
	) => Effect.Effect<Readonly<Record<string, string>>, SshProblem, Scope.Scope>;
	readonly list: (waitMs: number) => Effect.Effect<readonly SshOwnerPrompt[]>;
	readonly answer: (promptId: string, answer: string | null) => Effect.Effect<void, HostCallError>;
}

export const SSH_PROMPT_LIFETIME_MS = 300_000;
const ANSWER_LIMIT = 8192;

export const shellQuote = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;

const selfCommand = /(?:^|\/)bun(?:\.exe)?$/u.test(process.execPath)
	? [process.execPath, new URL("../../../apps/cli/src/main.ts", import.meta.url).pathname]
	: [process.execPath];

export const makeSshPrompts = (): SshPromptService => {
	const pending = new Map<
		string,
		{ readonly prompt: SshOwnerPrompt; readonly reply: Deferred.Deferred<string | null> }
	>();
	let waiters: Deferred.Deferred<void>[] = [];
	const wake = Effect.suspend(() => {
		const woken = waiters;
		waiters = [];
		return Effect.forEach(woken, (waiter) => Deferred.succeed(waiter, undefined), {
			discard: true,
		});
	});

	const ask = (host: string, raw: string) =>
		Effect.gen(function* () {
			const classified = classifySshPrompt(raw);
			if (classified.kind === "unknown") return null;
			if (classified.kind === "host_key" && classified.fingerprint === undefined) return "no";
			const reply = yield* Deferred.make<string | null>();
			const prompt: SshOwnerPrompt = {
				promptId: `sshp_${hexEncode(randomBytes(12))}`,
				host,
				kind: classified.kind,
				message: raw.slice(0, 4096),
				fingerprint: classified.fingerprint ?? null,
				createdMs: yield* Clock.currentTimeMillis,
			};
			pending.set(prompt.promptId, { prompt, reply });
			yield* wake;
			const given = Option.getOrNull(
				yield* Deferred.await(reply).pipe(
					Effect.timeoutOption(SSH_PROMPT_LIFETIME_MS),
					Effect.ensuring(Effect.sync(() => pending.delete(prompt.promptId))),
				),
			);
			if (classified.kind !== "host_key") return given;
			const expected = classified.fingerprint ?? "";
			return given !== null && matchesSshFingerprint(given, expected) ? expected : "no";
		});

	return {
		foreground: (host, dir) =>
			Effect.gen(function* () {
				const id = hexEncode(randomBytes(8));
				const socketPath = join(dir, `a-${id}.sock`);
				const script = join(dir, `a-${id}`);
				yield* Effect.acquireRelease(
					openSshAskpassSocket(socketPath, (raw) => ask(host, raw)),
					(handle) => handle.close,
				);
				yield* Effect.acquireRelease(
					Effect.try({
						try: () =>
							writeFileSync(
								script,
								`#!/bin/sh\nexec ${[...selfCommand, "ssh-askpass"].map(shellQuote).join(" ")} "$1"\n`,
								{ mode: 0o700 },
							),
						catch: (error) =>
							new SshProblem({
								step: "auth",
								code: "permission_denied",
								message: `Failed writing the SSH askpass helper: ${String(error)}`,
								retryable: false,
							}),
					}),
					() => Effect.sync(() => rmSync(script, { force: true })),
				);
				return {
					SSH_ASKPASS: script,
					SSH_ASKPASS_REQUIRE: "force",
					HUDSON_SSH_ASKPASS_SOCKET: socketPath,
				};
			}),
		list: (waitMs) =>
			Effect.gen(function* () {
				if (pending.size === 0 && waitMs > 0) {
					const woken = yield* Deferred.make<void>();
					waiters.push(woken);
					yield* Deferred.await(woken).pipe(
						Effect.timeoutOption(waitMs),
						Effect.ensuring(
							Effect.sync(() => {
								waiters = waiters.filter((waiter) => waiter !== woken);
							}),
						),
					);
				}
				return [...pending.values()].map((entry) => entry.prompt);
			}),
		answer: (promptId, answer) =>
			Effect.gen(function* () {
				const entry = pending.get(promptId);
				if (entry === undefined)
					return yield* new HostCallError({
						code: "not_found",
						message: `No SSH prompt ${promptId} is waiting for an answer`,
					});
				if (answer !== null && (answer.length > ANSWER_LIMIT || /[\r\n\0]/u.test(answer)))
					return yield* new HostCallError({
						code: "invalid",
						message: `An SSH prompt answer must be one line of at most ${ANSWER_LIMIT} characters`,
					});
				pending.delete(promptId);
				yield* Deferred.succeed(entry.reply, answer);
			}),
	};
};
