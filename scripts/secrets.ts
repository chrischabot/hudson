import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const allowlistRel = "scripts/secrets-allowlist.json";
const allowlistPath = join(root, allowlistRel);
const argv = process.argv.slice(2);
const args = new Set(argv);
const jsonOutput = args.has("--json");
const parseGitRange = (): string | undefined => {
	let range: string | undefined;
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i] ?? "";
		if (arg.startsWith("--git-range=")) range = arg.slice("--git-range=".length);
		else if (arg === "--git-range") range = argv[++i];
	}
	if (range !== undefined && (range.length === 0 || range.startsWith("-"))) {
		throw new Error(`secrets: invalid --git-range "${range}"`);
	}
	return range;
};
const gitRange = parseGitRange();

const BINARY_PROBE_BYTES = 8000;

type Rule = {
	readonly id: string;
	readonly description: string;
	readonly pattern: RegExp;
	readonly secretGroup: number;
	readonly accept?: (secret: string, match: RegExpExecArray, file: string) => boolean;
};

type Finding = {
	readonly path: string;
	readonly line: number;
	readonly column: number;
	readonly rule: string;
	readonly fingerprint: string;
	readonly preview: string;
};

type AllowEntry = {
	readonly path: string;
	readonly rule: string;
	readonly fingerprint: string;
	readonly reason: string;
};

const shannonEntropy = (value: string): number => {
	if (value.length === 0) return 0;
	const counts = new Map<string, number>();
	for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
	let entropy = 0;
	for (const count of counts.values()) {
		const p = count / value.length;
		entropy -= p * Math.log2(p);
	}
	return entropy;
};

const randomEnough = (body: string): boolean => shannonEntropy(body) >= 3;

const characterClasses = (value: string): number =>
	[/[a-z]/u, /[A-Z]/u, /[0-9]/u, /[^A-Za-z0-9]/u].filter((re) => re.test(value)).length;

