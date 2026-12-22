import { randomBytes, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	constants as fsConstants,
	fstatSync,
	mkdirSync,
	openSync,
	unlinkSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { helperSocketPath } from "@hudson/host/layout";
import { createPeerInspector, verifyLocalPeerPid } from "@hudson/host/session";
import { BpGitCredentialResult } from "@hudson/protocol/bp";
import { derivedKey } from "@hudson/protocol/crypto";
import { SecretHandleId } from "@hudson/protocol/ids";
import { CROCKFORD_ULID } from "@hudson/shared/identity";
import type { RedactorService } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { runnerBroker } from "./broker.ts";
import type { RunnerPortMount } from "./context.ts";

const MAX_REQUEST_BYTES = 16 * 1024;
const HOST = /^[A-Za-z0-9.-]{1,253}(?::\d{1,5})?$/u;
const RFC32 = "abcdefghijklmnopqrstuvwxyz234567";

const GitCredentialRequest = Schema.Struct({
	op: Schema.Literal("git.credential"),
	token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
	host: Schema.String.check(Schema.isPattern(HOST)),
	path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
});

interface HelperRuntimeConfig {
	readonly token?: string;
	readonly redactor?: RedactorService;
}

const helperTokensBySocket = new Map<string, string>();
const scopeConfigs = new WeakMap<Scope.Scope, HelperRuntimeConfig>();

export function createHelperBearerToken(): string {
	return randomBytes(32).toString("hex");
}

export function configureHelperMount(scope: Scope.Scope, config: HelperRuntimeConfig): void {
	scopeConfigs.set(scope, config);
}

export function ensureVerifiedPrivateDirSync(dir: string, onUnsafe: (msg: string) => Error): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const fd = openSync(dir, fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW);
	try {
		const st = fstatSync(fd);
		const uid = process.getuid?.();
		if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) {
			throw onUnsafe(`Unsafe directory ownership for ${dir}`);
		}
		if ((st.mode & 0o077) !== 0) fchmodSync(fd, 0o700);
	} finally {
		closeSync(fd);
	}
}

export function deriveCredentialHandleId(host: string, value: string): SecretHandleId {
	const seed = derivedKey("hudson.helper.credential.v1", host, value);
	let out = "sh_";
	for (let i = 0; i < seed.length; i++) {
		const idx = RFC32.indexOf(seed.charAt(i));
		const mapped = idx < 0 ? 0 : i === 0 ? idx & 7 : idx;
		out += CROCKFORD_ULID.charAt(mapped);
	}
	return Schema.decodeUnknownSync(SecretHandleId)(out);
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
	const left = Buffer.from(provided, "utf8");
	const right = Buffer.from(expected, "utf8");
	return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export const helperCommandEnv = (
	runnerSocket: string | undefined,
	threadId: string,
	base: Readonly<Record<string, string>>,
	helperToken?: string,
): Readonly<Record<string, string>> => {
	if (!runnerSocket) return {};
	const socketPath = helperSocketPath(runnerSocket, threadId);
	const token =
		helperToken ??
		helperTokensBySocket.get(socketPath) ??
		(() => {
			const created = createHelperBearerToken();
			helperTokensBySocket.set(socketPath, created);
			return created;
		})();
	if (helperToken !== undefined) {
		helperTokensBySocket.set(socketPath, helperToken);
	}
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
		HUDSON_HELPER_SOCKET: socketPath,
		HUDSON_HELPER_TOKEN: token,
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
	const scopeCfg = scopeConfigs.get(access.scope);
	const expectedToken =
		scopeCfg?.token ??
		helperTokensBySocket.get(path) ??
		(() => {
			const created = createHelperBearerToken();
			helperTokensBySocket.set(path, created);
			return created;
		})();
	const redactor = scopeCfg?.redactor;
	const peerInspector = createPeerInspector();
	const expectedUid = process.getuid?.() ?? 0;

	const answer = (raw: string) =>
		Effect.gen(function* () {
			const request = yield* Schema.decodeUnknownEffect(
				Schema.fromJsonString(GitCredentialRequest),
			)(raw);
			if (!constantTimeTokenMatch(request.token, expectedToken)) {
				return { unavailable: true } as const;
			}
			const broker = runnerBroker(context);
			if (!broker) return { unavailable: true } as const;
			const reply = yield* broker.call("git_credential", "git.credential", {
				threadId: access.threadId,
				host: request.host,
				path: request.path ?? "",
			});
			const parsed = yield* Schema.decodeUnknownEffect(BpGitCredentialResult)(reply.result);
			if (
				"username" in parsed &&
				redactor !== undefined &&
				typeof parsed.password === "string" &&
				parsed.password.length > 0
			) {
				yield* redactor
					.register(
						deriveCredentialHandleId(request.host, parsed.password),
						Redacted.make(parsed.password),
					)
					.pipe(Effect.ignore);
			}
			return parsed;
		}).pipe(Effect.orElseSucceed(() => ({ unavailable: true }) as const));

	const verifyPeer = (socket: Socket): boolean => {
		const fd = (socket as { readonly _handle?: { readonly fd?: number } })._handle?.fd;
		const creds = peerInspector.inspectPeerCredentials?.(fd);
		if (process.platform === "darwin" || process.platform === "linux") {
			if (creds === null || creds === undefined) return false;
			if (creds.uid !== expectedUid) return false;
			return creds.pid !== null && verifyLocalPeerPid(creds.pid);
		}
		const uid = creds !== undefined ? (creds?.uid ?? null) : peerInspector.inspectPeerUid(fd);
		return uid === null || uid === expectedUid;
	};

	const serve = (socket: Socket) => {
		if (!verifyPeer(socket)) {
			socket.destroy();
			return;
		}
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
				helperTokensBySocket.delete(path);
				server.close();
				if (existsSync(path)) unlinkSync(path);
			}),
		),
	);
	return {};
};
