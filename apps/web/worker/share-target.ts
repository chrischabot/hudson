import {
	evaluateShareTargetParts,
	type ShareTargetPart,
	type ShareTargetResult,
	WEB_CHIEF_ROUTE,
	WEB_SHARE_SIGN_IN_ROUTE,
} from "@hudson/platform/web-sw";
import * as Effect from "effect/Effect";

export const WEB_SHARE_TARGET_PATH = "/_share-target" as const;

export const WEB_SHARE_INTERCEPT_PATHS = [WEB_SHARE_TARGET_PATH, WEB_SHARE_SIGN_IN_ROUTE] as const;

export { WEB_CHIEF_ROUTE, WEB_SHARE_SIGN_IN_ROUTE };

export function classifyWebShareTarget(parts: readonly ShareTargetPart[]): ShareTargetResult {
	return evaluateShareTargetParts(parts);
}

function extractShareTargetParts(formData: FormData): readonly ShareTargetPart[] {
	const parts: ShareTargetPart[] = [];
	formData.forEach((value, name) => {
		if (typeof value === "string") {
			parts.push({ kind: "field", name, value });
			return;
		}
		parts.push({
			kind: "file",
			name,
			fileName: value.name,
		});
	});
	return parts;
}

export function isShareTargetRequest(request: Request, origin: string): boolean {
	if (request.method.toUpperCase() !== "POST") {
		return false;
	}
	let requestUrl: URL;
	let originUrl: URL;
	try {
		requestUrl = new URL(request.url, origin);
		originUrl = new URL(origin);
	} catch {
		return false;
	}
	if (requestUrl.origin !== originUrl.origin) {
		return false;
	}
	return (
		requestUrl.pathname === WEB_SHARE_TARGET_PATH || requestUrl.pathname === WEB_SHARE_SIGN_IN_ROUTE
	);
}

function responseForShareTargetResult(result: ShareTargetResult, origin: string): Response {
	if (result.status === 400) {
		return new Response(null, { status: 400 });
	}
	const destination = new URL(result.location, origin);
	return Response.redirect(destination.href, 303);
}

function handleWebShareTargetRequest(request: Request, origin: string): Effect.Effect<Response> {
	return Effect.tryPromise({
		try: () => request.formData(),
		catch: () => "parse_error" as const,
	}).pipe(
		Effect.map((formData) => {
			const parts = extractShareTargetParts(formData);
			const classified = classifyWebShareTarget(parts);
			return responseForShareTargetResult(classified, origin);
		}),
		Effect.catch(() => Effect.succeed(new Response(null, { status: 400 }))),
	);
}

export async function receiveWebShareTarget(request: Request, origin: string): Promise<Response> {
	return Effect.runPromise(handleWebShareTargetRequest(request, origin));
}
