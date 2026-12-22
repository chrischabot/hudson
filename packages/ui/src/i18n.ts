export const SUPPORTED_LOCALES = ["en", "zh-CN"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

interface UiMessageCatalog {
	readonly close: string;
	readonly cancel: string;
	readonly confirm: string;
	readonly save: string;
	readonly retry: string;
	readonly loading: string;
	readonly search: string;
	readonly empty: string;
	readonly demoData: string;
	readonly worstCase: string;
	readonly light: string;
	readonly dark: string;
	readonly system: string;
	readonly copy: string;
	readonly copied: string;
	readonly dismiss: string;
	readonly undo: string;
	readonly back: string;
	readonly next: string;
	readonly offline: string;
	readonly connected: string;
	readonly languageLabel: string;
	readonly localeEnglish: string;
	readonly localeChinese: string;
}

export type UiMessageKey = keyof UiMessageCatalog;

const UI_MESSAGES: Readonly<Record<SupportedLocale, UiMessageCatalog>> = {
	en: {
		close: "Close",
		cancel: "Cancel",
		confirm: "Confirm",
		save: "Save",
		retry: "Retry",
		loading: "Loading…",
		search: "Search",
		empty: "Nothing here yet",
		demoData: "Demo data",
		worstCase: "Worst case",
		light: "Light",
		dark: "Dark",
		system: "System",
		copy: "Copy",
		copied: "Copied",
		dismiss: "Dismiss",
		undo: "Undo",
		back: "Back",
		next: "Next",
		offline: "Offline",
		connected: "Connected",
		languageLabel: "Language",
		localeEnglish: "English",
		localeChinese: "简体中文",
	},
	"zh-CN": {
		close: "关闭",
		cancel: "取消",
		confirm: "确认",
		save: "保存",
		retry: "重试",
		loading: "正在加载…",
		search: "搜索",
		empty: "暂无内容",
		demoData: "演示数据",
		worstCase: "极端测试",
		light: "浅色",
		dark: "深色",
		system: "跟随系统",
		copy: "复制",
		copied: "已复制",
		dismiss: "忽略",
		undo: "撤销",
		back: "返回",
		next: "下一步",
		offline: "离线",
		connected: "已连接",
		languageLabel: "语言",
		localeEnglish: "English",
		localeChinese: "简体中文",
	},
};

export function normalizeLocale(raw?: string | null): SupportedLocale {
	if (!raw) return "en";
	const normalized = raw.trim().toLowerCase();
	if (
		normalized === "zh" ||
		normalized === "zh-cn" ||
		normalized === "zh-hans" ||
		normalized.startsWith("zh-hans-") ||
		normalized.startsWith("zh-cn-")
	) {
		return "zh-CN";
	}
	return "en";
}

export function interpolateMessage(
	template: string,
	vars?: Readonly<Record<string, string | number>>,
): string {
	if (!vars) return template;
	return template.replace(/\{([A-Za-z0-9_]+)\}/gu, (full, key: string) =>
		Object.hasOwn(vars, key) ? String(vars[key]) : full,
	);
}

function formatLocalizedNumber(
	locale: SupportedLocale,
	value: number,
	options?: Intl.NumberFormatOptions,
): string {
	try {
		return new Intl.NumberFormat(locale, options).format(value);
	} catch {
		return String(value);
	}
}

function formatLocalizedDateTime(
	locale: SupportedLocale,
	epochMs: number,
	options?: Intl.DateTimeFormatOptions,
): string {
	try {
		return new Intl.DateTimeFormat(locale, options).format(new Date(epochMs));
	} catch {
		return new Date(epochMs).toISOString();
	}
}

function formatLocalizedRelativeTime(locale: SupportedLocale, deltaMs: number): string {
	const seconds = Math.round(deltaMs / 1000);
	try {
		const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
		const abs = Math.abs(seconds);
		if (abs < 60) return rtf.format(seconds, "second");
		const minutes = Math.round(seconds / 60);
		if (Math.abs(minutes) < 60) return rtf.format(minutes, "minute");
		const hours = Math.round(minutes / 60);
		if (Math.abs(hours) < 24) return rtf.format(hours, "hour");
		return rtf.format(Math.round(hours / 24), "day");
	} catch {
		return `${seconds}s`;
	}
}

interface UiTranslator {
	readonly locale: SupportedLocale;
	readonly messages: UiMessageCatalog;
	readonly t: (key: UiMessageKey, vars?: Readonly<Record<string, string | number>>) => string;
	readonly formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
	readonly formatDateTime: (epochMs: number, options?: Intl.DateTimeFormatOptions) => string;
	readonly formatRelativeTime: (deltaMs: number) => string;
}

export function createUiTranslator(rawLocale?: string | null): UiTranslator {
	const locale = normalizeLocale(rawLocale);
	const messages = UI_MESSAGES[locale];
	return {
		locale,
		messages,
		t: (key, vars) => interpolateMessage(messages[key], vars),
		formatNumber: (value, options) => formatLocalizedNumber(locale, value, options),
		formatDateTime: (epochMs, options) => formatLocalizedDateTime(locale, epochMs, options),
		formatRelativeTime: (deltaMs) => formatLocalizedRelativeTime(locale, deltaMs),
	};
}
