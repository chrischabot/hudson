import * as Html from "@effect/ui/html/Html";
import * as UiAtom from "@effect/ui/UiAtom";
import {
	type IncrementalMarkdownSnapshot,
	MarkdownView,
	resolveCachedMarkdownSnapshot,
} from "@hudson/elements";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schema from "effect/Schema";

interface LiveTailIdentity {
	readonly scopeKey: string;
	readonly threadId: string;
	readonly conversationId?: string | undefined;
	readonly historyGeneration?: number | undefined;
	readonly rowKey?: string | undefined;
}

export interface LiveTailState {
	readonly rowKey: string;
	readonly markdown: string;
	readonly thinking?: string | undefined;
	readonly streaming: boolean;
	readonly tokenCount: number;
	readonly revision: number;
	readonly stopReason?: string | undefined;
}

export function encodeLiveTailKey(identity: LiveTailIdentity): string {
	return [
		identity.scopeKey,
		identity.threadId,
		identity.conversationId ?? "default",
		String(identity.historyGeneration ?? 0),
		identity.rowKey ?? "tail",
	].join("\0");
}

function decodeLiveTailKey(encoded: string): LiveTailIdentity {
	const [scopeKey = "", threadId = "", conversationId = "default", genStr = "0", rowKey = "tail"] =
		encoded.split("\0");
	const parsedGen = Number.parseInt(genStr, 10);
	return {
		scopeKey,
		threadId,
		conversationId,
		historyGeneration: Number.isSafeInteger(parsedGen) ? parsedGen : 0,
		rowKey,
	};
}

const liveTailCoreFamily = Atom.family((_tailKey: string) =>
	Atom.make<LiveTailState | null>(null).pipe(Atom.keepAlive),
);

const LiveTailAtomFamily = UiAtom.family(liveTailCoreFamily, {
	name: "hudson/liveTail",
});

function getLiveTailAtom(
	identity: LiveTailIdentity | string,
): Atom.Writable<LiveTailState | null, LiveTailState | null> {
	const key = typeof identity === "string" ? identity : encodeLiveTailKey(identity);
	return liveTailCoreFamily(key);
}

export function setLiveTail(
	registry: AtomRegistry.AtomRegistry,
	identity: LiveTailIdentity | string,
	tail: { readonly text: string; readonly thinking: string; readonly streaming: boolean },
): void {
	const atom = getLiveTailAtom(identity);
	const prev = registry.get(atom);
	registry.set(atom, {
		rowKey: "tail",
		markdown: tail.text,
		thinking: tail.thinking,
		streaming: tail.streaming,
		tokenCount: (prev?.tokenCount ?? 0) + 1,
		revision: (prev?.revision ?? 0) + 1,
	});
}

export function appendLiveTailDelta(
	registry: AtomRegistry.AtomRegistry,
	identity: LiveTailIdentity | string,
	delta: string,
	options?: {
		readonly rowKey?: string;
		readonly streaming?: boolean;
		readonly stopReason?: string;
	},
): LiveTailState {
	const atom = getLiveTailAtom(identity);
	const prev = registry.get(atom);
	const rowKey =
		options?.rowKey ??
		prev?.rowKey ??
		(typeof identity === "string" ? decodeLiveTailKey(identity).rowKey : identity.rowKey) ??
		"tail";
	const next: LiveTailState = {
		rowKey,
		markdown: `${prev?.markdown ?? ""}${delta}`,
		streaming: options?.streaming ?? true,
		tokenCount: (prev?.tokenCount ?? 0) + 1,
		revision: (prev?.revision ?? 0) + 1,
		...(options?.stopReason !== undefined ? { stopReason: options.stopReason } : {}),
	};
	registry.set(atom, next);
	return next;
}

export function clearLiveTail(
	registry: AtomRegistry.AtomRegistry,
	identity: LiveTailIdentity | string,
): void {
	registry.set(getLiveTailAtom(identity), null);
}

const LiveTailLeafPropsSchema = Schema.Struct({
	tailKey: Schema.String,
	theme: Schema.Literals(["light", "dark"]),
	hydrated: Schema.Boolean,
});

export const LiveTailLeafComponent = Html.component({
	name: "HudsonLiveTailLeaf",
	props: LiveTailLeafPropsSchema,
	model: Schema.Null,
	message: Schema.Never,
	reads: {
		tail: {
			owner: LiveTailAtomFamily,
			select: (_model, props) => props.tailKey,
		},
	},
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		if (!h.props.hydrated) {
			return h.div.attrs({
				"data-slot": "live-tail-placeholder",
				"data-b1-placeholder": "true",
			});
		}
		const tail = h.reads.tail;
		if (tail === null || (tail.markdown.length === 0 && !tail.thinking)) {
			return h.div.attrs({
				"data-slot": "live-tail-idle",
				"data-tail-key": h.props.tailKey,
			});
		}
		if (tail.markdown.length === 0) {
			return h.div
				.attrs({ "data-slot": "live-tail-thinking", "data-row-kind": "live-tail" })
				.children(
					h.span.attr("data-slot", "reasoning-label").children("Thinking"),
					h.p.children(tail.thinking ?? ""),
				);
		}
		const snapshot: IncrementalMarkdownSnapshot = resolveCachedMarkdownSnapshot(
			`live-tail:${h.props.tailKey}:${tail.rowKey}`,
			tail.markdown,
			tail.streaming,
		);
		return h.article
			.attrs({
				"data-slot": "conversation-row",
				"data-row-kind": "live-tail",
				"data-row-key": tail.rowKey,
				"data-streaming": tail.streaming ? "true" : "false",
				"data-token-count": String(tail.tokenCount),
				"data-tail-revision": String(tail.revision),
			})
			.children(
				MarkdownView(h, {
					snapshot,
					theme: h.props.theme,
					streaming: tail.streaming,
				}),
			);
	},
});
