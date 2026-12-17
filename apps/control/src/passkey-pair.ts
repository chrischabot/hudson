import { base64UrlEncode, randomBytes } from "@hudson/protocol/crypto";

function escapeAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

export function handlePasskeyPairPage(request: Request): Response {
	if (request.method !== "GET") {
		return new Response(null, { status: 405, headers: { Allow: "GET" } });
	}
	const url = new URL(request.url);
	const mode = url.searchParams.has("register-passkey") ? "register-passkey" : "passkey";
	const nonce = base64UrlEncode(randomBytes(16));
	const title = mode === "register-passkey" ? "Register passkey" : "Sign in with passkey";
	const actionLabel = mode === "register-passkey" ? "Create passkey" : "Continue with passkey";
	const subtitle =
		mode === "register-passkey"
			? "Create a passkey for this Hudson account on this device."
			: "Verify your passkey to pair and sign in to Hudson.";

	const script = `(() => {
	const mode = document.body.dataset.pairMode || "passkey";
	const statusEl = document.getElementById("status");
	const detailEl = document.getElementById("detail");
	const actionBtn = document.getElementById("action");
	const desktop = window.hudsonDesktop && typeof window.hudsonDesktop.invoke === "function" ? window.hudsonDesktop : null;

	const b64uEncode = (buf) => {
		const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
		let bin = "";
		for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
		return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/g, "");
	};

	const b64uDecode = (str) => {
		const pad = str.length % 4 === 0 ? "" : "=".repeat(4 - (str.length % 4));
		const bin = atob(str.replace(/-/g, "+").replace(/_/g, "/") + pad);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	};

	const setState = (state, message, extra) => {
		document.body.dataset.passkeyState = state;
		statusEl.textContent = message;
		if (extra && extra.account) document.body.dataset.account = extra.account;
		if (extra && extra.credId) document.body.dataset.credId = extra.credId;
		if (extra && extra.publicKeyJwk) document.body.dataset.publicKeyJwk = JSON.stringify(extra.publicKeyJwk);
		detailEl.textContent = extra && extra.detail ? extra.detail : "";
	};

	const runRegister = async (opts) => {
		if (!navigator.credentials || typeof navigator.credentials.create !== "function") {
			throw new Error("WebAuthn is unavailable in this browser.");
		}
		const accountId = opts.accountId || new URLSearchParams(location.search).get("account") || "";
		if (!accountId) throw new Error("Account ID is required to register a passkey.");
		const challenge = opts.challenge || b64uEncode(crypto.getRandomValues(new Uint8Array(32)));
		const cred = await navigator.credentials.create({
			publicKey: {
				rp: { name: "Hudson", id: opts.rpId || location.hostname },
				user: {
					id: new TextEncoder().encode(accountId),
					name: accountId,
					displayName: "Hudson owner",
				},
				challenge: b64uDecode(challenge),
				pubKeyCredParams: [{ type: "public-key", alg: -7 }],
				authenticatorSelection: {
					residentKey: "required",
					requireResidentKey: true,
					userVerification: "required",
				},
				timeout: opts.timeout || 120000,
			},
		});
		if (!cred || !cred.response) throw new Error("No passkey credential was created.");
		const spki = typeof cred.response.getPublicKey === "function" ? cred.response.getPublicKey() : null;
		let publicKeyJwk = null;
		if (spki) {
			const imported = await crypto.subtle.importKey(
				"spki",
				spki,
				{ name: "ECDSA", namedCurve: "P-256" },
				true,
				["verify"],
			);
			const exported = await crypto.subtle.exportKey("jwk", imported);
			publicKeyJwk = { kty: "EC", crv: "P-256", x: exported.x, y: exported.y };
		}
		const credId = b64uEncode(cred.rawId);
		const proof = {
			credId,
			rpId: opts.rpId || location.hostname,
			origin: location.origin,
			accountId,
			publicKeyJwk,
			clientDataJSON: b64uEncode(cred.response.clientDataJSON),
			attestationObject: b64uEncode(cred.response.attestationObject),
		};
		if (desktop) {
			await desktop.invoke("hudson:passkey:result", { proof });
		}
		setState("registered", "Passkey registered", {
			account: accountId,
			credId,
			publicKeyJwk,
			detail: credId,
		});
	};

	const runDiscover = async (opts) => {
		if (!navigator.credentials || typeof navigator.credentials.get !== "function") {
			throw new Error("WebAuthn is unavailable in this browser.");
		}
		const discovery =
			opts && opts.challenge
				? opts
				: await (async () => {
						const res = await fetch("/v1/passkeys/discover/options", {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({ discover: true }),
							credentials: "omit",
							redirect: "error",
						});
						if (!res.ok) throw new Error("Passkey sign-in is unavailable (" + res.status + ").");
						return res.json();
					})();
		const assertion = await navigator.credentials.get({
			publicKey: {
				challenge: b64uDecode(discovery.challenge),
				rpId: discovery.rpId || location.hostname,
				timeout: discovery.timeout || 120000,
				userVerification: discovery.userVerification || "required",
			},
		});
		if (!assertion || !assertion.response) throw new Error("No passkey assertion was returned.");
		const res = assertion.response;
		const credId = b64uEncode(assertion.rawId);
		const proof = {
			challenge: discovery.challenge,
			credId,
			assertion: {
				id: assertion.id || credId,
				rawId: credId,
				type: "public-key",
				response: {
					authenticatorData: b64uEncode(res.authenticatorData),
					clientDataJSON: b64uEncode(res.clientDataJSON),
					signature: b64uEncode(res.signature),
					...(res.userHandle ? { userHandle: b64uEncode(res.userHandle) } : {}),
				},
			},
		};
		if (desktop) {
			await desktop.invoke("hudson:passkey:result", { proof });
			setState("verified", "Passkey verified", { credId });
			return;
		}
		const verify = await fetch("/v1/passkeys/discover/verify", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(proof),
			credentials: "omit",
			redirect: "error",
		});
		const body = await verify.json().catch(() => ({}));
		if (!verify.ok || body.verified !== true) {
			throw new Error(body.error || "Passkey verification was refused (" + verify.status + ").");
		}
		setState("verified", "Passkey verified", {
			account: body.account,
			credId: body.credId || credId,
			detail: body.account,
		});
	};

	const runCeremony = async () => {
		actionBtn.disabled = true;
		setState("working", mode === "register-passkey" ? "Creating passkey…" : "Waiting for passkey…");
		try {
			const opts = desktop ? await desktop.invoke("hudson:passkey:options") : {};
			const effectiveKind = opts && opts.kind ? opts.kind : mode;
			if (effectiveKind === "register-passkey") {
				await runRegister(opts || {});
			} else {
				await runDiscover(opts || {});
			}
		} catch (err) {
			const message = err && err.message ? err.message : String(err);
			setState("error", message);
			if (desktop) {
				await desktop.invoke("hudson:passkey:result", { error: message }).catch(() => {});
			}
			actionBtn.disabled = false;
		}
	};

	actionBtn.addEventListener("click", () => {
		void runCeremony();
	});

	if (desktop) {
		void runCeremony();
	}
})();`;

	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeAttr(title)} · Hudson</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;font-family:system-ui,-apple-system,sans-serif}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f7f5;color:#171717}
