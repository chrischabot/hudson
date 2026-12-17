import { getDomain } from "tldts";

export function normalizeOriginHost(value: string | null | undefined): string | undefined {
	if (!value) return undefined;
	try {
		const url = new URL(value);
		const normalizedHost = url.hostname.replace(/\.+$/u, "").toLowerCase();
		if (!normalizedHost) return undefined;
		return `${url.protocol}//${normalizedHost}${url.port ? `:${url.port}` : ""}`;
	} catch {
		return undefined;
	}
}

export function isolatedAppsOrigin(
	appsOriginValue: string | undefined,
	controlOriginValue: string | undefined,
): string | undefined {
	if (!appsOriginValue || !controlOriginValue) return undefined;
	try {
		const apps = new URL(appsOriginValue);
		const parent = new URL(controlOriginValue);
		const appsHost = apps.hostname.replace(/\.+$/u, "").toLowerCase();
		const parentHost = parent.hostname.replace(/\.+$/u, "").toLowerCase();
		if (!appsHost || !parentHost) return undefined;
		const options = { allowPrivateDomains: true };
		const appsSite = getDomain(appsHost, options);
		const parentSite = getDomain(parentHost, options);
		// invariant(AD-16): MCP Apps sandbox must run over HTTPS on a strictly distinct registrable domain
		if (
			!appsSite ||
			!parentSite ||
			appsSite === parentSite ||
			apps.protocol !== "https:" ||
			parent.protocol !== "https:" ||
			apps.username !== "" ||
			apps.password !== "" ||
			apps.pathname !== "/" ||
			apps.hash !== "" ||
			apps.search !== ""
		) {
			return undefined;
		}
		return `${apps.protocol}//${appsHost}${apps.port ? `:${apps.port}` : ""}`;
	} catch {
		return undefined;
	}
}

export function isRequestFromAppsOrigin(
	request: Request,
	controlOrigin: string | undefined,
	appsOrigin: string | undefined,
): {
	readonly atAppsHost: boolean;
	readonly carriesAppsOrigin: boolean;
	readonly misconfigured: boolean;
	readonly unparseable: boolean;
} {
	if (!appsOrigin) {
		return {
			atAppsHost: false,
			carriesAppsOrigin: false,
			misconfigured: false,
			unparseable: false,
		};
	}
	const isolated = isolatedAppsOrigin(appsOrigin, controlOrigin);
	const configuredAppsOrigin = normalizeOriginHost(appsOrigin);
	const reqOrigin = normalizeOriginHost(request.url);
	const headerOrigin = normalizeOriginHost(request.headers.get("origin"));
	const targetOrigin = isolated ?? configuredAppsOrigin;
	const misconfigured = isolated === undefined;
	const unparseable = configuredAppsOrigin === undefined;
	return {
		atAppsHost: targetOrigin !== undefined && reqOrigin === targetOrigin,
		carriesAppsOrigin: targetOrigin !== undefined && headerOrigin === targetOrigin,
		misconfigured,
		unparseable,
	};
}
