import { encodeUlidAt } from "@hudson/channels/profiles";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { composerObjective } from "@hudson/protocol/decisions-executive";
import { nextDailyWatchTime, SetupState } from "@hudson/protocol/frontstage";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import { resolveInlineSubmissionRef } from "./inline-decisions.ts";
import { missionPhase } from "./mission-phase.ts";
import type { LocalSspCallHandler } from "./session.ts";

type Call = (
	method: string,
	params: Record<string, unknown>,
	step: string,
) => Effect.Effect<unknown, HostCallError>;
function ensureThread(
	call: Call,
	threadId: string,
	create: Record<string, unknown>,
	expected: Record<string, unknown>,
	[createStep, getStep]: readonly [string, string],
	mismatch?: () => HostCallError,
) {
	return call("thread.create", { threadId, ...create }, createStep).pipe(
		Effect.catch((original) =>
			call("thread.get", { threadId }, getStep).pipe(
				Effect.filterOrFail(
					(data) => {
						const thread = (data as { thread?: Record<string, unknown> } | null)?.thread;
						return !!thread && Object.entries(expected).every(([k, v]) => thread[k] === v);
					},
					() => mismatch?.() ?? original,
				),
			),
		),
		Effect.asVoid,
	);
}
type Enroll = (params: unknown, createOnly: boolean) => Effect.Effect<unknown, HostCallError>;
export function materializeProjectSetup(
	raw: unknown,
	dispatch: LocalSspCallHandler,
	owner: Parameters<LocalSspCallHandler>[0],
	enroll: Enroll,
) {
	const failed = () =>
		new HostCallError({
			code: "conflict",
			message: "Project activation no longer matches the confirmed preview.",
		});
	return Effect.gen(function* () {
		const { setup } = yield* Schema.decodeUnknownEffect(Schema.Struct({ setup: SetupState }))(
			raw,
		).pipe(Effect.mapError(failed));
		if (setup.state === "active") return;
		const { card } = setup;
		const cardStart = setup.createdMs;
		const call = (method: string, params: Record<string, unknown>, step: string) =>
			dispatch({ ...owner, method, params, requestId: sha256Hex(`${card.id}:${step}`) });
		const op = (name: string, args: Record<string, unknown>, step = name) =>
			call("project.op", { projectId: card.projectId, op: name, args }, step).pipe(
				Effect.flatMap((value) =>
					Schema.decodeUnknownEffect(Schema.Struct({ status: Schema.Literal("applied") }))(
						value,
					).pipe(Effect.mapError(failed)),
				),
			);
		const ops = card.roles.find((r) => r.role === "ops");
		if (!ops) return yield* failed();
		yield* enroll(
			{
				projectId: card.projectId,
				homeHostId: card.host,
				ops: { threadId: ops.thread, hostId: card.host, epoch: 1 },
				profileId: card.profile,
				peers: [],
			},
			true,
		);
		yield* op("project_init", {
			name: card.name,
			goal: card.goal,
			accountId: card.accountId,
			settings: { executiveSetup: card },
		});
		let lectureWatch: { source: string; watchDigest: string } | undefined;
		for (const watch of card.watches) {
			const source = `setup-${card.id.slice(0, 24)}-${watch.domain}`;
			const intervalMs = watch.intervalMinutes * 60000;
			yield* op(
				"signal_profile",
				{
					source,
					ingress: "schedule",
					audience: ["owner"],
					quietThrough: 1,
					digestThrough: 3,
					digestAnchorMs: 0,
					cadenceMs: intervalMs,
					reason: `Review updates for ${watch.domain}`,
					options: ["Review records", "Keep watching"],
					recommendation: "Review records",
				},
				`${source}-profile`,
			);
			const watchSpec = {
				source,
				read: { domain: watch.domain, limit: watch.limit },
				firstMs: watch.timesUtc ? nextDailyWatchTime(cardStart - 1, watch.timesUtc) : cardStart,
				...(watch.timesUtc ? { timesUtc: watch.timesUtc } : {}),
				intervalMs,
				filters: watch.filters ?? [],
				severity: 2,
				presentation: "summary",
			};
			yield* op("domain_watch", watchSpec, `${source}-watch`);
			if (watch.domain === "lectures")
				lectureWatch = { source, watchDigest: sha256Hex(canonicalJson(watchSpec)) };
		}
		for (const role of card.roles) {
			const manager = role.role === "manager";
			const staff = !manager && role.role !== "ops";
			const staffId = `st_${role.thread.slice(4)}`;
			const expected = {
				account_id: card.accountId,
				project_id: card.projectId,
				role: manager ? "project-manager" : staff ? "staff" : "ops",
				host_id: card.host,
				model_id: role.family,
				placement_state: "here",
			};
			yield* ensureThread(
				call,
				role.thread,
				{
					accountId: card.accountId,
					...(staff ? { staffId } : {}),
					projectId: card.projectId,
					kind: manager ? "project" : "direct",
					role: expected.role,
					title: manager ? card.name : `${role.role} · ${card.name}`,
					inferenceProfileId: card.profile,
					modelId: role.family,
				},
				expected,
				[role.role, `${role.role}-existing`],
			);
			if (staff) {
				yield* op(
					"staff_propose",
					{ seatId: staffId, roleId: role.role, hostId: card.host },
					`${role.role}-propose`,
				);
				yield* op(
					"staff_transition",
					{ seatId: staffId, toState: "onboarding", expectedVersion: 1 },
					`${role.role}-onboard`,
				);
				yield* op(
					"staff_transition",
					{
						seatId: staffId,
						toState: "active",
						expectedVersion: 2,
						threadId: role.thread,
						hostId: card.host,
					},
					`${role.role}-activate`,
				);
			}
			if (manager)
				yield* op("executive_principal_set", {
					role: "manager",
					threadId: role.thread,
					audience: ["owner", "manager"],
					placement: { hostId: card.host, epoch: 1 },
				});
		}
		if (
			card.lectureConsent &&
			lectureWatch &&
			card.lectureConsent.expiresMs > (yield* Clock.currentTimeMillis)
		) {
			const manager = card.roles.find((r) => r.role === "manager");
			if (!manager) return yield* failed();
			const terms = {
				...card.lectureConsent,
				...lectureWatch,
				homeEpoch: 1,
				generation: 1,
				thread: ops.thread,
			};
			const text = `/lecture_consent ${canonicalJson(terms)}`;
			const cmd = composerObjective(card.projectId, card.host, text);
			if (!cmd) return yield* failed();
			const requestId = sha256Hex(`${card.id}:lecture-consent`);
			const delivery = yield* dispatch({
				...owner,
				method: "thread.submit",
				requestId,
				params: {
					thread: manager.thread,
					content: [{ type: "text", text }],
					whenBusy: "followUp",
					attachments: [],
					data: { roomRequest: requestId, historyAudience: cmd.audience, objective: cmd.objective },
				},
			});
			const ref = yield* resolveInlineSubmissionRef(
				manager.thread,
				delivery,
				Effect.flatMap(mintUuidv7, (pollRequestId) =>
					dispatch({
						...owner,
						method: "project.op",
						requestId: pollRequestId,
						params: {
							projectId: card.projectId,
							op: "history_search",
							args: { threadId: manager.thread, roomRequest: requestId, limit: 1 },
						},
					}),
				),
				cmd.objective.payloadDigest,
				failed,
				"100 millis",
				30,
			);
			yield* op("lecture_consent", {
				terms,
				owner_submission_ref: ref,
				roomSeat: { thread: manager.thread, host: card.host, epoch: 1, generation: 1 },
			});
		}
		yield* call(
			"project.create",
			{ projectId: card.projectId, name: card.name, accountId: card.accountId },
			"directory",
		);
		yield* missionPhase("after:setup-directory", card.id);
	});
}

