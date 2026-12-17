// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/describe.ts
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import {
	cliUpdateCommand,
	type AgentRelayState,
	type CliUpdateNotice,
	type ToStatusPage,
} from "../shared/protocol";
import { unpackedReloadAdvice } from "../shared/cli-protocol";
import { CONNECT_CHROME, UPDATE_HUDSON } from "./hudson";

export type RelayResult = Extract<ToStatusPage, { type: "relay.result" }>;

export const cliUpdateText = (notice: CliUpdateNotice) =>
	`Hudson ${notice.current} is out of date (${notice.latest} is out). Run \`${notice.command}\`.`;

export function relayResultText(result: RelayResult["status"], address: string, codeSent: boolean) {
	const local = address.startsWith("localhost:");
	const at = local ? `on this computer (${address})` : `at ${address}`;
	return {
		"invalid-address":
			"That isn't an address. Use localhost with Hudson's browser port, such as localhost:19988.",
		"invalid-code": `That isn't a pairing code. Enter the 8 characters Hudson shows under ${CONNECT_CHROME} (XXXX-XXXX).`,
		connected: `Connected to Hudson ${at}.`,
		connecting: `Hudson ${at} hasn't answered yet. This updates when it does.`,
		offline: codeSent
			? `Code saved. Hudson didn't answer ${at} yet; this browser pairs as soon as it does, within 10 minutes of the code being made.`
			: local
				? `Hudson didn't answer ${at}. Check that Hudson is running on this computer; it starts its browser connection the first time an agent uses the browser.`
				: `Hudson didn't answer ${at}. Check the address and that Hudson is running there.`,
		unpaired: `Hudson ${at} answered, but this browser isn't paired with it. In Hudson, open ${CONNECT_CHROME}, or enter the code it shows.`,
		untrusted: `Hudson ${at} didn't accept the pairing. In Hudson, open ${CONNECT_CHROME} again and use the new code.`,
		conflict: `Hudson ${at} answered, but Hudson Browse in another browser or profile is connected to it.`,
		incompatible: `Hudson ${at} and this extension speak different protocols. Update both, then reconnect.`,
	}[result];
}

export const relayResultTone = (result: RelayResult["status"]): "ok" | "warn" | "neutral" =>
	result === "connected"
		? "ok"
		: result === "connecting" || result === "offline"
			? "neutral"
			: "warn";

export function describeStatus(state: AgentRelayState, unpacked: boolean) {
	const tabs = state.tabs.length;
	const remote = state.relay.remote ? state.relay.address : undefined;
	if (state.status === "connected") {
		const connected = remote ? `Connected to Hudson at ${remote}.` : "Connected to Hudson.";
		return tabs
			? `${connected} Agents are using ${tabs} tab${tabs === 1 ? "" : "s"}.`
			: `${connected} No agent is using a tab yet.`;
	}
	if (state.status === "connecting") return "Connecting to Hudson…";
	if (state.status === "conflict")
		return "Hudson Browse in another browser or profile is connected. Close it there (or quit that browser), then click Reconnect.";
	if (state.status === "incompatible" && state.skew === "update-cli")
		return `This extension is newer than Hudson on this computer. Update Hudson: run \`${state.autoUpdate ? cliUpdateCommand(state.autoUpdate) : UPDATE_HUDSON}\`, then click Reconnect.`;
	if (state.status === "incompatible" && state.skew === "update-extension")
		return state.unpacked || unpacked
			? unpackedReloadAdvice
			: "This extension is older than Hudson on this computer. Chrome updates it within a few hours; to update now, open chrome://extensions, turn on Developer mode and click Update.";
	if (state.status === "incompatible")
		return `This extension and Hudson on this computer don't match. Update Hudson (\`${UPDATE_HUDSON}\`) and this extension, then click Reconnect.`;
	if (state.status === "unpaired")
		return `Not paired yet. In Hudson, open ${CONNECT_CHROME}, or enter the code it shows under Advanced; until then no agent can use this browser.`;
	if (state.status === "untrusted" && remote)
		return `Hudson at ${remote} didn't pair with this browser, so it was refused. In Hudson, open ${CONNECT_CHROME} for a new code, then enter it under Advanced.`;
	if (state.status === "untrusted")
		return `Hudson on this computer didn't pair with this browser, so it was refused: the browser was revoked there, or Hudson was reinstalled. In Hudson, open ${CONNECT_CHROME} again, or enter its new code under Advanced.`;
	if (remote)
		return `Waiting for Hudson at ${remote}. It connects the first time an agent there uses the browser.`;
	return "Waiting for Hudson. It connects the first time an agent uses the browser.";
}

export const richParts = (text: string) =>
	text.split(/`([^`]+)`/).map((part, index) => ({ code: index % 2 === 1, text: part }));
