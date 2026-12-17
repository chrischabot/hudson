// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/relay-form.tsx
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { createEffect, createSignal, Show } from "solid-js";
import { Button } from "@opencode/ui/button";
import { Field } from "@opencode/ui/field";
import { TextInput } from "@opencode/ui/text-input";
import { relayResultText, relayResultTone, type RelayResult } from "./describe";
import { CONNECT_CHROME } from "./hudson";
import { Note, Rich, type Relay } from "./ui";

export function RelayForm(props: { relay: Relay; help?: boolean; remote?: boolean }) {
	const [address, setAddress] = createSignal("");
	const [code, setCode] = createSignal("");
	const [edited, setEdited] = createSignal(false);
	const [pending, setPending] = createSignal(false);
	const [result, setResult] = createSignal<RelayResult>();

	createEffect(() => {
		const relay = props.relay.state()?.relay;
		if (relay === undefined || edited()) return;
		setAddress(props.remote && !relay.remote ? "" : relay.address);
	});
	createEffect(() => {
		if (
			props.relay.state()?.status === "connected" &&
			!pending() &&
			result()?.status !== "connected"
		)
			setResult(undefined);
	});
	props.relay.onMessage((message) => {
		if (message === undefined) return setPending(false);
		if (message.type !== "relay.result" || !pending()) return;
		setPending(false);
		setResult(message);
		if (message.status !== "invalid-code") setCode("");
	});

	const submit = (event: SubmitEvent) => {
		event.preventDefault();
		const message = { type: "relay.connect" as const, address: address(), code: code() };
		setEdited(false);
		setPending(true);
		setResult(undefined);
		props.relay.send(message);
	};

	return (
		<form class="relay-form" onSubmit={submit}>
			<div class="relay-fields">
				<Field>
					<Field.Label>Hudson address</Field.Label>
					<TextInput
						value={address()}
						onInput={(event) => {
							setEdited(true);
							setAddress(event.currentTarget.value);
						}}
						placeholder="localhost:19988"
						autocomplete="off"
						spellcheck={false}
					/>
				</Field>
				<Field>
					<Field.Label>Pairing code</Field.Label>
					<TextInput
						value={code()}
						onInput={(event) => setCode(event.currentTarget.value)}
						placeholder="XXXX-XXXX"
						autocomplete="off"
						spellcheck={false}
					/>
				</Field>
			</div>
			<Show when={props.help}>
				<p class="hint">
					<Rich
						text={`In Hudson, open ${CONNECT_CHROME} and enter the code it shows. The code works once, within 10 minutes.`}
					/>
				</p>
			</Show>
			<div class="actions">
				<Button type="submit" variant="contrast" disabled={pending()}>
					{pending() ? "Connecting…" : "Connect"}
				</Button>
			</div>
			<Show when={result()}>
				{(shown) => (
					<Note tone={relayResultTone(shown().status)}>
						<Rich
							text={relayResultText(
								shown().status,
								shown().address ?? "",
								props.relay.state()?.pairing === "code",
							)}
						/>
					</Note>
				)}
			</Show>
		</form>
	);
}