export function materializeHomeSeats(
	scope: string,
	host: string,
	profile: string | undefined,
	source: string | undefined,
	chief: string | undefined,
	dispatch: LocalSspCallHandler,
	owner: Parameters<LocalSspCallHandler>[0],
) {
	return Effect.gen(function* () {
		const dream =
			"thr_" +
			encodeUlidAt(
				0,
				Buffer.from(sha256Hex(["investigator", scope].join("/")), "hex").subarray(0, 16),
			);
		const call = (method: string, params: Record<string, unknown>, step: string) =>
			dispatch({ ...owner, method, params, requestId: sha256Hex(`${scope}/setup/${step}`) });
		for (const [role, threadId] of [
			...(chief ? [["chief", chief] as const] : []),
			["dream", dream] as const,
		]) {
			const kind = role === "chief" ? "chief" : "direct";
			const account = scope.startsWith("acct_");
			yield* ensureThread(
				call,
				threadId,
				{
					kind,
					role,
					...(profile ? { inferenceProfileId: profile } : {}),
					...(account ? { accountId: scope } : { projectId: scope }),
				},
				{
					kind,
					role,
					...(account ? { account_id: scope, project_id: null } : { project_id: scope }),
				},
				[`${role}/create`, `${role}/get`],
				() =>
					new HostCallError({
						code: "conflict",
						message: "Setup thread belongs to a different principal.",
					}),
			);
			if (profile)
				yield* call(
					"thread.setInference",
					{ threadId, pending: { profileId: profile } },
					`${role}/profile/${profile}`,
				);
		}
		return { dream, source: source ?? dream, chief, host };
	});
}
