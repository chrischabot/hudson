import { canonicalBytes } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { ThreadId } from "@hudson/protocol/ids";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";
import type { ChannelPlan, OutboundFileDescriptor, PlanTask } from "./algebra.ts";
import { buildSuggestedReplyButtons, type SuggestedReplyButton } from "./cards.ts";
import {
	ChannelError,
	type ChannelPlatform,
	type ChannelProfile,
	channelMarkdown,
	channelProfile,
	channelThreadLink,
} from "./profiles.ts";

export const NATIVE_STREAM_CADENCE_MS = 250;
export const EDITABLE_STREAM_CADENCE_MS = 1_100;

export interface ChannelMirrorOrigin {
	readonly kind: "channel";
	readonly bindingId: string;
	readonly conversationId: string;
	readonly platform: ChannelPlatform;
	readonly profile: Pick<ChannelProfile, "supportsEdit" | "nativeStream" | "maxLength">;
	readonly platformMessageIds?: readonly string[];
	readonly senderId?: string;
}

export type MirrorFrame =
	| {
			readonly t: "stream.open";
			readonly outboundId: string;
			readonly conversationId: string;
			readonly replyTo?: string;
			readonly plan?: ChannelPlan;
			readonly recipientUserId?: string;
	  }
	| {
			readonly t: "stream.delta";
			readonly outboundId: string;
			readonly seq: number;
			readonly text?: string;
			readonly step?: PlanTask;
			readonly plan?: ChannelPlan;
	  }
	| {
			readonly t: "stream.close";
			readonly outboundId: string;
			readonly finalMarkdown: string;
			readonly plan?: ChannelPlan;
			readonly files?: readonly OutboundFileDescriptor[];
			readonly buttons?: readonly SuggestedReplyButton[];
			readonly splitOutboundIds?: readonly string[];
	  }
	| {
			readonly t: "post";
			readonly outboundId: string;
			readonly conversationId: string;
			readonly replyTo?: string;
			readonly markdown: string;
			readonly files?: readonly OutboundFileDescriptor[];
			readonly buttons?: readonly SuggestedReplyButton[];
	  };

export function channelPlanMarkdown(plan: ChannelPlan): string {
	return [
		plan.title,
		...plan.tasks.map(
			(task) =>
				`- [${task.status === "complete" ? "x" : " "}] ${task.title}${task.status === "in_progress" ? " (in progress)" : task.status === "error" ? " (failed)" : ""}`,
		),
	].join("\n");
}

function isNoReplyPrefix(text: string): boolean {
	const trimmed = text.trim();
	if (!trimmed) return true;
	return "NO_REPLY".startsWith(trimmed);
}

function isNoReplyFinal(text: string): boolean {
	return text.trim() === "NO_REPLY";
}

export function preallocateMirrorOutboundId(params: {
	readonly runId: string;
	readonly bindingId: string;
	readonly conversationId: string;
	readonly part: string;
}): string {
	const key = derivedKey(
		"channel-mirror",
		params.runId,
		params.bindingId,
		params.conversationId,
		params.part,
	);
	// invariant(ids.ts OutboundMessageIdString): a ULID's leading character is 0-7
	return `out_0${key
		.slice(1, 26)
		.toUpperCase()
		.replace(/[^0-9A-HJKMNP-TV-Z]/gu, "0")}`;
}

interface ChannelMirrorPorts {
	readonly runId: string;
	readonly threadId: ThreadId;
	readonly appOrigin: string | null;
	readonly send: (bindingId: string, frame: MirrorFrame) => Effect.Effect<void, ChannelError>;
	readonly outboundId?: (
		runId: string,
		origin: ChannelMirrorOrigin,
		part: string,
	) => Effect.Effect<string, ChannelError>;
}

interface MirrorDestinationState {
	readonly origin: ChannelMirrorOrigin;
	readonly id: string;
	seq: number;
	offset: number;
	stepRevision: number;
	opened: boolean;
	interrupted: boolean;
	scheduledFiber: Fiber.Fiber<void, never> | undefined;
}

