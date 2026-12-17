import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { relayTarget } from "../src/background/agent-relay/discovery.ts";
import {
	GROUP_MARKER,
	groupTitle,
} from "../src/background/agent-relay/wire.ts";
import {
	defaultRelayPort,
	pageStatusFromJson,
	parseExtensionCommand as parseRelayCommand,
	relayFallbackPorts,
	relayPortHint,
	relayPorts,
} from "../src/agent-relay/protocol.ts";
import {
	ecdhKeyPair,
	normalizePairingCode,
	pairingCodeMaterial,
	pairingEndpoint,
	pairingProof,
	pairingSessionKey,
	randomNonce,
	sameSecret,
	sessionProof,
	unwrapToken,
} from "../src/background/pairing.ts";
import {
	extensionCapabilityKeepOpen,
	extensionCapabilityTabRelease,
	extensionCapabilityTabWindows,
	extensionProtocolAdvice,
	extensionProtocolCompatibility,
	extensionProtocolSkew,
	extensionProtocolVersion,
	isCdpRequest,
	isExtensionEvent,
	isExtensionResponse,
	isJsonObject,
	makePageStatus,
	minExtensionProtocolVersion,
	parseExtensionCommand as parseCliCommand,
	parseJsonObject,
	unpackedExtensionId,
} from "../src/shared/cli-protocol.ts";
import {
	AUTO_UPDATE_PENDING_MS,
	agentGroupCollapse,
	agentGrouping,
	agentWindowPlacement,
	autoUpdateMode,
	cliUpdateNotice,
	handoffNotifications,
	humanInput,
	idleMinutesSetting,
	labToggle,
	muteTabs,
	newerCliVersion,
	RELAY_ADDRESS_KEY,
	relayAddress,
} from "../src/shared/protocol.ts";
import { pairingLink } from "../src/status/pairing-link.ts";

