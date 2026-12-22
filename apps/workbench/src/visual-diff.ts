import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser } from "playwright";
import { getLabScene, LAB_SCENES, type LabScenePreset, viewportFactsForPreset } from "./scenes.ts";

interface VisualDiffFrame {
	readonly sceneId: string;
	readonly title: string;
	readonly category: LabScenePreset["category"];
	readonly viewport: { readonly width: number; readonly height: number };
	readonly theme: LabScenePreset["theme"];
	readonly locale: LabScenePreset["locale"];
	readonly sha256: string;
	readonly byteLength: number;
	readonly status: "new" | "matched" | "changed";
	readonly expectedSha256?: string;
	readonly unansweredRpcCount: number;
	readonly errors: readonly string[];
	readonly pngBase64: string;
}

interface VisualDiffReport {
	readonly origin: string;
	readonly totalScenes: number;
	readonly matchedCount: number;
	readonly changedCount: number;
	readonly newCount: number;
	readonly errorCount: number;
	readonly frames: readonly VisualDiffFrame[];
	readonly contactSheetHtml: string;
}

function escapeHtml(raw: string): string {
	return raw
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function compareVisualBaselines(
	frames: ReadonlyArray<{ readonly sceneId: string; readonly sha256: string }>,
	baselines: Readonly<Record<string, string>>,
): ReadonlyMap<
	string,
	{ readonly status: "new" | "matched" | "changed"; readonly expectedSha256?: string }
> {
	const result = new Map<
		string,
		{ readonly status: "new" | "matched" | "changed"; readonly expectedSha256?: string }
	>();
	for (const frame of frames) {
		const expected = baselines[frame.sceneId];
		if (expected === undefined) {
			result.set(frame.sceneId, { status: "new" });
		} else if (expected === frame.sha256) {
			result.set(frame.sceneId, { status: "matched", expectedSha256: expected });
		} else {
			result.set(frame.sceneId, { status: "changed", expectedSha256: expected });
		}
	}
	return result;
}

function renderContactSheetHtml(frames: readonly VisualDiffFrame[]): string {
	const cards = frames
		.map((f) => {
			const badgeColor =
				f.status === "changed" ? "#a33131" : f.status === "matched" ? "#28613c" : "#185eaa";
			return [
				`<article class="card" data-scene-id="${escapeHtml(f.sceneId)}" data-diff-status="${f.status}">`,
				`<header><strong>${escapeHtml(f.title)}</strong><span class="badge" style="background:${badgeColor}">${f.status}</span></header>`,
				`<img alt="${escapeHtml(f.sceneId)}" src="data:image/png;base64,${f.pngBase64}" />`,
				`<dl>`,
				`<dt>ID</dt><dd>${escapeHtml(f.sceneId)}</dd>`,
				`<dt>Viewport</dt><dd>${f.viewport.width}x${f.viewport.height} · ${f.theme} · ${f.locale}</dd>`,
				`<dt>SHA-256</dt><dd><code>${f.sha256.slice(0, 16)}…</code></dd>`,
				`<dt>Unanswered RPCs</dt><dd>${f.unansweredRpcCount}</dd>`,
				`<dt>Errors</dt><dd>${f.errors.length}</dd>`,
				`</dl>`,
				`</article>`,
			].join("");
		})
		.join("\n");

	return [
		"<!doctype html>",
		'<html lang="en">',
		"<head>",
		'<meta charset="utf-8" />',
		"<title>Hudson Workbench Visual-Diff Contact Sheet</title>",
		"<style>",
		"body{font-family:system-ui,sans-serif;background:#141414;color:#eee;margin:20px}",
		".grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:16px}",
		".card{background:#1f1f1f;border:1px solid #333;border-radius:8px;padding:12px;display:flex;flex-direction:column;gap:8px}",
		".card header{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px}",
		".badge{padding:2px 8px;border-radius:999px;font-size:11px;color:#fff;text-transform:uppercase}",
		".card img{width:100%;height:auto;border:1px solid #2b2b2b;border-radius:4px;background:#000}",
		"dl{display:grid;grid-template-columns:auto 1fr;gap:4px 10px;margin:0;font-size:11px}",
		"dt{color:#999}dd{margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
		"</style>",
		"</head>",
		"<body>",
		`<h1>Hudson Workbench Visual-Diff Contact Sheet (${frames.length} scenes)</h1>`,
		`<section class="grid">${cards}</section>`,
		"</body>",
		"</html>",
	].join("\n");
}

export async function captureVisualDiffSuite(options: {
	readonly origin: string;
	readonly browser?: Browser;
	readonly sceneIds?: readonly string[];
	readonly baselines?: Readonly<Record<string, string>>;
	readonly outDir?: string;
}): Promise<VisualDiffReport> {
	const scenes: readonly LabScenePreset[] = options.sceneIds
		? options.sceneIds.map((id) => getLabScene(id))
		: LAB_SCENES;
	const ownBrowser = options.browser === undefined;
	const browser =
		options.browser ?? (await (await import("playwright")).chromium.launch({ headless: true }));

	const rawFrames: Array<{
		readonly scene: LabScenePreset;
		readonly viewport: { readonly width: number; readonly height: number };
		readonly sha256: string;
		readonly byteLength: number;
		readonly unansweredRpcCount: number;
		readonly errors: readonly string[];
		readonly pngBase64: string;
		readonly pngBytes: Uint8Array;
	}> = [];

	try {
		for (const scene of scenes) {
			const facts = viewportFactsForPreset(scene.viewport);
			const viewport = { width: facts.viewportWidthPx, height: facts.viewportHeightPx };
			const context = await browser.newContext({
				viewport,
				deviceScaleFactor: 1,
				reducedMotion: "reduce",
			});
			await context.addInitScript(() => {
				const inject = () => {
					if (document.getElementById("__hh_vd_freeze")) return;
					const st = document.createElement("style");
					st.id = "__hh_vd_freeze";
					st.textContent =
						"*,*::before,*::after{animation:none!important;transition:none!important;caret-color:transparent!important;scrollbar-width:none!important}*::-webkit-scrollbar{display:none!important}html,body{overflow:hidden!important}";
					(document.head ?? document.documentElement).appendChild(st);
				};
				if (document.documentElement) inject();
				document.addEventListener("DOMContentLoaded", inject, { once: true });
			});
			const page = await context.newPage();
			const errors: string[] = [];
			page.on("pageerror", (err) => errors.push(`pageerror:${err.message}`));
			page.on("console", (msg) => {
				if (msg.type() === "error") errors.push(`console.error:${msg.text()}`);
			});
			try {
				await page.clock.setFixedTime(1_760_000_000_000);
				const url = `${options.origin}/lab/${encodeURIComponent(scene.id)}?hud=0`;
				const res = await page.goto(url, { waitUntil: "load" });
				if (res === null || res.status() !== 200) {
					errors.push(`http:${res?.status() ?? "null"}`);
				}
				await page.locator('#lab-root[data-hydrated="true"]').waitFor({ timeout: 20_000 });
				await page.evaluate(async () => {
					await document.fonts.ready;
					const nextFrame = () => new Promise<void>((r) => requestAnimationFrame(() => r()));
					const root = document.getElementById("lab-root");
					let prev = "";
					let stable = 0;
					for (let i = 0; i < 20 && stable < 3; i += 1) {
						await nextFrame();
						const g = globalThis as {
							readonly __hudsonLab?: { readonly unanswered?: readonly unknown[] };
						};
						const busy = (g.__hudsonLab?.unanswered?.length ?? 0) > 0;
						const html = root?.innerHTML ?? "";
						if (!busy && html === prev && html.length > 0) stable += 1;
						else stable = 0;
						prev = html;
					}
				});
				await page.clock.pauseAt(1_760_000_000_000);
				const unansweredRpcCount = await page.evaluate(() => {
					const g = globalThis as {
						readonly __hudsonLab?: { readonly unanswered?: readonly unknown[] };
					};
					return g.__hudsonLab?.unanswered?.length ?? 0;
				});
				const pngBuffer = await page.screenshot({
					animations: "disabled",
					caret: "hide",
					fullPage: false,
				});
				const pngBytes = new Uint8Array(pngBuffer);
				const sha256 = createHash("sha256").update(pngBytes).digest("hex");
				rawFrames.push({
					scene,
					viewport,
					sha256,
					byteLength: pngBytes.byteLength,
					unansweredRpcCount,
					errors,
					pngBase64: Buffer.from(pngBytes).toString("base64"),
					pngBytes,
				});
			} finally {
				await context.close();
			}
		}
	} finally {
		if (ownBrowser) {
			await browser.close();
		}
	}

	const diffMap = compareVisualBaselines(
		rawFrames.map((f) => ({ sceneId: f.scene.id, sha256: f.sha256 })),
		options.baselines ?? {},
	);

	const frames: VisualDiffFrame[] = rawFrames.map((raw) => {
		const diff = diffMap.get(raw.scene.id) ?? { status: "new" as const };
		return {
			sceneId: raw.scene.id,
			title: raw.scene.title,
			category: raw.scene.category,
			viewport: raw.viewport,
			theme: raw.scene.theme,
			locale: raw.scene.locale,
			sha256: raw.sha256,
			byteLength: raw.byteLength,
			status: diff.status,
			...(diff.expectedSha256 !== undefined ? { expectedSha256: diff.expectedSha256 } : {}),
			unansweredRpcCount: raw.unansweredRpcCount,
			errors: raw.errors,
			pngBase64: raw.pngBase64,
		};
	});

	const contactSheetHtml = renderContactSheetHtml(frames);

	if (options.outDir) {
		mkdirSync(options.outDir, { recursive: true });
		for (const raw of rawFrames) {
			writeFileSync(join(options.outDir, `${raw.scene.id}.png`), raw.pngBytes);
		}
		writeFileSync(join(options.outDir, "contact-sheet.html"), contactSheetHtml, "utf8");
		writeFileSync(
			join(options.outDir, "manifest.json"),
			`${JSON.stringify(
				{
					origin: options.origin,
					totalScenes: frames.length,
					digests: Object.fromEntries(frames.map((f) => [f.sceneId, f.sha256])),
				},
				null,
				"\t",
			)}\n`,
			"utf8",
		);
	}

	return {
		origin: options.origin,
		totalScenes: frames.length,
		matchedCount: frames.filter((f) => f.status === "matched").length,
		changedCount: frames.filter((f) => f.status === "changed").length,
		newCount: frames.filter((f) => f.status === "new").length,
		errorCount: frames.reduce((sum, f) => sum + f.errors.length + f.unansweredRpcCount, 0),
		frames,
		contactSheetHtml,
	};
}
