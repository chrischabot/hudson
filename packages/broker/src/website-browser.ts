import type { BpBrowserCallParams, WebsiteProgram } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import type { BrowserEngineService } from "./browser/types.ts";
import { extractEvalPayload } from "./browser/wire.ts";
import { brokerFault } from "./errors.ts";
import type { WebsiteExecutorPort } from "./website.ts";

const unavailable = (message: string) =>
	brokerFault("unavailable", { reason: "website_browser_step" }, { message });
type Args = NonNullable<(typeof BpBrowserCallParams.Type)["args"]>;

export function websiteBrowser(
	browser: BrowserEngineService,
	threadId: string,
	jobId: string,
	program: WebsiteProgram,
): WebsiteExecutorPort {
	let tab: string | undefined;
	let seq = 0;
	const ids = () => ({ threadId, callId: `${jobId}_${++seq}` });
	const open = (url: string) =>
		Effect.gen(function* () {
			if (!program.origins.includes(new URL(url).origin))
				return yield* Effect.fail(
					unavailable("Navigation outside the recorded origins was refused."),
				);
			const { result } = yield* browser.tabs({
				...ids(),
				action: "new",
				url,
				allowedOrigins: program.origins,
				target: "isolated",
			});
			if (result.state !== "completed" || result.isError)
				return yield* Effect.fail(unavailable("The website tab could not be opened."));
			const value = extractEvalPayload(result.structured)?.tab;
			if (typeof value !== "string")
				return yield* Effect.fail(unavailable("The website tab identifier was missing."));
			tab = value;
		});
	const command = (tool: string, args: Args) =>
		Effect.gen(function* () {
			if (!tab) return yield* Effect.fail(unavailable("There is no website tab."));
			const { result } = yield* browser.call({ ...ids(), tool, args, target: "isolated", tab });
			if (result.state === "guard")
				return yield* Effect.fail(
					unavailable("The browser requires separate owner approval. No approval was supplied."),
				);
			if (result.state !== "completed" || result.isError)
				return yield* Effect.fail(unavailable(`Browser ${tool} did not complete.`));
			return extractEvalPayload(result.structured);
		});
	const inspect = (expression: string) => command("eval", { world: "isolated", expression });
	const checkOrigin = () =>
		Effect.gen(function* () {
			const active = yield* inspect("({ origin:location.origin })");
			if (typeof active?.origin !== "string" || !program.origins.includes(active.origin))
				return yield* Effect.fail(
					unavailable("The active origin no longer matches the recording."),
				);
		});
	const receipt = (expected?: string, expectedUrl?: string) =>
		Effect.gen(function* () {
			if (expected)
				yield* command("wait_for", {
					text: expected,
					timeout: program.confirm?.timeoutMs ?? 10_000,
				});
			if (expectedUrl)
				yield* command("wait_for", {
					url: expectedUrl,
					timeout: program.confirm?.timeoutMs ?? 10_000,
				});
			yield* checkOrigin();
			const selectors = program.outputs.map((output) => output.selector);
			const data = yield* inspect(
				`({entries:${JSON.stringify(selectors)}.map(selector=>{const elements=document.querySelectorAll(selector);return elements.length===1 ? (elements[0].innerText??elements[0].textContent??"").trim() : null;})})`,
			);
			if (
				!Array.isArray(data?.entries) ||
				data.entries.length !== selectors.length ||
				!data.entries.every((value) => typeof value === "string")
			)
				return yield* Effect.fail(unavailable("A website output was absent or ambiguous."));
			const entries = data.entries;
			return Object.fromEntries(program.outputs.map(({ name }, i) => [name, entries[i]]));
		});
	return {
		prepareStep: ({ stepIndex, submit }) =>
			Effect.gen(function* () {
				const step = program.steps[stepIndex];
				if (!step) return yield* Effect.fail(unavailable("Missing operation step."));
				if (tab) yield* checkOrigin();
				if (step.op === "click" && !submit) {
					const ref = step.target.selectors[0];
					if (!ref || !("literal" in ref))
						return yield* Effect.fail(unavailable("A recorded click requires a fixed selector."));
					const probe = yield* inspect(
						`(()=>{const items=document.querySelectorAll(${JSON.stringify(ref.literal)});const item=items[0];return {matches:items.length, submits:Boolean(item?.form && ["submit","image"].includes(item.type))}})()`,
					);
					if (probe?.matches !== 1 || probe.submits !== false)
						return yield* Effect.fail(
							unavailable(
								"The click is ambiguous or submits a form without a declared submit step.",
							),
						);
				}
				if (submit || program.hold === stepIndex) {
					if (!tab)
						return yield* Effect.fail(
							unavailable("The operation cannot request approval before opening its tab."),
						);
					const response = yield* browser.handoff({
						...ids(),
						session: tab,
						phase: "begin",
						reason: "other",
						message: `Review the page for ${program.name}. Continue only to approve the next action. ${program.effect.summary}`,
						timeoutSeconds: 60,
					});
					if (response.result.outcome !== "continued")
						return yield* Effect.fail(
							unavailable("Owner approval was not granted. The action was not sent."),
						);
					yield* checkOrigin();
				}
			}).pipe(Effect.mapError((error) => ({ lostAfterSend: false, message: error.message }))),
		runStep: ({ stepIndex, resolvedUrl, resolvedValue, expectedText, expectedUrl, submit }) =>
			Effect.gen(function* () {
				const step = program.steps[stepIndex];
				if (!step) return yield* Effect.fail(unavailable("Missing operation step."));
				if (step.op === "navigate") {
					if (!resolvedUrl || !program.origins.includes(new URL(resolvedUrl).origin))
						return yield* Effect.fail(unavailable("Invalid website navigation."));
					if (!tab) yield* open(resolvedUrl);
					else if (program.steps[stepIndex - 1]?.op === "click")
						yield* command("wait_for", { url: resolvedUrl, timeout: 10000 });
					else yield* command("navigate", { url: resolvedUrl });
				} else if (step.op === "login" || step.op === "code") {
					if (!tab) return yield* Effect.fail(unavailable("Missing tab for a private fill."));
					const { result } = yield* browser.resolveAndFill({
						...ids(),
						tab,
						kind: step.op === "login" ? "login" : "totp",
						expectedOrigin: step.origin,
					});
					if (result.status !== "filled")
						return yield* Effect.fail(
							unavailable(`The vault could not complete the recorded step (${result.status}).`),
						);
				} else if (step.op === "card") {
					return yield* Effect.fail(unavailable("A recording cannot authorize a payment."));
				} else {
					const ref = step.target.selectors[0];
					if (!ref || !("literal" in ref))
						return yield* Effect.fail(unavailable("Missing recorded selector."));
					const selector = ref.literal;
					if (step.op === "click") yield* command("click", { selector });
					else if (step.op === "check") yield* command("fill", { selector, checked: step.checked });
					else if (step.op === "fill")
						yield* command("fill", { selector, value: resolvedValue ?? "" });
					else yield* command("select", { selector, values: [resolvedValue ?? ""] });
				}
				if (stepIndex === program.steps.length - 1) {
					const outputs = yield* receipt(expectedText, expectedUrl);
					return { ok: true, outputs };
				}
				return { ok: true };
			}).pipe(Effect.mapError((error) => ({ lostAfterSend: submit, message: error.message }))),
		observeReconcile: ({ url, expectedText }) =>
			Effect.gen(function* () {
				yield* open(url);
				const outputs = yield* receipt(expectedText);
				return { kind: "confirmed" as const, detail: "Read the recorded confirmation.", outputs };
			}).pipe(
				Effect.catch(() =>
					Effect.succeed({
						kind: "missing" as const,
						detail: "The confirmation could not be verified.",
					}),
				),
			),
		close: () => (tab ? browser.closeSession(threadId, tab) : Effect.void),
	};
}