const PLACEHOLDER_RE = /x{6,}|X{6,}|\*{3,}|\.{3}|example|redacted|changeme|placeholder|<[^>]*>/iu;
const DOTTED_IDENTIFIER_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/u;
const INTERPOLATION_RE = /\$\{|\{\{|\$\(|^\$|^%|^env:|^secret:|^op:\/\//iu;

const highEntropyValue = (value: string): boolean => {
	if (PLACEHOLDER_RE.test(value) || INTERPOLATION_RE.test(value)) return false;
	if (DOTTED_IDENTIFIER_RE.test(value)) return false;
	if (/^[a-z]+(?:[-_][a-z]+)*$/u.test(value)) return false;
	if (/^[A-Z]+(?:_[A-Z0-9]+)*$/u.test(value)) return false;
	if (!/[0-9]/u.test(value) || !/[A-Za-z]/u.test(value)) return false;
	const entropy = shannonEntropy(value);
	if (/^[0-9a-f]+$/iu.test(value)) return value.length >= 32 && entropy >= 3.3;
	if (characterClasses(value) < 3) return value.length >= 24 && entropy >= 4.2;
	return entropy >= Math.min(4.2, 0.9 * Math.log2(value.length));
};

const base64UrlDecode = (segment: string): Uint8Array | undefined => {
	try {
		return new Uint8Array(Buffer.from(segment.replace(/-/gu, "+").replace(/_/gu, "/"), "base64"));
	} catch {
		return undefined;
	}
};

const realLookingJwt = (_secret: string, match: RegExpExecArray): boolean => {
	const header = base64UrlDecode(match[1] ?? "");
	const signature = match[3] ?? "";
	if (header === undefined) return false;
	let alg: unknown;
	try {
		alg = (JSON.parse(new TextDecoder().decode(header)) as { readonly alg?: unknown }).alg;
	} catch {
		return false;
	}
	if (typeof alg !== "string" || alg.toLowerCase() === "none") return false;
	const sigBytes = base64UrlDecode(signature);
	if (sigBytes === undefined || sigBytes.length < 32) return false;
	if (shannonEntropy(signature) < 4) return false;
	let printable = 0;
	for (const byte of sigBytes) if (byte >= 0x20 && byte < 0x7f) printable += 1;
	return printable / sigBytes.length < 0.9;
};

const privateKeyBody = (_secret: string, match: RegExpExecArray): boolean => {
	const tail = (match[2] ?? "")
		.replace(/\\[nr]/gu, "\n")
		.split("\n")
		.filter((line) => !/^\s*[A-Za-z-]+:\s/u.test(line))
		.join("")
		.replace(/[\s"'`+,]/gu, "");
	return /^[A-Za-z0-9+/=]{64,}/u.test(tail);
};

const CONFIG_EXTENSIONS = new Set([
	".env",
	".ini",
	".cfg",
	".conf",
	".properties",
	".toml",
	".yaml",
	".yml",
	".sh",
	".bash",
	".zsh",
	".npmrc",
]);

const isConfigFile = (file: string): boolean => {
	const name = basename(file);
	return (
		CONFIG_EXTENSIONS.has(extname(name)) ||
		name.startsWith(".env") ||
		name === ".npmrc" ||
		name.startsWith("Dockerfile")
	);
};

const ASSIGNMENT_KEY = "[A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token)";

const RULES: readonly Rule[] = [
	{
		id: "private-key",
		description: "PEM or PGP private key block",
		pattern: /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY(?: BLOCK)?-----((?:.|\n){0,400})/gu,
		secretGroup: 0,
		accept: privateKeyBody,
	},
	{
		id: "aws-access-key",
		description: "AWS access key id",
		pattern: /(?<![A-Z0-9])((?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z2-7]{16})(?![A-Z0-9])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(4)),
	},
	{
		id: "aws-secret-key",
		description: "AWS secret access key assignment",
		pattern:
			/aws[\w.-]{0,20}?(?:secret|sk)[\w.-]{0,20}?["'`]?\s*[:=]\s*["'`]?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/giu,
		secretGroup: 1,
		accept: (secret) => shannonEntropy(secret) >= 4,
	},
	{
		id: "github-token",
		description: "GitHub personal, OAuth, app or refresh token",
		pattern:
			/(?<![\w-])((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(4)),
	},
	{
		id: "gitlab-token",
		description: "GitLab access, deploy, runner or trigger token",
		pattern:
			/(?<![\w-])((?:glpat|gldt|glrt|glptt|glft|glimt|glsoat|glcbt|glagent)-[A-Za-z0-9_-]{20,})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(secret.indexOf("-") + 1)),
	},
	{
		id: "slack-token",
		description: "Slack bot, user, app or configuration token",
		pattern:
			/(?<![\w-])(xox[abposre]-(?:[0-9]+-)+[A-Za-z0-9]{10,}|xapp-\d-[A-Z0-9]+-\d+-[a-f0-9]{32,})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(5)),
	},
	{
		id: "slack-webhook",
		description: "Slack incoming webhook URL",
		pattern:
			/(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/T[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]{20,})/gu,
		secretGroup: 1,
	},
	{
		id: "stripe-key",
		description: "Stripe secret, restricted or webhook signing key",
		pattern:
			/(?<![\w-])((?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}|whsec_[A-Za-z0-9+/=]{32,})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(secret.lastIndexOf("_") + 1)),
	},
	{
		id: "openai-key",
		description: "OpenAI API key",
		pattern:
			/(?<![\w-])(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(8)),
	},
	{
		id: "anthropic-key",
		description: "Anthropic API, admin or OAuth key",
		pattern: /(?<![\w-])(sk-ant-(?:api|admin|oat|ort)\d{2}-[A-Za-z0-9_-]{32,})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(14)),
	},
	{
		id: "google-api-key",
		description: "Google API key",
		pattern: /(?<![\w-])(AIza[0-9A-Za-z_-]{35})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(4)),
	},
	{
		id: "google-oauth-secret",
		description: "Google OAuth client secret or access token",
		pattern: /(?<![\w-])(GOCSPX-[A-Za-z0-9_-]{28}|ya29\.[0-9A-Za-z_-]{30,})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(5)),
	},
	{
		id: "npm-token",
		description: "npm access token",
		pattern: /(?<![\w-])(npm_[A-Za-z0-9]{36})(?![\w-])/gu,
		secretGroup: 1,
		accept: (secret) => randomEnough(secret.slice(4)),
	},
	{
		id: "npm-auth-token",
		description: "npm registry _authToken assignment",
		pattern: /_authToken\s*=\s*["']?([^\s"'$]{16,})/gu,
		secretGroup: 1,
		accept: (secret) => !INTERPOLATION_RE.test(secret) && randomEnough(secret),
	},
	{
		id: "jwt",
		description: "JSON Web Token with a real-looking signature",
		pattern:
			/(?<![\w-])(eyJ[A-Za-z0-9_-]{10,})\.(eyJ[A-Za-z0-9_-]{10,})\.([A-Za-z0-9_-]{16,})(?![\w-])/gu,
		secretGroup: 0,
		accept: realLookingJwt,
	},
	{
		id: "generic-assignment",
		description: "password, secret or token assigned a high-entropy quoted value",
		pattern: new RegExp(
			String.raw`(?<![\w.-])${ASSIGNMENT_KEY}["'\x60]?\s*(?::=|=>|[:=])\s*(["'\x60])([^"'\x60\s\\]{16,256})\1`,
			"giu",
		),
		secretGroup: 2,
		accept: (secret) => highEntropyValue(secret),
	},
	{
		id: "generic-assignment",
		description: "password, secret or token assigned a high-entropy bare value in a config file",
		pattern: new RegExp(
			String.raw`^[ \t]*(?:export[ \t]+)?${ASSIGNMENT_KEY}[ \t]*[:=][ \t]*([^\s"'\x60#]{16,256})[ \t]*(?:#.*)?$`,
			"gimu",
		),
		secretGroup: 1,
		accept: (secret, _match, file) => isConfigFile(file) && highEntropyValue(secret),
	},
];

const fingerprintOf = (secret: string): string =>
	createHash("sha256").update(secret).digest("hex").slice(0, 16);

const previewOf = (secret: string): string => {
	const firstLine = secret.split("\n")[0] ?? "";
	const visible = Math.min(6, Math.floor(firstLine.length / 4));
	return `${firstLine.slice(0, visible)}… (${secret.length} chars)`;
};

const lineStarts = (text: string): number[] => {
	const starts = [0];
	for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
	return starts;
};

const positionOf = (starts: readonly number[], index: number): { line: number; column: number } => {
	let lo = 0;
	let hi = starts.length - 1;
	while (lo < hi) {
		const mid = (lo + hi + 1) >> 1;
		if ((starts[mid] ?? 0) <= index) lo = mid;
		else hi = mid - 1;
	}
	return { line: lo + 1, column: index - (starts[lo] ?? 0) + 1 };
};

const SKIP_WALK = new Set([
	".git",
	"node_modules",
	"dist",
	"out",
	".cache",
	".scratch",
	".turbo",
	".wrangler",
	"target",
]);
const walkArchive = (dir: string, base = ""): string[] => {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		if (
			SKIP_WALK.has(entry) ||
			entry === ".DS_Store" ||
			entry.endsWith(".tsbuildinfo") ||
			entry.endsWith(".sqlite") ||
			entry.endsWith(".sqlite-wal") ||
			entry.endsWith(".sqlite-shm")
		)
			continue;
		const rel = base ? `${base}/${entry}` : entry;
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) out.push(...walkArchive(full, rel));
		else if (st.isFile()) out.push(rel);
	}
	return out;
};

