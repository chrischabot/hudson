import type { BpPageFact } from "@hudson/protocol/bp";
import type { BrokerFault } from "../errors.ts";

export function mapFillSecretRole(role: string): string {
	if (role === "card_number") return "cc-number";
	if (role === "card_exp_month") return "cc-exp-month";
	if (role === "card_exp_year") return "cc-exp-year";
	if (role === "card_cvc") return "cc-csc";
	if (role === "card_holder") return "cc-name";
	return role;
}

export function mapSidecarHttpStatus(status: number): BrokerFault["code"] {
	if (status === 401 || status === 403) return "denied";
	if (status === 404 || status === 410) return "not_found";
	if (status === 409) return "conflict";
	if (status === 400 || status === 422) return "invalid";
	if (status === 504) return "timeout";
	return "unavailable";
}

export function wireTabId(tabId: string): number | string | undefined {
	const trimmed = tabId.trim();
	if (trimmed.length === 0) return undefined;
	if (/^\d+$/u.test(trimmed)) {
		const n = Number(trimmed);
		if (Number.isSafeInteger(n) && n >= 0) return n;
	}
	return trimmed;
}

export function parseNumericTabId(raw: unknown): number | undefined {
	if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw;
	if (typeof raw === "string" && /^\d+$/u.test(raw)) {
		const n = Number(raw);
		if (Number.isSafeInteger(n) && n >= 0) return n;
	}
	return undefined;
}

export function extractToolText(data: unknown): string | undefined {
	if (!data || typeof data !== "object") return undefined;
	const obj = data as Record<string, unknown>;
	if (!Array.isArray(obj.content)) return undefined;
	const texts: string[] = [];
	for (const part of obj.content) {
		if (
			part &&
			typeof part === "object" &&
			(part as { type?: unknown }).type === "text" &&
			typeof (part as { text?: unknown }).text === "string"
		) {
			texts.push((part as { text: string }).text);
		}
	}
	return texts.length > 0 ? texts.join("\n") : undefined;
}

export function extractEvalPayload(data: unknown): Record<string, unknown> | undefined {
	if (!data || typeof data !== "object") return undefined;
	const obj = data as Record<string, unknown>;
	if (obj.structuredContent && typeof obj.structuredContent === "object") {
		const sc = obj.structuredContent as Record<string, unknown>;
		if (sc.value && typeof sc.value === "object") return sc.value as Record<string, unknown>;
		if (sc.result && typeof sc.result === "object") return sc.result as Record<string, unknown>;
		return sc;
	}
	if (obj.result && typeof obj.result === "object") {
		return obj.result as Record<string, unknown>;
	}
	const text = extractToolText(obj);
	if (text) {
		try {
			const parsed = JSON.parse(text) as unknown;
			if (parsed && typeof parsed === "object") {
				const p = parsed as Record<string, unknown>;
				if (p.value && typeof p.value === "object") return p.value as Record<string, unknown>;
				if (p.result && typeof p.result === "object") return p.result as Record<string, unknown>;
				return p;
			}
		} catch {}
	}
	return obj;
}

export function extractTabInfoFromSidecarOutput(output: unknown):
	| {
			readonly numericId: number;
			readonly url?: string;
			readonly title?: string;
			readonly chosenId?: string;
	  }
	| undefined {
	const inspectCandidate = (
		candidate: unknown,
	):
		| {
				readonly numericId: number;
				readonly url?: string;
				readonly title?: string;
				readonly chosenId?: string;
		  }
		| undefined => {
		if (!candidate || typeof candidate !== "object") return undefined;
		const obj = candidate as Record<string, unknown>;
		const numericId = parseNumericTabId(obj.tab ?? obj.tabId);
		if (numericId === undefined) return undefined;
		return {
			numericId,
			...(typeof obj.url === "string" ? { url: obj.url } : {}),
			...(typeof obj.title === "string" ? { title: obj.title } : {}),
			...(typeof obj.id === "string" && obj.id.length > 0 ? { chosenId: obj.id } : {}),
		};
	};
	if (!output || typeof output !== "object") return undefined;
	const obj = output as Record<string, unknown>;
	const fromStructured = inspectCandidate(obj.structuredContent);
	if (fromStructured) return fromStructured;
	const fromTop = inspectCandidate(obj);
	if (fromTop) return fromTop;
	const text = extractToolText(obj);
	if (text) {
		try {
			return inspectCandidate(JSON.parse(text));
		} catch {}
	}
	return undefined;
}

