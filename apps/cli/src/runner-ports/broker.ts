import { dirname, join } from "node:path";
import type { ToolPortHandler } from "@hudson/agent/tools";
import type {
	ToolExecutionContext,
	ToolExecutionError,
	ToolExecutionResult,
	ToolOutputBlock,
} from "@hudson/agent/types";
import { type BrokerFault, makePurchaseEnvelopeId } from "@hudson/broker/errors";
import type { BpClientResponse, BrokerClientService } from "@hudson/broker/transport";
import { BpPaymentQuote, type BrokerMethod, PaymentRail } from "@hudson/protocol/bp";
import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import { resolutionApproves } from "@hudson/protocol/shapes";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import { connectReadyBroker } from "../broker-call.ts";
import { receiveBrokerReply } from "../broker-reply.ts";
import type { RunnerBrokerAccess, RunnerPortContext, RunnerPortMount } from "./context.ts";
import { serverEntry, serverRequestError } from "./mcp-settings.ts";
import { interactionIdFor } from "./policy-ids.ts";

type Method = Exclude<BrokerMethod, "hello">;
type Args = Record<string, unknown>;

export interface RunnerBroker {
	readonly threadId: string;
	readonly request: (
		toolName: string,
		method: Method,
		params: Args,
	) => Effect.Effect<BpClientResponse, BrokerFault | ToolExecutionError>;
	readonly call: (
		toolName: string,
		method: Method,
		params: Args,
	) => Effect.Effect<BpClientResponse, ToolExecutionError>;
	readonly callId: (ctx: ToolExecutionContext) => string;
	readonly viewId: (toolName: string) => Effect.Effect<string, ToolExecutionError>;
}

const Ticket = Schema.Struct({ ticket: Schema.String });
const ViewReply = Schema.Struct({ viewId: Schema.String });
const sessions = new WeakMap<RunnerBrokerAccess, RunnerBroker>();
const textEncoder = new TextEncoder();

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const defined = (fields: Args): Args =>
	Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

const toolError = (
	context: RunnerPortContext,
	toolName: string,
	fault: Pick<BrokerFault, "code" | "message">,
): ToolExecutionError =>
	new context.ToolExecutionError({
		code:
			fault.code === "invalid"
				? "invalid_arguments"
				: fault.code === "denied" ||
						fault.code === "not_in_view" ||
						fault.code === "not_authenticated"
					? "denied"
					: fault.code === "unavailable"
						? "unavailable"
						: fault.code === "timeout"
							? "timeout"
							: "failed",
		toolName,
		message: fault.message,
	});

export const argsDigest = (value: unknown): string =>
	hexEncode(sha256(textEncoder.encode(canonicalJson(value ?? {}))));

export const brokerCallId = (
	threadId: string,
	conversationId: number,
	taskId: number,
	callId: string,
) =>
	derivedKey("hudson/runner/broker-call", threadId, String(conversationId), String(taskId), callId);

