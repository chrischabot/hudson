import type { RingQueue } from "@hudson/shared/ring";
export interface SocketWriteState {
	readonly pendingWrites: RingQueue<Uint8Array<ArrayBuffer>>;
	pendingOffset: number;
	queuedBytes: number;
	closed: boolean;
}
export function flushSocketWrites<S extends SocketWriteState>(socket: Bun.Socket<S>): void {
	const data = socket.data;
	while (!data.pendingWrites.empty) {
		const head = data.pendingWrites.peek();
		if (!head) break;
		const view = data.pendingOffset === 0 ? head : head.subarray(data.pendingOffset);
		const written = socket.write(view);
		if (written <= 0) return;
		data.queuedBytes = Math.max(0, data.queuedBytes - written);
		if (written < view.byteLength) {
			data.pendingOffset += written;
			return;
		}
		data.pendingWrites.shift();
		data.pendingOffset = 0;
	}
}

export function writeControlFrame<S extends SocketWriteState>(
	socket: Bun.Socket<S>,
	bytes: Uint8Array<ArrayBuffer> | string,
): void {
	const frame = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
	const data = socket.data;
	if (data.closed) return;
	if (data.pendingWrites.empty) {
		const written = Math.max(0, socket.write(frame));
		if (written === frame.byteLength) return;
		const remaining = frame.byteLength - written;
		data.pendingWrites.push(frame);
		data.pendingOffset = written;
		data.queuedBytes += remaining;
		return;
	}
	data.pendingWrites.push(frame);
	data.queuedBytes += frame.byteLength;
	flushSocketWrites(socket);
}
