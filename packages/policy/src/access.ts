import * as Schema from "effect/Schema";
import {
	ACCESS_LEVELS,
	type AccessAdditions,
	type AccessBinding,
	type AccessContract,
	type AccessLevel,
	AccessLevelSchema,
	type AccessRoot,
	type AccessSetting,
	type AccessSource,
	DESKTOP_PARTS,
	type DesktopPart,
	PolicyError,
	type WorkKind,
} from "./types.ts";

const accessLevelSet = new Set<string>(ACCESS_LEVELS);

function isAccessLevel(value: unknown): value is AccessLevel {
	return typeof value === "string" && accessLevelSet.has(value);
}

function parseAccessLevel(value: unknown): AccessLevel {
	if (isAccessLevel(value)) return value;
	try {
		return Schema.decodeUnknownSync(AccessLevelSchema)(value);
	} catch {
		throw new PolicyError({
			code: "invalid_access",
			message: `Invalid access level: ${String(value)}`,
		});
	}
}

function missingDesktopParts(
	setting: AccessSetting,
	available: readonly DesktopPart[],
): readonly DesktopPart[] {
	const requested: readonly DesktopPart[] =
		setting.level === "desktop" || setting.level === "full"
			? DESKTOP_PARTS
			: (setting.add?.desktop ?? []);
	if (requested.length === 0) return [];
	const availableSet = new Set<DesktopPart>(available);
	const unique: DesktopPart[] = [];
	const seen = new Set<DesktopPart>();
	for (const part of requested) {
		if (!seen.has(part)) {
			seen.add(part);
			if (!availableSet.has(part)) unique.push(part);
		}
	}
	return unique;
}

function mergeAccessAdditions(
	base: AccessAdditions | undefined,
	patch: AccessAdditions | undefined,
): AccessAdditions | undefined {
	if (!base && !patch) return undefined;
	if (!patch) return base;
	const rootMap = new Map<string, "read" | "write">();
	for (const entry of base?.roots ?? []) {
		rootMap.set(entry.path, entry.access);
	}
	for (const entry of patch.roots ?? []) {
		const prev = rootMap.get(entry.path);
		rootMap.set(entry.path, prev === "write" || entry.access === "write" ? "write" : "read");
	}
	const roots: AccessRoot[] = [...rootMap.entries()].map(([path, access]) => ({ path, access }));

	const domainSeen = new Set<string>();
	const domains: string[] = [];
	for (const raw of [...(base?.domains ?? []), ...(patch.domains ?? [])]) {
		const key = raw.trim().toLowerCase();
		if (!key || domainSeen.has(key)) continue;
		domainSeen.add(key);
		domains.push(raw.trim());
	}

	const desktop: DesktopPart[] = [];
	const desktopSeen = new Set<DesktopPart>();
	for (const part of [...(base?.desktop ?? []), ...(patch.desktop ?? [])]) {
		if (!desktopSeen.has(part)) {
			desktopSeen.add(part);
			desktop.push(part);
		}
	}

	if (roots.length === 0 && domains.length === 0 && desktop.length === 0) return undefined;
	return {
		...(roots.length > 0 ? { roots } : {}),
		...(domains.length > 0 ? { domains } : {}),
		...(desktop.length > 0 ? { desktop } : {}),
	};
}

interface ResolveAccessRequest {
	readonly profile?: string | undefined;
	readonly thread?: AccessSetting | undefined;
	readonly role?: string | undefined;
	readonly project?: string | undefined;
	readonly host?: AccessSetting | undefined;
	readonly account?: string | undefined;
	readonly work: WorkKind | (string & {});
	readonly available: readonly DesktopPart[];
	readonly add?: AccessAdditions | undefined;
	readonly selfChange?: "allow" | "fixed" | undefined;
	readonly enforcement?: "managed" | "external" | undefined;
	readonly binding?: AccessBinding | undefined;
}

interface ResolvedAccessResult {
	readonly setting: AccessSetting;
	readonly absent: readonly DesktopPart[];
	readonly source: AccessSource;
	readonly entireHost: boolean;
}

