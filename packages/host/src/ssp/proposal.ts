import { encodeUlidAt } from "@hudson/channels/profiles";
import { issueDelegatedGrant, upsertCoordinatorStateDoc } from "@hudson/project/executive-grants";
import { validateSetupProposalV2 } from "@hudson/project/frontstage";
import { RefusalSignal } from "@hudson/project/refusals";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { base32Encode, sha256 } from "@hudson/protocol/crypto";
import type {
	DelegatedCapabilityGrant,
	SetupProposalV2,
	SetupProposalV2Role,
} from "@hudson/protocol/frontstage";
import { AccountId, InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import {
	type ProposalLaunchedMember,
	type ProposalLaunchParams,
	ProposalLaunchResult,
} from "@hudson/protocol/ssp/proposal";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { kvPrefixBounds } from "../store.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";

const localAccountId = (hostId: string) =>
	"acct_" +
	base32Encode(sha256(new TextEncoder().encode(`hudson/local-account/v1:${hostId}`)))
		.toLowerCase()
		.slice(0, 26);

const ulidFromSeed = (seed: string) =>
	encodeUlidAt(0, Buffer.from(sha256Hex(seed), "hex").subarray(0, 16));

const applyEdits = (proposal: SetupProposalV2, params: ProposalLaunchParams): SetupProposalV2 => {
	const removed = new Set(params.removedRoleIds ?? []);
	const edits = new Map((params.editedRoles ?? []).map((e) => [e.id, e]));
	const mergedRoles: SetupProposalV2Role[] = [];
	for (const role of proposal.roles) {
		if (removed.has(role.id)) continue;
		const edit = edits.get(role.id);
		mergedRoles.push(
			edit
				? {
						...role,
						...(edit.roleId !== undefined ? { roleId: edit.roleId } : {}),
						...(edit.title !== undefined ? { title: edit.title } : {}),
						...(edit.stage !== undefined ? { stage: edit.stage } : {}),
						...(edit.harness !== undefined ? { harness: edit.harness } : {}),
						...(edit.model !== undefined ? { model: edit.model } : {}),
						...(edit.effort !== undefined ? { effort: edit.effort } : {}),
						...(edit.ownedPaths !== undefined ? { ownedPaths: edit.ownedPaths } : {}),
						...(edit.readOnly !== undefined ? { readOnly: edit.readOnly } : {}),
					}
				: role,
		);
	}
	for (const added of params.addedRoles ?? []) {
		if (!removed.has(added.id)) mergedRoles.push(added);
	}
	const baseBranch = params.baseBranch ?? proposal.baseBranch;
	if (
		baseBranch !== undefined &&
		(!baseBranch || baseBranch.startsWith("-") || /[\0\r\n]/u.test(baseBranch))
	) {
		throw new HostCallError({ code: "invalid", message: "Invalid baseBranch." });
	}
	const stages = [...proposal.stages];
	const presentStages = new Set(stages.map((s) => s.stage));
	for (const role of mergedRoles) {
		if (!presentStages.has(role.stage)) {
			presentStages.add(role.stage);
			stages.push({
				stage: role.stage,
				count: mergedRoles.filter((r) => r.stage === role.stage).length,
				dependsOn: [],
				deliverableKind:
					role.stage === "review"
						? "decision"
						: role.stage === "verify"
							? "verification"
							: "code_diff",
			});
		}
	}
	return validateSetupProposalV2({
		...proposal,
		...(baseBranch ? { baseBranch } : {}),
		roles: mergedRoles,
		stages,
	});
};

export const makeProposalHandlers = (deps: SspDeps): SspHandlers => {
	const { dispatchSspCall, identity, missionHome, missions, onMissionWake, store } = deps;

	const resolveAccountId = (requested?: string) =>
		Effect.gen(function* () {
			if (requested && Schema.is(AccountId)(requested)) return requested;
			const saved = asRecord(yield* store.getKv("host:account").pipe(Effect.mapError(mapStoreErr)));
			return Schema.is(AccountId)(saved.accountId)
				? saved.accountId
				: localAccountId(identity.hostId);
		});

	const resolveProfileId = (requested?: string) =>
		Effect.gen(function* () {
			if (requested && Schema.is(InferenceProfileId)(requested)) return requested;
			const row = yield* store
				.read((tx) =>
					tx.get<{ id: string }>(
						"SELECT json_extract(value_json,'$.profileId') AS id FROM kv WHERE key >= ? AND key < ? AND json_extract(value_json,'$.connection')='connected' ORDER BY updated_ms DESC LIMIT 1",
						...kvPrefixBounds("inference_profile:"),
					),
				)
				.pipe(Effect.mapError(mapStoreErr));
			return Schema.is(InferenceProfileId)(row?.id) ? row.id : undefined;
		});

	return {
		"proposal.launch": ownerOnly(
			contracted(({ req, params, nowMs }) =>
				Effect.gen(function* () {
					const input = params as ProposalLaunchParams;
					const proposal = yield* Effect.try({
						try: () => applyEdits(input.proposal, input),
						catch: (err) =>
							new HostCallError({
								code: "invalid",
								message:
									err instanceof RefusalSignal
										? err.receipt.detail
										: err instanceof Error
											? err.message
											: "Invalid proposal.",
							}),
					});
					const hostId = input.hostId ?? identity.hostId;
					const accountId = yield* resolveAccountId(input.accountId);
					const profileId = yield* resolveProfileId(input.profileId);
					const digest = sha256Hex(canonicalJson({ accountId, hostId, proposal }));
					const proposalId = `prop_${ulidFromSeed(digest)}`;
					const existing = yield* store
						.getKv(`proposal_launch:${proposalId}`)
						.pipe(Effect.mapError(mapStoreErr));
					const cached = Schema.decodeUnknownOption(ProposalLaunchResult)(existing);
					if (cached._tag === "Some") return cached.value;

					const projectId = `proj_${ulidFromSeed(`${digest}:project`)}`;
					const opsThreadId = `thr_${ulidFromSeed(`${digest}:ops`)}`;
					const needsCaptain =
						proposal.autoCaptain === true ||
						proposal.roles.length >= 4 ||
						proposal.roles.some((r) => r.roleId === "project-manager" || r.roleId === "manager");
					const captainRole = proposal.roles.find(
						(r) => r.roleId === "project-manager" || r.roleId === "manager",
					);
					const captainThreadId = needsCaptain
						? `thr_${ulidFromSeed(`${digest}:captain:${captainRole?.id ?? "captain"}`)}`
						: null;

					const call = (method: string, callParams: Record<string, unknown>, step: string) =>
						dispatchSspCall({
							...req,
							method,
							params: callParams,
							requestId: sha256Hex(`${proposalId}:${step}`),
						});

					yield* call(
						"project.create",
						{ projectId, name: proposal.name, accountId },
						"project.create",
					);
					yield* call(
						"thread.create",
						{
							threadId: opsThreadId,
							accountId,
							projectId,
							kind: "direct",
							role: "ops",
							title: `Ops · ${proposal.name}`,
							...(profileId ? { inferenceProfileId: profileId } : {}),
						},
						"thread.ops",
					);

					yield* missions.network.enroll(
						{
							projectId,
							homeHostId: hostId,
							ops: { threadId: opsThreadId, hostId, epoch: 1 },
							...(profileId ? { profileId } : {}),
							peers: [],
						},
						true,
					);

					const projectOp = (opName: string, opArgs: Record<string, unknown>, step: string) =>
						missionHome.apply({
							projectId,
							op: opName,
							args: opArgs,
							requestId: sha256Hex(`${proposalId}:${step}`),
							owner: true,
						});

					yield* projectOp(
						"project_init",
						{
							name: proposal.name,
							goal: proposal.goal,
							accountId,
							settings: { proposalV2: proposal, proposalId },
						},
						"project_init",
					);

					if (captainThreadId !== null) {
						yield* call(
							"thread.create",
							{
								threadId: captainThreadId,
								accountId,
								projectId,
								kind: "project",
								role: "project-manager",
								title: proposal.name,
								...(profileId ? { inferenceProfileId: profileId } : {}),
								...(captainRole?.model ? { modelId: captainRole.model } : {}),
							},
							"thread.captain",
						);
						yield* projectOp(
							"executive_principal_set",
							{
								role: "manager",
								threadId: captainThreadId,
								audience: ["owner", "manager"],
								placement: { hostId, epoch: 1 },
							},
							"principal.captain",
						);
					}

					const members: ProposalLaunchedMember[] = [];
					const grants: DelegatedCapabilityGrant[] = [];
					const baseBranch = proposal.baseBranch ?? null;

					for (const role of proposal.roles) {
						const isCaptain =
							captainThreadId !== null &&
							(role.roleId === "project-manager" || role.roleId === "manager");
						const threadId = isCaptain
							? captainThreadId
							: `thr_${ulidFromSeed(`${digest}:role:${role.id}`)}`;
						const staffId = isCaptain ? null : `st_${threadId.slice(4)}`;
						const isReviewer = role.roleId === "reviewer" || role.stage === "review";
						const readOnly = isReviewer || role.readOnly === true;
						const ownedPaths = readOnly ? [] : [...(role.ownedPaths ?? [])];
						const model = role.model ?? "default";
						const harness = role.harness ?? "native";
						const worktreePath =
							!readOnly && ownedPaths.length > 0 ? `worktrees/${projectId}/${role.id}` : null;

						if (!isCaptain) {
							yield* call(
								"thread.create",
								{
									threadId,
									accountId,
									projectId,
									...(staffId ? { staffId } : {}),
									kind: "direct",
									role: role.roleId,
									title: `${role.title ?? role.roleId} · ${proposal.name}`,
									...(profileId ? { inferenceProfileId: profileId } : {}),
									...(role.model ? { modelId: role.model } : {}),
								},
								`thread.${role.id}`,
							);
							if (staffId) {
								yield* projectOp(
									"staff_propose",
									{ seatId: staffId, roleId: role.roleId, hostId },
									`staff.propose.${role.id}`,
								);
								yield* projectOp(
									"staff_transition",
									{ seatId: staffId, toState: "onboarding", expectedVersion: 1 },
									`staff.onboard.${role.id}`,
								);
								yield* projectOp(
									"staff_transition",
									{
										seatId: staffId,
										toState: "active",
										expectedVersion: 2,
										threadId,
										hostId,
									},
									`staff.active.${role.id}`,
								);
							}
						}

						const grant: DelegatedCapabilityGrant = {
							grantId: `dg:${proposalId}:${role.id}`,
							scope: projectId,
							missionId: proposalId,
							threadId: Schema.decodeUnknownSync(ThreadId)(threadId),
							roleId: role.roleId,
							stage: role.stage,
							readOnly,
							ownedPaths,
							planBuilt: true,
							...(baseBranch ? { baseBranch } : {}),
							...(worktreePath ? { worktreePath } : {}),
							expiresMs: 0,
							revoked: false,
						};

						yield* missionHome
							.maintenanceConnection(projectId, (db) =>
								db.writeImmediate((tx) => {
									issueDelegatedGrant(tx, grant, nowMs);
								}),
							)
							.pipe(
								Effect.mapError(
									(err) =>
										new HostCallError({
											code: "invalid",
											message:
												err instanceof RefusalSignal
													? err.receipt.detail
													: err instanceof Error
														? err.message
														: "Failed to issue DelegatedCapabilityGrant.",
										}),
								),
							);

						grants.push(grant);
						members.push({
							id: role.id,
							roleId: role.roleId,
							stage: role.stage,
							threadId,
							staffId,
							harness,
							model,
							readOnly,
							ownedPaths,
							worktreePath,
						});
					}

					if (captainThreadId !== null) {
						yield* missionHome
							.maintenanceConnection(projectId, (db) =>
								db.writeImmediate((tx) => {
									upsertCoordinatorStateDoc(tx, {
										scope: projectId,
										missionId: proposalId,
										threadId: captainThreadId,
										expectedRevision: 0,
										doc: {
											integrationBranch: baseBranch,
											pausedResumeOrder: null,
											workers: members
												.filter((m) => m.threadId !== captainThreadId)
												.map((m) => ({
													threadId: m.threadId,
													roleId: m.roleId,
													worktreePath: m.worktreePath,
													ownedPaths: [...m.ownedPaths],
													status: "working" as const,
													nextGate: null,
													waitingSinceMs: null,
												})),
											openGates: [],
											notes: "",
										},
										nowMs,
									});
								}),
							)
							.pipe(
								Effect.mapError(
									(err) =>
										new HostCallError({
											code: "invalid",
											message:
												err instanceof Error
													? err.message
													: "Failed to initialize CoordinatorStateDoc.",
										}),
								),
							);
					}

					const result: typeof ProposalLaunchResult.Type = {
						proposalId,
						projectId,
						name: proposal.name,
						state: "active",
						digest,
						captainThreadId,
						opsThreadId,
						baseBranch,
						members,
						grants,
					};

					yield* store
						.setKv(`proposal_launch:${proposalId}`, result)
						.pipe(Effect.mapError(mapStoreErr));
					onMissionWake?.(projectId);
					return result;
				}),
			),
		),
	};
};
