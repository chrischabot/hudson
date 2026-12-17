import * as Effect from "effect/Effect";
import {
	defaultVoiceState,
	ElementsEvent,
	registerAttachmentUploader,
	registerElementsRoomBridge,
	roomAttachmentUploader,
} from "./elements-state.ts";
import type { HudsonAppController } from "./shell.ts";

export {
	defaultVoiceState,
	ElementsEvent,
	registerAttachmentUploader,
	registerElementsRoomBridge,
	roomAttachmentUploader,
};

export const runElementsEvent = (
	ctrl: HudsonAppController,
	threadId: string,
	event: ElementsEvent,
): Effect.Effect<void, unknown> =>
	Effect.promise(() => import("./elements-run.ts")).pipe(
		Effect.flatMap((run) => run.runElementsEvent(ctrl, threadId, event)),
	);