function resolveAccessSetting(request: ResolveAccessRequest): ResolvedAccessResult {
	const selected = request.role ?? request.project;
	let source: AccessSource;
	let entireHost = false;
	let baseSetting: AccessSetting;

	if (request.thread !== undefined) {
		source = "thread";
		baseSetting = {
			...request.thread,
			level: parseAccessLevel(request.thread.level),
		};
	} else if (!selected && !request.profile && request.host !== undefined) {
		source = "host";
		entireHost = true;
		baseSetting = {
			...request.host,
			level: parseAccessLevel(request.host.level),
		};
	} else {
		if (request.role !== undefined) source = "role";
		else if (request.project !== undefined) source = "project";
		else if (request.host?.level !== undefined) source = "host";
		else if (request.account !== undefined) source = "account";
		else source = "default";

		const rawLevel =
			selected ??
			request.host?.level ??
			request.account ??
			(request.work === "coding" ? "workspace" : "full");
		const level = parseAccessLevel(rawLevel);
		baseSetting = {
			...(request.profile !== undefined ? { profile: request.profile } : {}),
			level,
		};
	}

	const setting: AccessSetting =
		request.add !== undefined
			? (() => {
					const mergedAdd = mergeAccessAdditions(baseSetting.add, request.add);
					const copy: AccessSetting = {
						...baseSetting,
						...(mergedAdd !== undefined ? { add: mergedAdd } : {}),
					};
					return copy;
				})()
			: baseSetting;

	return {
		setting,
		absent: missingDesktopParts(setting, request.available),
		source,
		entireHost,
	};
}

export function resolveAccessContract(request: ResolveAccessRequest): AccessContract {
	const resolved = resolveAccessSetting(request);
	return {
		setting: resolved.setting,
		absent: resolved.absent,
		selfChange: request.selfChange ?? "allow",
		source: resolved.source,
		entireHost: resolved.entireHost,
		enforcement: request.enforcement ?? "managed",
		...(request.binding !== undefined ? { binding: request.binding } : {}),
	};
}

export interface AccessChangeInput {
	readonly scope: "thread" | "run" | "command";
	readonly caller: "owner" | "agent";
	readonly setting?: AccessSetting | undefined;
	readonly proposal?:
		| {
				readonly level?: AccessLevel | undefined;
				readonly profile?: string | undefined;
				readonly add?: AccessAdditions | undefined;
		  }
		| undefined;
	readonly conversationId?: number | undefined;
	readonly runStart?: number | undefined;
	readonly commandDigest?: string | undefined;
	readonly commandRevision?: number | undefined;
	readonly available: readonly DesktopPart[];
}

export type AccessChangeOutcome =
	| {
			readonly applied: true;
			readonly contract: AccessContract;
			readonly binding: AccessBinding;
	  }
	| {
			readonly applied: false;
			readonly code: "access_fixed";
	  };

export function applyAccessChange(
	current: AccessContract,
	change: AccessChangeInput,
): AccessChangeOutcome {
	// invariant(03-effect-architecture/01 §Access 1): immediate effect without extra owner approval or restart gate unless fixed
	if (current.selfChange === "fixed" && change.caller !== "owner") {
		return { applied: false, code: "access_fixed" };
	}

	let nextSetting: AccessSetting;
	if (change.setting !== undefined) {
		nextSetting = {
			...change.setting,
			level: parseAccessLevel(change.setting.level),
		};
	} else if (change.proposal !== undefined) {
		const level =
			change.proposal.level !== undefined
				? parseAccessLevel(change.proposal.level)
				: current.setting.level;
		const profile =
			change.proposal.profile !== undefined ? change.proposal.profile : current.setting.profile;
		const add =
			change.proposal.add !== undefined
				? mergeAccessAdditions(current.setting.add, change.proposal.add)
				: current.setting.add;
		nextSetting = {
			...current.setting,
			...(profile !== undefined ? { profile } : {}),
			level,
			...(add !== undefined ? { add } : {}),
		};
	} else {
		nextSetting = current.setting;
	}

	const prevThreadRev = current.binding?.threadRev ?? 0;
	const prevCommandRev = current.binding?.commandRev ?? 0;
	const nextThreadRev = change.scope === "thread" ? prevThreadRev + 1 : prevThreadRev;
	const nextCommandRev =
		change.scope === "command" ? (change.commandRevision ?? prevCommandRev + 1) : undefined;

	const binding: AccessBinding =
		change.scope === "thread"
			? {
					scope: "thread",
					threadRev: nextThreadRev,
				}
			: change.scope === "run"
				? {
						scope: "run",
						threadRev: nextThreadRev,
						...(change.conversationId !== undefined
							? { conversationId: change.conversationId }
							: {}),
						...(change.runStart !== undefined ? { runStart: change.runStart } : {}),
					}
				: {
						scope: "command",
						threadRev: nextThreadRev,
						...(change.conversationId !== undefined
							? { conversationId: change.conversationId }
							: {}),
						...(change.runStart !== undefined ? { runStart: change.runStart } : {}),
						...(nextCommandRev !== undefined ? { commandRev: nextCommandRev } : {}),
						...(change.commandDigest !== undefined ? { commandDigest: change.commandDigest } : {}),
					};

	const contract: AccessContract = {
		setting: nextSetting,
		absent: missingDesktopParts(nextSetting, change.available),
		selfChange: current.selfChange,
		source: "thread",
		entireHost: false,
		enforcement: current.enforcement,
		binding,
	};

	return { applied: true, contract, binding };
}