export const runnerBroker = (context: RunnerPortContext): RunnerBroker | undefined => {
	const access = context.broker;
	if (!access?.runnerSocket) return undefined;
	const existing = sessions.get(access);
	if (existing) return existing;
	const socket = join(dirname(access.runnerSocket), "broker.sock");
	const lock = Semaphore.makeUnsafe(1);
	let live: { readonly client: BrokerClientService; readonly scope: Scope.Closeable } | undefined;
	let view: string | undefined;

	const connect = (toolName: string) =>
		Effect.gen(function* () {
			const ticket = Option.flatMap(
				yield* access.ask("broker.ensure", {}),
				Schema.decodeUnknownOption(Ticket),
			);
			if (Option.isNone(ticket))
				return yield* toolError(context, toolName, {
					code: "unavailable",
					message: "The host did not issue a broker ticket for this thread.",
				});
			const scope = yield* Scope.fork(access.scope);
			const client = yield* connectReadyBroker(socket).pipe(
				Effect.tap((client) =>
					client.hello({
						ticket: ticket.value.ticket,
						threadId: access.threadId,
						runnerInstanceId: access.runnerInstanceId,
						placementEpoch: access.placementEpoch(),
					}),
				),
				Scope.provide(scope),
				Effect.tapError(() => Scope.close(scope, Exit.void)),
				Effect.mapError((fault) => toolError(context, toolName, fault)),
			);
			return { client, scope };
		});

	const session = (toolName: string) =>
		lock.withPermits(1)(
			live
				? Effect.succeed(live)
				: connect(toolName).pipe(
						Effect.tap((opened) =>
							Effect.sync(() => {
								live = opened;
								view = undefined;
							}),
						),
					),
		);

	const drop = (stale: NonNullable<typeof live>) =>
		lock.withPermits(1)(
			Effect.suspend(() => {
				if (live !== stale) return Effect.void;
				live = undefined;
				view = undefined;
				return Scope.close(stale.scope, Exit.void);
			}),
		);

	const attempt = (toolName: string, method: Method, params: Args) =>
		Effect.gen(function* () {
			const opened = yield* session(toolName);
			return yield* opened.client.call(method, params).pipe(
				Effect.flatMap((reply) => receiveBrokerReply(socket, access.threadId, method, reply)),
				Effect.tapError((fault) =>
					fault.code === "unavailable" && fault.detail?.reason === "connection_closed"
						? drop(opened)
						: Effect.void,
				),
			);
		});

	const request: RunnerBroker["request"] = (toolName, method, params) =>
		attempt(toolName, method, params).pipe(
			Effect.catchIf(
				(fault): fault is BrokerFault =>
					"_tag" in fault &&
					fault._tag === "BrokerFault" &&
					fault.code === "unavailable" &&
					fault.detail?.reason === "connection_closed",
				() => attempt(toolName, method, params),
			),
		);

	const call: RunnerBroker["call"] = (toolName, method, params) =>
		request(toolName, method, params).pipe(
			Effect.mapError((fault) =>
				fault._tag === "BrokerFault" ? toolError(context, toolName, fault) : fault,
			),
		);

	const broker: RunnerBroker = {
		threadId: access.threadId,
		request,
		call,
		callId: (ctx) => brokerCallId(ctx.threadId, ctx.conversationId, ctx.taskId, ctx.callId),
		viewId: (toolName) =>
			view !== undefined
				? Effect.succeed(view)
				: call(toolName, "catalog.view", {
						spec: { kind: "direct", access: "normal", ownerOff: [] },
					}).pipe(
						Effect.flatMap((reply) =>
							Effect.fromOption(Schema.decodeUnknownOption(ViewReply)(reply.result)).pipe(
								Effect.mapError(() =>
									toolError(context, toolName, {
										code: "internal",
										message: "The broker returned no catalogue view.",
									}),
								),
							),
						),
						Effect.map(({ viewId }) => {
							view = viewId;
							return viewId;
						}),
					),
	};
	sessions.set(access, broker);
	return broker;
};

const contentBlock = (part: unknown, body: Uint8Array | undefined): ToolOutputBlock => {
	if (!isRecord(part)) return { type: "text", text: JSON.stringify(part) };
	if (part.type === "text" && typeof part.text === "string")
		return { type: "text", text: part.text };
	if (
		part.type === "inline_image" &&
		typeof part.dataBase64 === "string" &&
		typeof part.mediaType === "string"
	)
		return { type: "image", mediaType: part.mediaType, dataBase64: part.dataBase64 };
	if (part.type === "image" && typeof part.mediaType === "string")
		return body
			? {
					type: "image",
					mediaType: part.mediaType,
					dataBase64: Buffer.from(body).toString("base64"),
				}
			: {
					type: "blob_ref",
					mediaType: part.mediaType,
					...(typeof part.blob === "string" ? { blobSha256: part.blob } : {}),
				};
	if (part.type === "resource_link" && typeof part.uri === "string")
		return {
			type: "text",
			text: typeof part.title === "string" ? `${part.title} <${part.uri}>` : part.uri,
		};
	return { type: "text", text: JSON.stringify(part) };
};

