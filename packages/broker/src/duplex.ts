export interface DuplexEndpoint {
	readonly write: (chunk: Uint8Array<ArrayBuffer>) => void;
	readonly onData: (handler: (chunk: Uint8Array<ArrayBuffer>) => void) => () => void;
	readonly onClose: (handler: () => void) => () => void;
	readonly close: () => void;
}

export function makeInMemoryDuplexPair(): {
	readonly client: DuplexEndpoint;
	readonly server: DuplexEndpoint;
} {
	const clientDataHandlers = new Set<(chunk: Uint8Array<ArrayBuffer>) => void>();
	const serverDataHandlers = new Set<(chunk: Uint8Array<ArrayBuffer>) => void>();
	const clientCloseHandlers = new Set<() => void>();
	const serverCloseHandlers = new Set<() => void>();
	let closed = false;

	const closeBoth = () => {
		if (closed) return;
		closed = true;
		for (const fn of clientCloseHandlers) fn();
		for (const fn of serverCloseHandlers) fn();
	};

	const makeEnd = (
		peerData: Set<(chunk: Uint8Array<ArrayBuffer>) => void>,
		ownData: Set<(chunk: Uint8Array<ArrayBuffer>) => void>,
		ownClose: Set<() => void>,
	): DuplexEndpoint => ({
		write: (chunk) => {
			if (closed) return;
			const copy = new Uint8Array(new ArrayBuffer(chunk.byteLength));
			copy.set(chunk);
			queueMicrotask(() => {
				if (closed) return;
				for (const fn of peerData) fn(copy);
			});
		},
		onData: (handler) => {
			ownData.add(handler);
			return () => {
				ownData.delete(handler);
			};
		},
		onClose: (handler) => {
			ownClose.add(handler);
			return () => {
				ownClose.delete(handler);
			};
		},
		close: closeBoth,
	});

	return {
		client: makeEnd(serverDataHandlers, clientDataHandlers, clientCloseHandlers),
		server: makeEnd(clientDataHandlers, serverDataHandlers, serverCloseHandlers),
	};
}