export const INSPECT_PAGE_EVIDENCE_EXPR = `(() => {
	const controls = [];
	for (const el of document.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')) {
		const label = (el.getAttribute('aria-label') || el.value || el.textContent || '').trim();
		if (label) controls.push(label);
	}
	const fields = {};
	for (const el of document.querySelectorAll('input, textarea, select')) {
		const id = el.getAttribute('id');
		const labelEl = id ? document.querySelector('label[for="' + CSS.escape(id) + '"]') : el.closest('label');
		const key = (el.getAttribute('aria-label') || labelEl?.textContent || el.getAttribute('placeholder') || el.getAttribute('name') || '').trim();
		if (key) fields[key] = typeof el.value === 'string' ? el.value : '';
	}
	const bodyText = (document.body?.innerText || document.body?.textContent || '').slice(0, 16384);
	for (const rawLine of bodyText.split(/\\r?\\n/)) {
		const line = rawLine.trim();
		if (!line || line.length > 160) continue;
		const m = /^(order total|grand total|total|merchant|seller|to|recipient|montant total|gesamtbetrag|gesamt|totaalbedrag|totaal|importe total)\\s*[:\\-]\\s*(.+)$/i.exec(line);
		if (m && m[1] && m[2]) {
			const k = m[1].trim();
			const v = m[2].trim();
			if (!(k in fields)) fields[k] = v;
		}
	}
	return { controls, fields };
})()`;

interface BinaryGuardPause {
	readonly fact: BpPageFact;
	readonly resumeToken: string;
	readonly screenshotBase64?: string;
}

function parseBinaryPageFact(raw: unknown): BpPageFact | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const obj = raw as Record<string, unknown>;
	if (obj.kind === "checkout") {
		let total: { readonly minor: number; readonly currency: string } | undefined;
		if (typeof obj.total === "number" && Number.isFinite(obj.total)) {
			if (typeof obj.currency === "string" && obj.currency.trim().length > 0) {
				total = { minor: obj.total, currency: obj.currency.trim().toUpperCase() };
			}
		} else if (obj.total && typeof obj.total === "object") {
			const tObj = obj.total as Record<string, unknown>;
			if (
				typeof tObj.minor === "number" &&
				Number.isFinite(tObj.minor) &&
				typeof tObj.currency === "string" &&
				tObj.currency.trim().length > 0
			) {
				total = { minor: tObj.minor, currency: tObj.currency.trim().toUpperCase() };
			}
		}
		return {
			kind: "checkout",
			...(typeof obj.merchant === "string" && obj.merchant.trim().length > 0
				? { merchant: obj.merchant.trim() }
				: {}),
			...(total !== undefined ? { total } : {}),
			...(obj.paymentFormPresent === true ? { paymentFormPresent: true } : {}),
			...(obj.zeroCostCommitment === true ? { zeroCostCommitment: true } : {}),
		};
	}
	if (obj.kind === "compose") {
		const channelKind = obj.channelKind === "email" ? "email" : "messenger";
		return {
			kind: "compose",
			channelKind,
			...(typeof obj.recipient === "string" && obj.recipient.trim().length > 0
				? { recipient: obj.recipient.trim() }
				: {}),
		};
	}
	return undefined;
}

export function extractBinaryGuardPause(output: unknown): BinaryGuardPause | undefined {
	if (!output || typeof output !== "object") return undefined;
	const top = output as Record<string, unknown>;
	const candidate =
		top.structuredContent && typeof top.structuredContent === "object"
			? (top.structuredContent as Record<string, unknown>)
			: top;
	if (candidate.state !== "guard") return undefined;
	const resumeToken = typeof candidate.resumeToken === "string" ? candidate.resumeToken.trim() : "";
	if (!resumeToken) return undefined;
	const fact = parseBinaryPageFact(candidate.fact);
	if (!fact) return undefined;
	return {
		fact,
		resumeToken,
		...(typeof candidate.screenshotBase64 === "string" && candidate.screenshotBase64.length > 0
			? { screenshotBase64: candidate.screenshotBase64 }
			: {}),
	};
}

export function binaryFactsCompatible(approved: BpPageFact, observed: BpPageFact): boolean {
	if (approved.kind !== observed.kind) return false;
	if (approved.kind === "checkout" && observed.kind === "checkout") {
		if (approved.total !== undefined && observed.total !== undefined) {
			if (
				approved.total.minor !== observed.total.minor ||
				approved.total.currency.toUpperCase() !== observed.total.currency.toUpperCase()
			) {
				return false;
			}
		} else if (approved.total !== undefined && observed.total === undefined) {
			return false;
		} else if (
			approved.total === undefined &&
			observed.total !== undefined &&
			!(approved.zeroCostCommitment === true && observed.total.minor === 0)
		) {
			return false;
		}
		if (
			approved.merchant !== undefined &&
			observed.merchant !== undefined &&
			approved.merchant.trim().toLowerCase() !== observed.merchant.trim().toLowerCase()
		) {
			return false;
		}
		return true;
	}
	if (approved.kind === "compose" && observed.kind === "compose") {
		if (approved.channelKind !== observed.channelKind) return false;
		const aRecip = approved.recipient?.trim().toLowerCase();
		const oRecip = observed.recipient?.trim().toLowerCase();
		if (aRecip !== oRecip) return false;
		return true;
	}
	return false;
}
