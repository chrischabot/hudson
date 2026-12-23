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

export const writesCall = (
	call: { readonly id: string; readonly name: string },
	body: (write: (delta: string) => void) => Promise<void>,
) => {
	const response = { id: `resp_${call.id}`, model: "gpt-5.2-codex" };
	const item = { type: "function_call", id: `item_${call.id}`, call_id: call.id, name: call.name };
	return new Response(
		new ReadableStream({
			async start(controller) {
				let text = "";
				const send = (event: Record<string, unknown>) => controller.enqueue(frame(event));
				send({ type: "response.created", response });
				send({
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, arguments: "" },
				});
				await body((delta) => {
					text += delta;
					send({
						type: "response.function_call_arguments.delta",
						output_index: 0,
						item_id: item.id,
						delta,
					});
				});
				const done = { ...item, arguments: text };
				send({
					type: "response.function_call_arguments.done",
					output_index: 0,
					item_id: item.id,
					arguments: text,
				});
				send({ type: "response.output_item.done", output_index: 0, item: done });
				send({
					type: "response.completed",
					response: {
						...response,
						output: [done],
						usage: { input_tokens: 100, output_tokens: 8, total_tokens: 108 },
					},
				});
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