export const renderBrokerReply = (reply: BpClientResponse): ToolExecutionResult => {
	const result = reply.result;
	if (isRecord(result) && typeof result.state === "string") {
		switch (result.state) {
			case "completed":
				if (Array.isArray(result.content)) {
					const content: ToolOutputBlock[] =
						result.content.length === 0 && result.structured != null
							? [{ type: "text", text: JSON.stringify(result.structured) }]
							: result.content.map((part) => contentBlock(part, reply.body));
					const page = result.structured;
					if (
						isRecord(page) &&
						typeof page.nextOffset === "number" &&
						typeof page.format === "string" &&
						typeof page.url === "string"
					) {
						content.push({
							type: "text",
							text: `[More content. Call web_fetch with the same URL and format and offset ${page.nextOffset} of ${page.length}.]`,
						});
					}
					return {
						content,
						...(isRecord(result.structured) ? { structured: result.structured } : {}),
						...(isRecord(result.details) ? { details: result.details } : {}),
						isError: result.isError === true,
					};
				}
				break;
			case "failed":
			case "unknown":
				return {
					content: [
						{
							type: "text",
							text:
								typeof result.message === "string" ? result.message : `The call ${result.state}.`,
						},
					],
					structured: result,
					isError: true,
				};
			case "input_required":
				return {
					content: [
						{
							type: "text",
							text: `The tool needs owner input before it can continue: ${
								isRecord(result.elicitation) && typeof result.elicitation.message === "string"
									? result.elicitation.message
									: "no message given"
							}`,
						},
					],
					structured: result,
					isError: true,
				};
			case "task_pending":
			case "backgrounded":
				return {
					content: [{ type: "text", text: "The tool is still working in the background." }],
					structured: result,
				};
			case "cancelled":
				return {
					content: [{ type: "text", text: "The tool call was cancelled." }],
					structured: result,
					isError: true,
				};
		}
	}
	return {
		content: [{ type: "text", text: JSON.stringify(result) }],
		structured: isRecord(result) ? result : { result },
		...(isRecord(result) &&
		typeof result.outcome === "string" &&
		["timeout", "closed", "cancelled", "unavailable", "empty"].includes(result.outcome)
			? { isError: true }
			: {}),
	};
};

const BROWSER_CALL_COMMANDS = new Set([
	"navigate",
	"snapshot",
	"click",
	"fill",
	"type",
	"press",
	"select",
	"hover",
	"drag",
	"scroll",
	"wait_for",
	"dialog",
	"upload",
	"eval",
	"screenshot",
	"screenshot_diff",
	"pdf",
	"network",
	"console",
	"recording",
	"emulate",
	"webmcp",
]);

const HANDOFF_REASONS: Readonly<Record<string, string>> = {
	captcha: "captcha",
	verification: "device_prompt",
	two_factor: "device_prompt",
};

const brokerRequest = (
	toolName: string,
	args: Args,
	threadId: string,
	callId: string,
): readonly [Method, Args] | undefined => {
	const ids = { threadId, callId };
	const { tab, target, ...rest } = args;
	switch (toolName) {
		case "web_search":
			return [
				"web.search",
				defined({ ...ids, query: args.query, maxResults: args.max_results ?? 5 }),
			];
		case "web_fetch":
			return [
				"web.fetch",
				defined({ ...ids, url: args.url, format: args.format ?? "markdown", offset: args.offset }),
			];
		case "web_structured":
			return ["web.structured", { ...ids, url: args.url }];
		case "browser":
			return [
				"browser.run",
				defined({
					...ids,
					commands: args.commands,
					session: args.session,
					timeoutMs: args.timeout_ms,
				}),
			];
		case "browser_execute":
			return [
				"browser.execute",
				defined({ ...ids, code: args.code, tab, target, timeoutMs: args.timeout_ms }),
			];
		case "browser_tabs":
			return [
				"browser.tabs",
				defined({ ...ids, ...args, action: args.action === "open" ? "new" : args.action }),
			];
		case "browser_status":
			return ["browser.status", { threadId }];
		case "browser_settings":
			return ["browser.settings", defined({ ...ids, set: args.set, target })];
		case "browser_demonstrate":
			return ["browser.demonstrate", defined({ ...ids, ...args })];
		case "browser_handoff":
			return [
				"browser.handoff",
				defined({
					...ids,
					session: args.session,
					reason: HANDOFF_REASONS[String(args.reason)] ?? "other",
					message: args.instructions,
					url: args.url,
					timeoutSeconds: args.timeoutSeconds,
					phase: "begin",
				}),
			];
		case "browser_extract":
			return [
				"browser.extract",
				defined({
					...ids,
					session: args.session,
					selector: args.selector,
					schema: defined({ mode: args.mode, timeoutMs: args.timeout_ms }),
				}),
			];
		case "browser_login":
		case "browser_code":
			return [
				toolName === "browser_login" ? "browser.login" : "browser.code",
				defined({
					...ids,
					session: args.session,
					target,
					tab,
					origin: args.origin,
					handle: args.handle,
				}),
			];
		case "browser_sessions":
			return ["browser.sessions", { threadId }];
		case "browser_close":
			return ["browser.close", { ...ids, session: args.session }];
		case "server_add":
			return [
				"servers.add",
				{
					...ids,
					entry: args.entry !== undefined ? serverEntry(args.entry) : { service: args.service },
					scope: args.scope ?? "thread",
				},
			];
		case "server_remove":
			return ["servers.remove", { ...ids, server: args.server }];
		case "server_auth":
			return ["servers.auth", defined({ ...ids, server: args.server, session: args.session })];
		case "secrets_list":
			return [
				"secrets.list",
				defined({
					threadId,
					query: args.query,
					category: args.category,
					origin: args.origin,
					vault: args.vault,
				}),
			];
		case "secrets_request":
			return ["secrets.handleForName", { name: args.name }];
	}
	if (toolName.startsWith("website_")) return ["website.call", { ...ids, tool: toolName, args }];
	const command = toolName.slice("browser_".length);
	if (toolName.startsWith("browser_") && BROWSER_CALL_COMMANDS.has(command))
		return ["browser.call", defined({ ...ids, tool: command, arguments: rest, tab, target })];
	return undefined;
};