describe("native/browse-extension protocol & settings", () => {
	test("validates extension protocol compatibility, skew, and advice", () => {
		expect(extensionProtocolCompatibility(extensionProtocolVersion)).toEqual({
			version: extensionProtocolVersion,
			compatible: true,
			legacy: false,
		});
		expect(extensionProtocolCompatibility(undefined)).toEqual({
			version: 1,
			compatible: false,
			legacy: true,
		});
		expect(extensionProtocolCompatibility(0)).toEqual({
			version: null,
			compatible: false,
			legacy: false,
		});
		expect(extensionProtocolCompatibility(Number.NaN)).toEqual({
			version: null,
			compatible: false,
			legacy: false,
		});
		expect(extensionProtocolSkew(minExtensionProtocolVersion - 1)).toBe("extension-older");
		expect(extensionProtocolSkew(extensionProtocolVersion + 1)).toBe("extension-newer");
		expect(extensionProtocolSkew(extensionProtocolVersion)).toBeUndefined();
		expect(extensionProtocolAdvice(minExtensionProtocolVersion - 1, { install: "bun i" }, "unpacked")).toContain(
			"older",
		);
		expect(extensionProtocolAdvice(extensionProtocolVersion + 1, { install: "bun i" })).toContain(
			"bun i",
		);
	});

	test("parses commands, CDP requests, responses, events, and rejects malformed payloads", () => {
		expect(parseCliCommand('{"id":1,"method":"ping","params":{"ok":true}}')).toEqual({
			id: 1,
			method: "ping",
			params: { ok: true },
		});
		expect(() => parseCliCommand("[]")).toThrow("Expected JSON object");
		expect(() => parseCliCommand('{"id":"1","method":"ping"}')).toThrow("Invalid extension command");
		expect(() => parseCliCommand('{"id":1,"method":"unknown.method"}')).toThrow(
			"Invalid extension command",
		);
		expect(() => parseCliCommand('{"id":1,"method":"ping","params":[]}')).toThrow(
			"Invalid extension command",
		);
		expect(() => parseJsonObject('"str"')).toThrow("Expected JSON object");

		expect(parseRelayCommand({ id: 2, method: "tabs.windows" })).toEqual({
			id: 2,
			method: "tabs.windows",
		});
		expect(() => parseRelayCommand('{"id":2,"method":"nope"}')).toThrow(
			"Invalid extension command",
		);
		expect(() => parseRelayCommand({ id: Number.NaN, method: "ping" })).toThrow(
			"Invalid extension command",
		);
		expect(groupTitle("oc-1", "http://[")).toBe(`Agent${GROUP_MARKER}`);
		expect(groupTitle("oc-1", "https://bad host")).toBe(`Agent${GROUP_MARKER}`);
		expect(groupTitle("oc-1", "https://www.example.com/path")).toBe(
			`Agent · example.com${GROUP_MARKER}`,
		);

		expect(isJsonObject({ a: 1 })).toBe(true);
		expect(isJsonObject(null)).toBe(false);
		expect(isJsonObject([])).toBe(false);

		expect(isCdpRequest({ id: 1, method: "Page.navigate", sessionId: "s1" })).toBe(true);
		expect(isCdpRequest({ id: 1, method: "Page.navigate", sessionId: 42 })).toBe(false);

		expect(isExtensionResponse({ id: 1, result: { ok: true } })).toBe(true);
		expect(isExtensionResponse({ id: 1, error: "failed" })).toBe(true);
		expect(isExtensionResponse({ id: 1, result: { ok: true }, error: "both" })).toBe(false);

		expect(isExtensionEvent({ method: "hello", params: { version: 3 } })).toBe(true);
		expect(isExtensionEvent({ method: "invalid.event" })).toBe(false);
	});

	test("normalizes PageStatus, relay ports, URLs, and settings defaults", () => {
		expect(
			makePageStatus({
				state: "running",
				targetOwner: "relay",
				sessionId: "ses_1",
				readOnly: true,
				recording: true,
			}),
		).toEqual({
			state: "running",
			owner: "session",
			sessionId: "ses_1",
			readOnly: true,
			recording: true,
		});
		expect(makePageStatus({ state: "attached", targetOwner: "user", readOnly: true })).toEqual({
			state: "attached",
			owner: "user",
		});

		expect(pageStatusFromJson({ state: "waiting", owner: "user" })).toBeUndefined();
		expect(
			pageStatusFromJson({
				state: "waiting",
				owner: "user",
				message: "Sign in",
				handoffId: "h_1",
			}),
		).toEqual({
			state: "waiting",
			owner: "user",
			message: "Sign in",
			handoffId: "h_1",
		});

		expect(relayPorts).toEqual([defaultRelayPort, ...relayFallbackPorts]);
		expect(relayPortHint(19988)).toBe(19988);
		expect(relayPortHint(19989)).toBeUndefined();
		expect(relayAddress("https://user:pass@example.com:9222")).toBeUndefined();
		expect(relayAddress("wss://example.com:9222/other")).toBeUndefined();
		expect(relayAddress("wss://example.com:9222?q=1")).toBeUndefined();
		expect(relayAddress(12345)).toBeUndefined();

		expect(autoUpdateMode("notify")).toBe("notify");
		expect(autoUpdateMode("bad")).toBeUndefined();
		expect(newerCliVersion("1.2.0", "1.2.0-beta.1")).toBe(true);
		expect(newerCliVersion("1.2.0", "1.2.0")).toBe(false);
		expect(
			cliUpdateNotice(
				{
					install: "binary",
					mode: "on",
					effective: "on",
					version: "0.1.0",
					latest: "0.2.0",
					latestAt: new Date(1000).toISOString(),
				},
				1000 + AUTO_UPDATE_PENDING_MS + 1,
			),
		).toEqual({
			current: "0.1.0",
			latest: "0.2.0",
			reason: "pending",
			command: "hudson update",
		});

		expect(agentWindowPlacement("separate")).toBe("separate");
		expect(agentWindowPlacement("invalid")).toBe("current");
		expect(agentGrouping("none")).toBe("none");
		expect(agentGrouping("invalid")).toBe("shared");
		expect(agentGroupCollapse("off")).toBe("off");
		expect(agentGroupCollapse("invalid")).toBe("auto");
		expect(idleMinutesSetting(-1)).toBe(10);
		expect(idleMinutesSetting(25)).toBe(25);
		expect(humanInput("off")).toBe("off");
		expect(humanInput("invalid")).toBe("on");
		expect(muteTabs("on")).toBe("on");
		expect(handoffNotifications("always")).toBe("always");
		expect(labToggle("on")).toBe("on");
	});
});

