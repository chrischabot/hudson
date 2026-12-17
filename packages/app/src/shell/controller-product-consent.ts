import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type { ShellControllerRuntime } from "./controller-context.ts";
import { decodeStrictSspParams } from "./ssp-helpers.ts";

interface ProductChoice {
	readonly usage: boolean;
	readonly crashes: boolean;
}

export function createProductConsent(runtime: ShellControllerRuntime) {
	const { services, receipts, state, notify, nextIntentId, flushOutbox } = runtime;

	const knownHosts = () => [
		...new Set([
			...state.workspace.hosts.map((item) => item.host.hostId),
			...Array.from(state.workspace.directory.hosts.values(), (host) => host.hostId),
		]),
	];

	const apply = (hostIds: readonly string[], choice: ProductChoice) =>
		Effect.forEach(
			hostIds,
			(hostId) =>
				Effect.gen(function* () {
					const payload = yield* decodeStrictSspParams("host.settings.set", {
						settings: {
							"telemetry.product.usage": choice.usage,
							"telemetry.product.crashes": choice.crashes,
						},
					});
					yield* receipts.submitDurableIntent({
						clientIntentId: nextIntentId(`product-telemetry-${hostId}`),
						hostId,
						threadId: null,
						operationKind: "mutation",
						targetKey: `host.settings.set:${hostId}`,
						payload,
					});
				}),
			{ discard: true },
		);

	const setProductTelemetry = (choice: ProductChoice) =>
		Effect.gen(function* () {
			const hosts = knownHosts();
			state.workspace = {
				...state.workspace,
				settings: {
					...state.workspace.settings,
					productUsage: choice.usage,
					productCrashes: choice.crashes,
				},
			};
			notify();
			yield* services.devicePrefs.save({
				productTelemetry: { usage: choice.usage, crashes: choice.crashes, hosts },
			});
			yield* apply(hosts, choice);
			yield* flushOutbox;
		});

	const offerToNewHosts = Effect.gen(function* () {
		const prefs = yield* SubscriptionRef.get(services.devicePrefs.prefs);
		const chosen = prefs.productTelemetry;
		if (chosen === null) return;
		const fresh = knownHosts().filter((hostId) => !chosen.hosts.includes(hostId));
		if (fresh.length === 0) return;
		yield* services.devicePrefs.save({
			productTelemetry: { ...chosen, hosts: [...chosen.hosts, ...fresh] },
		});
		yield* apply(fresh, chosen);
		yield* flushOutbox;
	});

	return { setProductTelemetry, offerToNewHosts };
}
