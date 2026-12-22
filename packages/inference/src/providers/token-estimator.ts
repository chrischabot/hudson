import { sha256Hex } from "@hudson/protocol/canonical";
import type { InferenceMessage } from "../types.ts";
import { textEncoder } from "./common.ts";

export const BYTES_PER_ESTIMATED_TOKEN = 4;

const ENCRYPTED_REASONING_OVERHEAD_BYTES = 650;

export const HIGH_DETAIL_IMAGE_ESTIMATED_TOKENS = 4_096;

export const MIN_CALIBRATION_RATIO = 1.0;

export const MAX_CALIBRATION_RATIO = 2.5;

export const TOKEN_ESTIMATOR_GROUP_SIZE = 32;

export function estimateEncryptedReasoningTokens(encodedLength: number): number {
	if (!Number.isFinite(encodedLength) || encodedLength <= 0) return 0;
	const decodedBytes = Math.floor((encodedLength * 3) / 4);
	return Math.ceil(
		Math.max(0, decodedBytes - ENCRYPTED_REASONING_OVERHEAD_BYTES) / BYTES_PER_ESTIMATED_TOKEN,
	);
}

export function estimatePastEncryptedReasoningTokens(
	messages: readonly InferenceMessage[],
	options?: { readonly reasoningIncluded?: boolean },
): number {
	if (options?.reasoningIncluded) return 0;
	let lastUserIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			lastUserIndex = i;
			break;
		}
	}
	if (lastUserIndex <= 0) return 0;
	let total = 0;
	for (let i = 0; i < lastUserIndex; i++) {
		const msg = messages[i];
		if (!msg || typeof msg.content === "string") continue;
		for (const part of msg.content) {
			if (part.type === "reasoning" && part.encryptedContent !== undefined) {
				total += estimateEncryptedReasoningTokens(part.encryptedContent.length);
			}
		}
	}
	return total;
}

export interface TokenEstimateFrame {
	readonly model: string;
	readonly prefixEpoch: number;
	readonly bytes: number;
	readonly sectionDigests: Readonly<Record<string, string>>;
	readonly groupDigests: readonly string[];
	readonly tailItemDigests: readonly string[];
	readonly itemCount: number;
}

export interface TokenEstimateObservation {
	readonly frame: TokenEstimateFrame;
	readonly actualInputTokens: number;
	readonly aborted?: boolean;
}

export interface TokenEstimateResult {
	readonly estimatedTokens: number;
	readonly reusedPrefix: boolean;
	readonly calibrationRatio: number;
	readonly byteDelta: number;
}

export function clampCalibrationRatio(ratio: number): number {
	if (!Number.isFinite(ratio)) return MIN_CALIBRATION_RATIO;
	return Math.min(MAX_CALIBRATION_RATIO, Math.max(MIN_CALIBRATION_RATIO, ratio));
}

export function calibrateTokenRatio(bytes: number, actualInputTokens: number): number {
	if (
		!Number.isFinite(bytes) ||
		bytes <= 0 ||
		!Number.isFinite(actualInputTokens) ||
		actualInputTokens <= 0
	) {
		return MIN_CALIBRATION_RATIO;
	}
	const rawEstimate = bytes / BYTES_PER_ESTIMATED_TOKEN;
	return clampCalibrationRatio(actualInputTokens / rawEstimate);
}

export function hashItemGroups(
	items: readonly unknown[],
	groupSize: number = TOKEN_ESTIMATOR_GROUP_SIZE,
): {
	readonly groupDigests: readonly string[];
	readonly tailItemDigests: readonly string[];
} {
	const fullGroups = Math.floor(items.length / groupSize);
	const groupDigests: string[] = [];
	for (let g = 0; g < fullGroups; g++) {
		const start = g * groupSize;
		const slice = items.slice(start, start + groupSize);
		groupDigests.push(sha256Hex(textEncoder.encode(JSON.stringify(slice))));
	}
	const tailStart = fullGroups * groupSize;
	const tailItemDigests: string[] = [];
	for (let i = tailStart; i < items.length; i++) {
		tailItemDigests.push(sha256Hex(textEncoder.encode(JSON.stringify(items[i]))));
	}
	return { groupDigests, tailItemDigests };
}

export function buildTokenEstimateFrame(
	model: string,
	prefixEpoch: number,
	payload: Record<string, unknown>,
	items: readonly unknown[],
): TokenEstimateFrame {
	const serialized = JSON.stringify(payload);
	const bytes = textEncoder.encode(serialized).byteLength;
	const sectionDigests: Record<string, string> = {};
	for (const key of [
		"instructions",
		"tools",
		"tool_choice",
		"reasoning",
		"text",
		"service_tier",
	] as const) {
		if (payload[key] !== undefined) {
			sectionDigests[key] = sha256Hex(textEncoder.encode(JSON.stringify(payload[key])));
		}
	}
	const { groupDigests, tailItemDigests } = hashItemGroups(items, TOKEN_ESTIMATOR_GROUP_SIZE);
	return {
		model,
		prefixEpoch,
		bytes,
		sectionDigests,
		groupDigests,
		tailItemDigests,
		itemCount: items.length,
	};
}