@media(prefers-color-scheme:dark){body{background:#191919;color:#f5f5f4}.card{background:#232323;border-color:#343434}}
.card{width:min(420px,calc(100% - 32px));padding:28px;border:1px solid #e5e5e3;border-radius:14px;background:#fff;box-shadow:0 4px 20px #00000012}
h1{margin:0 0 8px;font-size:20px;line-height:1.3}
p{margin:0 0 18px;font-size:14px;line-height:1.5;opacity:.82}
button{width:100%;height:42px;border:0;border-radius:10px;background:#171717;color:#fff;font:500 14px/1 system-ui,sans-serif;cursor:pointer}
button:disabled{opacity:.6;cursor:default}
#status{margin:14px 0 0;font-size:13px;font-weight:500;min-height:20px}
#detail{margin:4px 0 0;font-size:12px;opacity:.7;word-break:break-all}
</style>
</head>
<body data-pair-mode="${escapeAttr(mode)}" data-passkey-state="ready">
<main class="card">
<h1>${escapeAttr(title)}</h1>
<p>${escapeAttr(subtitle)}</p>
<button id="action" type="button">${escapeAttr(actionLabel)}</button>
<p id="status" role="status" aria-live="polite">Ready</p>
<p id="detail"></p>
</main>
<script nonce="${nonce}">${script}</script>
</body>
</html>`;

	return new Response(html, {
		status: 200,
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store",
			"referrer-policy": "no-referrer",
			"x-content-type-options": "nosniff",
			"x-frame-options": "DENY",
			"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
		},
	});
}
