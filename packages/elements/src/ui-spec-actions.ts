import {
	type HudsonUiActionName,
	type HudsonUiElement,
	hudsonUiActionSchemas,
	isSafeStatePath,
	MAX_UI_ACTION_CHAIN_LENGTH,
} from "@hudson/shared/ui-catalog";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isRecord, type Json, type RenderContext, resolveParams } from "./ui-spec-state.ts";

export interface UiSpecActionRequest {
	readonly action: HudsonUiActionName;
	readonly params: Json;
}

export function safeAction(request: UiSpecActionRequest): UiSpecActionRequest | undefined {
	const schema = hudsonUiActionSchemas[request.action];
	if (schema === undefined) return undefined;
	const decoded = Schema.decodeUnknownOption(schema as Schema.Codec<unknown>)(request.params);
	if (Option.isNone(decoded)) return undefined;
	if (request.action === "openUrl") {
		try {
			const protocol = new URL(String(request.params.url)).protocol;
			if (protocol !== "https:" && protocol !== "http:") return undefined;
		} catch {
			return undefined;
		}
	}
	if (request.action === "setState" && !isSafeStatePath(String(request.params.statePath)))
		return undefined;
	return request;
}

export function bindingsFor(
	el: HudsonUiElement,
	event: string,
	ctx: RenderContext,
): readonly UiSpecActionRequest[] {
	const raw = el.on?.[event];
	const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
	return list.slice(0, MAX_UI_ACTION_CHAIN_LENGTH).map((binding) => ({
		action: binding.action,
		params: resolveParams(binding.params, ctx),
	}));
}

export function bindTarget(props: Json, ctx: RenderContext, valueKey: string): string | undefined {
	if (typeof props.bindPath === "string" && isSafeStatePath(props.bindPath)) return props.bindPath;
	const bound = props[valueKey];
	if (isRecord(bound)) {
		if (typeof bound.$bindState === "string") return bound.$bindState;
		if (typeof bound.$bindItem === "string" && ctx.itemPath !== undefined)
			return `${ctx.itemPath}/${bound.$bindItem.replace(/^\//u, "")}`;
	}
	return undefined;
}

export const leavesTheView = ({ action }: UiSpecActionRequest): boolean =>
	action !== "setState" && action !== "copyText";
