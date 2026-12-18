interface ConfigVariableDoc {
	readonly name: string;
	readonly anchor: string;
	readonly defaultValue: string;
	readonly summary: string;
}

export const CONFIG_VARIABLES: readonly ConfigVariableDoc[] = Object.freeze([
	{
		name: "HUDSON_HOME",
		anchor: "env-hudson-home",
		defaultValue: "~/.hudson",
		summary:
			"Root directory holding the host database, thread SQLite files, identity keys, sockets, and logs.",
	},
	{
		name: "HUDSON_RELEASE_CHANNEL",
		anchor: "env-hudson-release-channel",
		defaultValue: "stable",
		summary:
			"Release channel followed by the host updater and installer (stable, beta, or nightly).",
	},
	{
		name: "HUDSON_SERVICE_MANAGER",
		anchor: "env-hudson-service-manager",
		defaultValue: "auto",
		summary: "Explicit supervisor selection (launchd, systemd, detached, foreground, container).",
	},
	{
		name: "HUDSON_UPDATE_ORIGIN",
		anchor: "env-hudson-update-origin",
		defaultValue: "pinned update origin",
		summary: "HTTPS origin of signed release feeds and advisories; replaces the build's pin.",
	},
	{
		name: "HUDSON_UPDATE_PUBLIC_KEYS",
		anchor: "env-hudson-update-public-keys",
		defaultValue: "pinned release keyset",
		summary:
			"JSON array of Ed25519 public keys that replaces the keyset pinned in the build for verifying signed release feeds and checksums.",
	},
	{
		name: "HUDSON_APP_ORIGIN",
		anchor: "env-hudson-app-origin",
		defaultValue: "unset",
		summary: "Published HTTPS origin used for channel and WebPush notification deep links.",
	},
	{
		name: "HUDSON_LAN_LISTEN",
		anchor: "env-hudson-lan-listen",
		defaultValue: "unset",
		summary:
			"Loopback, private, or tailnet host:port bind address for the native LAN Noise listener.",
	},
	{
		name: "HUDSON_RTC_ICE_SERVERS",
		anchor: "env-hudson-rtc-ice-servers",
		defaultValue: "unset",
		summary:
			"Comma-separated STUN/TURN URLs for WebRTC peer sessions (empty string disables ICE servers).",
	},
	{
		name: "HUDSON_ROOM_ZONE_ORIGIN",
		anchor: "env-hudson-room-zone-origin",
		defaultValue: "unset",
		summary: "Hosted HTTPS wildcard zone origin for owner rooms.",
	},
	{
		name: "HUDSON_ROOM_INGRESS_PORT",
		anchor: "env-hudson-room-ingress-port",
		defaultValue: "unset",
		summary:
			"Loopback HTTP port (1024..65535) for the private room ingress gateway when HUDSON_ROOM_ZONE_ORIGIN is set.",
	},
	{
		name: "HUDSON_BROKER_HEALTH_INTERVAL_MS",
		anchor: "env-hudson-broker-health-interval-ms",
		defaultValue: "15000",
		summary: "Broker MCP server health probe interval in milliseconds.",
	},
	{
		name: "HUDSON_BROKER_PROBE_TIMEOUT_MS",
		anchor: "env-hudson-broker-probe-timeout-ms",
		defaultValue: "5000",
		summary: "Broker MCP health probe timeout in milliseconds.",
	},
	{
		name: "HUDSON_BROKER_SYNC_RETRY_MS",
		anchor: "env-hudson-broker-sync-retry-ms",
		defaultValue: "30000",
		summary: "Broker MCP owner synchronization retry interval in milliseconds.",
	},
	{
		name: "HUDSON_BROKER_CONNECT_TIMEOUT_MS",
		anchor: "env-hudson-broker-connect-timeout-ms",
		defaultValue: "10000",
		summary: "Broker MCP server connection timeout in milliseconds.",
	},
	{
		name: "HUDSON_BROKER_ALLOW_PRIVATE_MCP_URLS",
		anchor: "env-hudson-broker-allow-private-mcp-urls",
		defaultValue: "0",
		summary: "Set to 1 to allow private or loopback MCP server URLs in the broker.",
	},
	{
		name: "HUDSON_STT_ENDPOINT",
		anchor: "env-hudson-stt-endpoint",
		defaultValue: "unset",
		summary: "HTTP(S) speech-to-text transcription endpoint used by the broker.",
	},
	{
		name: "HUDSON_STT_MODEL",
		anchor: "env-hudson-stt-model",
		defaultValue: "unset",
		summary: "Model identifier sent to the broker speech-to-text transcription endpoint.",
	},
	{
		name: "HUDSON_STT_ALLOW_LOCAL",
		anchor: "env-hudson-stt-allow-local",
		defaultValue: "0",
		summary: "Set to 1 to allow loopback or private speech-to-text endpoint URLs.",
	},
	{
		name: "HUDSON_WHISPER_BIN",
		anchor: "env-hudson-whisper-bin",
		defaultValue: "unset",
		summary: "Path to a local whisper executable for offline speech-to-text transcription.",
	},
	{
		name: "HUDSON_WHISPER_MODEL",
		anchor: "env-hudson-whisper-model",
		defaultValue: "unset",
		summary: "Path to the local Whisper model file paired with HUDSON_WHISPER_BIN.",
	},
	{
		name: "HUDSON_BROWSE_BIN",
		anchor: "env-hudson-browse-bin",
		defaultValue: "auto-detected",
		summary: "Override path to the Rust hudson-browse sidecar binary.",
	},
	{
		name: "HUDSON_RESOURCES_DIR",
		anchor: "env-hudson-resources-dir",
		defaultValue: "unset",
		summary: "Override bundled resources directory for doctor and broker checks.",
	},
	{
		name: "HUDSON_CLI",
		anchor: "env-hudson-cli",
		defaultValue: "bundled or PATH",
		summary: "Override the hudson CLI executable path used by the Electron desktop shell.",
	},
	{
		name: "HUDSON_WHITEBOARD_MODEL",
		anchor: "env-hudson-whiteboard-model",
		defaultValue: "Codex account default",
		summary: "Override the Codex reasoning model used by the desktop whiteboard.",
	},
	{
		name: "HUDSON_WHITEBOARD_VOICE_MODEL",
		anchor: "env-hudson-whiteboard-voice-model",
		defaultValue: "gpt-live-1.2-codex",
		summary: "Override the Codex realtime voice model used by the desktop whiteboard.",
	},
	{
		name: "HUDSON_CODESIGN_IDENTITY",
		anchor: "env-hudson-codesign-identity",
		defaultValue: "unset",
		summary: "macOS Developer ID signing identity used when packaging the desktop app.",
	},
	{
		name: "HUDSON_SITE_ORIGIN",
		anchor: "env-hudson-site-origin",
		defaultValue: "required (--origin or HUDSON_SITE_ORIGIN)",
		summary:
			"Published HTTPS origin used by the site builder, releases.json, and install.sh fallback.",
	},
	{
		name: "HUDSON_BIN_DIR",
		anchor: "env-hudson-bin-dir",
		defaultValue: "$HOME/.local/bin",
		summary: "Target installation directory read by the generated install.sh script.",
	},
	{
		name: "HUDSON_VERSION",
		anchor: "env-hudson-version",
		defaultValue: "release version",
		summary: "Override release version downloaded by the generated install.sh script.",
	},
	{
		name: "HUDSON_MACOS_MODE",
		anchor: "env-hudson-macos-mode",
		defaultValue: "gui",
		summary:
			"Output-only: generated into macOS launchd plist EnvironmentVariables (gui, background, or system); not read by runtime.",
	},
	{
		name: "HUDSON_RUNNERS_SLICE",
		anchor: "env-hudson-runners-slice",
		defaultValue: "hudson-runners.slice",
		summary:
			"Output-only: generated into Linux systemd unit Environment entries; not read by runtime.",
	},
]);
