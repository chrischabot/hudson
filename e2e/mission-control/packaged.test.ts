import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import * as Schema from "effect/Schema";
import { chromium } from "playwright";
import { compileCli } from "../../apps/cli/src/build-cli.ts";
import { buildDesktopRoom } from "../../apps/desktop/src/build-owner-room.ts";
import { packageDesktop } from "../../apps/desktop/src/package-desktop.ts";
import { until } from "../executive/driver/host.ts";
import { keepEvidence } from "./evidence.ts";
import { LIST, measure } from "./layout-geometry.ts";
import { furnish, PROFILE, PROJECTS } from "./morning.ts";

const VERSION = "0.9.7";
const Targets = Schema.Array(Schema.Struct({ type: Schema.String, url: Schema.String }));
const REPO = new URL("../..", import.meta.url).pathname;
const ROOMS = new URL("../../apps/cli/src/build-rooms.ts", import.meta.url).pathname;
const REGISTER =
	"/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
const digestOf = (path: string) =>
	new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

async function electronApp(root: string) {
	const cache = join(homedir(), "Library/Caches/electron");
	for (const hash of existsSync(cache) ? await readdir(cache) : []) {
		const archive = join(cache, hash, `electron-v45.3.4-darwin-${process.arch}.zip`);
		if (existsSync(archive) && Bun.spawnSync(["ditto", "-xk", archive, root]).exitCode === 0)
			return join(root, "Electron.app");
	}
	throw new Error("The desktop runtime is not on this computer.");
}

