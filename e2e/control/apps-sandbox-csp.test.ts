import { expect, test } from "bun:test";
import { appsSandboxWorker } from "@hudson/control/apps-sandbox";
import { chromium } from "playwright";

test("Plan 022 GAP-022: apps-sandbox loads /html-frame.js in Chromium with real CSP (no allow-same-origin) and blocks XSS/origin spoofing", async () => {
	await using clean = new AsyncDisposableStack();
	const sandboxEnv = {
		DEPLOYMENT_ORIGIN: "https://app.hudson.example",
		APPS_ORIGIN: "https://hudson-sandbox.net",
	};

	const browser = await chromium.launch();
	clean.defer(() => browser.close());
	const context = await browser.newContext();
	clean.defer(() => context.close());
	const page = await context.newPage();

	const pageErrors: string[] = [];
	const consoleErrors: string[] = [];
	page.on("pageerror", (error) => pageErrors.push(error.message));
	page.on("console", (msg) => {
		if (msg.type() === "error") consoleErrors.push(msg.text());
	});

	await page.route("https://hudson-sandbox.net/**", async (route) => {
		const res = appsSandboxWorker.fetch(new Request(route.request().url()), sandboxEnv);
		const headers: Record<string, string> = {};
		res.headers.forEach((value, key) => {
			headers[key] = value;
		});
		await route.fulfill({
			status: res.status,
			headers,
			body: await res.text(),
		});
	});
	await page.route("https://evil.example/**", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "text/html",
			body: "<!doctype html><html><body>evil</body></html>",
		});
	});
	await page.route("https://app.hudson.example/**", async (route) => {
		await route.fulfill({
			status: 200,
			contentType: "text/html",
			body: [
				"<!doctype html><html><body>",
				'<iframe id="f" src="https://hudson-sandbox.net/html-frame.html" sandbox="allow-scripts"></iframe>',
				'<iframe id="evil" src="https://evil.example/"></iframe>',
				"</body></html>",
			].join(""),
		});
	});

	await page.goto("https://app.hudson.example/", { waitUntil: "domcontentloaded" });
	const frameLoc = page.frameLocator("#f");
	await frameLoc.locator("#hudson-html-frame").waitFor({ state: "attached", timeout: 10_000 });

	const frameOrigin = await frameLoc.locator("#hudson-html-frame").evaluate(() => window.origin);
	expect(frameOrigin).toBe("null");

	await page.evaluate(() => {
		const win = window as unknown as { __msgs: { origin: string; data: unknown }[] };
		win.__msgs = [];
		window.addEventListener("message", (ev) => {
			win.__msgs.push({ origin: ev.origin, data: ev.data });
		});
	});

	const evilHandle = await page.locator("#evil").elementHandle();
	const evilFrame = await evilHandle?.contentFrame();
	expect(evilFrame).not.toBeNull();
	await evilFrame?.evaluate(() => {
		window.parent.frames[0]?.postMessage(
			{ type: "hudson:render", nonce: "evil-nonce", html: "<p id='spoofed'>spoofed</p>" },
			"*",
		);
	});
	expect(await frameLoc.locator("#spoofed").count()).toBe(0);

	await page.evaluate(() => {
		const iframe = document.getElementById("f") as HTMLIFrameElement;
		iframe.contentWindow?.postMessage(
			{
				type: "hudson:render",
				nonce: "csp-n1",
				html: [
					'<svg onload="window.__xss=1"><script>window.__xss=2</script></svg>',
					"<style>body{display:none}</style>",
					"<template><script>window.__xss=3</script></template>",
					"<foreignObject><script>window.__xss=4</script></foreignObject>",
					"<math><mtext>m</mtext></math>",
					'<iframe srcdoc="<script>window.__xss=5</script>"></iframe>',
					'<a id="bad-link" href="java&#x09;script:alert(1)">Link</a>',
					"<a id=\"a_data_svg\" href=\"data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' onload='alert(1)'/>\">svg</a>",
					'<a id="a_data_xhtml" href="data:application/xhtml+xml,<html xmlns=\'http://www.w3.org/1999/xhtml\'/>">xhtml</a>',
					'<a id="a_data_html" href="data:text/html,<script>alert(1)</script>">html</a>',
					'<a id="a_proto_rel" href="//evil.example/x">proto</a>',
					'<a id="a_ok_https" href="https://example.com/docs">docs</a>',
					'<a id="a_ok_hash" href="#section">sec</a>',
					'<a id="a_ok_mailto" href="mailto:hi@example.com">mail</a>',
					'<a id="a_ok_slash" href="/local/path">local</a>',
					'<img id="img_data_svg" src="data:image/svg+xml,<svg/>">',
					'<img id="img_ok_png" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=">',
					'<form id="clob" action="javascript:alert(1)" onclick="window.__clob=1" data-hudson-action="clob_act" data-hudson-params=\'{"c":1}\'>',
					'<input name="attributes"><input name="childNodes"><input name="tagName"><input name="localName"><input name="remove"><input name="removeAttribute"><input name="nodeType"><input name="closest"><input name="dataset">',
					'<style id="clob_style">body { background-color: rgb(255, 0, 0) !important; }</style>',
					'<svg id="clob_svg" onload="window.__clob_svg=1"></svg>',
					'<button id="clob_btn" formaction="javascript:alert(1)">Go</button>',
					'<img id="clob_img" src="x" onerror="window.__clob_img=1">',
					"</form>",
					'<button id="act" formaction="javascript:alert(1)" onclick="window.__xss=6" data-hudson-action="approve" data-hudson-params=\'{"id":"p22"}\'>Approve</button>',
				].join(""),
			},
			"*",
		);
	});

	await frameLoc.locator("#act").waitFor({ timeout: 10_000 });
	expect(
		await frameLoc
			.locator("#hudson-html-frame")
			.locator("script, svg, style, template, foreignobject, math, iframe")
			.count(),
	).toBe(0);
	expect(await frameLoc.locator("#bad-link").getAttribute("href")).toBeNull();
	expect(await frameLoc.locator("#a_data_svg").getAttribute("href")).toBeNull();
	expect(await frameLoc.locator("#a_data_xhtml").getAttribute("href")).toBeNull();
	expect(await frameLoc.locator("#a_data_html").getAttribute("href")).toBeNull();
	expect(await frameLoc.locator("#a_proto_rel").getAttribute("href")).toBeNull();
	expect(await frameLoc.locator("#a_ok_https").getAttribute("href")).toBe(
		"https://example.com/docs",
	);
	expect(await frameLoc.locator("#a_ok_hash").getAttribute("href")).toBe("#section");
	expect(await frameLoc.locator("#a_ok_mailto").getAttribute("href")).toBe("mailto:hi@example.com");
	expect(await frameLoc.locator("#a_ok_slash").getAttribute("href")).toBe("/local/path");
	expect(await frameLoc.locator("#img_data_svg").getAttribute("src")).toBeNull();
	expect(await frameLoc.locator("#img_ok_png").getAttribute("src")).toStartWith(
		"data:image/png;base64,",
	);
	expect(await frameLoc.locator("#clob_style").count()).toBe(0);
	expect(await frameLoc.locator("#clob_svg").count()).toBe(0);
	expect(await frameLoc.locator("#clob").getAttribute("action")).toBeNull();
	expect(await frameLoc.locator("#clob").getAttribute("onclick")).toBeNull();
	expect(await frameLoc.locator("#clob_btn").getAttribute("formaction")).toBeNull();
	expect(await frameLoc.locator("#clob_img").getAttribute("onerror")).toBeNull();
	expect(
		await frameLoc
			.locator("#hudson-html-frame")
			.evaluate(() => getComputedStyle(document.body).backgroundColor),
	).not.toBe("rgb(255, 0, 0)");
	expect(await frameLoc.locator("#act").getAttribute("formaction")).toBeNull();
	expect(await frameLoc.locator("#act").getAttribute("onclick")).toBeNull();
	expect(
		await frameLoc.locator("#hudson-html-frame").evaluate(() => {
			const w = window as unknown as {
				__xss?: unknown;
				__clob?: unknown;
				__clob_svg?: unknown;
				__clob_img?: unknown;
			};
			return [w.__xss, w.__clob, w.__clob_svg, w.__clob_img];
		}),
	).toEqual([undefined, undefined, undefined, undefined]);

	await frameLoc.locator('#clob input[name="closest"]').click();
	await page.waitForFunction(() => {
		const msgs = (
			window as unknown as { __msgs?: { origin: string; data: Record<string, unknown> }[] }
		).__msgs;
		return Boolean(
			msgs?.some((m) => m.data?.type === "hudson:action" && m.data?.action === "clob_act"),
		);
	});

	await frameLoc.locator("#act").click();
	await page.waitForFunction(() => {
		const msgs = (
			window as unknown as { __msgs?: { origin: string; data: Record<string, unknown> }[] }
		).__msgs;
		return Boolean(
			msgs?.some((m) => m.data?.type === "hudson:action" && m.data?.action === "approve"),
		);
	});
	const received = await page.evaluate(
		() =>
			(window as unknown as { __msgs: { origin: string; data: Record<string, unknown> }[] }).__msgs,
	);
	expect(received.some((m) => m.origin === "null" && m.data?.type === "hudson:resize")).toBe(true);
	expect(
		received.find((m) => m.data?.type === "hudson:action" && m.data?.action === "clob_act"),
	).toMatchObject({
		origin: "null",
		data: {
			type: "hudson:action",
			action: "clob_act",
			params: { c: 1 },
			nonce: "csp-n1",
		},
	});
	expect(
		received.find((m) => m.data?.type === "hudson:action" && m.data?.action === "approve"),
	).toMatchObject({
		origin: "null",
		data: {
			type: "hudson:action",
			action: "approve",
			params: { id: "p22" },
			nonce: "csp-n1",
		},
	});
	expect(pageErrors).toEqual([]);
	expect(consoleErrors).toEqual([]);
}, 60_000);
