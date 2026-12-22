import { readFileSync } from "node:fs";

export type SignalOriginKind =
	| "kernel"
	| "daemon"
	| "service_manager"
	| "tool_scope"
	| "tool_session"
	| "external"
	| "user"
	| "unidentified";

export interface SignalOriginVerdict {
	readonly origin: SignalOriginKind;
	readonly allowShutdown: boolean;
	readonly senderPid: number;
	readonly hops: number;
}

export interface SignalProcessNode {
	readonly pid: number;
	readonly ppid: number;
	readonly pgid: number;
	readonly cgroupText?: string;
	readonly environText?: string;
	readonly startSignature?: string;
}

const CLD_EXITED = 1;
const CLD_KILLED = 2;
const CLD_DUMPED = 3;
const MAX_SIGNAL_ANCESTRY_HOPS = 4_096;
const MAX_PEER_ANCESTRY_HOPS = 128;

const TOOL_SCOPE_CGROUP_RE = /hudson-tool-[^/\s]+\.scope|river-pilot-tool-[^/\s]+\.scope/u;
const TOOL_ENV_RE = /(?:^|\0)(?:HUDSON_TOOL_SESSION|HUDSON_EXTERNAL_TURN|HUDSON_RUNNER_INSTANCE)=/u;

function readLinuxNode(pid: number): SignalProcessNode | undefined {
	if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = statText.lastIndexOf(")");
		if (closeParen < 0) return undefined;
		const fields = statText
			.slice(closeParen + 1)
			.trim()
			.split(/\s+/u);
		const ppid = Number(fields[1]);
		const pgid = Number(fields[2]);
		const startSignature = fields[19];
		let cgroupText: string | undefined;
		try {
			cgroupText = readFileSync(`/proc/${pid}/cgroup`, "utf8");
		} catch {}
		let environText: string | undefined;
		try {
			environText = readFileSync(`/proc/${pid}/environ`, "utf8");
		} catch {}
		return {
			pid,
			ppid: Number.isSafeInteger(ppid) ? ppid : 0,
			pgid: Number.isSafeInteger(pgid) ? pgid : 0,
			...(cgroupText !== undefined ? { cgroupText } : {}),
			...(environText !== undefined ? { environText } : {}),
			...(startSignature !== undefined ? { startSignature } : {}),
		};
	} catch {
		return undefined;
	}
}

export function classifySignalOrigin(input: {
	readonly siCode: number;
	readonly senderPid: number;
	readonly ownPid: number;
	readonly daemonPid?: number;
	readonly serviceManagerPid?: number;
	readonly readNode?: (pid: number) => SignalProcessNode | undefined;
}): SignalOriginVerdict {
	if (input.siCode === CLD_EXITED || input.siCode === CLD_KILLED || input.siCode === CLD_DUMPED) {
		// workaround(xnu-siginfo-overwrite): XNU overwrites si_pid on single-slot SIGCHLD/stop-signal races; refuse shutdown on unidentified sender.
		return {
			origin: "unidentified",
			allowShutdown: false,
			senderPid: input.senderPid,
			hops: 0,
		};
	}
	if (input.senderPid === 0) {
		return { origin: "kernel", allowShutdown: true, senderPid: 0, hops: 0 };
	}
	if (input.senderPid < 0) {
		return {
			origin: "unidentified",
			allowShutdown: false,
			senderPid: input.senderPid,
			hops: 0,
		};
	}
	if (input.daemonPid !== undefined && input.senderPid === input.daemonPid) {
		return { origin: "daemon", allowShutdown: true, senderPid: input.senderPid, hops: 0 };
	}
	if (
		input.senderPid === 1 ||
		(input.serviceManagerPid !== undefined && input.senderPid === input.serviceManagerPid)
	) {
		return {
			origin: "service_manager",
			allowShutdown: true,
			senderPid: input.senderPid,
			hops: 0,
		};
	}

	const readNode = input.readNode ?? readLinuxNode;
	const visited = new Set<number>();
	let cursor = input.senderPid;
	let hops = 0;

	while (cursor > 1 && hops < MAX_SIGNAL_ANCESTRY_HOPS) {
		if (visited.has(cursor)) {
			return {
				origin: "unidentified",
				allowShutdown: false,
				senderPid: input.senderPid,
				hops,
			};
		}
		visited.add(cursor);
		const node = readNode(cursor);
		if (!node) break;

		if (node.cgroupText && TOOL_SCOPE_CGROUP_RE.test(node.cgroupText)) {
			return {
				origin: "tool_scope",
				allowShutdown: false,
				senderPid: input.senderPid,
				hops,
			};
		}
		if (node.environText && TOOL_ENV_RE.test(node.environText)) {
			return {
				origin: "tool_session",
				allowShutdown: false,
				senderPid: input.senderPid,
				hops,
			};
		}
		if (node.pid === input.ownPid) {
			return { origin: "daemon", allowShutdown: true, senderPid: input.senderPid, hops };
		}
		if (node.ppid <= 1 || node.ppid === cursor) break;
		cursor = node.ppid;
		hops += 1;
	}

	if (hops >= MAX_SIGNAL_ANCESTRY_HOPS) {
		return {
			origin: "unidentified",
			allowShutdown: false,
			senderPid: input.senderPid,
			hops,
		};
	}

	return {
		origin: "user",
		allowShutdown: true,
		senderPid: input.senderPid,
		hops,
	};
}

export function evaluateControlPeer(input: {
	readonly peerUid: number;
	readonly ownUid: number;
	readonly peerPid: number;
	readonly externalSessionActive: boolean;
	readonly expectedStartSignature?: string;
	readonly readNode?: (pid: number) => SignalProcessNode | undefined;
}): { readonly allowed: boolean; readonly reason: string } {
	if (input.externalSessionActive) {
		return { allowed: false, reason: "external_session_active" };
	}
	if (input.peerUid !== input.ownUid) {
		return { allowed: false, reason: "uid_mismatch" };
	}
	if (!Number.isSafeInteger(input.peerPid) || input.peerPid <= 1) {
		return { allowed: false, reason: "invalid_pid" };
	}

	const readNode = input.readNode ?? readLinuxNode;
	const first = readNode(input.peerPid);
	if (input.expectedStartSignature && first?.startSignature !== input.expectedStartSignature) {
		return { allowed: false, reason: "start_signature_mismatch" };
	}

	const visited = new Set<number>();
	let cursor = input.peerPid;
	let hops = 0;

	while (cursor > 1 && hops <= MAX_PEER_ANCESTRY_HOPS) {
		if (visited.has(cursor)) {
			return { allowed: false, reason: "ancestry_cycle" };
		}
		visited.add(cursor);
		const node = readNode(cursor);
		if (!node) break;
		if (node.cgroupText && TOOL_SCOPE_CGROUP_RE.test(node.cgroupText)) {
			return { allowed: false, reason: "tool_scope_denied" };
		}
		if (node.environText && TOOL_ENV_RE.test(node.environText)) {
			return { allowed: false, reason: "tool_session_denied" };
		}
		if (node.ppid <= 1 || node.ppid === cursor) break;
		cursor = node.ppid;
		hops += 1;
	}

	if (hops > MAX_PEER_ANCESTRY_HOPS) {
		return { allowed: false, reason: "ancestry_depth_exceeded" };
	}
	return { allowed: true, reason: "ok" };
}
