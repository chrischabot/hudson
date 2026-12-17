// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/onboarding.tsx
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import {
	createEffect,
	createMemo,
	createSignal,
	Match,
	onCleanup,
	Show,
	Switch,
	type JSX,
} from "solid-js";
import { render } from "solid-js/web";
import { Button } from "@opencode/ui/button";
import { Icon } from "@opencode/ui/icon";
import { IconButton } from "@opencode/ui/icon-button";
import { TextInput } from "@opencode/ui/text-input";
import { unpackedExtensionId, unpackedReloadAdvice } from "../shared/cli-protocol";
import { relayPorts } from "../agent-relay/protocol";
import { probeRelayPort, type RelayProbe } from "../agent-relay/probe";
import { cliUpdateCommand, cliUpdateNotice } from "../shared/protocol";
import { cliUpdateText } from "./describe";
import { firstRunStep, shouldProbe, type FirstRunStep } from "./first-run";
import { pairingLink } from "./pairing-link";
import { TRY_PROMPT, checklist } from "./checklist";
import { CONNECT_CHROME, UPDATE_HUDSON } from "./hudson";
import { applyColorScheme, Brand, createFlash, createRelay, Note, Rich, type Relay } from "./ui";
import "./onboarding.css";

const link = pairingLink(location.hash);
let fragmentCode = link?.code;
const fragmentPort = link?.port;
const installTab = !!fragmentCode;
if (link !== undefined || /^#(code|ticket|pair)=/.test(location.hash))
	history.replaceState(null, "", location.pathname + location.search);

const settingsUrl = () => chrome.runtime.getURL("settings.html");
const IGNORED_LINK = "Already paired with Hudson; the pairing link was ignored.";

function Onboarding() {
	const relay = createRelay();
	const [probe, setProbe] = createSignal<RelayProbe>("unknown");
	const [linkWaiting, setLinkWaiting] = createSignal(installTab);
	const [wasConnected, setWasConnected] = createSignal(false);
	const [tried, setTried] = createSignal(false);
	const [pairedBy, setPairedBy] = createSignal<"link" | "code">();
	const [linkNote, setLinkNote] = createSignal<string>();

	const step = createMemo(() =>
		firstRunStep(relay.state(), linkWaiting() ? "install-waiting" : probe()),
	);
	const list = createMemo(() =>
		checklist({ state: relay.state(), wasConnected: wasConnected(), tried: tried() }),
	);
	const connected = () => list().agent === "done";

	createEffect(() => {
		const state = relay.state();
		if (!state) return;
		if (state.status === "connected") setWasConnected(true);
		if (state.status === "connected" && state.tabs.length > 0) setTried(true);
		if (linkWaiting() && state.status === "connected") {
			setLinkWaiting(false);
			void returnToFirstRunTab().catch(() => {});
		}
		if (fragmentCode && state.status !== "offline" && state.status !== "connecting") {
			if (state.status === "unpaired" || state.status === "untrusted")
				relay.send({
					type: "pairing.link",
					code: fragmentCode,
					...(fragmentPort !== undefined ? { port: fragmentPort } : {}),
				});
			else setLinkNote(IGNORED_LINK);
			fragmentCode = undefined;
		}
		if (shouldProbe(state)) void probeRelay();
	});
	relay.onMessage((message) => {
		if (message?.type !== "pairing.link.result") return;
		if (message.ok) setPairedBy("link");
		else setLinkNote(IGNORED_LINK);
	});

	let probing = false;
	let probedPort: number | undefined;
	let probeTimer: ReturnType<typeof setTimeout> | undefined;
	async function probeRelay() {
		if (probing) return;
		const port = Number(/:(\d+)$/.exec(relay.state()?.relay.address ?? "")?.[1]) || undefined;
		if (port !== probedPort) {
			clearTimeout(probeTimer);
			probeTimer = undefined;
		} else if (probeTimer !== undefined) return;
		probing = true;
		probedPort = port;
		const result = port === undefined ? "absent" : await probeRelayPort(port);
		const elsewhere =
			result === "absent"
				? (
						await Promise.all(
							relayPorts
								.filter((candidate) => candidate !== port)
								.map((candidate) => probeRelayPort(candidate)),
						)
					).find((answer) => answer !== "absent")
				: undefined;
		probing = false;
		setProbe(result === "absent" ? (elsewhere ?? "absent") : result);
		probeTimer = setTimeout(() => {
			probeTimer = undefined;
			if (shouldProbe(relay.state())) void probeRelay();
		}, 3_000);
	}
	onCleanup(() => clearTimeout(probeTimer));

	return (
		<main class="page">
			<Brand />

			<section class="guide" aria-labelledby="guide-title">
				<header class="guide-head">
					<h1 id="guide-title" class="guide-title">
						Connect Hudson
						<Show when={connected()}>
							<span class="guide-connected">
								<span aria-hidden="true">·</span>
								<span class="ok">Connected</span>
							</span>
						</Show>
					</h1>
					<p class="guide-sub">
						Hudson's agents use this browser through Hudson on this computer, including agents
						working on your other hosts. This page checks each step as it happens.
					</p>
				</header>

				<Show when={connected() ? cliUpdateNotice(relay.state()?.autoUpdate) : undefined}>
					{(notice) => (
						<div class="guide-notice">
							<Note tone="warn">
								<Rich text={cliUpdateText(notice())} />
							</Note>
						</div>
					)}
				</Show>

				<div class="hr" />
				<div class="guide-body">
					<div class="steps">
						<Step
							number={1}
							title="Connect Chrome in Hudson"
							done={connected()}
							description={
								connected() ? (
									<AgentDone relay={relay} pairedBy={pairedBy()} />
								) : (
									<Rich
										text={`In Hudson, open ${CONNECT_CHROME}. Hudson opens this page with a one-time code and pairs by itself, or shows the code to enter here.`}
									/>
								)
							}
						>
							<Show when={!connected()}>
								<AgentStep
									relay={relay}
									step={step()}
									linkNote={linkNote()}
									onPaired={() => setPairedBy("code")}
								/>
							</Show>
						</Step>
						<Step
							number={2}
							title="Try it"
							done={list().tryIt === "done"}
							description={
								list().tryIt === "done"
									? "An agent opened a tab. Hudson Browse works."
									: "Ask Hudson something like:"
							}
						>
							<Show when={list().tryIt !== "done"}>
								<Command text={TRY_PROMPT} label="Copy prompt" />
								<Show when={connected()}>
									<Waiting>Watching for the first agent tab…</Waiting>
								</Show>
							</Show>
						</Step>
					</div>
				</div>

				<Show when={list().finished}>
					<div class="hr" />
					<footer class="guide-foot">
						<Button variant="neutral" size="large" onClick={() => location.assign(settingsUrl())}>
							Open settings
						</Button>
						<span class="sep" aria-hidden="true" />
						<span class="muted">
							You're set. When an agent needs you for a login or a payment, the page shows a card
							and Hudson tells you on your other devices. The debugging bar's button (Cancel or OK)
							disconnects Hudson Browse from every tab; click the Hudson Browse button on a tab to
							lend it again.
						</span>
					</footer>
				</Show>
			</section>
		</main>
	);
}

function Step(props: {
	number: number;
	title: string;
	description?: JSX.Element;
	done?: boolean;
	children?: JSX.Element;
}) {
	return (
		<div class="step" data-done={props.done ? "" : undefined}>
			<div class="rail" aria-hidden="true">
				<span class="num">
					<Show when={props.done} fallback={props.number}>
						<Icon name="check" size="small" />
					</Show>
				</span>
				<span class="line" />
			</div>
			<div class="step-body">
				<div class="step-text">
					<h2 class="step-title">{props.title}</h2>
					<Show when={props.description}>
						<p class="step-desc">{props.description}</p>
					</Show>
				</div>
				{props.children}
			</div>
		</div>
	);
}

function Command(props: { text: string; label: string }) {
	const [copied, flash] = createFlash("copy", "check");
	return (
		<div class="cmd">
			<div class="cmd-text">
				<code>{props.text}</code>
				<IconButton
					variant="ghost-muted"
					size="small"
					aria-label={props.label}
					icon={<Icon name={copied() === "check" ? "check" : "copy"} size="small" />}
					onClick={() => void navigator.clipboard.writeText(props.text).then(flash)}
				/>
			</div>
		</div>
	);
}

function Waiting(props: { children: JSX.Element }) {
	return (
		<p class="waiting" aria-live="polite">
			<span class="pulse" aria-hidden="true" />
			<span>{props.children}</span>
		</p>
	);
}

function AgentDone(props: { relay: Relay; pairedBy: "link" | "code" | undefined }) {
	const state = () => props.relay.state();
	const remote = () => (state()?.relay.remote ? state()?.relay.address : undefined);
	return (
		<>
			{props.pairedBy ? "Paired and connected" : "Connected"}
			<Show when={state()?.browser}>
				{(browser) => (
					<>
						{". This browser is "}
						<span class="kbd">{browser().id}</span>
					</>
				)}
			</Show>
			<Show when={remote()}>
				{(address) => (
					<>
						{" on the relay at "}
						<span class="kbd">{address()}</span>
					</>
				)}
			</Show>
			.
		</>
	);
}

function AgentStep(props: {
	relay: Relay;
	step: FirstRunStep;
	linkNote: string | undefined;
	onPaired: () => void;
}) {
	const here = (remote: string | undefined) =>
		remote ? `Hudson at ${remote}` : "Hudson on this computer";
	const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
	const kind = () => props.step.kind;
	const unpacked = () =>
		props.step.kind === "update-extension"
			? props.step.unpacked || chrome.runtime.id === unpackedExtensionId
			: false;
	const reconnect = () => props.relay.send({ type: "agents.reconnect" });

	return (
		<>
			<Switch>
				<Match when={kind() === "checking"}>
					<Waiting>Checking…</Waiting>
				</Match>
				<Match when={kind() === "install"}>
					<Waiting>Waiting for Hudson on this computer…</Waiting>
					<CodeForm
						relay={props.relay}
						label="Or enter the code Hudson shows:"
						onPaired={props.onPaired}
					/>
				</Match>
				<Match when={kind() === "finishing"}>
					<Waiting>Pairing with Hudson on this computer…</Waiting>
				</Match>
				<Match when={props.step.kind === "pair" && props.step}>
					{(pair) => (
						<>
							<Note tone="warn">
								{pair().reason === "code-rejected"
									? `${capitalized(here(pair().remote))} didn't accept the pairing code: it was mistyped, already used or expired.`
									: pair().reason === "refused"
										? `${capitalized(here(pair().remote))} refused this browser's pairing: it was revoked in Hudson, or Hudson was reinstalled.`
										: `Hudson Browse found ${here(pair().remote)}, but this browser isn't paired with it yet.`}{" "}
								<Rich text={`In Hudson, open ${CONNECT_CHROME} for a new code.`} />
							</Note>
							<CodeForm
								relay={props.relay}
								label="Enter the code Hudson shows:"
								onPaired={props.onPaired}
							/>
						</>
					)}
				</Match>
				<Match when={props.step.kind === "waiting" && props.step}>
					{(waiting) =>
						waiting().pairing === "code" ? (
							<Waiting>
								Code saved. This browser pairs as soon as {here(waiting().remote)} answers, within
								10 minutes of the code being made.
							</Waiting>
						) : (
							<Waiting>
								Paired with {here(waiting().remote)}. Hudson connects when an agent next uses the
								browser.
							</Waiting>
						)
					}
				</Match>
				<Match when={props.step.kind === "connecting" && props.step}>
					{(connecting) => (
						<Waiting>
							{connecting().pairing ? "Pairing" : "Connecting"} with {here(connecting().remote)}…
						</Waiting>
					)}
				</Match>
				<Match when={kind() === "update-cli"}>
					<Note tone="warn">
						This extension is newer than Hudson on this computer. Update Hudson, then reconnect.
					</Note>
					<Command
						text={
							props.relay.state()?.autoUpdate
								? cliUpdateCommand(props.relay.state()!.autoUpdate!)
								: UPDATE_HUDSON
						}
						label="Copy command"
					/>
				</Match>
				<Match when={kind() === "update-extension"}>
					<Show
						when={!unpacked()}
						fallback={
							<Note tone="warn">
								<Rich text={unpackedReloadAdvice} />
							</Note>
						}
					>
						<Note tone="warn">
							This extension is older than Hudson on this computer. Chrome updates it within a few
							hours; to update now, open the extensions page, turn on Developer mode and click
							Update.
						</Note>
						<div class="actions">
							<Button
								variant="neutral"
								onClick={() => void chrome.tabs.create({ url: "chrome://extensions" })}
							>
								Open the extensions page
							</Button>
						</div>
					</Show>
				</Match>
				<Match when={kind() === "mismatch"}>
					<Note tone="warn">
						This extension and Hudson on this computer don't match. Update Hudson and this
						extension, then reconnect.
					</Note>
					<div class="actions">
						<Button variant="neutral" icon="refresh" onClick={reconnect}>
							Reconnect
						</Button>
					</div>
				</Match>
				<Match when={kind() === "conflict"}>
					<Note tone="warn">
						Hudson Browse in another browser or profile holds Hudson's connection. Close it there
						(or quit that browser), then reconnect.
					</Note>
					<div class="actions">
						<Button variant="neutral" icon="refresh" onClick={reconnect}>
							Reconnect
						</Button>
					</div>
				</Match>
			</Switch>

			<Show when={props.linkNote}>{(text) => <Note>{text()}</Note>}</Show>
		</>
	);
}

function CodeForm(props: { relay: Relay; label: string; onPaired: () => void }) {
	const [code, setCode] = createSignal("");
	const [pending, setPending] = createSignal(false);
	const [note, setNote] = createSignal<string>();
	props.relay.onMessage((message) => {
		if (message === undefined) return setPending(false);
		if (message.type !== "relay.result" || !pending()) return;
		setPending(false);
		if (message.status === "connected") props.onPaired();
		if (message.status === "invalid-code")
			return setNote("That isn't a pairing code. Enter the 8 characters Hudson shows (XXXX-XXXX).");
		setCode("");
		const address = message.address ?? "";
		setNote(
			message.status === "connecting"
				? `Hudson ${address.startsWith("localhost:") ? "on this computer" : `at ${address}`} hasn't answered yet. This updates when it does.`
				: undefined,
		);
	});
	return (
		<form
			class="code-form"
			onSubmit={(event) => {
				event.preventDefault();
				if (!code().trim()) return;
				setPending(true);
				setNote(undefined);
				props.relay.send({
					type: "relay.connect",
					address: props.relay.state()?.relay.address ?? "",
					code: code(),
				});
			}}
		>
			<p class="hint">
				<Rich text={props.label} />
			</p>
			<div class="inline-form">
				<TextInput
					value={code()}
					onInput={(event) => setCode(event.currentTarget.value)}
					placeholder="XXXX-XXXX"
					aria-label="Pairing code"
					autocomplete="off"
					spellcheck={false}
				/>
				<Button type="submit" variant="contrast" disabled={pending()}>
					{pending() ? "Pairing…" : "Pair"}
				</Button>
			</div>
			<Show when={note()}>
				{(text) => (
					<Note tone="warn">
						<Rich text={text()} />
					</Note>
				)}
			</Show>
		</form>
	);
}

async function returnToFirstRunTab() {
	const self = await chrome.tabs.getCurrent();
	if (self?.id === undefined) return;
	const firstRun = new Set(
		["onboarding.html?first-run", "welcome.html?first-run"].map((page) =>
			chrome.runtime.getURL(page),
		),
	);
	const original = (await chrome.tabs.query({ windowId: self.windowId })).find(
		(tab) => tab.url !== undefined && firstRun.has(tab.url),
	);
	if (original?.id === undefined || original.id === self.id) return;
	if (self.active) await chrome.tabs.update(original.id, { active: true });
	await chrome.tabs.remove(self.id);
}

applyColorScheme();
render(() => <Onboarding />, document.getElementById("root")!);
