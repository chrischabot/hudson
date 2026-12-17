import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { Effect, Semaphore } from "effect";
import type { ThreadFeedEvent } from "../../apps/cli/src/thread-feed.ts";
import { threadFeedKey } from "../../apps/cli/src/thread-feed.ts";
import { Window as DomWindow } from "../../apps/desktop/node_modules/happy-dom/lib/index.js";
import type { ClientPersistenceService } from "../../packages/client/src/index.ts";

export const root = resolve(import.meta.dir, "../..");
export const threadId = "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV";
export const hostId = "host_w8desktopandtuishared00001";
export const account = { accountId: "acct_default", principalId: "prin_tui" };
export const history = [
	{ entryId: 1, kind: "user", text: "Read this thread.", createdAt: 1 },
	{ entryId: 2, kind: "assistant", text: "History is settled.", createdAt: 2 },
] as const;
export const tokens = ["Three", " surfaces", " share", " one", " live", " thread."] as const;
export const run = Effect.runPromise;

export const tempDirectory = Effect.acquireRelease(
	Effect.promise(() => mkdtemp(join(tmpdir(), "hudson-6b-"))),
	(dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
);

export function withTempDirectory<T>(measure: (dir: string) => Promise<T>) {
	return run(
		Effect.scoped(Effect.flatMap(tempDirectory, (dir) => Effect.promise(() => measure(dir)))),
	);
}

const domLock = Semaphore.makeUnsafe(1);
export function runDomScenario<T, E>(effect: Effect.Effect<T, E, import("effect/Scope").Scope>) {
	return run(domLock.withPermit(Effect.scoped(effect)));
}

export function requireEvidence(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

export async function until(check: () => boolean | Promise<boolean>, description: string) {
	const deadline = performance.now() + 5000;
	while (!(await check())) {
		requireEvidence(performance.now() < deadline, `Timed out waiting for ${description}`);
		await run(Effect.sleep("2 millis"));
	}
}

export async function readEvent(persistence: ClientPersistenceService, seq: number) {
	const event = await run(
		persistence.readQuery<ThreadFeedEvent>(account, threadFeedKey(threadId, seq)),
	);
	requireEvidence(event, `Missing committed feed event ${seq}`);
	return event;
}

export function jsonLines(input: Readable, label: string) {
	const reader = createInterface({ input, crlfDelay: Infinity });
	const iterator = reader[Symbol.asyncIterator]();
	return {
		close: () => reader.close(),
		next: async (): Promise<unknown> => {
			const line = await run(
				Effect.promise(() => iterator.next()).pipe(Effect.timeout("8 seconds")),
			);
			requireEvidence(!line.done, `${label} closed before observation`);
			return JSON.parse(line.value);
		},
	};
}

export function domWindow(origin = "https://hudson.local") {
	return Effect.acquireRelease(
		Effect.sync(() => new DomWindow({ url: `${origin}/t/${threadId}`, width: 1440, height: 900 })),
		(win) => Effect.promise(() => win.happyDOM.close()),
	);
}

export function installDom(win: DomWindow) {
	const doc = win.document as unknown as Document;
	const keys = [
		"window",
		"document",
		"CSS",
		"CSSStyleSheet",
		"DOMMatrix",
		"HTMLElement",
		"HTMLIFrameElement",
		"Element",
		"Node",
		"SVGElement",
		"ShadowRoot",
		"HTMLButtonElement",
		"HTMLInputElement",
		"HTMLTextAreaElement",
		"HTMLCanvasElement",
		"HTMLImageElement",
		"KeyboardEvent",
		"PointerEvent",
		"MouseEvent",
		"FocusEvent",
		"Event",
		"CustomEvent",
		"MessageEvent",
		"ResizeObserver",
		"MutationObserver",
		"DOMParser",
		"Comment",
		"Text",
		"DocumentFragment",
		"customElements",
		"requestAnimationFrame",
		"cancelAnimationFrame",
		"getComputedStyle",
		"history",
		"scheduler",
	] as const;
	return Effect.acquireRelease(
		Effect.sync(() => {
			const previous = new Map<string, PropertyDescriptor | undefined>();
			for (const name of keys) {
				const value: unknown =
					name === "scheduler"
						? { postTask: (task: () => void) => setImmediate(task) }
						: Reflect.get(win, name);
				if (value === undefined) continue;
				previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
				Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
			}
			return { doc, previous };
		}),
		({ previous }) =>
			Effect.sync(() => {
				for (const [name, descriptor] of previous) {
					if (descriptor) Object.defineProperty(globalThis, name, descriptor);
					else Reflect.deleteProperty(globalThis, name);
				}
			}),
	).pipe(Effect.map(({ doc }) => doc));
}
