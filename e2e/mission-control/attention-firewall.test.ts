import { expect, test } from "bun:test";
import { makeChannelNotifications } from "@hudson/channels/notifications";
import { makeInMemoryChannelStorage } from "@hudson/channels/storage";
import { AttentionFirewall, AttentionFirewallLive } from "@hudson/host/attention-firewall";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import * as Effect from "effect/Effect";
import { CHIEF, PROJECTS, startMorning } from "./morning.ts";

test("worker notify_user/needs relays upward Worker -> Captain -> Chief, falls back past retired parents, and keeps OS Dock badge blocking-only", async () => {
	const notifications = makeChannelNotifications(makeInMemoryChannelStorage());

	const outcome = await Effect.runPromise(
		Effect.gen(function* () {
			const firewall = yield* AttentionFirewall;

			yield* firewall.registerThread({
				threadId: CHIEF,
				lifecycle: "active",
				isDelegate: true,
			});
			yield* firewall.registerThread({
				threadId: PROJECTS.fieldnotes.manager,
				lifecycle: "active",
				reportsToThreadId: CHIEF,
				chiefThreadId: CHIEF,
			});
			yield* firewall.registerThread({
				threadId: "thr_worker_1",
				lifecycle: "working",
				reportsToThreadId: PROJECTS.fieldnotes.manager,
				projectManagerThreadId: PROJECTS.fieldnotes.manager,
				chiefThreadId: CHIEF,
			});

			const relayedToCaptain = yield* firewall.recordChannelNotice(notifications, {
				noticeId: "notice-worker-1",
				threadId: "thr_worker_1",
				urgency: "urgent",
				markdown: "Worker hit an interface ambiguity.",
				needs: ["Confirm schema shape", "Decide migration owner"],
				callerKind: "thread",
				blocking: true,
			});

			yield* firewall.registerThread({
				threadId: PROJECTS.fieldnotes.manager,
				lifecycle: "retired",
				reportsToThreadId: CHIEF,
				chiefThreadId: CHIEF,
			});

			const relayedAfterRetire = yield* firewall.recordChannelNotice(notifications, {
				noticeId: "notice-worker-2",
				threadId: "thr_worker_1",
				urgency: "urgent",
				markdown: "Captain retired early; escalating.",
				needs: ["Need immediate owner signoff"],
				callerKind: "thread",
				blocking: true,
			});

			yield* firewall.registerThread({
				threadId: "thr_captain_leaf",
				lifecycle: "retired",
				reportsToThreadId: null,
				chiefThreadId: null,
			});
			yield* firewall.registerThread({
				threadId: "thr_worker_leaf",
				lifecycle: "working",
				reportsToThreadId: "thr_captain_leaf",
				projectManagerThreadId: "thr_captain_leaf",
				chiefThreadId: CHIEF,
			});
			const relayedPastLeafRetiredCaptain = yield* firewall.resolveRelayTarget(
				"thr_worker_leaf",
				"thread",
			);

			yield* firewall.setFocusedThread(CHIEF);
			const focusedSuppressed = yield* firewall.evaluateNotification({
				threadId: CHIEF,
				urgency: "normal",
				markdown: "Chief interactive reply",
				callerKind: "user_typed",
				blocking: false,
				windowFocused: true,
			});

			const unblocked = yield* firewall.evaluateNotification({
				threadId: CHIEF,
				urgency: "urgent",
				markdown: "Owner action required",
				callerKind: "user_typed",
				blocking: true,
				focusedThreadId: null,
			});

			const items: readonly Pick<InboxItem, "tab" | "kind" | "snoozedUntil" | "blocks">[] = [
				{ tab: "needs_you", kind: "decision", snoozedUntil: null, blocks: 1 },
				{ tab: "needs_you", kind: "decision", snoozedUntil: null, blocks: 0 },
				{ tab: "needs_you", kind: "decision", snoozedUntil: 1_900_000_000_000, blocks: 2 },
				{ tab: "closed", kind: "decision", snoozedUntil: null, blocks: 3 },
			];
			const badgeCount = yield* firewall.dockBadgeCount(items);

			return {
				relayedToCaptain,
				relayedAfterRetire,
				relayedPastLeafRetiredCaptain,
				focusedSuppressed,
				unblocked,
				badgeCount,
			};
		}).pipe(Effect.provide(AttentionFirewallLive)),
	);

	expect(outcome.relayedToCaptain.decision.tier).toBe(1);
	expect(outcome.relayedToCaptain.decision.deliverOsBanner).toBe(false);
	expect(outcome.relayedToCaptain.decision.blockingBadgeIncrement).toBe(false);
	expect(outcome.relayedToCaptain.decision.relayedToThreadId).toBe(PROJECTS.fieldnotes.manager);
	expect(outcome.relayedToCaptain.decision.serializedNeeds).toContain("Confirm schema shape");
	expect(outcome.relayedToCaptain.recorded.relayedToThreadId).toBe(PROJECTS.fieldnotes.manager);

	expect(outcome.relayedAfterRetire.decision.tier).toBe(1);
	expect(outcome.relayedAfterRetire.decision.relayedToThreadId).toBe(CHIEF);
	expect(outcome.relayedAfterRetire.decision.fallbackFromThreadId).toBe(
		PROJECTS.fieldnotes.manager,
	);
	expect(outcome.relayedAfterRetire.recorded.relayedToThreadId).toBe(CHIEF);
	expect(outcome.relayedPastLeafRetiredCaptain).toMatchObject({
		kind: "relay",
		targetThreadId: CHIEF,
	});

	expect(outcome.focusedSuppressed.focusedSessionSuppressed).toBe(true);
	expect(outcome.focusedSuppressed.deliverOsBanner).toBe(false);
	expect(outcome.unblocked.deliverOsBanner).toBe(true);
	expect(outcome.unblocked.blockingBadgeIncrement).toBe(true);
	expect(outcome.badgeCount).toBe(1);
});

test("thread.submit synchronously returns { entryId, submissionDigest } without 40ms polling", async () => {
	await using clean = new AsyncDisposableStack();
	const morning = await startMorning(clean, () => "Acknowledged.");
	const response = (await morning.host.call("thread.submit", {
		thread: CHIEF,
		text: "Synchronously verify submission receipt placement.",
	})) as {
		threadId: string;
		deliveryId: string;
		submissionId: string;
		duplicate: boolean;
		entryId?: number;
		submissionDigest?: string;
	};

	expect(response.threadId).toBe(CHIEF);
	expect(response.duplicate).toBe(false);
	expect(Number.isSafeInteger(response.entryId)).toBe(true);
	expect(response.entryId).toBeGreaterThan(0);
	expect(response.submissionDigest).toMatch(/^[a-f0-9]{64}$/u);
}, 60_000);