const renderSecretRequest = (
	args: Args,
	reply: BpClientResponse | undefined,
): ToolExecutionResult => {
	const handle = isRecord(reply?.result) ? reply.result.handle : undefined;
	if (typeof handle === "string")
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						status: "available",
						name: args.name,
						handle,
						reference: `secret:${handle}`,
					}),
				},
			],
			structured: { status: "available", name: args.name, handle },
		};
	const missing = defined({
		status: "missing",
		name: args.name,
		service: args.service,
		purpose: args.purpose,
		settingsPath: "/settings/tools",
	});
	return {
		content: [
			{
				type: "text",
				text: JSON.stringify({
					...missing,
					instructions: `Ask the owner to save the credential "${String(args.name)}" in Settings -> Tools & Secrets (never paste raw secrets into chat), then retry secrets_request.`,
				}),
			},
		],
		structured: missing,
	};
};

const PAYMENT_APPROVAL = "payment.approve";
const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));
const decodeQuote = Schema.decodeUnknownOption(BpPaymentQuote);
const decodeApproval = Schema.decodeUnknownOption(
	Schema.Struct({
		merchant: Schema.String,
		totalMinor: Schema.Number,
		currency: Schema.String,
		rail: PaymentRail,
		attempt: Schema.Number,
	}),
);

const money = (minor: number, currency: string) => {
	if (!CURRENCIES.has(currency)) return `${minor} ${currency} (minor units)`;
	const format = new Intl.NumberFormat("en-US", { style: "currency", currency });
	return format.format(minor / 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2));
};

const structuredOf = (reply: BpClientResponse) =>
	isRecord(reply.result) && isRecord(reply.result.structured) ? reply.result.structured : undefined;

const payment = (envelopeId: string, reply: BpClientResponse): ToolExecutionResult => {
	const result = reply.result;
	if (isRecord(result) && result.state === "unknown")
		return {
			content: [
				{
					type: "text",
					text: `${String(result.message ?? "The payment outcome is unknown.")} The payment may or may not have gone through, so it will not be retried until it is reconciled.`,
				},
			],
			structured: { status: "unknown", envelopeId },
			isError: true,
		};
	const outcome = structuredOf(reply) ?? {};
	const status = String(outcome.status ?? "unknown");
	const detail = typeof outcome.message === "string" ? outcome.message : status;
	const text =
		status === "completed"
			? `Payment completed${typeof outcome.orderId === "string" ? `: order ${outcome.orderId}` : ""}${typeof outcome.confirmation === "string" ? ` (${outcome.confirmation})` : ""}.`
			: status === "declined"
				? `The payment was declined: ${detail}`
				: status === "handed_off"
					? `The checkout needs the owner to finish it: ${detail}`
					: `Nothing was ordered: ${detail}`;
	return {
		content: [{ type: "text", text }],
		structured: { ...outcome, envelopeId },
		isError: status !== "completed",
	};
};

