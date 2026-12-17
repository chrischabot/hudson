import type { DeviceMembership } from "./device-membership.ts";

const escapeHtml = (value: string) =>
	value.replace(
		/[&<>"']/gu,
		(char) =>
			({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
	);

export const SHELL_PAGE_CSP =
	"default-src 'none'; style-src 'unsafe-inline'; form-action hudson-desktop:; base-uri 'none'";

export function enrolPageHtml(attempt: { readonly attemptId: string; readonly userCode: string }) {
	return `<!doctype html><html lang=en><title>Approve this computer</title><main><h1>Approve this computer</h1><p>Type this code in a Hudson app that is already in your account to let this computer reach your hosts.</p><p data-slot="device-code" data-attempt-id="${escapeHtml(attempt.attemptId)}">${escapeHtml(attempt.userCode)}</p><p role="status">Waiting for approval.</p></main></html>`;
}

export function remotePageHtml(membership: DeviceMembership) {
	return `<!doctype html><html lang=en data-surface="desktop-remote"><head><meta charset="utf-8"><meta name="hudson-device" content="${escapeHtml(JSON.stringify(membership))}"><title>Hudson</title></head><body><div id="root"></div><script type="module" src="hudson-desktop://app/remote.js"></script></body></html>`;
}

export function remotePageCsp(membership: DeviceMembership) {
	const control = new URL(membership.origin);
	const relay = `${control.protocol === "https:" ? "wss:" : "ws:"}//${control.host}`;
	return `default-src 'none'; script-src hudson-desktop:; style-src 'unsafe-inline'; img-src data:; connect-src hudson-desktop: ${relay} ws:; base-uri 'none'; form-action 'none'`;
}
