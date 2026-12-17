import type * as Html from "@effect/ui/html/Html";
import { Button } from "@hudson/ui";

export interface FastReplyState<Msg> {
	readonly on: boolean;
	readonly toggle: Msg;
}

export const FastReply = <Msg>(h: Html.H<Msg>, { on, toggle }: FastReplyState<Msg>) =>
	Button(h, {
		variant: "ghost",
		size: "icon",
		icon: "bolt",
		ariaLabel: "Fast reply",
		onPress: toggle,
	}).attrs({ title: "Fast reply", "aria-pressed": on ? "true" : "false" });
