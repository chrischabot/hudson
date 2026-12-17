// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/background/serial.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
export function serialQueue() {
	let queue: Promise<unknown> = Promise.resolve();
	return <T>(run: () => Promise<T>): Promise<T> => {
		const next = queue.then(run, run);
		queue = next.catch(() => undefined);
		return next;
	};
}
