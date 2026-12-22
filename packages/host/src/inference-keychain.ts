import { join } from "node:path";
import { makeProtectedSessionStore } from "@hudson/inference/credstore";
import { SessionId } from "@hudson/protocol";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { HostStoreWorkerService } from "./store.ts";

export function openHostInferenceSessionStore(
	store: HostStoreWorkerService,
	home: string,
	hostId: string,
	sessionBackend?: "private-files" | "keychain",
) {
	const isEphemeralHome =
		home.startsWith("/tmp/") ||
		home.startsWith("/private/tmp/") ||
		home.startsWith("/var/folders/") ||
		home.startsWith("/private/var/folders/");
	const useKeychain =
		sessionBackend === "keychain" ||
		(sessionBackend !== "private-files" &&
			process.env.HUDSON_INFERENCE_KEYCHAIN !== "0" &&
			!isEphemeralHome &&
			typeof (Bun as { readonly secrets?: unknown }).secrets === "object");

	if (!useKeychain) {
		return makeProtectedSessionStore({
			mode: "private-files",
			directory: join(home, "inference", "sessions"),
			stopAt: home,
			useProcessLock: false,
		});
	}

	const knownSessions = () =>
		store
			.read((tx) =>
				tx.all<{ readonly ref: string | null }>(
					"SELECT json_extract(value_json, '$.sessionRef') AS ref FROM kv WHERE key LIKE 'inference_profile:%'",
				),
			)
			.pipe(
				Effect.map((rows) =>
					rows
						.map((row) => row.ref)
						.filter((ref): ref is typeof SessionId.Type => Schema.is(SessionId)(ref)),
				),
				Effect.orElseSucceed(() => [] as readonly (typeof SessionId.Type)[]),
			);

	return makeProtectedSessionStore({
		mode: "keychain",
		keychainService: `hudson.inference.session.${hostId}`,
		knownSessions,
	});
}
