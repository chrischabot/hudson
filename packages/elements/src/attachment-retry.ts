import type * as Html from "@effect/ui/html/Html";
import { Button } from "@hudson/ui";

export const AttachmentRetry = <Msg>(
	h: Html.H<Msg>,
	attachment: {
		readonly id: string;
		readonly state: string;
		readonly evicted?: boolean | undefined;
	},
	on: {
		readonly onReattachAttachment?: ((id: string) => Msg | undefined) | undefined;
		readonly onRetryAttachment?: ((id: string) => Msg | undefined) | undefined;
	},
) =>
	attachment.evicted === true
		? Button<Msg>(h, {
				variant: "outline",
				size: "sm",
				onPress: on.onReattachAttachment?.(attachment.id),
				children: "Attach again",
			})
		: attachment.state === "error"
			? Button<Msg>(h, {
					variant: "outline",
					size: "sm",
					icon: "refresh",
					onPress: on.onRetryAttachment?.(attachment.id),
					children: "Retry",
				})
			: null;
