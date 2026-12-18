import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { until } from "../executive/driver/host.ts";
import { joinAudio, virtualAudio } from "./fixtures/whiteboard-peer.ts";
import { prepareIsolatedDesktopEnv } from "./isolated-desktop.ts";

async function personal(stack: AsyncDisposableStack, args = virtualAudio) {
	const env = await prepareIsolatedDesktopEnv(stack, "hh-visual-");
	const fixture = new URL("./fixtures/whiteboard-codex.ts", import.meta.url).pathname;
	const { root } = env;
	writeFileSync(
		join(env.fakeBin, "codex"),
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "${root}" "$@"\n`,
		{ mode: 0o755 },
	);
	writeFileSync(join(root, "mode"), "allowed");
	const { page, app } = await env.launch(args);
	await page.getByRole("button", { name: "Open personal whiteboard" }).click();
	await page.locator(".wb-empty").waitFor();
	const button = (key: string) => page.locator(`[data-wb="${key}"]`);
	const log = () => readFileSync(join(root, "calls"), "utf8");
	return { page, app, button, root, log };
}

test("Opening the board prepares Codex and the call offer without the microphone, and Start voice checks included usage again", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, button, root, log } = await personal(stack);
	const entries = () =>
		(existsSync(join(root, "calls")) ? log() : "")
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	const count = (key: string) => entries().filter((c) => c[key] === true).length;
	const methods = (from: number) =>
		entries()
			.slice(from)
			.flatMap((c) => (typeof c.method === "string" ? [c.method] : []));
	const media = await page.evaluateHandle(() => {
		const devices = navigator.mediaDevices;
		const getMedia = devices.getUserMedia.bind(devices);
		const Peer = window.RTCPeerConnection;
		const seen = { mic: 0, peers: 0 };
		devices.getUserMedia = (constraints) => {
			seen.mic++;
			return getMedia(constraints);
		};
		window.RTCPeerConnection = class extends Peer {
			constructor(config?: RTCConfiguration) {
				super(config);
				seen.peers++;
			}
		};
		return seen;
	});
	const seen = () => media.evaluate((m) => ({ ...m }));
	await until(async () => (methods(0).includes("model/list") ? true : undefined));
	await button("call").hover();
	expect(methods(0)).not.toContain("thread/start");
	expect(log()).not.toContain("thread/realtime");
	expect(await seen()).toEqual({ mic: 0, peers: 0 });
	const launched = count("started");
	const before = entries().length;
	await button("call").click();
	await until(async () => (existsSync(join(root, "offer")) ? true : undefined));
	expect(await seen()).toEqual({ mic: 1, peers: 0 });
	expect(count("started")).toBe(launched);
	expect(methods(before).slice(0, 4)).toEqual([
		"config/read",
		"account/read",
		"account/rateLimits/read",
		"thread/start",
	]);
	const peer = await joinAudio(page, root);
	await button("end").click();
	await peer.dispose();
	await until(async () =>
		methods(0).filter((m) => m === "model/list").length === 2 ? true : undefined,
	);
	expect(count("started")).toBeGreaterThan(launched);
	writeFileSync(join(root, "mode"), "over");
	const warmed = entries().length;
	await button("call").click();
	await page.locator(".wb-error").filter({ hasText: "included usage" }).waitFor();
	expect(methods(warmed)).not.toContain("thread/start");
	expect((await seen()).mic).toBe(1);
	await button("close").click();
	await page.locator(".wb-dialog").waitFor({ state: "detached" });
	await until(async () => (count("exited") === count("started") ? true : undefined));
}, 45000);

test("A personal call uses the confirmed account voice, honours reply pace and can disable video negotiation", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, app, button, root, log } = await personal(stack);
	await app.evaluate(({ dialog }) => {
		let count = 0;
		Object.assign(dialog, { showMessageBox: async () => ({ response: count++ }) });
	});
	await button("voice").click();
	const select = page.getByLabel("Account voice", { exact: true });
	await select.waitFor();
	expect(await select.inputValue()).toBe("glimmer");
	await select.selectOption("ivy");
	await button("save-voice").click();
	await page
		.locator('[data-wb-voice] option[value="glimmer"][selected]')
		.waitFor({ state: "attached" });
	expect(log()).not.toContain("account/voiceSettings/write");
	await select.selectOption("ivy");
	await button("save-voice").click();
	await page
		.locator('[data-wb-voice] option[value="ivy"][selected]')
		.waitFor({ state: "attached" });
	await until(async () => (log().includes('"accountVoice":"ivy"') ? true : undefined));
	expect(log().split("account/voiceSettings/write")).toHaveLength(2);
	expect(log()).not.toContain("thread/start");
	await button("patient").click();
	await button("allow-visuals").click();
	await button("call").click();
	const peer = await joinAudio(page, root);
	expect(log()).toContain('"patient":true');
	expect(log()).toContain('"visuals":false');
	expect(log()).toContain('"voice":"gpt-live-1.2-codex"');
	await button("visuals").click();
	await page.getByText("Live sharing is unavailable", { exact: false }).waitFor();
	expect(await button("share-screen").count()).toBe(0);
	await button("end").click();
	await peer.dispose();
}, 45000);

test("Live video starts empty, shares the board and a chosen display separately and ends capture with the call", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, button, root, log } = await personal(stack, [
		...virtualAudio,
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
		"--disable-background-timer-throttling",
	]);
	const capture = await page.evaluateHandle(() => {
		const tracks: MediaStreamTrack[] = [];
		const canvas = document.createElement("canvas");
		canvas.width = 640;
		canvas.height = 360;
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error();
		ctx.fillStyle = "#00ff00";
		ctx.fillRect(0, 0, 640, 360);
		let cancel = true;
		navigator.mediaDevices.getDisplayMedia = async (opts) => {
			if (opts?.audio !== false || cancel) {
				cancel = false;
				throw new DOMException("Canceled", "NotAllowedError");
			}
			const stream = canvas.captureStream(8);
			tracks.push(...stream.getTracks());
			const draw = (time: number) => {
				if (!stream.active) return;
				ctx.fillStyle = "#00ff00";
				ctx.fillRect(0, 0, 640, 360);
				ctx.fillStyle = "#003300";
				ctx.fillRect(Math.floor(time / 4) % 640, 40, 35, 35);
				requestAnimationFrame(draw);
			};
			requestAnimationFrame(draw);
			return stream;
		};
		return { states: () => tracks.map((t) => t.readyState) };
	});
	await button("call").click();
	const peer = await joinAudio(page, root);
	await button("mute").click();
	expect(log()).toContain('"visuals":true');
	const frames = await peer.evaluateHandle((p) => {
		const track = p.getReceivers().find((r) => r.track.kind === "video")?.track;
		if (!track) throw new Error("No video negotiated");
		const video = document.createElement("video");
		video.muted = true;
		video.srcObject = new MediaStream([track]);
		void video.play();
		const canvas = document.createElement("canvas");
		canvas.width = 320;
		canvas.height = 180;
		return () => {
			if (!video.videoWidth) return "empty";
			const ctx = canvas.getContext("2d");
			if (!ctx) throw new Error();
			ctx.drawImage(video, 0, 0, 320, 180);
			const data = ctx.getImageData(0, 0, 320, 180).data;
			let red = 0,
				green = 0,
				ink = 0;
			for (let i = 0; i < data.length; i += 4) {
				const r = data[i] ?? 0,
					g = data[i + 1] ?? 0,
					b = data[i + 2] ?? 0;
				if (r > 170 && g < 130 && b < 130) red++;
				if (g > 185 && r < 80 && b < 80) green++;
				if (b > r + 26) ink++;
			}
			return green > 15000 ? "screen" : red > 2 ? "pointer" : ink > 8 ? "ink" : "paper";
		};
	});
	const seen = async (value: string) => {
		let last = "";
		let x = 0;
		try {
			await until(async () => {
				if (value === "pointer") await page.mouse.move(420 + (x++ % 40), 240);
				last = await frames.evaluate((f) => f());
				return last === value ? true : undefined;
			});
		} catch (error) {
			throw new Error(`Expected ${value} in remote video, last received ${last}`, { cause: error });
		}
	};
	expect(await frames.evaluate((f) => f())).toBe("empty");
	const question = page.getByLabel("Question for Hudson");
	await question.fill("keep this draft");
	await button("visuals").click();
	await button("share-board").click();
	await button("stop-sharing").waitFor();
	await seen("paper");
	await seen("pointer");
	await page.locator("[data-wb-stage]").dblclick({ position: { x: 250, y: 210 } });
	await page.locator("[data-wb-text]").fill("Blue note");
	await page.locator("[data-wb-save]").click();
	await page.locator(".wb-note").filter({ hasText: "Blue note" }).waitFor();
	await button("stop-sharing").hover();
	await seen("ink");
	await button("stop-sharing").click();
	await button("visuals").click();
	await button("share-screen").click();
	await page.getByRole("alert").filter({ hasText: "Screen sharing" }).waitFor();
	await button("share-screen").click();
	await button("stop-sharing").waitFor();
	await seen("screen");
	expect(await question.inputValue()).toBe("keep this draft");
	await question.fill("What is on the screen?");
	await question.press("Enter");
	await until(async () => (log().includes("What is on the screen?") ? true : undefined));
	expect(log()).toContain("Sharing stopped.");
	expect(log()).toContain("sharing a window or display");
	expect(log()).not.toContain('"method":"turn/start"');
	expect(await capture.evaluate((c) => c.states())).toEqual(["live"]);
	await question.fill("End included usage");
	await question.press("Enter");
	await page.getByRole("alert").filter({ hasText: "included usage" }).waitFor();
	await button("call").waitFor();
	expect(await capture.evaluate((c) => c.states())).toEqual(["ended"]);
	await peer.dispose();
}, 45000);

test("A screen request needs a live call and reaches the local desktop picker, where cancel keeps voice connected", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, app, root, button } = await personal(stack, [
		"--disable-audio-output",
		"--mute-audio",
	]);
	const picker = await app.evaluateHandle(
		({ BrowserWindow, desktopCapturer, nativeImage, Menu }) => {
			const items: string[] = [];
			const win = BrowserWindow.getAllWindows()[0];
			if (!win) throw new Error("Missing whiteboard");
			Object.assign(win, { isFocused: () => true });
			Object.assign(desktopCapturer, {
				getSources: async () => {
					items.push("listed");
					return [
						{ id: "window:10001:0", name: "Sample window", thumbnail: nativeImage.createEmpty() },
					];
				},
			});
			Menu.prototype.popup = function (options?: { callback?: () => void }) {
				items.push(...this.items.map((i: { label: string }) => i.label));
				options?.callback?.();
			};
			return items;
		},
	);
	const denied = await page.evaluate(async () => {
		const ctx = new AudioContext();
		const dest = ctx.createMediaStreamDestination();
		navigator.mediaDevices.getUserMedia = async () => dest.stream;
		try {
			const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
			for (const t of stream.getTracks()) t.stop();
			return false;
		} catch {
			return true;
		}
	});
	expect(denied).toBe(true);
	expect(await picker.jsonValue()).toEqual([]);
	await button("call").click();
	const peer = await joinAudio(page, root, false);
	await button("visuals").click();
	await button("share-screen").click();
	await page.getByRole("alert").filter({ hasText: "Screen sharing" }).waitFor();
	expect(await picker.jsonValue()).toContain("Window · Sample window");
	expect(await button("end").isEnabled()).toBe(true);
	await button("end").click();
	await peer.dispose();
}, 45000);
