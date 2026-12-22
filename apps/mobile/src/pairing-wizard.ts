interface ParsedPairingLink {
	readonly kind: "demo" | "pair" | "invalid";
	readonly raw: string;
	readonly hostLabel?: string;
	readonly endpoint?: string;
	readonly publicKeyHex?: string;
	readonly fingerprintHex?: string;
	readonly ticket?: string;
}

export const parsePairingDeepLink = (rawInput: string): ParsedPairingLink => {
	const raw = rawInput.trim();
	if (raw.length === 0) {
		return { kind: "invalid", raw };
	}
	try {
		const url = new URL(raw);
		if (url.protocol !== "hudson:") {
			return { kind: "invalid", raw };
		}
		if (url.hostname === "pair" && url.searchParams.has("demo")) {
			return { kind: "demo", raw, hostLabel: "Sample Host" };
		}
		if (url.hostname === "pair" || url.pathname === "/pair") {
			const endpoint = url.searchParams.get("endpoint") ?? url.searchParams.get("url") ?? undefined;
			const publicKeyHex =
				url.searchParams.get("pk") ?? url.searchParams.get("pubkey") ?? undefined;
			const fingerprintHex =
				url.searchParams.get("fp") ?? url.searchParams.get("hash") ?? publicKeyHex;
			const ticket = url.searchParams.get("ticket") ?? undefined;
			const hostLabel = url.searchParams.get("name") ?? endpoint ?? "Mac Host";
			if (!endpoint && !ticket && !publicKeyHex) {
				return { kind: "invalid", raw };
			}
			return {
				kind: "pair",
				raw,
				hostLabel,
				...(endpoint !== undefined ? { endpoint } : {}),
				...(publicKeyHex !== undefined ? { publicKeyHex } : {}),
				...(fingerprintHex !== undefined ? { fingerprintHex } : {}),
				...(ticket !== undefined ? { ticket } : {}),
			};
		}
		return { kind: "invalid", raw };
	} catch {
		return { kind: "invalid", raw };
	}
};
