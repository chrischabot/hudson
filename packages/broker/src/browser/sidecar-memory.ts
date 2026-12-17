import type { NativeBrowserToolName } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import { type BrokerFault, brokerFault, makeRecordId } from "../errors.ts";
import type { PageEvidence } from "../page-facts.ts";
import { MV3_EXTENSION_PROTOCOL_VERSION, type SidecarDriverPort } from "./types.ts";
import { extractTabInfoFromSidecarOutput, parseNumericTabId } from "./wire.ts";

export function makeInMemorySidecarDriver(options?: {
	readonly initialEvidence?: Readonly<Record<string, PageEvidence>>;
	readonly initialFrameOrigins?: Readonly<Record<string, Readonly<Record<string, string>>>>;
	readonly inspectPageEvidence?: (tabId: string) => PageEvidence | undefined;
	readonly onToolCall?: (
		tool: NativeBrowserToolName,
		tabId: string,
		args: Readonly<Record<string, unknown>>,
	) =>
		| {
				readonly output: unknown;
				readonly text?: string;
				readonly url?: string;
				readonly title?: string;
				readonly navigated?: boolean;
				readonly isError?: boolean;
				readonly body?: Uint8Array<ArrayBuffer>;
				readonly pageEvidence?: PageEvidence;
		  }
		| undefined;
	readonly onPrivateFill?: (request: {
		readonly tabId: string;
		readonly frameOrigin: string;
		readonly expectedOrigin: string;
		readonly kind: "login" | "totp" | "card" | "identity";
		readonly roles: readonly string[];
	}) => void;
}): SidecarDriverPort {
	const evidenceByTab = new Map<string, PageEvidence>(
		Object.entries(options?.initialEvidence ?? {}),
	);
	const tabUrls = new Map<string, string>();
	const openTabs = new Map<
		number,
		{ readonly tab: number; url: string; title: string; readonly chosenId?: string }
	>();
	let nextTabId = 1;
	const instanceId = makeRecordId("brw", "in-memory-sidecar");

	return {
		version: () =>
			Effect.succeed({
				version: "0.1.5",
				instanceId,
				pid: process.pid,
				extensionProtocol: { min: 3, version: MV3_EXTENSION_PROTOCOL_VERSION },
			}),
		inspectPageEvidence: (tabId) =>
			Effect.sync(() =>
				options?.inspectPageEvidence !== undefined
					? options.inspectPageEvidence(tabId)
					: (evidenceByTab.get(tabId) ?? { controls: [], fields: new Map() }),
			),
		getTabOrigin: (tabId, kind) =>
			Effect.sync(() => {
				const pageUrl = tabUrls.get(tabId);
				const frameOrigin = options?.initialFrameOrigins?.[tabId]?.[kind];
				if (pageUrl === undefined && frameOrigin === undefined) return undefined;
				return {
					...(pageUrl !== undefined ? { pageUrl } : {}),
					...(frameOrigin !== undefined ? { frameOrigin } : {}),
				};
			}),
		invokeTool: (req) =>
			Effect.try({
				try: () => {
					if (req.tool === "tabs") {
						const customTabs = options?.onToolCall?.(req.tool, req.tabId, req.args);
						if (
							customTabs &&
							(customTabs.isError || extractTabInfoFromSidecarOutput(customTabs.output))
						) {
							return customTabs;
						}
						const action = typeof req.args.action === "string" ? req.args.action : "list";
						if (action === "new") {
							const chosenId =
								typeof req.args.id === "string" && req.args.id.trim().length > 0
									? req.args.id.trim()
									: undefined;
							if (chosenId) {
								for (const existing of openTabs.values()) {
									if (existing.chosenId === chosenId) {
										return {
											output: {
												tab: existing.tab,
												id: chosenId,
												url: existing.url,
												title: existing.title,
												existed: true,
											},
											text: JSON.stringify(existing),
											url: existing.url,
											title: existing.title,
										};
									}
								}
							}
							const num = nextTabId++;
							const url =
								typeof req.args.url === "string" && req.args.url.length > 0
									? req.args.url
									: "about:blank";
							const title = url === "about:blank" ? "New Tab" : url;
							const rec = { tab: num, url, title, ...(chosenId !== undefined ? { chosenId } : {}) };
							openTabs.set(num, rec);
							tabUrls.set(String(num), url);
							return {
								output: {
									tab: num,
									...(chosenId !== undefined ? { id: chosenId } : {}),
									url,
									title,
								},
								text: JSON.stringify({ tab: num, url, title }),
								url,
								title,
							};
						}
						if (action === "close") {
							const rawIds = [
								...(req.args.tab !== undefined ? [req.args.tab] : []),
								...(Array.isArray(req.args.tabs) ? req.args.tabs : []),
							];
							const closed: number[] = [];
							for (const raw of rawIds) {
								const num = parseNumericTabId(raw);
								if (num !== undefined && openTabs.delete(num)) {
									tabUrls.delete(String(num));
									closed.push(num);
								}
							}
							return {
								output: { closed },
								text: JSON.stringify({ closed }),
							};
						}
						return {
							output: { tabs: Array.from(openTabs.values()) },
							text: JSON.stringify({ tabs: Array.from(openTabs.values()) }),
						};
					}
					const custom = options?.onToolCall?.(req.tool, req.tabId, req.args);
					if (custom) {
						if (custom.pageEvidence) evidenceByTab.set(req.tabId, custom.pageEvidence);
						if (custom.url) tabUrls.set(req.tabId, custom.url);
						return custom;
					}
					if (req.tool === "demonstrate" || req.tool === "handoff")
						return { isError: true, output: { outcome: "cancelled" } };
					if (req.tool === "navigate") {
						const url = typeof req.args.url === "string" ? req.args.url : "about:blank";
						tabUrls.set(req.tabId, url);
						return {
							output: { tab: req.tabId, url, docGen: req.docGen + 1 },
							text: `Navigated to ${url}`,
							url,
							title: url,
							navigated: true,
						};
					}
					if (req.tool === "screenshot") {
						const jpeg = new Uint8Array([
							0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
						]);
						const copy = new Uint8Array(new ArrayBuffer(jpeg.byteLength));
						copy.set(jpeg);
						return {
							output: { mediaType: "image/jpeg", byteLength: copy.byteLength, tab: req.tabId },
							text: "Captured screenshot",
							body: copy,
						};
					}
					if (req.tool === "execute") {
						const code = typeof req.args.code === "string" ? req.args.code : "";
						return {
							output: { executed: true, length: code.length, tab: req.tabId },
							text: JSON.stringify({ executed: true, tab: req.tabId }),
						};
					}
					return {
						output: {
							tool: req.tool,
							tab: req.tabId,
							docGen: req.docGen,
							url: tabUrls.get(req.tabId) ?? "about:blank",
							args: req.args,
						},
						text: JSON.stringify({ ok: true, tool: req.tool, tab: req.tabId }),
					};
				},
				catch: (cause) =>
					cause instanceof Error && cause.name === "BrokerFault"
						? (cause as BrokerFault)
						: brokerFault("unavailable", { tool: req.tool }, { message: String(cause), cause }),
			}),
		privateFill: (req) =>
			Effect.sync(() => {
				options?.onPrivateFill?.({
					tabId: req.tabId,
					frameOrigin: req.frameOrigin,
					expectedOrigin: req.expectedOrigin,
					kind: req.kind,
					roles: req.fields.map((f) => f.role),
				});
				return {
					filled: req.fields.length,
					roles: req.fields.map((f) => f.role),
					origin: req.frameOrigin,
				};
			}),
	};
}