export function isStableEstimatorPrefix(
	previous: TokenEstimateFrame,
	next: TokenEstimateFrame,
): boolean {
	if (previous.model !== next.model) return false;
	if (previous.prefixEpoch !== next.prefixEpoch) return false;
	if (previous.bytes > next.bytes) return false;
	if (previous.itemCount > next.itemCount) return false;

	const prevKeys = Object.keys(previous.sectionDigests);
	const nextKeys = Object.keys(next.sectionDigests);
	if (prevKeys.length !== nextKeys.length) return false;
	for (const key of prevKeys) {
		if (previous.sectionDigests[key] !== next.sectionDigests[key]) return false;
	}

	if (previous.groupDigests.length > next.groupDigests.length) return false;
	for (let i = 0; i < previous.groupDigests.length; i++) {
		if (previous.groupDigests[i] !== next.groupDigests[i]) return false;
	}

	if (previous.tailItemDigests.length > 0) {
		if (previous.groupDigests.length === next.groupDigests.length) {
			if (previous.tailItemDigests.length > next.tailItemDigests.length) return false;
			for (let i = 0; i < previous.tailItemDigests.length; i++) {
				if (previous.tailItemDigests[i] !== next.tailItemDigests[i]) return false;
			}
		} else {
			return false;
		}
	}

	return true;
}

export class TokenEstimator {
	private calibrationRatio: number;
	private lastObservation: TokenEstimateObservation | undefined;
	private lastItems: readonly unknown[] = [];

	constructor(initialRatio: number = MIN_CALIBRATION_RATIO) {
		this.calibrationRatio = clampCalibrationRatio(initialRatio);
	}

	get ratio(): number {
		return this.calibrationRatio;
	}

	recordUsage(
		frame: TokenEstimateFrame,
		actualInputTokens: number,
		options?: { readonly aborted?: boolean; readonly items?: readonly unknown[] },
	): number {
		if (!options?.aborted && actualInputTokens > 0 && frame.bytes > 0) {
			this.calibrationRatio = calibrateTokenRatio(frame.bytes, actualInputTokens);
			this.lastObservation = {
				frame,
				actualInputTokens,
				aborted: false,
			};
			this.lastItems = options?.items ? [...options.items] : [];
		} else if (options?.aborted) {
			this.lastObservation = undefined;
			this.lastItems = [];
		}
		return this.calibrationRatio;
	}

	estimate(frame: TokenEstimateFrame, items?: readonly unknown[]): TokenEstimateResult {
		const prev = this.lastObservation;
		if (prev && !prev.aborted && prev.actualInputTokens > 0) {
			let compatible = isStableEstimatorPrefix(prev.frame, frame);
			if (
				!compatible &&
				items !== undefined &&
				prev.frame.model === frame.model &&
				prev.frame.prefixEpoch === frame.prefixEpoch &&
				prev.frame.bytes <= frame.bytes &&
				prev.frame.itemCount <= frame.itemCount &&
				prev.frame.tailItemDigests.length > 0 &&
				prev.frame.groupDigests.length < frame.groupDigests.length
			) {
				const prevKeys = Object.keys(prev.frame.sectionDigests);
				const nextKeys = Object.keys(frame.sectionDigests);
				const sectionsMatch =
					prevKeys.length === nextKeys.length &&
					prevKeys.every((k) => prev.frame.sectionDigests[k] === frame.sectionDigests[k]);
				const fullGroupsMatch = prev.frame.groupDigests.every(
					(d, idx) => frame.groupDigests[idx] === d,
				);
				if (sectionsMatch && fullGroupsMatch) {
					const tailStart = prev.frame.groupDigests.length * TOKEN_ESTIMATOR_GROUP_SIZE;
					let tailMatch = true;
					for (let i = 0; i < prev.frame.tailItemDigests.length; i++) {
						const candidateDigest = sha256Hex(
							textEncoder.encode(JSON.stringify(items[tailStart + i])),
						);
						if (candidateDigest !== prev.frame.tailItemDigests[i]) {
							tailMatch = false;
							break;
						}
					}
					compatible = tailMatch;
				}
			} else if (compatible && items !== undefined && this.lastItems.length > 0) {
				if (
					prev.frame.itemCount === this.lastItems.length &&
					items.length >= prev.frame.itemCount
				) {
					const boundaryGroupEnd = prev.frame.groupDigests.length * TOKEN_ESTIMATOR_GROUP_SIZE;
					for (let i = boundaryGroupEnd; i < prev.frame.itemCount; i++) {
						const expected = sha256Hex(textEncoder.encode(JSON.stringify(this.lastItems[i])));
						const actual = sha256Hex(textEncoder.encode(JSON.stringify(items[i])));
						if (expected !== actual) {
							compatible = false;
							break;
						}
					}
				}
			}

			if (compatible) {
				const byteDelta = frame.bytes - prev.frame.bytes;
				const deltaTokens = Math.ceil(
					(byteDelta * this.calibrationRatio) / BYTES_PER_ESTIMATED_TOKEN,
				);
				return {
					estimatedTokens: prev.actualInputTokens + deltaTokens,
					reusedPrefix: true,
					calibrationRatio: this.calibrationRatio,
					byteDelta,
				};
			}
		}

		return {
			estimatedTokens: Math.ceil((frame.bytes * this.calibrationRatio) / BYTES_PER_ESTIMATED_TOKEN),
			reusedPrefix: false,
			calibrationRatio: this.calibrationRatio,
			byteDelta: frame.bytes,
		};
	}

	reset(): void {
		this.lastObservation = undefined;
		this.lastItems = [];
	}
}
