import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { domainJourney } from "./domain.ts";
export async function signalFeed(
	j: Awaited<ReturnType<typeof domainJourney>>,
	source: string,
	ingress = "mcp",
	audience = ["owner"],
) {
	const keys = generateKeyPairSync("ed25519");
	if (ingress === "mcp")
		await j.d.call("room_source", {
			source,
			publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
		});
	const { profileDigest } = await j.d.call("signal_profile", {
		source,
		ingress,
		audience,
		quietThrough: 1,
		digestThrough: 3,
		digestAnchorMs: j.clock + 60000,
		cadenceMs: 60000,
		reason: "The verified source crossed its escalation threshold.",
		options: ["Review current evidence", "Defer action"],
		recommendation: "Review current evidence",
	});
	const send = (
		id: string,
		severity: number,
		subject: string,
		guest?: { id: string; status: "accepted" | "declined" | "tentative"; observedMs?: number },
		fingerprint = id,
	) => {
		const signal = {
			profileDigest,
			source,
			id,
			fingerprint,
			severity,
			class: "event",
			subject,
			...(guest ? { guest: { observedMs: j.clock, ...guest } } : {}),
		};
		return j.d.call("room_signal", {
			signal,
			signature: sign(
				null,
				Buffer.from(canonicalJson([j.scope, signal])),
				keys.privateKey,
			).toString("base64url"),
		});
	};
	return Object.assign(send, { profileDigest: String(profileDigest) });
}
