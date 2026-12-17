import * as Data from "effect/Data";
import {
	type BodyEncoding,
	decodeEnvelope,
	decodeFlags,
	type Envelope,
	encodeEnvelopeWithPrefix,
	ProtocolCodecError,
	readEnvelopeHeader,
	type WireHeader,
} from "./codec.ts";
import {
	DEFAULT_MAX_ENCODED_BYTES,
	DEFAULT_WIRE_LIMITS,
	InvalidLimitsError,
	MAX_FRAME_PREFIX_BYTES,
	validateWireLimits,
	type WireLimits,
} from "./limits.ts";

type ProtocolFrameErrorReason =
	| "invalid_limit"
	| "invalid_frame_length"
	| "frame_limit_exceeded"
	| "stream_closed"
	| "truncated_frame"
	| "borrow_ended"
	| "json_line_exceeded"
	| "truncated_json_line";

export class ProtocolFrameError extends Data.TaggedError("ProtocolFrameError")<{
	readonly reason: ProtocolFrameErrorReason;
	readonly message: string;
	readonly limit?: number | undefined;
	readonly observedBytes?: number | undefined;
}> {}

interface RetainedFrame extends Disposable {
	readonly bytes: Uint8Array<ArrayBuffer>;
}

interface BorrowedFrame {
	readonly bytes: Uint8Array<ArrayBuffer>;
	retain(): RetainedFrame;
}

const EMPTY_BODY: Uint8Array<ArrayBuffer> = new Uint8Array(0);

function checkFrameLimit(limit: number): void {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_FRAME_PREFIX_BYTES) {
		throw new ProtocolFrameError({
			reason: "invalid_limit",
			message: `invalid frame limit: ${String(limit)}`,
			limit,
		});
	}
}

function writeUint32BE(target: Uint8Array, value: number): void {
	target[0] = (value >>> 24) & 0xff;
	target[1] = (value >>> 16) & 0xff;
	target[2] = (value >>> 8) & 0xff;
	target[3] = value & 0xff;
}

