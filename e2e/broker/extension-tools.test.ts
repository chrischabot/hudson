import { expect } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { until } from "../executive/driver/host.ts";
import { requireHudsonBrowse } from "../executive/fixtures/hudson-browse.ts";
import { toolJourney } from "../runner/tool-journey.ts";
import { callTool } from "../runner/tool-session.ts";

toolJourney(
	"pair Chrome, save a PDF, fill a local sign-in form from the test vault and revoke the connection",
	async (session) => {
		requireHudsonBrowse();
		const extension = resolve(import.meta.dir, "../../native/browse-extension/dist");
		if (!(await Bun.file(join(extension, "manifest.json")).exists()))
			throw new Error(
				"Build the Chrome extension with bun run build:extension before this journey.",
			);
		using site = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch: () =>
				new Response("<title>Hudson fixture</title><h1>Atlas 618</h1>", {
					headers: { "Content-Type": "text/html" },
				}),
		});
		const profile = await mkdtemp(join(tmpdir(), "hudson-extension-"));
		try {
			const client = await chromium.launchPersistentContext(profile, {
				channel: "chromium",
				headless: true,
				args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
			});
			try {
				const worker =
					client.serviceWorkers()[0] ??
					(await client.waitForEvent("serviceworker", { timeout: 12000 }));
				const id = new URL(worker.url()).hostname;
				const base = `chrome-extension://${id}`;
				const origin = "https://books.example.test";
				const signIn = `${origin}/reader`;
				const sample = crypto.randomUUID();
				await client.route(`${origin}/**`, (route) =>
					route.fulfill({
						contentType: "text/html",
						body: `<!doctype html><title>Reader</title>
						<style>form:invalid output{display:none}</style>
						<form><label>Reader <input required name="username" autocomplete="username"></label>
						<label>Passphrase <input required type="password" autocomplete="current-password"></label>
						<output>Both fields filled</output></form>`,
					}),
				);
				let handle = "";
				let revoke: (() => Promise<void>) | undefined;
				let path = "";
				let bytes = 0;
				const { outputs } = await session(
					async (previous) => {
						if (previous.length === 8) {
							if (!revoke) throw new Error("No browser pairing to revoke");
							await revoke();
						}
						const tab = previous.length > 1 ? JSON.parse(previous[1] ?? "").tabId : undefined;
						const form = previous.length > 4 ? JSON.parse(previous[4] ?? "").tabId : undefined;
						const fill = { tab: form, target: "owner_chrome", origin, handle };
						if (previous.length === 6) {
							const page = client.pages().find((current) => current.url() === signIn);
							if (!page) throw new Error("The extension did not open the local sign-in page");
							await page
								.getByText("Both fields filled")
								.waitFor({ state: "visible", timeout: 5000 });
						}
						return [
							callTool("browser_status"),
							callTool("browser_tabs", {
								action: "open",
								target: "owner_chrome",
								url: site.url.href,
							}),
							callTool("browser_pdf", { tab, target: "owner_chrome", path }),
							callTool("browser_close", { session: tab }),
							callTool("browser_tabs", { action: "open", target: "owner_chrome", url: signIn }),
							callTool("browser_login", fill),
							callTool("browser_code", fill),
							callTool("browser_close", { session: form }),
							callTool("browser_status"),
						][previous.length];
					},
					{
						async setup(host) {
							const saved = await host.call("capability.secret.set", {
								name: "reader",
								origin,
								username: "bookworm",
								value: sample,
							});
							if (typeof saved.handle !== "string") throw new Error("Missing test login handle");
							handle = saved.handle;
							const { code, port, extensionIds } = await host.call("browser.pair.begin");
							if (
								typeof port !== "number" ||
								port <= 0 ||
								typeof code !== "string" ||
								!Array.isArray(extensionIds) ||
								!extensionIds.includes(id)
							)
								throw new Error(
									"The relay could not issue a pairing link for the installed extension",
								);
							const onboarding = await client.newPage();
							await onboarding
								.goto(`${base}/onboarding.html#code=${code}&port=${port}`)
								.catch(() => {
									throw new Error("Could not open extension onboarding");
								});
							const key = await until(async () => {
								const { pairings, pendingCodes } = await host.call("browser.pair.list");
								const peer =
									Array.isArray(pairings) && pairings.length === 1 ? pairings[0] : undefined;
								if (pendingCodes === 0 && peer?.connected && typeof peer.key === "string")
									return String(peer.key);
							});
							revoke = async () => {
								const result = await host.call("browser.pair.revoke", { key });
								expect(result.revoked).toBe(true);
								await until(async () => {
									const { pairings } = await host.call("browser.pair.list");
									if (Array.isArray(pairings) && !pairings.length) return true;
								});
							};
							const settings = await client.newPage();
							await settings.goto(`${base}/settings.html`);
							const pdf = settings.getByRole("switch", { name: "Save pages as PDF" });
							expect(await pdf.isChecked()).toBe(false);
							await pdf.press("Space");
							await until(async () => (await pdf.isChecked()) || undefined);
						},
						async prepare(workspace) {
							path = join(await realpath(workspace), "book.pdf");
						},
						async inspect(_, host, threadId) {
							const { entries } = await host.call("thread.entries", {
								thread: threadId,
								conversation: "active",
								bodies: "full",
								limit: 100,
							});
							if (!Array.isArray(entries)) throw new Error("No agent transcript");
							expect(JSON.stringify(entries).includes(sample)).toBe(false);
							const results = entries.filter((e) => e.kind === "tool_result");
							expect(
								results.map((e) => [e.payload.callId, e.payload.isError, e.payload.interrupted]),
							).toEqual(Array.from({ length: 9 }, (_, i) => [`step_${i}`, false, false]));
							const file = Bun.file(path);
							expect(await file.slice(0, 5).text()).toBe("%PDF-");
							expect((await file.slice(file.size - 16).text()).trimEnd()).toEndWith("%%EOF");
							bytes = file.size;
						},
					},
				);
				expect(JSON.parse(outputs[0] ?? "")).toMatchObject({
					pairingState: "paired",
					extension: { connected: true, peers: 1 },
				});
				expect(JSON.parse(outputs[1] ?? "")).toMatchObject({
					route: "owner_chrome",
					url: site.url.href,
				});
				expect(JSON.parse(outputs[2] ?? "")).toMatchObject({ path, bytes });
				expect(outputs.join("").includes(sample)).toBe(false);
				expect(JSON.parse(outputs[5] ?? "")).toMatchObject({
					status: "filled",
					hasTotp: false,
					origin,
					handle,
				});
				expect(JSON.parse(outputs[6] ?? "")).toEqual({
					status: "no_code",
					detail: "No TOTP configured",
				});
				expect(JSON.parse(outputs[8] ?? "")).toMatchObject({
					pairingState: "unpaired",
					extension: { connected: false, peers: 0 },
					tabs: [],
				});
			} finally {
				await client.close();
			}
		} finally {
			await rm(profile, { recursive: true, force: true });
		}
	},
	90000,
);
