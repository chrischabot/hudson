import { chmod, mkdir, unlink } from "node:fs/promises";
import { createServer, type Server as NetServer } from "node:net";
import { join } from "node:path";
import { isSubscriptionToken } from "@hudson/inference/types";
import { hexEncode, randomBytes } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { DriverFault } from "../types.ts";

export function classifyCodexFault(detail: string): DriverFault {
	const lower = detail.toLowerCase();
	if (lower.includes("401") || lower.includes("unauthorized") || lower.includes("auth")) {
		return new DriverFault({
			harness: "codex",
			code: "auth_required",
			recoverable: true,
			cta: "reauthenticate",
			message: detail,
		});
	}
	if (lower.includes("quota") || lower.includes("rate limit") || lower.includes("429")) {
		return new DriverFault({
			harness: "codex",
			code: "quota_exceeded",
			recoverable: true,
			cta: "switch_to_native",
			message: detail,
		});
	}
	return new DriverFault({
		harness: "codex",
		code: "cli_crashed",
		recoverable: true,
		cta: "resume",
		message: detail,
	});
}

export function acquireCodexTokenSocket(
	baseDir: string,
	fetchToken: () => Effect.Effect<
		{ readonly accessToken: string; readonly expiresAtMs: number },
		DriverFault
	>,
): Effect.Effect<
	{ readonly socketPath: string; readonly invalidateCache: () => void },
	DriverFault,
	Scope.Scope
> {
	return Effect.acquireRelease(
		Effect.gen(function* () {
			yield* Effect.tryPromise({
				try: () => mkdir(baseDir, { recursive: true, mode: 0o700 }),
				catch: (error) =>
					new DriverFault({
						harness: "codex",
						code: "cli_crashed",
						recoverable: true,
						message: `Failed to create token socket directory: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});
			const socketPath = join(baseDir, `codex-token-${hexEncode(randomBytes(8))}.sock`);
			let cachedToken: { readonly accessToken: string; readonly expiresAtMs: number } | undefined;
			const services = yield* Effect.context<never>();

			const server = yield* Effect.tryPromise({
				try: () =>
					new Promise<NetServer>((resolveServer, rejectServer) => {
						const srv = createServer((socket) => {
							void Effect.runPromise(
								Effect.gen(function* () {
									const token =
										cachedToken && cachedToken.expiresAtMs > Date.now() + 60000
											? cachedToken
											: yield* fetchToken();
									if (!isSubscriptionToken(token.accessToken) || token.expiresAtMs <= Date.now())
										return yield* new DriverFault({
											harness: "codex",
											code: "auth_required",
											recoverable: false,
											message: "Invalid subscription token.",
										});
									cachedToken = token;
									socket.end(`${JSON.stringify({ access_token: token.accessToken })}\n`);
								}).pipe(
									Effect.provide(services),
									Effect.catch(() =>
										Effect.sync(() => {
											socket.destroy();
										}),
									),
								),
							);
						});
						srv.once("error", rejectServer);
						srv.listen(socketPath, () => {
							void chmod(socketPath, 0o600)
								.then(() => resolveServer(srv))
								.catch(rejectServer);
						});
					}),
				catch: (error) =>
					new DriverFault({
						harness: "codex",
						code: "cli_crashed",
						recoverable: true,
						message: `Failed to start Codex token socket: ${error instanceof Error ? error.message : String(error)}`,
					}),
			});

			return {
				socketPath,
				server,
				invalidateCache: () => {
					cachedToken = undefined;
				},
			};
		}),
		({ socketPath, server }) =>
			Effect.promise(
				() =>
					new Promise<void>((done) => {
						server.close(() => done());
					}),
			).pipe(Effect.ensuring(Effect.promise(() => unlink(socketPath).catch(() => {})))),
	).pipe(Effect.map(({ socketPath, invalidateCache }) => ({ socketPath, invalidateCache })));
}

export function codexSandboxMode(
	accessLevel: "sealed" | "workspace" | "full",
): "danger-full-access" | "workspace-write" {
	return accessLevel === "full" ? "danger-full-access" : "workspace-write";
}

export function codexSandboxPolicy(
	accessLevel: "sealed" | "workspace" | "full",
	cwd: string,
	containerHost: boolean,
): Record<string, unknown> {
	if (accessLevel === "sealed") {
		if (!containerHost) {
			throw new DriverFault({
				harness: "codex",
				code: "sandbox_unavailable",
				recoverable: false,
				message: "Codex sealed access requires a Container host",
			});
		}
		return { type: "externalSandbox", networkAccess: false };
	}
	if (accessLevel === "full") {
		return { type: "dangerFullAccess" };
	}
	return {
		type: "workspaceWrite",
		writableRoots: [cwd],
		excludeSlashTmp: true,
		excludeTmpdirEnvVar: true,
		networkAccess: true,
	};
}

export function codexApprovalPolicy(
	accessLevel: "sealed" | "workspace" | "full",
): Record<string, unknown> {
	if (accessLevel === "full") {
		return {
			granular: {
				mcp_elicitations: true,
				sandbox_approval: false,
				rules: false,
			},
		};
	}
	return {
		granular: {
			mcp_elicitations: true,
			sandbox_approval: true,
			rules: true,
		},
	};
}
