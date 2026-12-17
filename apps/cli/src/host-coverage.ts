import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { startCoverageReporter } from "@hudson/broker/coverage-reporter";
import {
	type ConnectorCoverageObservation,
	makeExecutiveConnectors,
	refreshExecutiveConnectorCoverage,
} from "@hudson/broker/executive-connectors/configured";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { createRedactor, scrubHomePaths } from "@hudson/telemetry/redact";
import * as Effect from "effect/Effect";

const CONNECTOR_REFRESH_MS = 300_000;
const CONNECTOR_RETRY_MS = 5_000;

interface HostCoverageObservation {
	readonly kind: ConnectorCoverageObservation["kind"] | "mcp.silent";
	readonly name: string;
	readonly available: boolean;
	readonly observedAt: number;
	readonly scope?: string;
}

class CoverageTargetNotReady extends Error {}

const safeDiagnostic = (cause: unknown, ownerToken: string) => {
	const raw = cause instanceof Error ? cause.message : String(cause);
	const withoutToken = ownerToken.length > 0 ? raw.replaceAll(ownerToken, "[REDACTED]") : raw;
	return createRedactor().diagnostic(scrubHomePaths(withoutToken));
};

export const deliverHostCoverage = (
	home: string,
	accounts: readonly string[],
	observation: HostCoverageObservation,
) => {
	let ownerToken = "";
	return Effect.tryPromise({
		try: async () => {
			if (accounts.length === 0)
				throw new CoverageTargetNotReady(
					"This host belongs to no account to report coverage to yet.",
				);
			const discoveryPath = join(home, "daemon.json");
			if (!existsSync(discoveryPath))
				throw new CoverageTargetNotReady("The daemon has not published its owner socket yet.");
			const discovery = JSON.parse(readFileSync(discoveryPath, "utf8")) as {
				readonly hostId?: unknown;
				readonly ownerSock?: unknown;
				readonly ownerToken?: unknown;
			};
			if (
				typeof discovery.hostId !== "string" ||
				!discovery.hostId ||
				typeof discovery.ownerSock !== "string" ||
				typeof discovery.ownerToken !== "string"
			)
				throw new CoverageTargetNotReady("The daemon has not published its owner socket yet.");
			ownerToken = discovery.ownerToken;
			const call = openOwnerSocket({
				ownerSock: discovery.ownerSock,
				ownerToken: discovery.ownerToken,
			});
			for (const account of accounts)
				await call("account.coverage.observe", {
					account,
					host: discovery.hostId,
					kind: observation.kind,
					name: observation.name,
					available: observation.available,
					observedAt: observation.observedAt,
				});
		},
		catch: (cause) =>
			cause instanceof CoverageTargetNotReady
				? cause
				: new Error(safeDiagnostic(cause, ownerToken)),
	});
};

export const reportingFirstFailure = <O extends HostCoverageObservation>(
	label: string,
	deliver: (observation: O) => Effect.Effect<void, Error>,
	stderr: (chunk: string) => void = (chunk) => process.stderr.write(chunk),
) => {
	const failing = new Map<string, string>();
	return (observation: O) => {
		const key = JSON.stringify([observation.scope ?? "", observation.kind, observation.name]);
		return deliver(observation).pipe(
			Effect.tap(() => Effect.sync(() => failing.delete(key))),
			Effect.tapError((error) =>
				Effect.sync(() => {
					if (error instanceof CoverageTargetNotReady || failing.get(key) === error.message) return;
					failing.set(key, error.message);
					stderr(`${label} coverage report failed: ${error.message}\n`);
				}),
			),
		);
	};
};

export const startExecutiveConnectors = (
	home: string,
	account: string | undefined,
	refreshMs = CONNECTOR_REFRESH_MS,
) =>
	Effect.gen(function* () {
		const report = yield* startCoverageReporter<ConnectorCoverageObservation>(
			reportingFirstFailure("connector", (observation) =>
				deliverHostCoverage(
					home,
					observation.scope.startsWith("acct_") ? [observation.scope] : account ? [account] : [],
					observation,
				),
			),
			Math.min(CONNECTOR_RETRY_MS, refreshMs),
		);
		const connectors = makeExecutiveConnectors(home, {
			onCoverage: (observation) => Effect.runSync(report(observation)),
		});
		yield* Effect.forkScoped(
			Effect.forever(
				refreshExecutiveConnectorCoverage(home, connectors).pipe(
					Effect.andThen(Effect.sleep(refreshMs)),
				),
			),
		);
		return connectors;
	});
