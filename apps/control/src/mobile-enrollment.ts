import * as Effect from "effect/Effect";

export const MOBILE_ENROLLMENT_ORIGIN = "capacitor://localhost";

function allowedMethodsForPath(path: string): readonly string[] | undefined {
	if (path === "/v1/version" || path === "/.well-known/jwks.json") return ["GET"];
	if (path === "/v1/pairings" || path.startsWith("/v1/pairings/")) return ["GET", "POST", "DELETE"];
	if (path === "/v1/token" || path === "/v1/hub/ticket") return ["POST"];
	if (/^\/v1\/sealed\/provider(?:%3A|:)[a-z][a-z0-9_-]*$/iu.test(path)) return ["GET", "PUT"];
	const route = /^\/v1\/accounts\/[^/]+\/(.+)$/u.exec(path)?.[1];
	if (route === "push/preferences") return ["GET", "PUT"];
	if (route === "log") return ["GET", "POST"];
	if (
		route === "usage" ||
		/^\/v1\/accounts\/acct_[a-z2-7]{26}\/kept\/host_[a-z2-7]{26}$/u.test(path)
	) {
		return ["GET"];
	}
	if (route === "attestations") return ["POST"];
	if (route && /^keys\/[^/]+\/[^/]+$/u.test(route)) return ["GET", "PUT"];
	if (route && /^keepers\/[^/]+\/(?:arm|disarm|status|resume|destroy|create)$/u.test(route)) {
		return ["POST"];
	}
	return undefined;
}

export function withMobileEnrollmentCors(
	request: Request,
	dispatch: () => Effect.Effect<Response>,
): Effect.Effect<Response> {
	const { pathname } = new URL(request.url);
	const methods = allowedMethodsForPath(pathname);
	if (!methods || request.headers.get("upgrade")?.toLowerCase() === "websocket") {
		return dispatch();
	}
	const allowed = request.headers.get("origin") === MOBILE_ENROLLMENT_ORIGIN;
	const applyHeaders = (headers: Headers) => {
		headers.append("Vary", "Origin");
		if (allowed) {
			headers.set("Access-Control-Allow-Origin", MOBILE_ENROLLMENT_ORIGIN);
			headers.set("Access-Control-Expose-Headers", "DPoP-Nonce, Retry-After");
		}
	};

	if (allowed && request.method === "OPTIONS") {
		const requested = request.headers.get("Access-Control-Request-Method");
		const requestedHeaders = (request.headers.get("Access-Control-Request-Headers") ?? "")
			.toLowerCase()
			.split(",")
			.map((value) => value.trim())
			.filter(Boolean);
		const permitted = pathname === "/v1/version" ? [] : ["authorization", "content-type", "dpop"];
		if (pathname.startsWith("/v1/pairings")) permitted.push("pairing-receipt");
		if (pathname.includes("/keepers/")) permitted.push("hudson-signature");
		const headers = new Headers({
			Vary: "Access-Control-Request-Method, Access-Control-Request-Headers",
		});
		applyHeaders(headers);
		if (
			!requested ||
			!methods.includes(requested) ||
			requestedHeaders.some((name) => !permitted.includes(name))
		) {
			return Effect.succeed(new Response(null, { status: 403, headers }));
		}
		headers.set("Access-Control-Allow-Methods", methods.join(", "));
		if (permitted.length > 0) {
			headers.set("Access-Control-Allow-Headers", permitted.join(", "));
		}
		headers.set("Access-Control-Max-Age", "600");
		return Effect.succeed(new Response(null, { status: 204, headers }));
	}

	return dispatch().pipe(
		Effect.map((response) => {
			const headers = new Headers(response.headers);
			applyHeaders(headers);
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			});
		}),
	);
}