const reconcilePayment = (broker: RunnerBroker, callId: string) =>
	Effect.gen(function* () {
		const envelopeId = makePurchaseEnvelopeId(broker.threadId, callId);
		const nowMs = yield* Clock.currentTimeMillis;
		return yield* broker
			.request("browser_pay", "browser.pay", {
				threadId: broker.threadId,
				callId: derivedKey("hudson/runner/pay-reconcile", broker.threadId, callId, String(nowMs)),
				phase: "reconcile",
				envelopeId,
			})
			.pipe(
				Effect.map((reply) => payment(envelopeId, reply)),
				Effect.catchIf(
					(fault) => fault._tag === "BrokerFault" && fault.code === "not_found",
					() => Effect.succeed("unsent" as const),
				),
			);
	});

const askOwnerToPay = (
	context: RunnerPortContext,
	access: RunnerBrokerAccess,
	broker: RunnerBroker,
	args: Args,
	ctx: ToolExecutionContext,
	attempt: number,
	previous?: { readonly totalMinor: number; readonly currency: string },
) =>
	Effect.gen(function* () {
		const reply = yield* broker.call(
			"browser_pay",
			"browser.pay",
			defined({
				threadId: broker.threadId,
				callId: `${broker.callId(ctx)}:quote:${attempt}`,
				phase: "quote",
				tab: args.tab,
				target: args.target,
				session: args.session,
				rails: typeof args.rail === "string" ? [args.rail] : undefined,
			}),
		);
		const decoded = decodeQuote(structuredOf(reply));
		if (Option.isNone(decoded)) return renderBrokerReply(reply);
		const quote = decoded.value;
		const { checkout } = quote;
		const refuse = (text: string): ToolExecutionResult => ({
			content: [{ type: "text", text }],
			structured: { ...quote, status: "not_placed" },
			isError: true,
		});
		if (checkout.escalation !== undefined || quote.selected === "handoff")
			return refuse(
				`This checkout cannot be paid automatically (${checkout.escalation ?? "no saved payment method fits it"}); nothing was charged. Hand the tab to the owner with browser_handoff.`,
			);
		if (checkout.totalMinor === undefined || checkout.currency === undefined)
			return refuse(
				"The checkout total could not be read, so there is no amount the owner could approve; nothing was charged.",
			);
		const total = money(checkout.totalMinor, checkout.currency);
		if (
			(typeof args.expected_total_minor === "number" &&
				args.expected_total_minor !== checkout.totalMinor) ||
			(typeof args.expected_currency === "string" &&
				args.expected_currency.toUpperCase() !== checkout.currency)
		)
			return refuse(`The checkout shows ${total}, not the expected amount; nothing was charged.`);
		const rail = quote.rails.find((plan) => plan.rail === quote.selected);
		const instrument =
			rail?.last4 !== undefined ? `${rail.brand ?? "Card"} ····${rail.last4}` : quote.instrument;
		const merchant = checkout.merchant ?? new URL(checkout.origin).hostname;
		const interactionId = interactionIdFor(broker.threadId, `${ctx.callId}\0pay\0${attempt}`);
		const payload = {
			kind: PAYMENT_APPROVAL,
			tool: "browser_pay",
			title: `Pay ${total} to ${merchant}`,
			merchant,
			origin: checkout.origin,
			totalMinor: checkout.totalMinor,
			currency: checkout.currency,
			rail: quote.selected,
			instrument,
			screenshotSha256: quote.screenshotSha256,
			envelopeId: makePurchaseEnvelopeId(broker.threadId, ctx.callId),
			items: checkout.items.map(({ title, quantity }) => ({ title, quantity })),
			attempt,
			...(previous !== undefined ? { previous } : {}),
		};
		const asked = yield* access.ask("interaction.request", {
			interaction: { id: interactionId, threadId: broker.threadId, status: "open", payload },
		});
		if (Option.isNone(asked))
			return yield* new context.ToolExecutionError({
				code: "unavailable",
				toolName: "browser_pay",
				message: "Paying needs the owner's approval, and the host cannot be reached to ask.",
			});
		return {
			content: [
				{
					type: "text",
					text: `Asked the owner to approve paying ${total} to ${merchant} with ${instrument}${previous !== undefined ? `; the total changed from ${money(previous.totalMinor, previous.currency)}` : ""}.`,
				},
			],
			structured: payload,
			park: { interactionId, payload },
		} satisfies ToolExecutionResult;
	});

