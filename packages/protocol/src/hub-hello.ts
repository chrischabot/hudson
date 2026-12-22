import { hubCloseCodes, hubLimits, hubPlanLimits } from "./hub.ts";
import { negotiateMinor, sspMajor, sspMinMinor, sspMinor } from "./version.ts";

const HUB_PROTOCOL_VERSION = 1;
export const HUB_MIN_RECORD_BYTES = 128;

interface HubHelloVersion {
	readonly hub: number;
	readonly ssp: { readonly protocol: number; readonly minMinor: number; readonly maxMinor: number };
}

interface HubSessionLimits {
	readonly maxRecord: number;
	readonly maxRoutes: number;
	readonly maxMailItem: number;
	readonly keepaliveMs: number;
}

export interface NegotiatedHubHello {
	readonly account: string;
	readonly nonce: string;
	readonly sspMinor: number;
	readonly limits: HubSessionLimits;
	readonly blobs: boolean;
}

type HubHelloRefusal = {
	readonly closeCode: number;
	readonly reason: "version" | "protocol";
};

export function hubHelloVersion(): HubHelloVersion {
	return {
		hub: HUB_PROTOCOL_VERSION,
		ssp: { protocol: sspMajor, minMinor: sspMinMinor, maxMinor: sspMinor },
	};
}

const ownLimits: HubSessionLimits = {
	maxRecord: hubLimits.maxRecord,
	maxRoutes: hubLimits.maxRoutes,
	maxMailItem: hubLimits.maxMailItem,
	keepaliveMs: hubPlanLimits.paid.keepaliveMs,
};

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function negotiateHubHello(
	header: Record<string, unknown>,
	expectedAccount: string,
): NegotiatedHubHello | HubHelloRefusal {
	const protocolError = { closeCode: hubCloseCodes.protocol, reason: "protocol" } as const;
	const version = header.version as Partial<HubHelloVersion> | undefined;
	const limits = header.limits as Record<string, unknown> | undefined;
	if (
		header.account !== expectedAccount ||
		typeof header.nonce !== "string" ||
		header.nonce.length === 0 ||
		typeof limits !== "object" ||
		limits === null
	)
		return protocolError;
	if (
		typeof version !== "object" ||
		version === null ||
		version.hub !== HUB_PROTOCOL_VERSION ||
		typeof version.ssp !== "object" ||
		version.ssp === null
	)
		return { closeCode: hubCloseCodes.version, reason: "version" };
	const minor = negotiateMinor(version.ssp);
	if (minor === undefined) return { closeCode: hubCloseCodes.version, reason: "version" };
	const maxRecord = positive(limits.maxRecord);
	const maxRoutes = positive(limits.maxRoutes);
	const maxMailItem = positive(limits.maxMailItem);
	const keepaliveMs = positive(limits.keepaliveMs);
	if (!maxRecord || maxRecord < HUB_MIN_RECORD_BYTES || !maxRoutes || !maxMailItem || !keepaliveMs)
		return protocolError;
	return {
		account: expectedAccount,
		nonce: header.nonce,
		sspMinor: minor,
		limits: {
			maxRecord: Math.min(maxRecord, ownLimits.maxRecord),
			maxRoutes: Math.min(maxRoutes, ownLimits.maxRoutes),
			maxMailItem: Math.min(maxMailItem, ownLimits.maxMailItem),
			keepaliveMs: Math.max(1_000, Math.min(keepaliveMs, hubPlanLimits.free.keepaliveMs)),
		},
		blobs: header.blobs === true,
	};
}

export function isHubHelloRefusal(
	value: NegotiatedHubHello | HubHelloRefusal,
): value is HubHelloRefusal {
	return "closeCode" in value;
}
