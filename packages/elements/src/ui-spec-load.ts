import { type HudsonUiSpec, HudsonUiSpecSchema } from "@hudson/shared/ui-spec-validation";
import * as Schema from "effect/Schema";

export function decodeHudsonUiSpec(raw: unknown): HudsonUiSpec | string {
	const decoded = Schema.decodeUnknownResult(HudsonUiSpecSchema)(raw);
	return decoded._tag === "Success" ? decoded.success : decoded.failure.message.slice(0, 600);
}

export type BodyLoader = (hash: string) => Promise<unknown>;

const bodyLoaders = new Map<string, BodyLoader>();
const readerWaiters = new Map<string, Set<(load: BodyLoader) => void>>();

export function registerBodyLoader(source: string, load: BodyLoader): () => void {
	bodyLoaders.set(source, load);
	const waiters = readerWaiters.get(source);
	readerWaiters.delete(source);
	for (const wake of waiters ?? []) wake(load);
	return () => {
		if (bodyLoaders.get(source) === load) bodyLoaders.delete(source);
	};
}

function awaitReader(source: string, signal: AbortSignal | undefined): Promise<BodyLoader> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason);
			return;
		}
		const waiters = readerWaiters.get(source) ?? new Set();
		readerWaiters.set(source, waiters);
		const onAbort = () => {
			waiters.delete(wake);
			if (waiters.size === 0 && readerWaiters.get(source) === waiters) readerWaiters.delete(source);
			reject(signal?.reason);
		};
		const wake = (load: BodyLoader) => {
			signal?.removeEventListener("abort", onAbort);
			resolve(load);
		};
		waiters.add(wake);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function loadBody(
	source: string,
	hash: string,
	signal?: AbortSignal,
): Promise<unknown> {
	const load = bodyLoaders.get(source) ?? (await awaitReader(source, signal));
	return load(hash);
}