describe("native/browse-extension pairing cryptography & links", () => {
	test("normalizes pairing codes and parses pairing fragment links", () => {
		expect(normalizePairingCode("ab12-ilo9")).toEqual({ code: "AB121109", legacy: false });
		expect(normalizePairingCode("0123456789ABCDEFGHJKMNPQRSTVWXYZ")).toEqual({
			code: "0123456789ABCDEFGHJKMNPQRSTVWXYZ",
			legacy: true,
		});
		expect(normalizePairingCode("short")).toBeUndefined();
		expect(normalizePairingCode(null)).toBeUndefined();

		expect(pairingLink("#code=AB12-CD34&port=19991")).toEqual({
			code: "AB12-CD34",
			port: 19991,
		});
		expect(pairingLink("#code=AB12CD34&port=99999")).toEqual({ code: "AB12CD34" });
		expect(pairingLink("#code=bad!")).toBeUndefined();
	});

	test("completes ECDH pairing handshake, derives matching session proofs, unwraps token, and rejects tampering", async () => {
		const code = normalizePairingCode("AB12-CD34");
		if (!code) throw new Error("Expected normalized pairing code");
		const material = await pairingCodeMaterial(code);
		expect(material).toHaveLength(64);
		expect(await pairingCodeMaterial({ code: "0123456789ABCDEFGHJKMNPQRSTVWXYZ", legacy: true })).toBe(
			"0123456789ABCDEFGHJKMNPQRSTVWXYZ",
		);

		const ext = await ecdhKeyPair();
		const relay = await ecdhKeyPair();
		const extSecret = await ext.secret(relay.publicKey);
		const relaySecret = await relay.secret(ext.publicKey);
		if (!extSecret || !relaySecret) throw new Error("Expected ECDH shared secrets");
		expect(extSecret).toEqual(relaySecret);
		expect(await ext.secret("not-a-valid-key")).toBeUndefined();

		const transcript = {
			port: 19988,
			extensionNonce: randomNonce(),
			relayNonce: randomNonce(),
			extensionKey: ext.publicKey,
			relayKey: relay.publicKey,
		};
		expect(pairingEndpoint(19988)).toBe("127.0.0.1:19988/extension");

		const extSessionKey = await pairingSessionKey(material, extSecret, transcript);
		const relaySessionKey = await pairingSessionKey(material, relaySecret, transcript);
		expect(extSessionKey).toEqual(relaySessionKey);

		const relayProof = await sessionProof(relaySessionKey, "relay");
		const extProof = await sessionProof(extSessionKey, "extension");
		expect(sameSecret(relayProof, await sessionProof(extSessionKey, "relay"))).toBe(true);
		expect(sameSecret(relayProof, extProof)).toBe(false);

		const wrongSessionKey = await pairingSessionKey(material, extSecret, {
			...transcript,
			port: 19990,
		});
		expect(sameSecret(relayProof, await sessionProof(wrongSessionKey, "relay"))).toBe(false);

		const rawToken = randomNonce();
		expect(rawToken).toHaveLength(43);
		const wrapMaskProof = await pairingProof(
			rawToken,
			"relay",
			19988,
			transcript.relayNonce,
			transcript.extensionNonce,
		);
		expect(
			sameSecret(
				wrapMaskProof,
				await pairingProof(
					rawToken,
					"extension",
					19988,
					transcript.relayNonce,
					transcript.extensionNonce,
				),
			),
		).toBe(false);

		const encoder = new TextEncoder();
		const imported = await crypto.subtle.importKey(
			"raw",
			extSessionKey as BufferSource,
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		);
		const mask = new Uint8Array(
			await crypto.subtle.sign(
				"HMAC",
				imported,
				encoder.encode("opencode-browser-pairing-v3|wrap") as BufferSource,
			),
		);
		const rawBytes = Uint8Array.from(
			atob(rawToken.replace(/-/g, "+").replace(/_/g, "/")),
			(c) => c.charCodeAt(0),
		);
		const wrappedBytes = rawBytes.map((b, i) => b ^ (mask[i] ?? 0));
		let bin = "";
		for (const byte of wrappedBytes) bin += String.fromCharCode(byte);
		const wrapped = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

		expect(await unwrapToken(extSessionKey, wrapped)).toBe(rawToken);
		expect(await unwrapToken(wrongSessionKey, wrapped)).not.toBe(rawToken);
		expect(await unwrapToken(extSessionKey, "bad")).toBeUndefined();
		expect(await unwrapToken(new Uint8Array(0), wrapped)).toBeUndefined();
		await expect(pairingSessionKey("", extSecret, transcript)).rejects.toThrow(
			"HMAC key must not be empty",
		);
		await expect(sessionProof(new Uint8Array(0), "relay")).rejects.toThrow(
			"HMAC key must not be empty",
		);
	});
});

