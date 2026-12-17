import { type SspResult, sspMethodTable } from "@hudson/protocol/ssp";
import type { DocumentChange } from "@hudson/protocol/ssp/document";
import * as Schema from "effect/Schema";
import type { DraftDesk } from "../inbox/drafts.ts";
import type { InboxEvent, InboxViewData } from "../inbox/model.ts";
import { editInstruction, instructionBody, instructionForm } from "./instructions.ts";
import {
	type DocumentView,
	openingDocument,
	type Typed,
	trialAddress,
	typedIn,
	typedText,
} from "./model.ts";

const decode: (value: unknown) => SspResult<"document.open"> = Schema.decodeUnknownSync(
	sspMethodTable["document.open"].result as Schema.Decoder<SspResult<"document.open">>,
);

const decodeKnown: (value: unknown) => SspResult<"instruction.list"> = Schema.decodeUnknownSync(
	sspMethodTable["instruction.list"].result as Schema.Decoder<SspResult<"instruction.list">>,
);

export function attachDocument(host: {
	readonly win: Window;
	readonly doc: Document;
	readonly signal: AbortSignal;
	readonly view: () => InboxViewData;
	readonly patch: (change: Partial<InboxViewData>) => void;
	readonly query: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly mutate: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	readonly drafts: DraftDesk;
	readonly refusal: (error: unknown) => string | undefined;
	readonly show: (scope: string | null) => void;
	readonly review: (address: string) => void;
	readonly changed: () => Promise<void>;
}) {
	const { doc, drafts, win } = host;
	let current: string | null = null;
	let chosen: { readonly blockId: string; readonly text: string } | null = null;
	const page = () => host.view().document;
	const patchPage = (change: Partial<DocumentView>) => {
		const now = page();
		if (now !== null) host.patch({ document: { ...now, ...change } });
	};
	const key = (scope: string) => `document:${scope}`;
	// invariant(mission-control-16): words that are still being typed are kept on this device at every keystroke, so leaving in the middle of a sentence loses nothing.
	const type = (change: Partial<Typed>, more: Partial<DocumentView> = {}) => {
		const now = page();
		if (now === null) return;
		const { asking, editing, settling, why } = { ...now, ...change };
		const typed = { asking, editing, settling, why };
		drafts.write(key(now.scope), { text: typedText(typed) });
		patchPage({ ...typed, ...more });
	};
	const focus = (name: string) => {
		const from = doc.activeElement;
		const settle = () => {
			const { activeElement } = doc;
			if (activeElement !== from && activeElement?.matches("input, select, textarea")) return;
			const target = doc.querySelector<HTMLElement>(`[data-document-focus="${CSS.escape(name)}"]`);
			target?.focus();
			target?.scrollIntoView({ block: "nearest" });
		};
		win.requestAnimationFrame(() => win.requestAnimationFrame(settle));
	};
	const show = (scope: string, value: unknown) => {
		const { document } = decode(value);
		if (current !== scope) return;
		const now = page();
		if (document && now?.document && now.document.revision > document.revision) return;
		patchPage({ document, status: document ? "ready" : "failed" });
	};
	const learn = (scope: string, value: unknown) => {
		if (current === scope) patchPage({ known: decodeKnown(value) });
	};
	const load = (scope: string) => {
		void host
			.query("instruction.list", { scope })
			.then((value) => learn(scope, value))
			.catch(() => undefined);
		return host.query("document.open", { scope }).then(
			(value) => show(scope, value),
			() => {
				if (current === scope && page()?.document == null) patchPage({ status: "failed" });
			},
		);
	};
	const follow = (scope: string | null) => {
		if (scope === current) return;
		current = scope;
		if (scope === null) return host.patch({ document: null });
		const typed = typedIn(drafts.local(key(scope))?.text);
		host.patch({ document: openingDocument(scope, typed) });
		void load(scope).then(() =>
			focus(
				typed.editing
					? "editor"
					: typed.asking
						? "asking"
						: typed.settling
							? "instruction"
							: "title",
			),
		);
	};
	const change = async (next: DocumentChange) => {
		const now = page();
		if (now === null) return;
		show(now.scope, await host.mutate("document.change", { scope: now.scope, change: next }));
	};
	const commit = async (now: DocumentView, was: string) => {
		const { editing } = now;
		if (editing === null) return;
		const { after, blockId, text } = editing;
		try {
			if (blockId !== null) await change({ do: "write", blockId, was, text });
			else if (text.trim() !== "") await change({ do: "add", after, text });
		} catch (error) {
			await load(now.scope);
			const other = page()?.document?.blocks.find((block) => block.blockId === blockId)?.text;
			if (blockId !== null && other !== undefined && other !== was) return patchPage({ other });
			throw error;
		}
		type({ editing: null }, { other: null });
		focus(blockId === null ? "write" : `edit-${blockId}`);
	};
	const send = async (now: DocumentView, kind: string) => {
		const { asking, scope } = now;
		if (asking === null || asking.text.trim() === "") return;
		const asked = asking.asked.trim() || (kind === "try" ? "What would this look like?" : "");
		if (asked === "") return focus("asking");
		await host.mutate("document.ask", {
			scope,
			blockId: asking.blockId,
			text: asking.text.trim(),
			asked,
			kind,
		});
		type({ asking: null });
		focus(`ask-${asking.blockId}`);
		await load(scope);
	};
	const save = async () => {
		const typing = page();
		if (typing?.editing) await commit(typing, typing.editing.was);
		const now = page();
		if (!now?.document || now.editing) return;
		const { document, scope, why } = now;
		show(
			scope,
			await host.mutate("document.save", { scope, version: document.version, why: why.trim() }),
		);
		type({ why: "" }, { message: "Saved to the plan. Nothing else has started." });
		focus("title");
	};

	const settle = async ({ id = "", value = "" }: InboxEvent): Promise<void> => {
		const now = page();
		const { item } = host.view().detail ?? {};
		const scope = now?.scope ?? item?.scope;
		const form = now?.settling ?? null;
		if (!scope) return;
		switch (id) {
			case "edit":
				type({
					settling: instructionForm(
						now?.known?.instructions.find(({ instructionId }) => instructionId === value),
					),
				});
				return focus("instruction");
			case "write": {
				const cut = value.indexOf("=");
				if (form)
					type({ settling: editInstruction(form, value.slice(0, cut), value.slice(cut + 1)) });
				return;
			}
			case "cancel":
				type({ settling: null });
				return focus("add-instruction");
			case "save": {
				if (!form) return;
				const { instructionId, version } = form;
				const body = instructionBody(form);
				learn(
					scope,
					await host.mutate("instruction.save", { scope, instructionId, version, body }),
				);
				type({ settling: null }, { message: "Saved. Your product manager knows." });
				return focus("add-instruction");
			}
			case "end":
				learn(scope, await host.mutate("instruction.end", { scope, instructionId: value }));
				return host.changed();
			case "refuse":
				await host.mutate("instruction.refuse", {
					scope,
					decisionId: value.slice(`decision:${scope}/`.length),
				});
				return host.changed();
		}
	};
	const handle = async (event: InboxEvent): Promise<void> => {
		if (event.kind === "instruction") return settle(event);
		const { id = "", value = "" } = event;
		if (id === "show") return host.show(value || null);
		const now = page();
		if (now === null) return;
		const { asking, comparing, document, editing } = now;
		const block = document?.blocks.find(({ blockId }) => blockId === value);
		if (now.message !== null) patchPage({ message: null });
		switch (id) {
			case "retry":
				return load(now.scope);
			case "edit":
				if (!block) return;
				type({
					editing: { blockId: value, after: null, was: block.text, text: block.text },
				});
				return focus("editor");
			case "write":
				type({ editing: { blockId: null, after: value || null, was: "", text: "" } });
				return focus("editor");
			case "text":
				return editing ? type({ editing: { ...editing, text: value } }) : undefined;
			case "done":
				return editing ? commit(now, editing.was) : undefined;
			case "keep-mine":
				return commit(now, now.other ?? "");
			case "keep-other":
			case "stop":
				type({ editing: null }, { other: null });
				return focus(editing?.blockId ? `edit-${editing.blockId}` : "write");
			case "ask":
				if (!block) return;
				type({
					asking: {
						blockId: value,
						text:
							chosen?.blockId === value && block.text.includes(chosen.text)
								? chosen.text
								: block.text,
						asked: "",
					},
				});
				return focus("asking");
			case "asked":
				return asking ? type({ asking: { ...asking, asked: value } }) : undefined;
			case "passage":
				return asking ? type({ asking: { ...asking, text: value } }) : undefined;
			case "send":
				return send(now, value);
			case "unask":
				type({ asking: null });
				return focus(`ask-${asking?.blockId}`);
			case "why":
				return type({ why: value });
			case "before":
				return patchPage({
					before: now.before.includes(value)
						? now.before.filter((entry) => entry !== value)
						: [...now.before, value],
				});
			case "take":
			case "leave":
				return change({ do: id, editId: value });
			case "mine":
			case "theirs":
				return change({ do: "settle", blockId: value, keep: id });
			case "undo":
			case "redo":
			case "discard":
				return change({ do: id });
			case "restore":
				return change({ do: "restore", version: Number(value) });
			case "save":
				return save();
			case "compare": {
				if (comparing === null || comparing === value)
					return patchPage({ comparing: comparing === null ? value : null });
				const trial = document?.passages
					.flatMap(({ trials }) => trials)
					.find(({ digest }) => digest === value);
				const address = trial && trialAddress(trial, comparing);
				patchPage({ comparing: null });
				return address ? host.review(address) : undefined;
			}
		}
	};
	const run = (event: InboxEvent) =>
		handle(event).catch((error) =>
			patchPage({
				message: host.refusal(error) ?? "That didn’t go through. Your words are still here.",
			}),
		);
	// invariant(mission-control-16): only words chosen inside one part count as a passage. The choice is read before a button takes the focus.
	doc.addEventListener(
		"pointerdown",
		() => {
			const selection = win.getSelection();
			const text = selection?.toString().trim() ?? "";
			const from = selection?.anchorNode?.parentElement?.closest<HTMLElement>("[data-block-text]");
			const to = selection?.focusNode?.parentElement?.closest<HTMLElement>("[data-block-text]");
			chosen =
				text !== "" && from && from === to ? { blockId: from.dataset.blockText ?? "", text } : null;
		},
		{ capture: true, signal: host.signal },
	);

	return {
		follow,
		handle: run,
		refresh: async () => {
			if (current !== null) await load(current);
		},
	};
}