const listFiles = (): string[] => {
	if (!existsSync(join(root, ".git"))) return walkArchive(root).sort();
	const proc = Bun.spawnSync(["git", "ls-files", "-z", "-c", "-o", "--exclude-standard"], {
		cwd: root,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (proc.exitCode !== 0) {
		throw new Error(`secrets: git ls-files failed: ${new TextDecoder().decode(proc.stderr)}`);
	}
	return [...new Set(new TextDecoder().decode(proc.stdout).split("\0").filter(Boolean))].sort();
};

const readText = (rel: string): string | undefined => {
	const abs = join(root, rel);
	if (!existsSync(abs)) return undefined;
	if (!statSync(abs).isFile()) return undefined;
	const bytes = readFileSync(abs);
	if (bytes.subarray(0, BINARY_PROBE_BYTES).includes(0)) return undefined;
	return bytes.toString("utf8");
};

const scanFile = (rel: string, text: string): Finding[] => {
	const findings: Finding[] = [];
	const seen = new Set<string>();
	const covered = new Set<number>();
	let starts: number[] | undefined;
	for (const rule of RULES) {
		rule.pattern.lastIndex = 0;
		for (let match = rule.pattern.exec(text); match !== null; match = rule.pattern.exec(text)) {
			if (match[0].length === 0) {
				rule.pattern.lastIndex += 1;
				continue;
			}
			const secret = match[rule.secretGroup] ?? "";
			if (secret.length === 0) continue;
			if (rule.accept !== undefined && !rule.accept(secret, match, rel)) continue;
			const offset = match.index + Math.max(0, match[0].indexOf(secret));
			if (rule.id === "generic-assignment" && covered.has(offset)) continue;
			covered.add(offset);
			const material = rule.id === "private-key" ? secret.slice(0, 120) : secret;
			const fingerprint = fingerprintOf(material);
			const key = `${rule.id}:${fingerprint}:${match.index}`;
			if (seen.has(key)) continue;
			seen.add(key);
			starts ??= lineStarts(text);
			const { line, column } = positionOf(starts, offset);
			findings.push({
				path: rel,
				line,
				column,
				rule: rule.id,
				fingerprint,
				preview: previewOf(secret),
			});
		}
	}
	return findings;
};

const loadAllowlist = (): { entries: AllowEntry[]; errors: string[] } => {
	if (!existsSync(allowlistPath)) return { entries: [], errors: [] };
	const errors: string[] = [];
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(allowlistPath, "utf8"));
	} catch (cause) {
		return { entries: [], errors: [`${allowlistRel}: invalid JSON (${String(cause)})`] };
	}
	const list = (raw as { readonly entries?: unknown }).entries;
	if (!Array.isArray(list)) {
		return { entries: [], errors: [`${allowlistRel}: expected {"entries": [...]}`] };
	}
	const entries: AllowEntry[] = [];
	const ruleIds = new Set(RULES.map((rule) => rule.id));
	list.forEach((item: unknown, index) => {
		const entry = item as Partial<Record<keyof AllowEntry, unknown>>;
		const where = `${allowlistRel} entries[${index}]`;
		if (
			typeof entry.path !== "string" ||
			typeof entry.rule !== "string" ||
			typeof entry.fingerprint !== "string" ||
			typeof entry.reason !== "string"
		) {
			errors.push(`${where}: needs string path, rule, fingerprint and reason`);
			return;
		}
		if (/[*?[\]{}]/u.test(entry.path) || entry.path.endsWith("/")) {
			errors.push(
				`${where}: path "${entry.path}" must name one exact file, not a glob or directory`,
			);
			return;
		}
		if (!/^[0-9a-f]{16}$/u.test(entry.fingerprint)) {
			errors.push(`${where}: fingerprint must be the 16 hex characters the scanner prints`);
			return;
		}
		if (!ruleIds.has(entry.rule)) {
			errors.push(`${where}: unknown rule "${entry.rule}"`);
			return;
		}
		if (entry.reason.trim().length < 12) {
			errors.push(`${where}: reason must explain why the value is not a real secret`);
			return;
		}
		entries.push({
			path: entry.path,
			rule: entry.rule,
			fingerprint: entry.fingerprint,
			reason: entry.reason,
		});
	});
	return { entries, errors };
};

