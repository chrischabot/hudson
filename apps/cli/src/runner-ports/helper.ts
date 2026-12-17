import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { helperSocketPath } from "@hudson/host/layout";
import { BpGitCredentialResult } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { runnerBroker } from "./broker.ts";
import type { RunnerPortMount } from "./context.ts";

const MAX_REQUEST_BYTES = 16 * 1024;
const HOST = /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/u;

const GitCredentialRequest = Schema.Struct({
	op: Schema.Literal("git.credential"),
	host: Schema.String.check(Schema.isPattern(HOST)),
	path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
});

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export const helperCommandEnv = (
	runnerSocket: string | undefined,
	threadId: string,
	base: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> => {
	if (!runnerSocket) return {};
	const script = process.argv[1];
	const self = [
		process.execPath,
		...(script && /\.[cm]?[jt]s$/u.test(script) ? [script] : []),
		"git-credential",
	]
		.map(shellQuote)
		.join(" ");
	const index = Number(base.GIT_CONFIG_COUNT ?? 0) || 0;
	return {
		HUDSON_HELPER_SOCKET: helperSocketPath(runnerSocket, threadId),
		GIT_CONFIG_COUNT: String(index + 2),
		[`GIT_CONFIG_KEY_${index}`]: "credential.helper",
		[`GIT_CONFIG_VALUE_${index}`]: "",
		[`GIT_CONFIG_KEY_${index + 1}`]: "credential.helper",
		[`GIT_CONFIG_VALUE_${index + 1}`]: `!${self}`,
	};
};

export const mountHelperSocket: RunnerPortMount = (context) => {
	const access = context.broker;
	if (!access?.runnerSocket) return {};
	const path = helperSocketPath(access.runnerSocket, access.threadId);
	const answer = (raw: string) =>
		Effect.gen(function* () {
			const request = yield* Schema.decodeUnknownEffect(
				Schema.fromJsonString(GitCredentialRequest),
			)(raw);
			const broker = runnerBroker(context);
			if (!broker) return { unavailable: true };
			const reply = yield* broker.call("git_credential", "git.credential", {
				threadId: access.threadId,
				host: request.host,
				path: request.path ?? "",
			});
			return yield* Schema.decodeUnknownEffect(BpGitCredentialResult)(reply.result);
		}).pipe(Effect.orElseSucceed(() => ({ unavailable: true }) as const));
	const serve = (socket: Socket) => {
		let buffered = "";
		socket.setEncoding("utf8");
		socket.on("error", () => socket.destroy());
		socket.on("data", (chunk: string) => {
			buffered += chunk;
			if (buffered.length > MAX_REQUEST_BYTES) return socket.destroy();
			const newline = buffered.indexOf("\n");
			if (newline < 0) return;
			socket.pause();
			void Effect.runPromise(answer(buffered.slice(0, newline))).then((result) =>
				socket.end(`${JSON.stringify(result)}\n`),
			);
		});
	};
	const server = createServer(serve);
	if (existsSync(path)) unlinkSync(path);
	server.listen(path, () => chmodSync(path, 0o600));
	server.unref();
	Effect.runSync(
		Scope.addFinalizer(
			access.scope,
			Effect.sync(() => {
				server.close();
				if (existsSync(path)) unlinkSync(path);
			}),
		),
	);
	return {};
};
