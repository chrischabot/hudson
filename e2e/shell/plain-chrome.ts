import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { until } from "../executive/driver/host.ts";

interface Target {
	readonly targetId: string;
	readonly type: string;
	readonly subtype?: string;
	readonly url: string;
}
interface Message {
	readonly id?: number;
	readonly result?: unknown;
	readonly error?: unknown;
	readonly method?: string;
	readonly params?: { readonly sessionId?: string; readonly targetInfo?: Target };
}

// external(chromium): a page is prerendered only while its debugger is attached to the whole tab. Playwright attaches to the page itself, so this one is driven over the browser's own protocol.
export async function plainChrome(clean: AsyncDisposableStack, url: string) {
	const profile = await mkdtemp(join(tmpdir(), "hudson-plain-chrome-"));
	clean.defer(() => rm(profile, { recursive: true, force: true }));
	const browser = Bun.spawn(
		[
			chromium.executablePath(),
			"--headless=new",
			"--remote-debugging-port=0",
			`--user-data-dir=${profile}`,
			"--no-first-run",
			"--no-default-browser-check",
			"--use-mock-keychain",
			"--window-size=1280,860",
			"about:blank",
		],
		{ stdout: "ignore", stderr: "ignore" },
	);
	clean.defer(async () => {
		browser.kill();
		await browser.exited;
	});
	const port = await until(async () => {
		const text = await readFile(join(profile, "DevToolsActivePort"), "utf8").catch(() => "");
		return text.split("\n")[0] || undefined;
	});
	const target = await until(async () => {
		const reply = await fetch(`http://127.0.0.1:${port}/json/list?for_tab`).catch(() => undefined);
		const targets = (await reply?.json()) as
			| { readonly type: string; readonly webSocketDebuggerUrl: string }[]
			| undefined;
		return targets?.find((found) => found.type === "tab");
	});
	const socket = new WebSocket(target.webSocketDebuggerUrl);
	clean.defer(() => socket.close());
	await new Promise((resolve, reject) => {
		socket.onopen = resolve;
		socket.onerror = reject;
	});
	const waiting = new Map<
		number,
		{ readonly session: string | undefined; readonly answer: (reply: Message) => void }
	>();
	const pages = new Map<string, { target: Target; readonly session: string }>();
	socket.onmessage = ({ data }) => {
		const message = JSON.parse(String(data)) as Message;
		const answer = (id: number, reply: Message) => {
			waiting.get(id)?.answer(reply);
			waiting.delete(id);
		};
		if (message.id !== undefined) answer(message.id, message);
		const target = message.params?.targetInfo;
		if (message.method === "Target.attachedToTarget" && target && message.params?.sessionId)
			pages.set(target.targetId, { target, session: message.params.sessionId });
		if (message.method === "Target.targetInfoChanged" && target) {
			const page = pages.get(target.targetId);
			if (page) page.target = target;
		}
		if (message.method === "Target.detachedFromTarget") {
			const session = message.params?.sessionId;
			for (const [id, page] of pages) if (page.session === session) pages.delete(id);
			for (const [id, call] of waiting)
				if (call.session === session) answer(id, { error: "This page is gone." });
		}
	};
	let last = 0;
	const post = <T>(method: string, params: Record<string, unknown>, sessionId?: string) =>
		new Promise<T>((resolve, reject) => {
			last += 1;
			waiting.set(last, {
				session: sessionId,
				answer: ({ result, error }) =>
					error ? reject(new Error(JSON.stringify(error))) : resolve(result as T),
			});
			socket.send(
				JSON.stringify({ id: last, method, params, ...(sessionId ? { sessionId } : {}) }),
			);
		});
	const found = (prerendered: boolean) =>
		[...pages.values()].find(
			({ target }) => target.type === "page" && (target.subtype === "prerender") === prerendered,
		);
	const send = async <T>(method: string, params: Record<string, unknown> = {}, ahead = false) =>
		post<T>(method, params, (await until(async () => found(ahead))).session);
	await post("Target.setAutoAttach", {
		autoAttach: true,
		waitForDebuggerOnStart: false,
		flatten: true,
	});
	const evaluate = async <T>(expression: string, ahead = false) =>
		(
			await send<{ result: { value: T } }>(
				"Runtime.evaluate",
				{ expression, returnByValue: true, awaitPromise: true },
				ahead,
			)
		).result.value;
	const centre = (selector: string) =>
		until(
			async () =>
				(await evaluate<{ x: number; y: number } | null>(
					`(() => { const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box?.width ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : null; })()`,
				)) ?? undefined,
		);
	const mouse = (type: string, at: { x: number; y: number }) =>
		send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 });
	await send("Page.navigate", { url });
	return {
		evaluate,
		shows: (text: string, ahead = false) =>
			until(
				async () =>
					(await evaluate<boolean>(
						`document.body?.innerText.includes(${JSON.stringify(text)}) === true`,
						ahead,
					).catch(() => false)) || undefined,
			),
		write: async (text: string) => {
			await send("Input.insertText", { text });
			for (const type of ["keyDown", "keyUp"])
				await send("Input.dispatchKeyEvent", {
					type,
					key: "Enter",
					code: "Enter",
					windowsVirtualKeyCode: 13,
					...(type === "keyDown" ? { text: "\r" } : {}),
				});
		},
		hover: async (selector: string) => mouse("mouseMoved", await centre(selector)),
		click: async (selector: string) => {
			const at = await centre(selector);
			await mouse("mousePressed", at);
			await mouse("mouseReleased", at).catch(() => undefined);
		},
	};
}