const allowKey = (path: string, rule: string, fingerprint: string): string =>
	`${path}\0${rule}\0${fingerprint}`;

const scanGitRange = (
	range: string,
	allowed: ReadonlyMap<string, AllowEntry>,
	usedAllow: Set<string>,
	findings: Finding[],
): number => {
	const proc = Bun.spawnSync(
		["git", "log", "--diff-merges=first-parent", "-p", "--no-color", "-U0", range],
		{ cwd: root, stdout: "pipe", stderr: "pipe" },
	);
	if (proc.exitCode !== 0) {
		throw new Error(`secrets: git log failed: ${new TextDecoder().decode(proc.stderr)}`);
	}
	const diff = new TextDecoder().decode(proc.stdout);
	const filesSeen = new Set<string>();
	let currentFile: string | undefined;
	let currentLine = 0;
	for (const rawLine of diff.split("\n")) {
		if (rawLine.startsWith("+++ ")) {
			const target = rawLine.slice(4).trim();
			currentFile = target.startsWith("b/") ? target.slice(2) : undefined;
			if (currentFile) filesSeen.add(currentFile);
			continue;
		}
		if (rawLine.startsWith("--- ")) continue;
		if (rawLine.startsWith("@@ ")) {
			const match = /\+(\d+)/u.exec(rawLine);
			currentLine = match ? Number(match[1]) : 1;
			continue;
		}
		if (currentFile && rawLine.startsWith("+")) {
			const lineText = rawLine.slice(1);
			for (const finding of scanFile(currentFile, lineText)) {
				const adjusted: Finding = { ...finding, line: currentLine };
				const key = allowKey(adjusted.path, adjusted.rule, adjusted.fingerprint);
				if (allowed.has(key)) {
					usedAllow.add(key);
					continue;
				}
				findings.push(adjusted);
			}
			currentLine += 1;
		}
	}
	return filesSeen.size;
};