function readUint32BE(source: Uint8Array, offset: number): number {
	const b0 = source[offset] ?? 0;
	const b1 = source[offset + 1] ?? 0;
	const b2 = source[offset + 2] ?? 0;
	const b3 = source[offset + 3] ?? 0;
	return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

export function encodeFramedEnvelope(
	header: WireHeader,
	body?: Uint8Array,
	encoding: BodyEncoding = "none",
	limits: WireLimits = DEFAULT_WIRE_LIMITS,
	frameLimit = limits.maxEncodedBytes,
): Uint8Array<ArrayBuffer> {
	checkFrameLimit(frameLimit);
	const effectiveLimit = Math.min(frameLimit, limits.maxEncodedBytes);
	let frame: Uint8Array<ArrayBuffer>;
	try {
		frame = encodeEnvelopeWithPrefix(header, body, encoding, limits, 4, effectiveLimit);
	} catch (error) {
		if (
			error instanceof ProtocolCodecError &&
			error.reason === "encoded_limit_exceeded" &&
			frameLimit < limits.maxEncodedBytes &&
			(error.observedBytes === undefined || error.observedBytes <= limits.maxEncodedBytes)
		) {
			throw new ProtocolFrameError({
				reason: "frame_limit_exceeded",
				message: `framed envelope length ${String(error.observedBytes ?? "")} exceeds frame limit ${String(frameLimit)}`,
				limit: frameLimit,
				...(error.observedBytes !== undefined ? { observedBytes: error.observedBytes } : {}),
			});
		}
		throw error;
	}
	const length = frame.byteLength - 4;
	if (length < 1 || length > effectiveLimit) {
		throw new ProtocolFrameError({
			reason: length > effectiveLimit ? "frame_limit_exceeded" : "invalid_frame_length",
			message: `framed envelope length ${String(length)} out of bounds for limit ${String(effectiveLimit)}`,
			limit: effectiveLimit,
			observedBytes: length,
		});
	}
	writeUint32BE(frame, length);
	return frame;
}

export class FrameDecoder {
	readonly #limit: number;
	#prefix: Uint8Array<ArrayBuffer> | undefined;
	#prefixSize = 0;
	#size = 0;
	#pending: Uint8Array<ArrayBuffer> | undefined;
	#spare: Uint8Array<ArrayBuffer> | undefined;
	#filled = 0;
	#closed = false;

	constructor(maxEncodedBytes = DEFAULT_MAX_ENCODED_BYTES) {
		checkFrameLimit(maxEncodedBytes);
		this.#limit = maxEncodedBytes;
	}

	push(chunk: Uint8Array<ArrayBuffer>, receive: (frame: Uint8Array<ArrayBuffer>) => void): void {
		this.#consume(chunk, receive, false, false);
	}

	pushFirst(
		chunk: Uint8Array<ArrayBuffer>,
		receive: (frame: Uint8Array<ArrayBuffer>) => void,
	): number {
		return this.#consume(chunk, receive, true, false);
	}

	pushBorrowed(chunk: Uint8Array<ArrayBuffer>, receive: (frame: BorrowedFrame) => void): void {
		this.#consume(chunk, (bytes, storage) => this.#borrow(bytes, storage, receive), false, true);
	}

	finish(): void {
		this.#closed = true;
		this.#spare = undefined;
		this.#pending = undefined;
		if (this.#prefixSize !== 0 || this.#size !== 0) {
			throw new ProtocolFrameError({
				reason: "truncated_frame",
				message: "truncated frame stream at EOF",
			});
		}
	}

	#takeStorage(size: number): Uint8Array<ArrayBuffer> {
		const spare = this.#spare;
		this.#spare = undefined;
		return spare !== undefined && spare.byteLength >= size ? spare : new Uint8Array(size);
	}

	#borrow(
		bytes: Uint8Array<ArrayBuffer>,
		storage: Uint8Array<ArrayBuffer> | undefined,
		receive: (frame: BorrowedFrame) => void,
	): void {
		let active = true;
		let references = 1;
		let retainedBytes = bytes;
		const release = () => {
			if (
				--references === 0 &&
				storage !== undefined &&
				!this.#closed &&
				(this.#spare === undefined || this.#spare.byteLength < storage.byteLength)
			) {
				this.#spare = storage;
			}
		};
		try {
			receive({
				bytes,
				retain: () => {
					if (!active) {
						throw new ProtocolFrameError({
							reason: "borrow_ended",
							message: "frame borrow lifetime has ended",
						});
					}
					if (storage === undefined) {
						storage = this.#takeStorage(bytes.byteLength);
						retainedBytes = storage.subarray(0, bytes.byteLength);
						retainedBytes.set(bytes);
					}
					references++;
					let held = true;
					return {
						bytes: retainedBytes,
						[Symbol.dispose]() {
							if (held) {
								held = false;
								release();
							}
						},
					};
				},
			});
		} finally {
			active = false;
			release();
		}
	}

	#consume(
		chunk: Uint8Array<ArrayBuffer>,
		receive: (frame: Uint8Array<ArrayBuffer>, storage?: Uint8Array<ArrayBuffer>) => void,
		first: boolean,
		borrowed: boolean,
	): number {
		if (this.#closed) {
			throw new ProtocolFrameError({ reason: "stream_closed", message: "frame stream closed" });
		}
		let offset = 0;
		const total = chunk.byteLength;
		while (offset < total) {
			if (this.#size === 0) {
				if (this.#prefixSize === 0 && total - offset >= 4) {
					this.#size = readUint32BE(chunk, offset);
					offset += 4;
				} else {
					if (this.#prefix === undefined) this.#prefix = new Uint8Array(4);
					const prefix = this.#prefix;
					const count = Math.min(4 - this.#prefixSize, total - offset);
					for (let i = 0; i < count; i++) {
						prefix[this.#prefixSize + i] = chunk[offset + i] ?? 0;
					}
					offset += count;
					this.#prefixSize += count;
					if (this.#prefixSize < 4) return offset;
					this.#prefixSize = 0;
					this.#size = readUint32BE(prefix, 0);
				}
				// invariant(02-memory-speed-and-profiling-architecture.md §3.1): validate frame length before allocating or buffering frame bytes
				if (this.#size === 0 || this.#size > this.#limit) {
					const observed = this.#size;
					this.#closed = true;
					this.#spare = undefined;
					this.#pending = undefined;
					this.#size = 0;
					throw new ProtocolFrameError({
						reason: observed > this.#limit ? "frame_limit_exceeded" : "invalid_frame_length",
						message:
							observed > this.#limit
								? `frame length ${String(observed)} exceeds limit ${String(this.#limit)}`
								: "frame length must be positive",
						limit: this.#limit,
						observedBytes: observed,
					});
				}
			}
			const count = Math.min(this.#size - this.#filled, total - offset);
			const part = chunk.subarray(offset, offset + count);
			offset += count;
			if (this.#pending === undefined && count === this.#size) {
				this.#size = 0;
				receive(part);
				if (first) return offset;
			} else if (count > 0) {
				this.#pending ??= borrowed ? this.#takeStorage(this.#size) : new Uint8Array(this.#size);
				this.#pending.set(part, this.#filled);
				this.#filled += count;
				if (this.#filled === this.#size) {
					const storage = this.#pending;
					const complete =
						storage.byteLength === this.#size
							? storage
							: borrowed
								? storage.subarray(0, this.#size)
								: storage.slice(0, this.#size);
					this.#pending = undefined;
					this.#size = 0;
					this.#filled = 0;
					receive(complete, storage);
					if (first) return offset;
				}
			}
		}
		return offset;
	}
}

type EnvelopeReadStage = "prefix" | "flags" | "varint" | "header" | "body";

export class FramedEnvelopeDecoder {
	readonly #limits: WireLimits;
	readonly #frameLimit: number;
	#stage: EnvelopeReadStage = "prefix";
	#prefix: Uint8Array<ArrayBuffer> | undefined;
	#prefixSize = 0;
	#remainingFrame = 0;
	#encoding: BodyEncoding = "none";
	#varintValue = 0;
	#varintScale = 1;
	#varintBytes = 0;
	#headerLen = 0;
	#headerFilled = 0;
	#headerPending: Uint8Array<ArrayBuffer> | undefined;
	#parsedHeader: WireHeader | undefined;
	#bodyLen = 0;
	#bodyFilled = 0;
	#bodyPending: Uint8Array<ArrayBuffer> | undefined;
	#closed = false;

	constructor(limits: WireLimits = DEFAULT_WIRE_LIMITS, frameLimit = limits.maxEncodedBytes) {
		try {
			validateWireLimits(limits);
		} catch (error) {
			throw new ProtocolFrameError({
				reason: "invalid_limit",
				message: error instanceof InvalidLimitsError ? error.message : "invalid wire limits",
			});
		}
		checkFrameLimit(frameLimit);
		this.#limits = limits;
		this.#frameLimit = Math.min(frameLimit, limits.maxEncodedBytes);
	}

	push(chunk: Uint8Array<ArrayBuffer>, receive: (envelope: Envelope) => void): void {
		this.#consume(chunk, receive, false);
	}

	pushFirst(chunk: Uint8Array<ArrayBuffer>, receive: (envelope: Envelope) => void): number {
		return this.#consume(chunk, receive, true);
	}

	finish(): void {
		this.#closed = true;
		const incomplete = this.#stage !== "prefix" || this.#prefixSize !== 0;
		this.#clearBuffers();
		if (incomplete) {
			throw new ProtocolFrameError({
				reason: "truncated_frame",
				message: "truncated framed envelope stream at EOF",
			});
		}
	}

	#clearBuffers(): void {
		this.#headerPending = undefined;
		this.#parsedHeader = undefined;
		this.#bodyPending = undefined;
	}

	#resetFrame(): void {
		this.#stage = "prefix";
		this.#prefixSize = 0;
		this.#remainingFrame = 0;
		this.#encoding = "none";
		this.#varintValue = 0;
		this.#varintScale = 1;
		this.#varintBytes = 0;
		this.#headerLen = 0;
		this.#headerFilled = 0;
		this.#headerPending = undefined;
		this.#parsedHeader = undefined;
		this.#bodyLen = 0;
		this.#bodyFilled = 0;
		this.#bodyPending = undefined;
	}

	#fail(error: ProtocolFrameError | ProtocolCodecError): never {
		this.#closed = true;
		this.#clearBuffers();
		throw error;
	}

	#consume(
		chunk: Uint8Array<ArrayBuffer>,
		receive: (envelope: Envelope) => void,
		first: boolean,
	): number {
		if (this.#closed) {
			throw new ProtocolFrameError({
				reason: "stream_closed",
				message: "framed envelope stream closed",
			});
		}
		let offset = 0;
		const total = chunk.byteLength;
		while (offset < total) {
			switch (this.#stage) {
				case "prefix": {
					if (this.#prefixSize === 0 && total - offset >= 4) {
						const frameLen = readUint32BE(chunk, offset);
						if (frameLen === 0 || frameLen > this.#frameLimit) {
							this.#fail(
								new ProtocolFrameError({
									reason:
										frameLen > this.#frameLimit ? "frame_limit_exceeded" : "invalid_frame_length",
									message:
										frameLen > this.#frameLimit
											? `frame length ${String(frameLen)} exceeds limit ${String(this.#frameLimit)}`
											: "frame length must be positive",
									limit: this.#frameLimit,
									observedBytes: frameLen,
								}),
							);
						}
						if (total - offset >= 4 + frameLen) {
							const frameSlice = chunk.subarray(offset + 4, offset + 4 + frameLen);
							offset += 4 + frameLen;
							let envelope: Envelope;
							try {
								envelope = decodeEnvelope(frameSlice, this.#limits);
							} catch (error) {
								this.#fail(
									error instanceof ProtocolCodecError
										? error
										: new ProtocolCodecError({
												reason: "invalid_json",
												message: error instanceof Error ? error.message : String(error),
											}),
								);
							}
							receive(envelope);
							if (first) return offset;
							continue;
						}
						offset += 4;
						this.#remainingFrame = frameLen;
						this.#stage = "flags";
						continue;
					}
					if (this.#prefix === undefined) this.#prefix = new Uint8Array(4);
					const prefix = this.#prefix;
					const count = Math.min(4 - this.#prefixSize, total - offset);
					for (let i = 0; i < count; i++) {
						prefix[this.#prefixSize + i] = chunk[offset + i] ?? 0;
					}
					offset += count;
					this.#prefixSize += count;
					if (this.#prefixSize < 4) return offset;
					this.#prefixSize = 0;
					const frameLen = readUint32BE(prefix, 0);
					if (frameLen === 0 || frameLen > this.#frameLimit) {
						this.#fail(
							new ProtocolFrameError({
								reason:
									frameLen > this.#frameLimit ? "frame_limit_exceeded" : "invalid_frame_length",
								message:
									frameLen > this.#frameLimit
										? `frame length ${String(frameLen)} exceeds limit ${String(this.#frameLimit)}`
										: "frame length must be positive",
								limit: this.#frameLimit,
								observedBytes: frameLen,
							}),
						);
					}
					this.#remainingFrame = frameLen;
					this.#stage = "flags";
					continue;
				}
				case "flags": {
					const flagsByte = chunk[offset++] ?? 0;
					this.#remainingFrame -= 1;
					try {
						this.#encoding = decodeFlags(flagsByte);
					} catch (error) {
						this.#fail(
							error instanceof ProtocolCodecError
								? error
								: new ProtocolCodecError({
										reason: "invalid_flags",
										message: "invalid compression flags",
									}),
						);
					}
					this.#varintValue = 0;
					this.#varintScale = 1;
					this.#varintBytes = 0;
					this.#stage = "varint";
					continue;
				}
				case "varint": {
					if (this.#remainingFrame === 0) {
						this.#fail(
							new ProtocolCodecError({
								reason: "invalid_varint",
								message: "frame ended before header length varint completed",
							}),
						);
					}
					const byte = chunk[offset++] ?? 0;
					this.#remainingFrame -= 1;
					const index = this.#varintBytes;
					this.#varintBytes += 1;
					if (index === 4 && byte > 0x0f) {
						this.#fail(
							new ProtocolCodecError({
								reason: "invalid_varint",
								message: "varint header length exceeds 32-bit unsigned bound",
							}),
						);
					}
					this.#varintValue += (byte & 0x7f) * this.#varintScale;
					if ((byte & 0x80) === 0) {
						if (index > 0 && byte === 0) {
							this.#fail(
								new ProtocolCodecError({
									reason: "non_canonical_varint",
									message: "non-canonical varint header length",
								}),
							);
						}
						const headerLen = this.#varintValue;
						if (headerLen > this.#limits.maxHeaderBytes) {
							this.#fail(
								new ProtocolCodecError({
									reason: "header_limit_exceeded",
									message: `envelope header exceeds limit of ${String(this.#limits.maxHeaderBytes)} bytes`,
									limit: this.#limits.maxHeaderBytes,
									observedBytes: headerLen,
								}),
							);
						}
						if (headerLen > this.#remainingFrame) {
							this.#fail(
								new ProtocolCodecError({
									reason: "truncated_header",
									message: "declared envelope header length exceeds frame length",
								}),
							);
						}
						const bodyLen = this.#remainingFrame - headerLen;
						if (this.#encoding === "none" && bodyLen > this.#limits.maxDecodedBytes) {
							this.#fail(
								new ProtocolCodecError({
									reason: "decoded_limit_exceeded",
									message: `decoded envelope body exceeds limit of ${String(this.#limits.maxDecodedBytes)} bytes`,
									limit: this.#limits.maxDecodedBytes,
									observedBytes: bodyLen,
								}),
							);
						}
						this.#headerLen = headerLen;
						this.#headerFilled = 0;
						this.#bodyLen = bodyLen;
						this.#bodyFilled = 0;
						this.#stage = "header";
					} else {
						if (this.#varintBytes >= 5) {
							this.#fail(
								new ProtocolCodecError({
									reason: "invalid_varint",
									message: "varint header length exceeds 5 bytes",
								}),
							);
						}
						this.#varintScale *= 128;
					}
					continue;
				}
				case "header": {
					const needed = this.#headerLen - this.#headerFilled;
					if (needed === 0) {
						this.#fail(
							new ProtocolCodecError({ reason: "invalid_json", message: "empty envelope header" }),
						);
					}
					const count = Math.min(needed, total - offset);
					const part = chunk.subarray(offset, offset + count);
					offset += count;
					this.#remainingFrame -= count;
					let headerBytes: Uint8Array | undefined;
					if (this.#headerPending === undefined && count === this.#headerLen) {
						headerBytes = part;
					} else {
						this.#headerPending ??= new Uint8Array(this.#headerLen);
						this.#headerPending.set(part, this.#headerFilled);
						this.#headerFilled += count;
						if (this.#headerFilled === this.#headerLen) {
							headerBytes = this.#headerPending;
							this.#headerPending = undefined;
						}
					}
					if (headerBytes !== undefined) {
						try {
							this.#parsedHeader = readEnvelopeHeader(headerBytes);
						} catch (error) {
							this.#fail(
								error instanceof ProtocolCodecError
									? error
									: new ProtocolCodecError({
											reason: "invalid_json",
											message: error instanceof Error ? error.message : String(error),
										}),
							);
						}
						if (this.#bodyLen === 0) {
							const envelope: Envelope = {
								header: this.#parsedHeader,
								body: EMPTY_BODY,
								encoding: this.#encoding,
							};
							this.#resetFrame();
							receive(envelope);
							if (first) return offset;
						} else {
							this.#stage = "body";
						}
					}
					continue;
				}
				case "body": {
					const needed = this.#bodyLen - this.#bodyFilled;
					const count = Math.min(needed, total - offset);
					const part = chunk.subarray(offset, offset + count);
					offset += count;
					this.#remainingFrame -= count;
					let bodyBytes: Uint8Array<ArrayBuffer> | undefined;
					if (this.#bodyPending === undefined && count === this.#bodyLen) {
						bodyBytes = part;
					} else {
						this.#bodyPending ??= new Uint8Array(this.#bodyLen);
						this.#bodyPending.set(part, this.#bodyFilled);
						this.#bodyFilled += count;
						if (this.#bodyFilled === this.#bodyLen) {
							bodyBytes = this.#bodyPending;
							this.#bodyPending = undefined;
						}
					}
					if (bodyBytes !== undefined) {
						const header = this.#parsedHeader;
						const encoding = this.#encoding;
						this.#resetFrame();
						if (header !== undefined) {
							receive({ header, body: bodyBytes, encoding });
							if (first) return offset;
						}
					}
					continue;
				}
			}
		}
		return offset;
	}
}
