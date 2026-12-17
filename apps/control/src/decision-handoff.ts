import { base64UrlEncode, constantTimeEqual, hmacSha256 } from "@hudson/protocol/crypto";
import type { RoutedDecision } from "@hudson/protocol/decisions-executive";

import { hostedRoomOrigin } from "@hudson/protocol/frontstage";

const encoder = new TextEncoder();
function signature(url: URL, key: string) {
	return base64UrlEncode(
		hmacSha256(
			encoder.encode(key),
			encoder.encode(
				JSON.stringify([
					"hudson/decision-room/v1",
					url.origin,
					url.pathname,
					...["decisionId", "revision", "port", "roomBinding"].map((k) => url.searchParams.get(k)),
				]),
			),
		),
	);
}
export function signDecisionHandoff(link: URL, room: typeof RoutedDecision.Type.room, key: string) {
	if (!key) throw new Error("Missing deployment ticket key.");
	link.searchParams.set("port", String(room.port));
	link.searchParams.set("roomBinding", room.binding);
	link.searchParams.set("route", signature(link, key));
}
export function decisionHandoff(
	request: Request,
	origin: string | undefined,
	key: string,
	zone?: string,
) {
	const url = new URL(request.url);
	if (
		!/^\/(?:chief|p\/proj_[0-7][0-9A-HJKMNP-TV-Z]{25})$/u.test(url.pathname) ||
		!url.searchParams.has("decisionId")
	)
		return;
	const headers = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
	const port = Number(url.searchParams.get("port"));
	if (
		request.method !== "GET" ||
		!origin ||
		url.origin !== URL.parse(origin)?.origin ||
		url.protocol !== "https:" ||
		!key ||
		!Number.isInteger(port) ||
		port < 1024 ||
		port > 65535 ||
		!constantTimeEqual(
			encoder.encode(url.searchParams.get("route") ?? ""),
			encoder.encode(signature(url, key)),
		)
	)
		return new Response("Open the current decision link from your paired channel.", {
			status: 403,
			headers,
		});
	const target = new URL(
		url.pathname,
		zone
			? hostedRoomOrigin(url.searchParams.get("roomBinding") ?? "", zone)
			: `http://127.0.0.1:${port}`,
	);
	for (const field of ["decisionId", "revision", "roomBinding"]) {
		const value = url.searchParams.get(field);
		if (value !== null) target.searchParams.set(field, value);
	}
	headers.set("location", target.href);
	return new Response(null, { status: 303, headers });
}
