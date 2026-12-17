import type { Block, BodyRef, RightSideEvidence, ToolStep } from "@hudson/shared/conversation";
import { projectToolStep, type ToolCallEvidence, type ToolCallInput } from "./tool-steps.ts";

function parseBodyRef(raw: unknown): BodyRef | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const rec = raw as Record<string, unknown>;
	if (
		typeof rec.hash !== "string" ||
		rec.hash.length === 0 ||
		typeof rec.bytes !== "number" ||
		!Number.isSafeInteger(rec.bytes) ||
		rec.bytes < 0
	)
		return undefined;
	return {
		hash: rec.hash,
		bytes: rec.bytes,
		...(typeof rec.lines === "number" && Number.isSafeInteger(rec.lines) && rec.lines >= 0
			? { lines: rec.lines }
			: {}),
	};
}

export function projectToolCall(
	call: ToolCallInput,
	rightMaps: {
		readonly settledCalls: ReadonlyMap<string, ToolCallEvidence>;
		readonly settledInteractions: ReadonlyMap<string, RightSideEvidence>;
	},
	runEnded = false,
): { readonly step: ToolStep; readonly extraBlocks: readonly Block[] } {
	const callEvidence = rightMaps.settledCalls.get(call.callId);
	const step = projectToolStep(
		call,
		callEvidence,
		call.interactionId !== undefined
			? rightMaps.settledInteractions.get(call.interactionId)
			: undefined,
		runEnded,
	);
	const details = callEvidence?.toolDetails;
	const extraBlocks: Block[] = [];
	if (details && callEvidence?.toolStatus !== "output-error") {
		const specRef = parseBodyRef(details.specRef);
		if (details.presentation === "ui_render" && specRef) {
			extraBlocks.push({
				kind: "ui-spec",
				key: `ui-spec:${call.callId}`,
				callId: call.callId,
				title: typeof details.title === "string" ? details.title : "View",
				summary: typeof details.summary === "string" ? details.summary : "",
				specRef,
			});
		}
		const htmlRef = parseBodyRef(details.htmlRef);
		if (details.presentation === "html_render" && htmlRef) {
			extraBlocks.push({
				kind: "html-render",
				key: `html-render:${call.callId}`,
				callId: call.callId,
				title: typeof details.title === "string" ? details.title : "HTML",
				initialHeight:
					typeof details.height === "number" &&
					Number.isSafeInteger(details.height) &&
					details.height > 0
						? details.height
						: 320,
				htmlRef,
			});
		}
		if (
			typeof details.appInstanceId === "string" &&
			typeof details.server === "string" &&
			typeof details.resourceUri === "string"
		) {
			extraBlocks.push({
				kind: "app",
				key: `app:${call.callId}`,
				callId: call.callId,
				view: {
					digest: typeof details.digest === "string" ? details.digest : details.appInstanceId,
					appInstanceId: details.appInstanceId,
					server: details.server,
					resourceUri: details.resourceUri,
					title: typeof details.title === "string" ? details.title : details.server,
					csp: {},
					displayModes: ["inline"],
				},
			});
		}
	}
	return { step, extraBlocks };
}
