import type { BpMcpServerEntry } from "@hudson/protocol/bp";
import { canonicalJson } from "@hudson/protocol/canonical";
import { constantTimeEqual, hexEncode, hmacSha256 } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import {
	MCP_CRASH_SUSPEND_THRESHOLD,
	MCP_CRASH_WINDOW_MS,
	type McpManagerService,
	type McpManagerState,
	type StdioServerInstallPayload,
} from "./types.ts";

const R12_SAFE_ENV_KEYS = new Set(["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "USER"]);
const textEncoder = new TextEncoder();

export function signStdioServerConfig(key: Uint8Array, payload: StdioServerInstallPayload): string {
	const canonical = canonicalJson({
		name: payload.name,
		command: payload.command,
		args: [...payload.args],
		envAllowlist: [...payload.envAllowlist].sort(),
		scope: payload.scope,
	});
	return hexEncode(
		hmacSha256(key, textEncoder.encode(`hudson/broker/mcp-stdio-config/v1:${canonical}`)),
	);
}

function verifyStdioServerConfig(
	key: Uint8Array,
	payload: StdioServerInstallPayload,
	signature: string,
): boolean {
	if (!/^[0-9a-f]{64}$/iu.test(signature)) return false;
	const expected = signStdioServerConfig(key, payload);
	return constantTimeEqual(
		textEncoder.encode(expected),
		textEncoder.encode(signature.toLowerCase()),
	);
}

export function verifySignedStdioInstall(
	installKey: Uint8Array | undefined,
	name: string,
	entry: BpMcpServerEntry,
	scope: string,
	rawParams: unknown,
): boolean {
	if (!installKey || entry.transport.type !== "stdio") return false;
	const entryObj = entry as Record<string, unknown>;
	const paramsObj =
		rawParams && typeof rawParams === "object" ? (rawParams as Record<string, unknown>) : undefined;
	const rawSigned = entryObj.signedConfig ?? paramsObj?.signedConfig;
	if (!rawSigned) return false;
	const envKeys = Object.keys(entry.transport.env ?? {}).sort();
	const args = entry.transport.args ?? [];
	if (typeof rawSigned === "string") {
		return verifyStdioServerConfig(
			installKey,
			{ name, command: entry.transport.command, args, envAllowlist: envKeys, scope },
			rawSigned,
		);
	}
	if (typeof rawSigned === "object" && !Array.isArray(rawSigned)) {
		const obj = rawSigned as { signature?: unknown; envAllowlist?: unknown };
		if (typeof obj.signature !== "string") return false;
		const allowlist = Array.isArray(obj.envAllowlist)
			? obj.envAllowlist.filter((k): k is string => typeof k === "string")
			: [];
		const allowSet = new Set(allowlist);
		for (const k of envKeys) {
			if (!allowSet.has(k)) return false;
		}
		return verifyStdioServerConfig(
			installKey,
			{ name, command: entry.transport.command, args, envAllowlist: allowlist, scope },
			obj.signature,
		);
	}
	return false;
}

export function makeStdioOps(state: McpManagerState) {
	const buildNarrowStdioEnv: McpManagerService["buildNarrowStdioEnv"] = (
		declaredEnv,
		parentEnv = process.env,
	) => {
		const out: Record<string, string> = {};
		for (const key of R12_SAFE_ENV_KEYS) {
			const val = parentEnv[key];
			if (typeof val === "string") out[key] = val;
		}
		if (declaredEnv) {
			for (const [k, v] of Object.entries(declaredEnv)) {
				out[k] = v;
			}
		}
		return out;
	};

	const recordStdioCrash: McpManagerService["recordStdioCrash"] = (server) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const reg = (yield* Ref.get(state.serversRef)).get(server);
			if (!reg) return { crashesInWindow: 0, suspended: false };
			reg.crashes = [...reg.crashes.filter((ts) => now - ts < MCP_CRASH_WINDOW_MS), now];
			if (reg.crashes.length >= MCP_CRASH_SUSPEND_THRESHOLD) {
				reg.suspended = true;
			}
			return { crashesInWindow: reg.crashes.length, suspended: reg.suspended };
		});

	const sweepIdleStdioServers: McpManagerService["sweepIdleStdioServers"] = () =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const map = yield* Ref.get(state.serversRef);
			const stopped: string[] = [];
			for (const [name, reg] of map) {
				if (reg.entry.transport.type === "stdio" && now - reg.lastUsedAt >= state.stdioIdleStopMs) {
					if (reg.transport.close) yield* reg.transport.close();
					stopped.push(name);
				}
			}
			return stopped;
		});

	return {
		buildNarrowStdioEnv,
		recordStdioCrash,
		sweepIdleStdioServers,
	};
}