const payInBrowser = (
	context: RunnerPortContext,
	access: RunnerBrokerAccess,
	broker: RunnerBroker,
	args: Args,
	ctx: ToolExecutionContext,
) =>
	Effect.gen(function* () {
		const resumed = ctx.resumed?.payload.kind === PAYMENT_APPROVAL ? ctx.resumed : undefined;
		if (!resumed) return yield* askOwnerToPay(context, access, broker, args, ctx, 1);
		const envelopeId = makePurchaseEnvelopeId(broker.threadId, ctx.callId);
		const approval = decodeApproval(resumed.payload);
		if (!resolutionApproves(resumed.resolution) || Option.isNone(approval))
			return {
				content: [
					{ type: "text", text: "The owner did not approve the payment; nothing was charged." },
				],
				structured: { status: "not_approved", envelopeId },
				isError: true,
			} satisfies ToolExecutionResult;
		const approved = approval.value;
		if (ctx.isRecovery) {
			const reconciled = yield* reconcilePayment(broker, ctx.callId).pipe(
				Effect.mapError((fault) =>
					fault._tag === "BrokerFault" ? toolError(context, "browser_pay", fault) : fault,
				),
			);
			if (reconciled !== "unsent") return reconciled;
		}
		const reply = yield* broker.call(
			"browser_pay",
			"browser.pay",
			defined({
				threadId: broker.threadId,
				callId: `${broker.callId(ctx)}:submit:${approved.attempt}`,
				phase: "submit",
				tab: args.tab,
				target: args.target,
				session: args.session,
				envelopeId,
				expectedTotalMinor: approved.totalMinor,
				expectedCurrency: approved.currency,
				expectedMerchant: approved.merchant,
				rails: [approved.rail],
			}),
		);
		if (structuredOf(reply)?.status === "quote_changed")
			return yield* askOwnerToPay(context, access, broker, args, ctx, approved.attempt + 1, {
				totalMinor: approved.totalMinor,
				currency: approved.currency,
			});
		return payment(envelopeId, reply);
	});

export const callBrokerTool = (
	context: RunnerPortContext,
	toolName: string,
	args: Args,
	ctx: ToolExecutionContext,
): Effect.Effect<ToolExecutionResult, ToolExecutionError> =>
	Effect.gen(function* () {
		const broker = runnerBroker(context);
		if (!broker)
			return yield* new context.ToolExecutionError({
				code: "unavailable",
				toolName,
				message: "Broker unavailable. Core tools still work.",
			});
		if (toolName === "browser_pay" && context.broker)
			return yield* payInBrowser(context, context.broker, broker, args, ctx);
		const error = serverRequestError(toolName, args);
		if (error)
			return yield* new context.ToolExecutionError({
				code: "invalid_arguments",
				toolName,
				message: error,
			});
		const request = brokerRequest(toolName, args, broker.threadId, broker.callId(ctx));
		if (!request)
			return yield* new context.ToolExecutionError({
				code: "unavailable",
				toolName,
				message: `${toolName} has no broker operation.`,
			});
		const [method, params] = request;
		if (toolName === "secrets_request")
			return renderSecretRequest(
				args,
				yield* broker
					.call(toolName, method, params)
					.pipe(Effect.option, Effect.map(Option.getOrUndefined)),
			);
		return renderBrokerReply(yield* broker.call(toolName, method, params));
	});

export const mountBrokerPorts: RunnerPortMount = (context) => {
	const handler: ToolPortHandler = (name, args, ctx) => callBrokerTool(context, name, args, ctx);
	return {
		web: handler,
		browser: handler,
		connectors: handler,
		secrets: handler,
		website: handler,
	};
};
