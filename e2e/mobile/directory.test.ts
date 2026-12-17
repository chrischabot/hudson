import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { base64UrlEncode } from "@hudson/protocol/crypto";
import { chromium } from "playwright";
import { createAccount } from "../edge/admin.ts";
import { hudson, startDaemon, waitFor } from "../edge/cli.ts";
import { startControlPlane } from "../edge/control-plane.ts";

const bundled = async (entry: string) => {
	const bundle = await Bun.build({ entrypoints: [entry], target: "browser", format: "esm" });
	if (!bundle.success || !bundle.outputs[0]) throw new Error(bundle.logs.join("\n"));
	return bundle.outputs[0].text();
};

async function enrolledPhone(stack: AsyncDisposableStack, daemonEnv: Record<string, string>) {
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-phone-dir-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const daemon = await startDaemon(stack, home, { HUDSON_RTC_ICE_SERVERS: "", ...daemonEnv });
	const call = openOwnerSocket(daemon.discovery);
	const scripts = new Map([
		["/phone/native.js", await bundled(join(import.meta.dir, "native-device.ts"))],
		["/phone/app.js", await bundled(join(import.meta.dir, "../../apps/mobile/src/main.ts"))],
	]);
	const browser = await chromium.launch({
		args: ["--disable-features=WebRtcHideLocalIpsWithMdns,LocalNetworkAccessChecks"],
	});
	stack.defer(() => browser.close());
	const page = await browser.newPage({
		isMobile: true,
		hasTouch: true,
		viewport: { width: 393, height: 852 },
	});
	const counts = { tickets: 0, mail: 0 };
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (path === "/v1/hub/ticket") counts.tickets++;
		if (path === "/v1/cmd" && request.method() === "POST") counts.mail++;
	});
	await page.addInitScript((config) => Object.assign(globalThis, { phoneConfig: config }), {
		origin: cp.origin,
		account: owner.account,
		principalId: owner.admin.principalId,
		sig: base64UrlEncode(owner.admin.sig.privateKey),
		kx: base64UrlEncode(owner.admin.kx.privateKey),
		noise: base64UrlEncode(owner.admin.noise.privateKey),
	});
	await page.route(`${cp.origin}/phone/**`, (route) => {
		const script = scripts.get(new URL(route.request().url()).pathname);
		return script !== undefined
			? route.fulfill({ body: script, contentType: "text/javascript" })
			: route.fulfill({
					body: '<!doctype html><html data-surface="mobile"><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script type="module" src="/phone/native.js"></script><script type="module" src="/phone/app.js"></script></body></html>',
					contentType: "text/html",
				});
	});
	await page.goto(`${cp.origin}/phone/`);
	const hostBadges = async () => {
		await page.locator("#root [data-slot]").first().waitFor({ timeout: 30_000 });
		await page.evaluate(() => {
			history.pushState(null, "", "/hosts");
			dispatchEvent(new PopStateEvent("popstate"));
		});
		const badges = page.locator('[data-slot="hosts-screen"] [data-slot="host-badges"]');
		await badges.getByText("Connected").waitFor({ timeout: 30_000 });
		return badges;
	};
	const pressAccountHalt = async (label: string) => {
		const button = page.locator('[data-slot="hosts-screen"] [data-slot="account-halt"]');
		await button.getByText(label, { exact: true }).waitFor({ timeout: 15_000 });
		await button.click();
	};
	return { page, call, counts, hostBadges, pressAccountHalt };
}

const accountHalt = async (call: ReturnType<typeof openOwnerSocket>) =>
	(
		(await call("policy.settings.get", {})).settings as {
			readonly accountHalt?: { readonly set: boolean };
		}
	).accountHalt?.set;

test("an enrolled phone boots from its native device keys, lists the sealed hub directory, sees a rename, and links to the host over WebRTC after starting on the hub relay", async () => {
	await using stack = new AsyncDisposableStack();
	const { page, call, counts, hostBadges } = await enrolledPhone(stack, {});
	const created: string[] = [];
	for (const title of ["Quarterly numbers", "Kitchen renovation"])
		created.push(((await call("thread.create", { title })) as { threadId: string }).threadId);

	const row = (threadId: string) =>
		page.locator(`[data-slot="directory-row"][data-thread-id="${threadId}"]`);
	await row(created[0] ?? "")
		.getByText("Quarterly numbers")
		.waitFor({ timeout: 30_000 });
	await row(created[1] ?? "")
		.getByText("Kitchen renovation")
		.waitFor();
	const connections = counts.tickets;

	await call("thread.rename", { threadId: created[0], title: "Quarterly numbers (final)" });
	await row(created[0] ?? "")
		.getByText("Quarterly numbers (final)")
		.waitFor({ timeout: 15_000 });
	expect(counts.tickets).toBe(connections);

	const badges = await hostBadges();
	await badges.getByText("rtc", { exact: true }).waitFor({ timeout: 45_000 });
}, 180_000);

test("an enrolled phone on the hub relay learns the host's LAN listener, moves its session onto the LAN carrier, and holds and resumes the whole account through Keychain-signed hub mail", async () => {
	await using stack = new AsyncDisposableStack();
	const { call, counts, hostBadges, pressAccountHalt } = await enrolledPhone(stack, {
		HUDSON_LAN_LISTEN: "127.0.0.1:0",
	});
	const badges = await hostBadges();
	await badges.getByText("lan", { exact: true }).waitFor({ timeout: 45_000 });
	expect(await accountHalt(call)).not.toBe(true);

	await pressAccountHalt("Hold everything");
	await waitFor(async () => ((await accountHalt(call)) === true ? true : undefined), 30_000);
	expect(counts.mail).toBe(1);

	await pressAccountHalt("Resume everything");
	await waitFor(async () => ((await accountHalt(call)) === false ? true : undefined), 30_000);
	expect(counts.mail).toBe(2);
}, 180_000);
