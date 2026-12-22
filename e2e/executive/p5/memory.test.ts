import { expect, test } from "bun:test";
import { executive } from "../driver/executive.ts";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { frontThreadId, installFront } from "../driver/mission.ts";

test("An open wiki clears revoked text and shows the Home undo window for initial saves and edits", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, op, submit, save, forget } = await executive(stack);
	const { page } = await chromeRoom(stack, home, await installFront(home));
	const text = "Contract renewal falls in January.";
	const source = await submit(frontThreadId, text);
	const entry = { subject: "Vendor renewal", category: "knowledge" };
	expect(await save("renewal", text, [source.span], undefined, entry)).toMatchObject({
		status: "applied",
	});
	await page.getByRole("button", { name: /specialists? active/ }).click();
	const drawer = page.getByRole("complementary", { name: "Team & Plan Drawer" });
	await drawer.locator("summary").filter({ hasText: "Vendor renewal" }).click();
	await drawer.getByText("Revision 1 · Undo available", { exact: true }).waitFor();
	expect(
		await op("memory_write", {
			...entry,
			entryId: "renewal",
			text: "Renewal moves to February.",
			source_spans: [source.span],
			action: "edit",
			expectedRevision: 1,
		}),
	).toMatchObject({ status: "applied" });
	await home.advance(31 * 86400000);
	await drawer.getByText("Revision 2 · Undo unavailable", { exact: true }).waitFor();
	await drawer.getByRole("button", { name: "Read wiki page" }).click();
	await visibleReceipt(page, drawer.locator("pre").filter({ hasText: "February" }));
	const secret = "Temporary renewal approval code.";
	const second = await submit(frontThreadId, secret);
	expect(
		await save("temporary", secret, [second.span], undefined, { subject: "Vendor-renewal" }),
	).toMatchObject({ status: "applied" });
	const pre = drawer.locator("pre");
	await pre.filter({ hasText: secret }).waitFor();
	await page.getByRole("button", { name: "Close drawer" }).click();
	await page.getByRole("button", { name: /specialists? active/ }).click();
	await drawer.locator("summary").filter({ hasText: "Vendor renewal" }).click();
	const selected = drawer.locator('[data-room-action="wiki"][data-room-value="renewal"]');
	const held = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>(),
		delivered = Promise.withResolvers<void>();
	let intercepted = false;
	await page.route("**/room/inspect", async (route) => {
		if (intercepted || route.request().postDataJSON().kind !== "wiki") return route.continue();
		intercepted = true;
		const response = await route.fetch();
		expect((await response.json()).text).toContain(secret);
		held.resolve();
		await release.promise;
		await route.fulfill({ response });
		delivered.resolve();
	});
	await selected.click();
	await held.promise;
	expect(await forget("temporary")).toMatchObject({ status: "applied" });
	await pre.filter({ hasText: "February", hasNotText: secret }).waitFor();
	release.resolve();
	await delivered.promise;
	await page.evaluate(
		() =>
			new Promise<void>((resolve) =>
				requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
			),
	);
	// biome-ignore lint/performance/useDomNodeTextContent: Playwright locator text, not a DOM node
	expect(await pre.innerText()).toContain("February");
	// biome-ignore lint/performance/useDomNodeTextContent: Playwright locator text, not a DOM node
	expect(await pre.innerText()).not.toContain(secret);
	expect(await op("memory_write", { action: "revoke_scope" })).toMatchObject({
		result: { revoked: true },
	});
	await pre.waitFor({ state: "detached" });
	// biome-ignore lint/performance/useDomNodeTextContent: Playwright locator text, not a DOM node
	expect(await drawer.innerText()).not.toContain("February");
	expect(await drawer.locator("summary").count()).toBe(0);
}, 30000);
