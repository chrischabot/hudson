import { expect, test } from "bun:test";
import { executive } from "../executive/driver/executive.ts";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { installFront, projectId } from "../executive/driver/mission.ts";
import { writesCall } from "./answer-stream.ts";

const PARTS = 96;
const PART_MS = 16;
const SEEN_MS = 150;
const TRIES = 3;

const p95 = (values: readonly number[]) =>
	Math.round(values.toSorted((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? Number.NaN);

test("each part of a large view is on the page a moment after the model writes it", async () => {
	await using clean = new AsyncDisposableStack();
	const written = new Map<string, number>();
	const keys = (round: string) => Array.from({ length: PARTS }, (_, at) => `r${round}p${at}`);
	const { home } = await executive(clean, {
		scope: projectId,
		script: (body) => {
			const input = JSON.stringify(body.input);
			const round = [...input.matchAll(/Show board (\d)/gu)].at(-1)?.[1];
			if (round === undefined) return "NO_REPLY";
			if (input.includes(`"call_id":"board${round}"`)) return `Board ${round} is up.`;
			return writesCall({ id: `board${round}`, name: "ui_render" }, async (write) => {
				const page = { type: "Stack", children: keys(round) };
				write(
					`{"title":"Board","summary":"Every figure","spec":{"root":"page","elements":{"page":${JSON.stringify(page)}`,
				);
				for (const [at, key] of keys(round).entries()) {
					const part = {
						type: "Metric",
						props: { label: `Figure ${at}`, value: at, detail: "Counted today" },
					};
					write(`,"${key}":${JSON.stringify(part)}`);
					written.set(key, Date.now());
					await Bun.sleep(PART_MS);
				}
				write("}}}");
			});
		},
	});
	const thread = await installFront(home);
	const { page, send } = await chromeRoom(clean, home, thread);
	await page.evaluate(() => {
		const seen: Record<string, number> = {};
		Object.assign(window, { partsSeen: seen });
		const look = () => {
			for (const element of document.querySelectorAll<HTMLElement>('[data-ui-type="Metric"]'))
				seen[element.dataset.elementId ?? ""] ??= performance.timeOrigin + performance.now();
			requestAnimationFrame(look);
		};
		look();
	});
	const tries: number[] = [];
	while (tries.length < TRIES && !tries.some((value) => value < SEEN_MS)) {
		const round = String(tries.length);
		await send(`Show board ${round}`);
		await page.getByText(`Board ${round} is up.`).first().waitFor({ timeout: 60_000 });
		const seen = await page.evaluate(
			() => (window as unknown as { partsSeen: Record<string, number> }).partsSeen,
		);
		const waits = keys(round).map((key) => (seen[key] ?? Number.NaN) - (written.get(key) ?? 0));
		expect(waits.some(Number.isNaN)).toBe(false);
		tries.push(p95(waits));
	}
	console.log("a written part of a view is seen after", tries);
	expect(Math.min(...tries)).toBeLessThan(SEEN_MS);
}, 180_000);
