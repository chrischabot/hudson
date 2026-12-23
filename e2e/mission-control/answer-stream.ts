import type { Page } from "playwright";

const encoder = new TextEncoder();
const frame = (event: Record<string, unknown>) =>
	encoder.encode(`event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`);

export const writes = (body: (write: (delta: string) => void) => Promise<void>) => {
	const response = { id: "resp_written", model: "gpt-5.2-codex" };
	return new Response(
		new ReadableStream({
			async start(controller) {
				let text = "";
				controller.enqueue(frame({ type: "response.created", response }));
				await body((delta) => {
					text += delta;
					controller.enqueue(frame({ type: "response.output_text.delta", output_index: 0, delta }));
				});
				controller.enqueue(
					frame({
						type: "response.completed",
						response: {
							...response,
							output: [{ type: "message", content: [{ type: "output_text", text }] }],
							usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 },
						},
					}),
				);
				controller.close();
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
};

interface Watched {
	readonly blank: number;
	readonly twice: number;
	readonly shown: readonly (readonly [text: string, at: number])[];
}

export const watchAnswer = async (page: Page, start: string) => {
	await page.evaluate((words) => {
		const state = { blank: 0, twice: 0, shown: [] as [string, number][] };
		Object.assign(window, { answerWatch: state });
		const look = () => {
			const text =
				document.querySelector('[data-slot="message-scroller-viewport"]')?.textContent ?? "";
			const count = text.split(words).length - 1;
			if (count > 1) state.twice += 1;
			if (count === 0 && state.shown.length > 0) state.blank += 1;
			const now = count === 0 ? "" : text.slice(text.indexOf(words));
			if (now && state.shown.at(-1)?.[0] !== now)
				state.shown.push([now, performance.timeOrigin + performance.now()]);
			requestAnimationFrame(look);
		};
		look();
	}, start);
	return () => page.evaluate(() => (window as unknown as { answerWatch: Watched }).answerWatch);
};