interface ChannelMirrorSession {
	readonly text: (delta: string) => Effect.Effect<void>;
	readonly progress: (step: PlanTask) => Effect.Effect<void>;
	readonly plan: (params: {
		readonly key: string;
		readonly revision: number;
		readonly phase: "made" | "updated" | "complete";
		readonly plan: ChannelPlan;
		readonly ownerRequestedProgress: boolean;
	}) => Effect.Effect<void, ChannelError>;
	readonly flushNow: () => Effect.Effect<void>;
	readonly finish: (params: {
		readonly markdown: string;
		readonly entryId: number;
		readonly files?: readonly OutboundFileDescriptor[];
		readonly suggestedReplies?: readonly string[];
	}) => Effect.Effect<void, ChannelError>;
	readonly cadenceMsFor: (bindingId: string) => number | undefined;
}

export function beginChannelMirror(params: {
	readonly ports: ChannelMirrorPorts;
	readonly origins: readonly ChannelMirrorOrigin[];
}): Effect.Effect<ChannelMirrorSession, ChannelError, Scope.Scope> {
	return Effect.gen(function* () {
		const { ports } = params;
		const deduped = new Map<string, ChannelMirrorOrigin>();
		for (const origin of params.origins) {
			deduped.set(JSON.stringify([origin.bindingId, origin.conversationId]), origin);
		}

		const deriveId = (
			origin: ChannelMirrorOrigin,
			part: string,
		): Effect.Effect<string, ChannelError> =>
			ports.outboundId
				? ports.outboundId(ports.runId, origin, part)
				: Effect.succeed(
						preallocateMirrorOutboundId({
							runId: ports.runId,
							bindingId: origin.bindingId,
							conversationId: origin.conversationId,
							part,
						}),
					);

		const targets: MirrorDestinationState[] = [];
		for (const origin of deduped.values()) {
			const id = yield* deriveId(origin, "answer");
			targets.push({
				origin,
				id,
				seq: 0,
				offset: 0,
				stepRevision: 0,
				opened: false,
				interrupted: false,
				scheduledFiber: undefined,
			});
		}

		let textBuf = "";
		let currentStep: PlanTask | undefined;
		let stepRev = 0;
		let closed = false;

		const cancelTimers = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				closed = true;
				for (const t of targets) {
					if (t.scheduledFiber) {
						yield* Fiber.interrupt(t.scheduledFiber);
						t.scheduledFiber = undefined;
					}
				}
			});

		yield* Effect.addFinalizer(() => cancelTimers());

		const flushTarget = (target: MirrorDestinationState): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (target.interrupted || isNoReplyPrefix(textBuf)) return;
				const { origin, id } = target;
				if (!target.opened) {
					const replyTo = origin.platformMessageIds?.at(-1);
					yield* ports.send(origin.bindingId, {
						t: "stream.open",
						outboundId: id,
						conversationId: origin.conversationId,
						...(origin.platform === "slack" && origin.senderId
							? { recipientUserId: origin.senderId }
							: {}),
						...(replyTo ? { replyTo } : {}),
					});
					target.opened = true;
				}
				const deltaText = textBuf.slice(target.offset);
				const rev = stepRev;
				const step = target.stepRevision < rev ? currentStep : undefined;
				if (deltaText || step) {
					yield* ports.send(origin.bindingId, {
						t: "stream.delta",
						outboundId: id,
						seq: target.seq + 1,
						...(deltaText ? { text: deltaText } : {}),
						...(step ? { step } : {}),
					});
					target.seq += 1;
					target.offset += deltaText.length;
					target.stepRevision = rev;
				}
			}).pipe(
				Effect.catch(() =>
					Effect.sync(() => {
						target.interrupted = true;
					}),
				),
			);

		const scheduleChanges = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (closed || isNoReplyPrefix(textBuf)) return;
				for (const target of targets) {
					const { profile } = target.origin;
					if (
						!(profile.nativeStream || profile.supportsEdit) ||
						target.scheduledFiber ||
						target.interrupted
					) {
						continue;
					}
					// invariant(AD-32): streaming progress cadence is 250ms for native streams and 1,100ms for editable messages
					const cadenceMs = profile.nativeStream
						? NATIVE_STREAM_CADENCE_MS
						: EDITABLE_STREAM_CADENCE_MS;
					const fiber = yield* Effect.forkDetach(
						Effect.sleep(Duration.millis(cadenceMs)).pipe(
							Effect.andThen(flushTarget(target)),
							Effect.ensuring(
								Effect.sync(() => {
									target.scheduledFiber = undefined;
								}),
							),
						),
					);
					target.scheduledFiber = fiber;
				}
			});

		const text: ChannelMirrorSession["text"] = (delta) =>
			Effect.gen(function* () {
				if (closed || !delta || targets.length === 0) return;
				textBuf += delta;
				yield* scheduleChanges();
			});

		const progress: ChannelMirrorSession["progress"] = (step) =>
			Effect.gen(function* () {
				if (closed) return;
				currentStep = step;
				stepRev += 1;
				yield* scheduleChanges();
			});

		const flushNow: ChannelMirrorSession["flushNow"] = () =>
			Effect.gen(function* () {
				for (const target of targets) {
					if (target.origin.profile.nativeStream || target.origin.profile.supportsEdit) {
						yield* flushTarget(target);
					}
				}
			});

		const plan: ChannelMirrorSession["plan"] = (p) =>
			Effect.gen(function* () {
				if (closed) return;
				if (
					!p.key ||
					!Number.isSafeInteger(p.revision) ||
					p.revision < 1 ||
					(p.phase === "made" && p.revision !== 1) ||
					(p.phase === "updated" && p.revision < 2)
				) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_argument",
							message: "Invalid channel plan revision",
						}),
					);
				}
				const markdown = channelPlanMarkdown(p.plan);
				for (const { origin } of targets) {
					const editable = origin.profile.supportsEdit || origin.profile.nativeStream;
					if (!editable && (!p.ownerRequestedProgress || p.phase === "updated")) continue;
					const outboundId = yield* deriveId(
						origin,
						editable ? `plan:${p.key}` : `plan:${p.key}:${p.phase}`,
					);
					const replyTo = origin.platformMessageIds?.at(-1);
					const frame: MirrorFrame = !editable
						? {
								t: "post",
								outboundId,
								conversationId: origin.conversationId,
								...(replyTo ? { replyTo } : {}),
								markdown,
							}
						: p.phase === "made"
							? {
									t: "stream.open",
									outboundId,
									conversationId: origin.conversationId,
									...(replyTo ? { replyTo } : {}),
									plan: p.plan,
								}
							: p.phase === "complete"
								? {
										t: "stream.close",
										outboundId,
										finalMarkdown: markdown,
										plan: p.plan,
									}
								: {
										t: "stream.delta",
										outboundId,
										seq: p.revision - 1,
										plan: p.plan,
									};
					yield* ports.send(origin.bindingId, frame);
				}
			});

		const finish: ChannelMirrorSession["finish"] = (f) =>
			Effect.gen(function* () {
				yield* cancelTimers();
				if (isNoReplyFinal(f.markdown) || targets.length === 0) return;

				const link = ports.appOrigin
					? channelThreadLink(ports.appOrigin, ports.threadId, f.entryId)
					: undefined;
				const files = f.files ?? [];

				for (const target of targets) {
					const { origin, id } = target;
					const profile = { ...channelProfile(origin.platform), ...origin.profile };
					const cardToken = f.suggestedReplies?.length
						? hexEncode(
								sha256(
									canonicalBytes([
										"sr-card",
										ports.runId,
										ports.threadId,
										f.entryId,
										origin.bindingId,
										origin.conversationId,
										id,
									]),
								),
							).slice(0, 8)
						: undefined;
					const replyButtons = buildSuggestedReplyButtons(f.suggestedReplies, profile, cardToken);
					const parts = [...channelMarkdown(f.markdown, profile.maxLength, link)];
					const replyTo = origin.platformMessageIds?.at(-1);

					const postPart = (
						partKey: string,
						markdown: string,
						partFiles?: readonly OutboundFileDescriptor[],
						buttons?: readonly SuggestedReplyButton[],
					): Effect.Effect<void, ChannelError> =>
						Effect.gen(function* () {
							const outboundId = partKey === "answer" ? id : yield* deriveId(origin, partKey);
							yield* ports.send(origin.bindingId, {
								t: "post",
								outboundId,
								conversationId: origin.conversationId,
								...(replyTo ? { replyTo } : {}),
								markdown,
								...(partFiles?.length ? { files: partFiles } : {}),
								...(buttons?.length ? { buttons } : {}),
							});
						});

					if (
						(profile.nativeStream || profile.supportsEdit) &&
						(target.opened || parts.length > 0)
					) {
						if (!target.opened) {
							yield* ports.send(origin.bindingId, {
								t: "stream.open",
								outboundId: id,
								conversationId: origin.conversationId,
								...(replyTo ? { replyTo } : {}),
								...(origin.platform === "slack" && origin.senderId
									? { recipientUserId: origin.senderId }
									: {}),
							});
						}
						const firstPart = parts.shift() ?? "";
						const overflowIds: string[] = [];
						for (let i = 0; i < parts.length; i++) {
							overflowIds.push(yield* deriveId(origin, `overflow-${i}`));
						}
						yield* ports.send(origin.bindingId, {
							t: "stream.close",
							outboundId: id,
							finalMarkdown: firstPart,
							...(files.length > 0 ? { files } : {}),
							...(parts.length === 0 && replyButtons.length > 0 ? { buttons: replyButtons } : {}),
							...(overflowIds.length > 0 ? { splitOutboundIds: overflowIds } : {}),
						});
						for (const [i, part] of parts.entries()) {
							yield* postPart(
								`overflow-${i}`,
								part,
								undefined,
								i === parts.length - 1 ? replyButtons : undefined,
							);
						}
					} else {
						for (const [i, part] of parts.entries()) {
							yield* postPart(
								i === 0 ? "answer" : `overflow-${i}`,
								part,
								undefined,
								i === parts.length - 1 ? replyButtons : undefined,
							);
						}
						for (const [i, file] of files.entries()) {
							if (origin.platform === "github") {
								if (!link) {
									return yield* Effect.fail(
										new ChannelError({
											code: "invalid_argument",
											message: "GitHub files require an application origin",
											platform: "github",
										}),
									);
								}
								const url = new URL(link);
								url.searchParams.set("panel", "file");
								url.searchParams.set("item", `hudson://attachment/${file.sha256}/${file.filename}`);
								const label = file.filename.replace(/[\\[\]]/gu, "\\$&").replace(/[\r\n]/gu, " ");
								yield* postPart(`file-${i}`, `[${label}](${url.href})`);
							} else {
								yield* postPart(`file-${i}`, "", [file]);
							}
						}
					}
				}
			});

		const cadenceMsFor: ChannelMirrorSession["cadenceMsFor"] = (bindingId) => {
			const target = targets.find((t) => t.origin.bindingId === bindingId);
			if (!target) return undefined;
			if (target.origin.profile.nativeStream) return NATIVE_STREAM_CADENCE_MS;
			if (target.origin.profile.supportsEdit) return EDITABLE_STREAM_CADENCE_MS;
			return undefined;
		};

		return {
			text,
			progress,
			plan,
			flushNow,
			finish,
			cadenceMsFor,
		};
	});
}