test("the packaged desktop app opens on the Inbox, keeps an unsent reply through a crash of its own host, and answers once", async () => {
	if (process.platform !== "darwin") return;
	await using clean = new AsyncDisposableStack();
	const root = await mkdtemp(join(tmpdir(), "hudson-packaged-"));
	clean.defer(() => rm(root, { recursive: true, force: true }));
	clean.defer(() => {
		Bun.spawnSync(["/usr/bin/pkill", "-KILL", "-f", `${root}/`]);
	});
	const hostCli = join(root, "hudson");
	compileCli(REPO, hostCli, VERSION);
	expect(Bun.spawnSync([process.execPath, ROOMS, join(root, "owner-rooms")]).exitCode).toBe(0);
	const packaged = packageDesktop({
		electron: await electronApp(root),
		distribution: await buildDesktopRoom(join(root, "distribution"), { version: VERSION }),
		hostCli,
		outDir: join(root, "out"),
		adHoc: true,
	});
	clean.defer(() => {
		Bun.spawnSync([REGISTER, "-u", packaged.root]);
	});
	const home = join(root, "home");
	const userHome = join(root, "user");
	const profile = join(root, "profile");
	for (const path of [home, userHome, profile]) mkdirSync(path, { mode: 0o700 });
	const env = {
		HOME: userHome,
		HUDSON_HOME: home,
		PATH: "/usr/bin:/bin",
		LANG: "en_US.UTF-8",
	};
	const record = join(home, "daemon.json");
	const startHost = async () => {
		const before = existsSync(record) ? readFileSync(record, "utf8") : "";
		const daemon = Bun.spawn([packaged.hostCli, "daemon", "run", "--home", home], {
			env,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		const found = await until(async () => {
			if (!existsSync(record)) return undefined;
			const text = readFileSync(record, "utf8");
			if (text === before) return undefined;
			const next = JSON.parse(text) as { hostId: string; ownerSock: string; ownerToken: string };
			const reply = await openOwnerSocket(next)("host.identity").catch(() => undefined);
			return reply?.hostId === next.hostId ? next : undefined;
		}, 60_000);
		return { daemon, call: openOwnerSocket(found), hostId: found.hostId };
	};
	let host = await startHost();
	clean.defer(async () => {
		host.daemon.kill("SIGTERM");
		await host.daemon.exited;
	});
	const { ask } = await furnish({
		hostId: host.hostId,
		call: async (method, params, requestId) => {
			const reply = await host.call(method, params, requestId);
			return reply as Awaited<ReturnType<Parameters<typeof furnish>[0]["call"]>>;
		},
	});
	await host.call("inference.profile.update", {
		profileId: PROFILE,
		label: "robin@example.com",
		defaultProfile: true,
	});
	for (let index = 0; index < 10; index++)
		await ask(
			index % 2 ? "finance" : "fieldnotes",
			`ask-${index}`,
			`Can step ${index + 1} of the move start tonight?`,
			["Yes", "Not yet"],
			{ recommendation: "Yes", card: { title: `Step ${index + 1}` } },
		);

	const open = async () => {
		await rm(join(profile, "DevToolsActivePort"), { force: true });
		const app = Bun.spawn(
			[
				packaged.executable,
				`--user-data-dir=${profile}`,
				"--use-mock-keychain",
				"--remote-debugging-port=0",
			],
			{ env, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
		);
		const stop = async () => {
			app.kill("SIGTERM");
			if ((await Promise.race([app.exited, Bun.sleep(8000)])) === undefined) app.kill("SIGKILL");
		};
		clean.defer(stop);
		const port = await until(
			async () =>
				existsSync(join(profile, "DevToolsActivePort"))
					? readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]
					: undefined,
			60_000,
		);
		const debug = `http://127.0.0.1:${port}`;
		await until(async () => {
			const targets = await fetch(`${debug}/json/list`)
				.then((response) => response.json())
				.then(Schema.decodeUnknownSync(Targets))
				.catch(() => []);
			return targets.some(({ type, url }) => type === "page" && url.startsWith("http://127.0.0.1"))
				? true
				: undefined;
		}, 60_000);
		const browser = await chromium.connectOverCDP(debug);
		const page = await until(
			async () =>
				browser
					.contexts()[0]
					?.pages()
					.find((found) => found.url().startsWith("http://127.0.0.1")),
			60_000,
		);
		page.setDefaultTimeout(30_000);
		const close = async () => {
			await browser.close().catch(() => undefined);
			await stop();
		};
		return { page, close };
	};
	let window = await open();
	const inbox = () => window.page.getByRole("heading", { name: "Inbox", level: 1 });
	await inbox().waitFor();
	await window.page.setViewportSize({ width: 1632, height: 1020 });
	await window.page.locator('[data-slot="inbox-row"]').nth(9).waitFor();
	await window.page.waitForTimeout(600);
	await window.page.screenshot({ path: "out/mission-control/look/packaged-list.png" });
	const seen = await window.page.evaluate(measure, LIST);
	expect(seen.filter(({ expected, here }) => !(Math.abs(expected - here) <= 3))).toEqual([]);

	const reply = () => window.page.getByRole("textbox", { name: /^Reply to your product manager/u });
	await window.page.getByRole("button", { name: "Step 3", exact: true }).click();
	await window.page.getByRole("button", { name: /^Reply to your product manager/u }).click();
	await reply().fill("Only if Ada agrees");
	const at = new URL(window.page.url()).searchParams.get("item");
	await window.page.waitForTimeout(900);
	host.daemon.kill("SIGKILL");
	await host.daemon.exited;
	host = await startHost();
	await window.close();
	window = await open();
	await inbox().waitFor();
	await window.page.getByRole("button", { name: "Step 3", exact: true }).click();
	await reply().waitFor();
	expect(await reply().inputValue()).toBe("Only if Ada agrees");
	await reply().fill("");
	await window.page.keyboard.press("Escape");
	await window.page.locator('[data-slot="inbox-primary"]').click();
	const decided = await until(async () => {
		const { item } = (await host.call("inbox.get", { itemId: at })) as unknown as {
			readonly item: InboxItem | null;
		};
		return item?.tab === "closed" ? item : undefined;
	});
	expect(decided.disposition).toBe("Decided: Yes");
	keepEvidence(
		{
			run: "packaged-morning",
			kind: "packaged",
			cases: ["J01", "J06"],
			unexercised: ["A signed and notarized build", "Another Mac", "A real ChatGPT account"],
			steps: [
				{
					at: "app",
					expected: "the build under test",
					observed: {
						version: VERSION,
						app: digestOf(join(packaged.root, "Contents/Resources/app.asar")),
						host: digestOf(packaged.hostCli),
						project: PROJECTS.fieldnotes.name,
					},
				},
				{ at: "list", expected: "within 3 px of the reference layout", observed: seen },
				{ at: "after the crash", expected: "Decided: Yes", observed: decided.disposition },
			],
		},
		"passed",
	);
}, 300_000);
