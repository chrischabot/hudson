import type { Block, RightSideEvidence, ToolStep } from "@hudson/shared/conversation";
import {
	presentationArtifactsToBlocks,
	projectPresentationFromToolResult,
} from "./presentation-projector.ts";
import { projectToolStep, type ToolCallEvidence, type ToolCallInput } from "./tool-steps.ts";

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
	const extraBlocks =
		details && callEvidence?.toolStatus !== "output-error"
			? presentationArtifactsToBlocks(
					projectPresentationFromToolResult({
						callId: call.callId,
						toolName: call.toolName,
						isError: false,
						details,
					}),
				)
			: [];
	return { step, extraBlocks };
}
