import { resolveAccessContract } from "@hudson/policy/access";
import type { AccessContract, AccessSetting } from "@hudson/policy/types";

type AccessScopeKey = "threads" | "projects" | "roles" | "hosts" | "accounts";

export interface RunBinding {
	readonly conversationId?: number;
	readonly runStart?: number;
}

export interface StoredAccessEntry {
	readonly runs?: Readonly<
		Record<number, { readonly start: number; readonly setting: AccessSetting }>
	>;
	readonly setting?: AccessSetting;
	readonly selfChange?: "allow" | "fixed";
}

export interface StoredAccess {
	readonly rev: number;
	readonly threads: Readonly<Record<string, StoredAccessEntry>>;
	readonly projects: Readonly<Record<string, StoredAccessEntry>>;
	readonly roles: Readonly<Record<string, StoredAccessEntry>>;
	readonly hosts: Readonly<Record<string, StoredAccessEntry>>;
	readonly accounts: Readonly<Record<string, StoredAccessEntry>>;
}

export type AccessScope =
	| { readonly kind: "thread"; readonly thread: string }
	| { readonly kind: "project"; readonly project: string }
	| { readonly kind: "role"; readonly project: string; readonly role: string }
	| { readonly kind: "host"; readonly host: string; readonly workKind?: string }
	| { readonly kind: "account"; readonly workKind: string };

export interface ThreadFacts {
	readonly thread_id: string;
	readonly project_id: string | null;
	readonly staff_id: string | null;
	readonly role: string;
	readonly directory_path: string;
}

export const ACCESS_KEY = "policy.access";
export const EMPTY_ACCESS: StoredAccess = {
	rev: 0,
	threads: {},
	projects: {},
	roles: {},
	hosts: {},
	accounts: {},
};
export const scopeSlot = (scope: AccessScope): readonly [AccessScopeKey, string] =>
	scope.kind === "thread"
		? ["threads", scope.thread]
		: scope.kind === "project"
			? ["projects", scope.project]
			: scope.kind === "role"
				? ["roles", `${scope.project}/${scope.role}`]
				: scope.kind === "host"
					? ["hosts", `${scope.host}/${scope.workKind ?? "*"}`]
					: ["accounts", scope.workKind];

export const accessContract = (
	hostId: string,
	facts: ThreadFacts,
	access: StoredAccess,
	run?: RunBinding,
): AccessContract => {
	const levelOf = (entry: StoredAccessEntry | undefined) => entry?.setting?.level;
	const role = facts.project_id ? access.roles[`${facts.project_id}/${facts.role}`] : undefined;
	const project = facts.project_id ? access.projects[facts.project_id] : undefined;
	const host = access.hosts[`${hostId}/coding`] ?? access.hosts[`${hostId}/*`];
	const thread = access.threads[facts.thread_id];
	const selfChange =
		thread?.selfChange ?? role?.selfChange ?? project?.selfChange ?? host?.selfChange;
	const overlay =
		run?.conversationId === undefined || selfChange === "fixed"
			? undefined
			: thread?.runs?.[run.conversationId];
	return resolveAccessContract({
		thread: overlay && overlay.start === run?.runStart ? overlay.setting : thread?.setting,
		role: levelOf(role),
		project: levelOf(project),
		host: host?.setting,
		account: levelOf(access.accounts.coding),
		work: "coding",
		available: [],
		selfChange,
	});
};

export const threadSetting = (
	entry: StoredAccessEntry,
	setting: AccessSetting,
	run?: RunBinding,
): StoredAccessEntry => {
	if (run?.conversationId === undefined || run.runStart === undefined)
		return { ...withoutRunSettings(entry), setting };
	return {
		...entry,
		runs: { ...entry.runs, [run.conversationId]: { start: run.runStart, setting } },
	};
};

export const withoutRunSettings = ({ runs: _, ...rest }: StoredAccessEntry): StoredAccessEntry =>
	rest;
