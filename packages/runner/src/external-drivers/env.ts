const ALLOWED_AMBIENT_ENV_KEYS = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TERM",
	"COLORTERM",
	"NO_COLOR",
	"TZ",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_RUNTIME_DIR",
	"TMPDIR",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"NODE_EXTRA_CA_CERTS",
] as const;

const ALLOWED_PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"NO_PROXY",
	"http_proxy",
	"https_proxy",
	"no_proxy",
] as const;

interface BuildScrubbedEnvOptions {
	readonly sourceEnv: Readonly<Record<string, string | undefined>>;
	readonly tmpDir?: string;
	readonly includeProxy?: boolean;
	readonly extra?: Readonly<Record<string, string | undefined>>;
}

export function buildScrubbedEnv(options: BuildScrubbedEnvOptions): Record<string, string> {
	// invariant(01 §2.1): construct child environment strictly from {} using a positive allowlist so ambient provider keys never cross process boundaries.
	const env: Record<string, string> = {};
	for (const key of ALLOWED_AMBIENT_ENV_KEYS) {
		const value = options.sourceEnv[key];
		if (typeof value === "string" && value.length > 0) env[key] = value;
	}
	if (options.includeProxy) {
		for (const key of ALLOWED_PROXY_ENV_KEYS) {
			const value = options.sourceEnv[key];
			if (typeof value === "string" && value.length > 0) env[key] = value;
		}
	}
	if (options.tmpDir) {
		env.TMPDIR = options.tmpDir;
		env.TEMP = options.tmpDir;
		env.TMP = options.tmpDir;
	}
	if (options.extra) {
		for (const [key, value] of Object.entries(options.extra)) {
			if (typeof value === "string") env[key] = value;
		}
	}
	return env;
}