const { entries: allowEntries, errors: allowErrors } = loadAllowlist();
const allowed = new Map(
	allowEntries.map((entry) => [allowKey(entry.path, entry.rule, entry.fingerprint), entry]),
);
const usedAllow = new Set<string>();
const findings: Finding[] = [];
let scanned = 0;

if (gitRange !== undefined) {
	scanned = scanGitRange(gitRange, allowed, usedAllow, findings);
} else {
	const files = listFiles();
	for (const rel of files) {
		const text = readText(rel);
		if (text === undefined) continue;
		scanned += 1;
		for (const finding of scanFile(rel, text)) {
			const key = allowKey(finding.path, finding.rule, finding.fingerprint);
			if (allowed.has(key)) {
				usedAllow.add(key);
				continue;
			}
			findings.push(finding);
		}
	}
}

findings.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column);

const stale =
	gitRange !== undefined
		? []
		: allowEntries.filter(
				(entry) => !usedAllow.has(allowKey(entry.path, entry.rule, entry.fingerprint)),
			);

if (jsonOutput) {
	console.log(
		JSON.stringify(
			{
				scanned,
				allowlisted: usedAllow.size,
				findings,
				stale: stale.map(({ path, rule, fingerprint }) => ({ path, rule, fingerprint })),
				errors: allowErrors,
			},
			null,
			2,
		),
	);
} else {
	for (const error of allowErrors) console.error(`secrets: ${error}`);
	for (const finding of findings) {
		console.error(
			`secrets: ${finding.path}:${finding.line}:${finding.column} ${finding.rule} fingerprint=${finding.fingerprint} ${finding.preview}`,
		);
	}
	for (const entry of stale) {
		console.error(
			`secrets: stale allowlist entry ${entry.path} ${entry.rule} fingerprint=${entry.fingerprint}; the value is gone, remove the entry from ${allowlistRel}`,
		);
	}
	if (findings.length > 0) {
		console.error(
			[
				`secrets: ${findings.length} unallowlisted finding(s).`,
				"secrets: a real credential must be removed from the tree and rotated at its provider; history keeps it.",
				`secrets: a deliberate fake (test fixture or double) gets an entry in ${allowlistRel}:`,
				'secrets:   {"path": "<file>", "rule": "<rule>", "fingerprint": "<fingerprint>", "reason": "<why it is not real>"}',
			].join("\n"),
		);
	}
	if (findings.length === 0 && stale.length === 0 && allowErrors.length === 0) {
		console.log(
			`secrets: scanned ${scanned} files, ${usedAllow.size} allowlisted fake(s), no secrets found.`,
		);
	}
}

if (findings.length > 0 || stale.length > 0 || allowErrors.length > 0) process.exit(1);
