import {
	createUiTranslator,
	interpolateMessage,
	normalizeLocale,
	SUPPORTED_LOCALES,
	type SupportedLocale,
	type UiMessageKey,
} from "@hudson/ui/i18n";

interface AppMessageCatalog {
	readonly navToday: string;
	readonly navChief: string;
	readonly navNeedsYou: string;
	readonly navOverview: string;
	readonly navHosts: string;
	readonly navSettings: string;
	readonly navNewThread: string;
	readonly statusRunning: string;
	readonly statusWaiting: string;
	readonly statusIdle: string;
	readonly statusFailed: string;
	readonly statusSleeping: string;
	readonly statusArchived: string;
	readonly composerPlaceholder: string;
	readonly composerSend: string;
	readonly composerSteer: string;
	readonly composerQueue: string;
	readonly composerStop: string;
	readonly composerKill: string;
	readonly settingsTitle: string;
	readonly settingsGeneral: string;
	readonly settingsAppearance: string;
	readonly settingsAgent: string;
	readonly settingsProviders: string;
	readonly settingsHosts: string;
	readonly settingsPhones: string;
	readonly settingsSharing: string;
	readonly settingsPrivacy: string;
	readonly settingsKeyboard: string;
	readonly settingsAbout: string;
	readonly sortieTitle: string;
	readonly sortieModeFull: string;
	readonly sortieModeCalm: string;
	readonly sortieGlobeLabel: string;
	readonly sortieHexConsole: string;
	readonly sortieAudioLabel: string;
	readonly threadCountSummary: string;
	readonly unansweredRpcLabel: string;
}

type AppMessageKey = keyof AppMessageCatalog;

const APP_MESSAGES: Readonly<Record<SupportedLocale, AppMessageCatalog>> = {
	en: {
		navToday: "Today",
		navChief: "Chief",
		navNeedsYou: "Needs you",
		navOverview: "Overview",
		navHosts: "Hosts",
		navSettings: "Settings",
		navNewThread: "New thread",
		statusRunning: "Working",
		statusWaiting: "Needs input",
		statusIdle: "Idle",
		statusFailed: "Failed",
		statusSleeping: "Sleeping",
		statusArchived: "Retired",
		composerPlaceholder: "Write a message…",
		composerSend: "Send",
		composerSteer: "Steer",
		composerQueue: "Queue",
		composerStop: "Stop",
		composerKill: "Kill thread",
		settingsTitle: "Settings",
		settingsGeneral: "General",
		settingsAppearance: "Appearance",
		settingsAgent: "Agent",
		settingsProviders: "Providers",
		settingsHosts: "Hosts",
		settingsPhones: "Phones",
		settingsSharing: "Sharing",
		settingsPrivacy: "Privacy",
		settingsKeyboard: "Keyboard",
		settingsAbout: "About",
		sortieTitle: "Sortie Telemetry Palette",
		sortieModeFull: "Full",
		sortieModeCalm: "Calm",
		sortieGlobeLabel: "Fleet Globe",
		sortieHexConsole: "Hex Telemetry Console",
		sortieAudioLabel: "Synth (-9 dBFS)",
		threadCountSummary: "{count} threads across {hosts} hosts",
		unansweredRpcLabel: "{count} unanswered RPCs",
	},
	"zh-CN": {
		navToday: "今日",
		navChief: "幕僚长",
		navNeedsYou: "待处理",
		navOverview: "总览",
		navHosts: "主机",
		navSettings: "设置",
		navNewThread: "新建会话",
		statusRunning: "运行中",
		statusWaiting: "等待输入",
		statusIdle: "空闲",
		statusFailed: "失败",
		statusSleeping: "休眠中",
		statusArchived: "已归档",
		composerPlaceholder: "输入消息…",
		composerSend: "发送",
		composerSteer: "即时引导",
		composerQueue: "加入队列",
		composerStop: "停止",
		composerKill: "终止会话",
		settingsTitle: "设置",
		settingsGeneral: "通用",
		settingsAppearance: "外观",
		settingsAgent: "智能体",
		settingsProviders: "模型提供方",
		settingsHosts: "主机",
		settingsPhones: "手机端",
		settingsSharing: "团队共享",
		settingsPrivacy: "隐私",
		settingsKeyboard: "快捷键",
		settingsAbout: "关于",
		sortieTitle: "Sortie 遥测面板",
		sortieModeFull: "全效",
		sortieModeCalm: "静默",
		sortieGlobeLabel: "集群星图",
		sortieHexConsole: "十六进制遥测台",
		sortieAudioLabel: "合成音效 (-9 dBFS)",
		threadCountSummary: "{hosts} 台主机共 {count} 个会话",
		unansweredRpcLabel: "{count} 个未响应 RPC",
	},
};

interface AppTranslator {
	readonly locale: SupportedLocale;
	readonly messages: AppMessageCatalog;
	readonly t: (key: AppMessageKey, vars?: Readonly<Record<string, string | number>>) => string;
	readonly ui: (key: UiMessageKey, vars?: Readonly<Record<string, string | number>>) => string;
	readonly formatNumber: (value: number, options?: Intl.NumberFormatOptions) => string;
	readonly formatDateTime: (epochMs: number, options?: Intl.DateTimeFormatOptions) => string;
	readonly formatRelativeTime: (deltaMs: number) => string;
}

export function createAppTranslator(rawLocale?: string | null): AppTranslator {
	const locale = normalizeLocale(rawLocale);
	const ui = createUiTranslator(locale);
	const messages = APP_MESSAGES[locale];
	return {
		locale,
		messages,
		t: (key, vars) => interpolateMessage(messages[key], vars),
		ui: ui.t,
		formatNumber: ui.formatNumber,
		formatDateTime: ui.formatDateTime,
		formatRelativeTime: ui.formatRelativeTime,
	};
}

export async function loadAppTranslator(rawLocale?: string | null): Promise<AppTranslator> {
	return createAppTranslator(rawLocale);
}

export { normalizeLocale, SUPPORTED_LOCALES, type SupportedLocale };
