import { hostname } from "node:os";
import { join } from "node:path";

export const HEALER_LAUNCHD_LABEL = "app.hudson.healer";
export const HEALER_SYSTEMD_SERVICE = "hudson-healer";
const HEALER_START_INTERVAL_SEC = 3600;

function fnv1aTimerSecond(key: string): number {
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(key)) {
		hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
	}
	return Number(hash % BigInt(HEALER_START_INTERVAL_SEC));
}

export function computeHealerOnCalendar(
	homeDir: string,
	hostName: string = hostname(),
): { readonly secondOffset: number; readonly onCalendar: string } {
	const secondOffset = fnv1aTimerSecond(`${hostName}\n${homeDir}`);
	const mm = String(Math.floor(secondOffset / 60)).padStart(2, "0");
	const ss = String(secondOffset % 60).padStart(2, "0");
	return { secondOffset, onCalendar: `*:${mm}:${ss}` };
}

function xmlEscape(value: string): string {
	return value
		.replace(/&/gu, "&amp;")
		.replace(/</gu, "&lt;")
		.replace(/>/gu, "&gt;")
		.replace(/"/gu, "&quot;")
		.replace(/'/gu, "&apos;");
}

function escapeSystemdArg(value: string): string {
	const escaped = value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/%/gu, "%%");
	return `"${escaped}"`;
}

export function renderHealerUnits(options: {
	readonly manager: "launchd" | "systemd";
	readonly healerPath: string;
	readonly homeDir: string;
	readonly logsDir?: string;
	readonly hostName?: string;
}): Readonly<Record<string, string>> {
	if (options.manager === "launchd") {
		const logsDir = options.logsDir ?? join(options.homeDir, "logs");
		const slash2 = "/".repeat(2);
		return {
			[`${HEALER_LAUNCHD_LABEL}.plist`]: [
				'<?xml version="1.0" encoding="UTF-8"?>',
				`<!DOCTYPE plist PUBLIC "-${slash2}Apple${slash2}DTD PLIST 1.0${slash2}EN" "http:${slash2}www.apple.com/DTDs/PropertyList-1.0.dtd">`,
				'<plist version="1.0">',
				"<dict>",
				`\t<key>Label</key><string>${HEALER_LAUNCHD_LABEL}</string>`,
				`\t<key>ProgramArguments</key><array><string>${xmlEscape(options.healerPath)}</string><string>--home</string><string>${xmlEscape(options.homeDir)}</string></array>`,
				"\t<key>LimitLoadToSessionType</key><string>Aqua</string>",
				"\t<key>RunAtLoad</key><true/>",
				`\t<key>StartInterval</key><integer>${HEALER_START_INTERVAL_SEC}</integer>`,
				`\t<key>StandardOutPath</key><string>${xmlEscape(join(logsDir, "healer.out.log"))}</string>`,
				`\t<key>StandardErrorPath</key><string>${xmlEscape(join(logsDir, "healer.err.log"))}</string>`,
				`\t<key>EnvironmentVariables</key><dict><key>HUDSON_HOME</key><string>${xmlEscape(options.homeDir)}</string></dict>`,
				"</dict>",
				"</plist>",
				"",
			].join("\n"),
		};
	}

	const { onCalendar } = computeHealerOnCalendar(options.homeDir, options.hostName);
	return {
		[`${HEALER_SYSTEMD_SERVICE}.service`]: [
			"[Unit]",
			"Description=Hudson Self-Healer",
			"",
			"[Service]",
			"Type=oneshot",
			`ExecStart=${escapeSystemdArg(options.healerPath)} --home ${escapeSystemdArg(options.homeDir)}`,
			`Environment="HUDSON_HOME=${options.homeDir.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"').replace(/%/gu, "%%")}"`,
			"",
		].join("\n"),
		[`${HEALER_SYSTEMD_SERVICE}.timer`]: [
			"[Unit]",
			"Description=Hudson Self-Healer Timer",
			"",
			"[Timer]",
			`OnCalendar=${onCalendar}`,
			"Persistent=true",
			"",
			"[Install]",
			"WantedBy=timers.target",
			"",
		].join("\n"),
	};
}