describe("GAP-022: Rust native/browse relay pairing protocol & handshake cross-check", () => {
	const relaySrc = (file: string) =>
		readFileSync(
			resolve(import.meta.dir, `../../browse/crates/browse-relay/src/${file}`),
			"utf8",
		);

	test("matches Rust browse-relay protocol constants, port list, extension origin, and pairing context", () => {
		const protocolRs = relaySrc("protocol.rs");
		const pairingRs = relaySrc("pairing.rs");
		const originsRs = relaySrc("origins.rs");

		expect(protocolRs).toContain(
			`pub const EXTENSION_PROTOCOL_VERSION: i64 = ${extensionProtocolVersion};`,
		);
		expect(protocolRs).toContain(
			`pub const MIN_EXTENSION_PROTOCOL_VERSION: i64 = ${minExtensionProtocolVersion};`,
		);
		expect(protocolRs).toContain(
			`pub const CAPABILITY_TAB_RELEASE: &str = "${extensionCapabilityTabRelease}";`,
		);
		expect(protocolRs).toContain(
			`pub const CAPABILITY_TAB_WINDOWS: &str = "${extensionCapabilityTabWindows}";`,
		);
		expect(protocolRs).toContain(
			`pub const CAPABILITY_KEEP_OPEN: &str = "${extensionCapabilityKeepOpen}";`,
		);
		expect(protocolRs).toContain(`pub const DEFAULT_PORT: u16 = ${defaultRelayPort};`);
		expect(protocolRs).toContain(
			`pub const FALLBACK_PORTS: [u16; ${relayFallbackPorts.length}] = [${relayFallbackPorts.join(", ")}];`,
		);
		expect(protocolRs).toContain(
			`pub const HUDSON_UNPACKED_EXTENSION_ID: &str = "${unpackedExtensionId}";`,
		);
		expect(protocolRs).toContain('pub const PAIRING_SCHEME: &str = "opencode-browser-pairing-v3";');
		expect(pairingRs).toContain('pub const CONTEXT: &str = "opencode-browser-pairing-v3";');
		expect(pairingRs).toContain("const CODE_KEY_ITERATIONS: u32 = 100_000;");
		expect(originsRs).toContain("crate::protocol::stable_unpacked_origin()");
		expect(originsRs).toContain('value.strip_prefix("chrome-extension://")');

		for (const eventMethod of [
			"protocol",
			"hello",
			"auth.code",
			"auth.response",
			"ready",
			"toolbar.clicked",
			"handoff.completed",
			"debugger.event",
			"debugger.attached",
			"debugger.detached",
			"tabs.removed",
			"tabs.opened",
			"pong",
			"log",
			"pageStatus.requested",
			"settings",
		] as const) {
			expect(protocolRs).toContain(`"${eventMethod}"`);
			expect(isExtensionEvent({ method: eventMethod })).toBe(true);
		}
	});

	test("enforces ws:// loopback-only vs wss:// remote transport and matches Rust handshake payload structure", async () => {
		const handshakeRs = relaySrc("handshake.rs");
		const serveRs = relaySrc("serve.rs");

		expect(serveRs).toContain('if path == "/extension"');
		expect(serveRs).toContain("if !local && path != \"/extension\"");
		expect(handshakeRs).toContain('str_field(params, "profileId")');
		expect(handshakeRs).toContain('str_field(pairing, "nonce")');
		expect(handshakeRs).toContain('str_field(pairing, "mode")');
		expect(handshakeRs).toContain('str_field(pairing, "ecdh")');
		expect(handshakeRs).toContain('"method": "auth.challenge"');
		expect(handshakeRs).toContain('"method": "auth.token"');
		expect(handshakeRs).toContain('message["method"] == "auth.code"');
		expect(handshakeRs).toContain('method == "auth.response"');

		expect(relayAddress("ws://127.0.0.1:19988/extension")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 19988,
		});
		expect(relayAddress("ws://localhost:19990/extension")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 19990,
		});
		expect(relayAddress("ws://[::1]:19991")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 19991,
		});
		expect(relayAddress("wss://127.0.0.1:19988/extension")).toEqual({
			scheme: "wss",
			host: "127.0.0.1",
			port: 19988,
		});
		expect(relayAddress("ws://relay.internal:19988/extension")).toBeUndefined();
		expect(relayAddress("ws://10.0.0.42:19988")).toBeUndefined();
		expect(relayAddress("wss://relay.internal:19988/extension")).toEqual({
			scheme: "wss",
			host: "relay.internal",
			port: 19988,
		});
		expect(relayAddress("relay.internal:19988")).toEqual({
			scheme: "wss",
			host: "relay.internal",
			port: 19988,
		});
		expect(relayTarget({ [RELAY_ADDRESS_KEY]: "ws://10.0.0.42:19988" })).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: defaultRelayPort,
			automatic: true,
		});
		expect(relayTarget({ [RELAY_ADDRESS_KEY]: "wss://relay.internal:19990" })).toEqual({
			scheme: "wss",
			host: "relay.internal",
			port: 19990,
			automatic: false,
		});

		const ext = await ecdhKeyPair();
		const relay = await ecdhKeyPair();
		const extNonce = randomNonce();
		const relayNonce = randomNonce();
		expect(/^[A-Za-z0-9_-]{22,128}$/.test(extNonce)).toBe(true);
		expect(/^[A-Za-z0-9_-]{22,128}$/.test(relayNonce)).toBe(true);

		const profileId = "prof-1234-abcd_5678";
		expect(/^[A-Za-z0-9_-]{1,64}$/.test(profileId)).toBe(true);

		const helloPayload = {
			method: "hello" as const,
			params: {
				version: "0.1.5",
				build: "test",
				protocolVersion: extensionProtocolVersion,
				capabilities: [
					extensionCapabilityTabRelease,
					extensionCapabilityTabWindows,
					extensionCapabilityKeepOpen,
				],
				profileId,
				profileName: "Hudson Profile",
				browser: "Chrome",
				pairing: {
					nonce: extNonce,
					mode: "code",
					ecdh: ext.publicKey,
				},
			},
		};
		expect(isExtensionEvent(helloPayload)).toBe(true);

		const parsedCode = normalizePairingCode("WXYZ-2345");
		expect(parsedCode).toEqual({ code: "WXYZ2345", legacy: false });
		if (!parsedCode) throw new Error("Expected normalized pairing code");
		const material = await pairingCodeMaterial(parsedCode);
		const secret = await ext.secret(relay.publicKey);
		if (!secret) throw new Error("Expected shared secret");
		const transcript = {
			port: defaultRelayPort,
			extensionNonce: extNonce,
			relayNonce,
			extensionKey: ext.publicKey,
			relayKey: relay.publicKey,
		};
		expect(pairingEndpoint(defaultRelayPort)).toBe(`127.0.0.1:${defaultRelayPort}/extension`);

		const sessionKey = await pairingSessionKey(material, secret, transcript);
		const authCodePayload = {
			method: "auth.code" as const,
			params: { proof: await sessionProof(sessionKey, "extension") },
		};
		expect(isExtensionEvent(authCodePayload)).toBe(true);

		const rawToken = randomNonce();
		const authResponsePayload = {
			method: "auth.response" as const,
			params: {
				proof: await pairingProof(rawToken, "extension", defaultRelayPort, extNonce, relayNonce),
			},
		};
		expect(isExtensionEvent(authResponsePayload)).toBe(true);
		expect(isExtensionEvent({ method: "ready" })).toBe(true);
	});
});
