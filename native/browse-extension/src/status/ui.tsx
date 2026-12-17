// Copied from https://github.com/anomalyco/browse/blob/ce5578e8bbd2e62b0016293ceb02c0202fd78053/src/status/ui.tsx
// Licence: MIT. Copyright (c) 2025 opencode.
// Modified by the Hudson authors.
import { createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import { Button } from "@opencode/ui/button";
import {
	STATUS_PORT,
	type AgentRelayState,
	type FromStatusPage,
	type ToStatusPage,
} from "../shared/protocol";
import { richParts } from "./describe";
import "./pages.css";

export function applyColorScheme() {
	const light = matchMedia("(prefers-color-scheme: light)");
	const apply = () =>
		(document.documentElement.dataset.colorScheme = light.matches ? "light" : "dark");
	apply();
	light.addEventListener("change", apply);
}

export function createRelay() {
	const [state, setState] = createSignal<AgentRelayState>();
	const listeners = new Set<(message: ToStatusPage | undefined) => void>();
	let port: chrome.runtime.Port | undefined;
	const connect = () => {
		const next = chrome.runtime.connect({ name: STATUS_PORT });
		port = next;
		next.onMessage.addListener((message: ToStatusPage) => {
			if (message.type === "agents") setState(message.state);
			for (const listener of listeners) listener(message);
		});
		next.onDisconnect.addListener(() => {
			void chrome.runtime.lastError;
			for (const listener of listeners) listener(undefined);
			if (port === next) setTimeout(connect, 300);
		});
	};
	connect();
	return {
		state,
		send: (message: FromStatusPage) => port?.postMessage(message),
		onMessage(listener: (message: ToStatusPage | undefined) => void) {
			listeners.add(listener);
			onCleanup(() => listeners.delete(listener));
		},
	};
}
export type Relay = ReturnType<typeof createRelay>;

export function createStored<T>(key: string, read: (stored: unknown) => T) {
	const [value, setValue] = createSignal<T>(read(undefined));
	void chrome.storage.local.get(key).then((stored) => setValue(() => read(stored[key])));
	const changed = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
		if (area === "local" && key in changes) setValue(() => read(changes[key]?.newValue));
	};
	chrome.storage.onChanged.addListener(changed);
	onCleanup(() => chrome.storage.onChanged.removeListener(changed));
	const save = (next: unknown) => void chrome.storage.local.set({ [key]: next });
	return [value, save] as const;
}

export function Rich(props: { text: string }) {
	return (
		<For each={richParts(props.text)}>
			{(part) => (part.code ? <code>{part.text}</code> : part.text)}
		</For>
	);
}

export function createFlash(label: string, done: string) {
	const [text, setText] = createSignal(label);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const flash = () => {
		setText(done);
		clearTimeout(timer);
		timer = setTimeout(() => setText(label), 1500);
	};
	onCleanup(() => clearTimeout(timer));
	return [text, flash] as const;
}

export function CopyBox(props: { text: string; label?: string }) {
	const [label, flash] = createFlash("Copy", "Copied");
	return (
		<div class="copy-box" aria-label={props.label}>
			<code>{props.text}</code>
			<Button
				size="small"
				variant="ghost"
				icon={label() === "Copied" ? "check" : "copy"}
				onClick={() => void navigator.clipboard.writeText(props.text).then(flash)}
			>
				{label()}
			</Button>
		</div>
	);
}

export function Brand(props: { page?: string; end?: JSX.Element }) {
	return (
		<header class="brand">
			<img src="/icons/icon-48.png" width="24" height="24" alt="" />
			<span class="brand-name">Hudson Browse</span>
			<Show when={props.page}>
				<span class="brand-page">{props.page}</span>
			</Show>
			<span class="brand-end">{props.end}</span>
		</header>
	);
}

export function Note(props: { tone?: "ok" | "warn" | "neutral"; children: JSX.Element }) {
	return (
		<p class="note" data-tone={props.tone ?? "neutral"}>
			{props.children}
		</p>
	);
}
