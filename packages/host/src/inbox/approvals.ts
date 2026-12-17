import type { HomeDecision } from "@hudson/project/inbox";
import type { InboxEvidence } from "@hudson/protocol/ssp/inbox";

const listed = new Intl.ListFormat("en-GB", { type: "conjunction" });
const capital = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);
const sentence = (text: string) => (/[.?!…:]$/u.test(text) ? text : `${text}.`);

// invariant(mission-control-08): somebody who approves an outside action reads what will happen before the button, in words, with the text that will be sent and who will get it.
export function approvalWords({ card }: Pick<HomeDecision, "card">) {
	const action = card?.approval?.terms.action;
	const quote = action && "connector" in action ? action.connector : undefined;
	if (!action || !quote) return undefined;
	const { amountMinor, currency, fields, merchant, operation, recipients, target } = quote;
	const to = recipients.length > 0 ? listed.format(recipients) : merchant;
	const ask =
		action.op === "spend"
			? `Pay ${new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amountMinor / 100)} to ${merchant}?`
			: action.op === "send_message"
				? `Send this to ${to}?`
				: action.op === "delete_resource"
					? `Shut down ${target}?`
					: action.op === "disclose"
						? `Share this with ${merchant}?`
						: `${capital(operation)} “${target}”?`;
	return {
		subject: merchant,
		ask,
		body: [
			...(quote.body.trim() ? [sentence(quote.body.trim())] : []),
			...(fields.length > 0 ? [`It includes your ${listed.format(fields)}.`] : []),
		],
	};
}

export const effectEvidence = ({
	askerId,
	card,
	effect,
	updatedAt,
}: HomeDecision): InboxEvidence[] => {
	const action = card?.approval?.terms.action;
	const where =
		action && "connector" in action && action.connector ? action.connector.merchant : "The service";
	return effect?.state === "done"
		? [
				{
					kind: "result",
					label: `${where} confirmed it`,
					detail: "",
					state: "observed",
					at: updatedAt,
					source: askerId,
				},
			]
		: effect?.state === "failed"
			? [
					{
						kind: "exception",
						label: "It didn’t happen",
						detail: effect.detail,
						state: "failed",
						at: updatedAt,
						source: askerId,
					},
				]
			: [];
};
