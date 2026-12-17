import { accessSync, constants } from "node:fs";
import type { BpSecretMatchSummary, BpSecretProviderKind } from "@hudson/protocol/bp";
import { hexDecode, hexEncode, hkdfSha256, randomBytes, zeroize } from "@hudson/protocol/crypto";
import type { RedactorService } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import { makeSecretHandleId, SecretProviderError } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";

const SECRET_METADATA_TTL_MS = 15 * 60_000;
const ONE_PASSWORD_CONFIG = "onepassword_config";
const ONE_PASSWORD_TOKEN = "onepassword_service_account_sealed";
export const SECRET_HANDLE_PATTERN = /^sh_[0-7][0-9A-HJKMNP-TV-Z]{25}$/u;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: false });

type SecretCategory =
	| "login"
	| "credit_card"
	| "identity"
	| "api_credential"
	| "password"
	| "secure_note"
	| "other"
	| "unknown";

type SecretPurpose = "login" | "totp" | "card" | "identity" | "command" | "git" | "field";

type SecretProviderState =
	| "ready"
	| "unconfigured"
	| "vault_locked"
	| "auth_denied"
	| "rate_limited"
	| "unavailable";

interface SecretProviderStatus {
	readonly provider: BpSecretProviderKind;
	readonly state: SecretProviderState;
	readonly detail: string;
	readonly accountName?: string;
}

type SecretScope = "thread" | "account";

interface SecretMetadataEntry {
	readonly provider: BpSecretProviderKind;
	readonly vaultId: string;
	readonly vaultName: string;
	readonly itemId: string;
	readonly title: string;
	readonly category: SecretCategory;
	readonly origins: readonly string[];
	readonly usernameHint?: string;
	readonly cardHint?: {
		readonly brand?: string;
		readonly last4?: string;
		readonly exp?: string;
	};
	readonly hasTotp: boolean;
	readonly fieldLabels: readonly string[];
	readonly tags: readonly string[];
	readonly scope?: SecretScope;
	readonly ownerThreadId?: string;
}

interface ResolvedLoginBytes {
	readonly username: Uint8Array<ArrayBuffer>;
	readonly password: Uint8Array<ArrayBuffer>;
	readonly hasTotp: boolean;
}

interface ResolvedCardBytes {
	readonly number: Uint8Array<ArrayBuffer>;
	readonly expMonth: Uint8Array<ArrayBuffer>;
	readonly expYear: Uint8Array<ArrayBuffer>;
	readonly cvc: Uint8Array<ArrayBuffer>;
	readonly holder?: Uint8Array<ArrayBuffer>;
	readonly postalCode?: Uint8Array<ArrayBuffer>;
	readonly brand?: string;
	readonly last4?: string;
}

interface ResolvedIdentityBytes {
	readonly fields: Readonly<Record<string, Uint8Array<ArrayBuffer>>>;
}

export interface SecretBackendAdapter {
	readonly provider: BpSecretProviderKind;
	readonly status: () => Effect.Effect<SecretProviderStatus>;
	readonly listEntries: () => Effect.Effect<readonly SecretMetadataEntry[], SecretProviderError>;
	readonly resolveLogin?: (
		vaultId: string,
		itemId: string,
	) => Effect.Effect<ResolvedLoginBytes, SecretProviderError>;
	readonly resolveTotp?: (
		vaultId: string,
		itemId: string,
	) => Effect.Effect<Uint8Array<ArrayBuffer>, SecretProviderError>;
	readonly resolveCard?: (
		vaultId: string,
		itemId: string,
	) => Effect.Effect<ResolvedCardBytes, SecretProviderError>;
	readonly resolveIdentity?: (
		vaultId: string,
		itemId: string,
	) => Effect.Effect<ResolvedIdentityBytes, SecretProviderError>;
	readonly resolveField?: (
		vaultId: string,
		itemId: string,
		fieldLabel: string,
	) => Effect.Effect<Uint8Array<ArrayBuffer>, SecretProviderError>;
}

interface SecretFilter {
	readonly query?: string;
	readonly category?: SecretCategory;
	readonly origin?: string;
	readonly vault?: string;
	readonly purpose?: SecretPurpose;
	readonly threadId?: string;
}

interface OwnerSecretProviderRow {
	readonly provider: BpSecretProviderKind;
	readonly state: SecretProviderState;
	readonly desktopEnabled: boolean;
	readonly desktopAccount?: string;
	readonly serviceAccountConfigured: boolean;
	readonly allowedVaults: readonly string[];
	readonly lastRefreshedAt?: number;
	readonly detail?: string;
}

export function findOnePasswordMcpBinary(): string | undefined {
	const candidates = [
		...(process.platform === "darwin"
			? ["/Applications/1Password.app/Contents/MacOS/1password-mcp"]
			: []),
		Bun.which("1password-mcp"),
	];
	for (const candidate of candidates) {
		if (!candidate) continue;
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {}
	}
	return undefined;
}

interface SecretPolicy {
	readonly allowedVaults?: readonly string[];
	readonly deniedOrigins?: readonly string[];
	readonly allowedFields?: readonly string[];
	readonly threadOriginAllowlist?: Readonly<Record<string, readonly string[]>>;
}

export interface SecretProviderService {
	readonly status: () => Effect.Effect<{
		readonly state: SecretProviderState;
		readonly providers: readonly SecretProviderStatus[];
		readonly allowedVaults: readonly string[];
	}>;
	readonly refreshMetadata: (options?: { readonly force?: boolean }) => Effect.Effect<{
		readonly refreshed: readonly {
			readonly provider: BpSecretProviderKind;
			readonly count: number;
			readonly stale: boolean;
			readonly error?: SecretProviderError;
		}[];
	}>;
	readonly listMetadata: (
		filter: SecretFilter,
	) => Effect.Effect<readonly BpSecretMatchSummary[], SecretProviderError>;
	readonly handleForName: (
		name: string,
		purpose?: SecretPurpose,
		threadId?: string,
	) => Effect.Effect<string, SecretProviderError>;
	readonly withResolvedSecret: <A, E>(
		options: {
			readonly handle: string;
			readonly purpose: SecretPurpose;
			readonly threadId?: string;
			readonly expectedOrigin?: string;
			readonly fieldLabel?: string;
		},
		use: (
			secret: Redacted.Redacted<Uint8Array<ArrayBuffer>>,
			meta: BpSecretMatchSummary,
		) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | SecretProviderError>;
	readonly withResolvedLogin: <A, E>(
		options: {
			readonly handle: string;
			readonly threadId?: string;
			readonly expectedOrigin: string;
		},
		use: (
			login: {
				readonly username: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly password: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly hasTotp: boolean;
			},
			meta: BpSecretMatchSummary,
		) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | SecretProviderError>;
	readonly withResolvedCard: <A, E>(
		options: {
			readonly handle: string;
			readonly threadId?: string;
			readonly expectedOrigin: string;
		},
		use: (
			card: {
				readonly number: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly expMonth: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly expYear: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly cvc: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly holder?: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly postalCode?: Redacted.Redacted<Uint8Array<ArrayBuffer>>;
				readonly brand?: string;
				readonly last4?: string;
			},
			meta: BpSecretMatchSummary,
		) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | SecretProviderError>;
	readonly storeVaultSecret: (input: {
		readonly name: string;
		readonly itemId?: string;
		readonly category: SecretCategory;
		readonly origins: readonly string[];
		readonly value: Uint8Array<ArrayBuffer>;
		readonly scope?: SecretScope;
		readonly ownerThreadId?: string;
		readonly username?: string;
		readonly card?: {
			readonly number: string;
			readonly expMonth: string;
			readonly expYear: string;
			readonly cvc: string;
			readonly brand?: string;
			readonly last4?: string;
		};
		readonly totp?: string;
	}) => Effect.Effect<string, SecretProviderError>;
	readonly deleteVaultSecret: (itemId: string) => Effect.Effect<boolean, SecretProviderError>;
	readonly ownerProviders: () => Effect.Effect<readonly OwnerSecretProviderRow[]>;
	readonly configureOnePassword: (input: {
		readonly desktopEnabled?: boolean;
		readonly desktopAccount?: string | null;
		readonly serviceAccountToken?: string | null;
		readonly allowedVaults?: readonly string[];
	}) => Effect.Effect<{ readonly configured: boolean }, SecretProviderError>;
	readonly listAccountVaultSecrets: () => Effect.Effect<
		readonly {
			readonly name: string;
			readonly handle: string;
			readonly setAt: number;
			readonly origin?: string;
		}[],
		SecretProviderError
	>;
}

export class SecretProvider extends Context.Service<SecretProvider, SecretProviderService>()(
	"@hudson/broker/SecretProvider",
) {}

export function encodeSecretBytes(text: string): Uint8Array<ArrayBuffer> {
	const encoded = textEncoder.encode(text);
	const out = new Uint8Array(new ArrayBuffer(encoded.byteLength));
	out.set(encoded);
	return out;
}

export function maskUsernameHint(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length === 0) return "";
	if (/^[^@]?[*]{3}(?:@.+)?$/u.test(trimmed)) return trimmed;
	const atIdx = trimmed.lastIndexOf("@");
	if (atIdx >= 0) {
		const local = trimmed.slice(0, atIdx);
		const domain = trimmed.slice(atIdx + 1);
		const lead = local.length > 0 ? local[0] : "";
		return `${lead}***@${domain}`;
	}
	return `${trimmed[0] ?? ""}***`;
}

export function normalizeOrigin(raw: string): string | undefined {
	try {
		const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
		if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
		return url.origin.toLowerCase();
	} catch {
		return undefined;
	}
}

function originMatches(candidateOrigins: readonly string[], expectedOrigin: string): boolean {
	const expected = normalizeOrigin(expectedOrigin);
	if (!expected) return false;
	const expectedUrl = new URL(expected);
	for (const raw of candidateOrigins) {
		const norm = normalizeOrigin(raw);
		if (!norm) continue;
		if (norm === expected) return true;
		const candUrl = new URL(norm);
		if (
			candUrl.protocol === expectedUrl.protocol &&
			candUrl.port === expectedUrl.port &&
			(expectedUrl.hostname === candUrl.hostname ||
				expectedUrl.hostname.endsWith(`.${candUrl.hostname}`))
		) {
			return true;
		}
	}
	return false;
}

function isVaultAllowed(
	vaultId: string,
	vaultName: string,
	allowedVaults?: readonly string[],
): boolean {
	if (!allowedVaults || allowedVaults.length === 0) return true;
	const set = new Set(allowedVaults.map((v) => v.trim().toLowerCase()).filter(Boolean));
	if (set.size === 0) return true;
	return set.has(vaultId.toLowerCase()) || set.has(vaultName.toLowerCase());
}

export async function sealCustodyBytes(
	masterKey: Uint8Array,
	contextLabel: string,
	plaintext: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	const derived = hkdfSha256(
		masterKey,
		textEncoder.encode("hudson/broker/secret-custody/v1"),
		textEncoder.encode(contextLabel),
		32,
	);
	try {
		const key = await crypto.subtle.importKey("raw", derived, { name: "AES-GCM" }, false, [
			"encrypt",
		]);
		const iv = randomBytes(12);
		const encrypted = await crypto.subtle.encrypt(
			{ name: "AES-GCM", iv, additionalData: textEncoder.encode(contextLabel) },
			key,
			plaintext,
		);
		const cipher = new Uint8Array(encrypted);
		const out = new Uint8Array(new ArrayBuffer(12 + cipher.byteLength));
		out.set(iv, 0);
		out.set(cipher, 12);
		return out;
	} finally {
		zeroize(derived);
	}
}

export async function openCustodyBytes(
	masterKey: Uint8Array,
	contextLabel: string,
	sealed: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	if (sealed.byteLength < 28) {
		throw new Error("Truncated custody ciphertext");
	}
	const derived = hkdfSha256(
		masterKey,
		textEncoder.encode("hudson/broker/secret-custody/v1"),
		textEncoder.encode(contextLabel),
		32,
	);
	try {
		const key = await crypto.subtle.importKey("raw", derived, { name: "AES-GCM" }, false, [
			"decrypt",
		]);
		const iv = new Uint8Array(new ArrayBuffer(12));
		iv.set(sealed.subarray(0, 12));
		const cipher = new Uint8Array(new ArrayBuffer(sealed.byteLength - 12));
		cipher.set(sealed.subarray(12));
		const plain = await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv, additionalData: textEncoder.encode(contextLabel) },
			key,
			cipher,
		);
		return new Uint8Array(plain);
	} finally {
		zeroize(derived);
	}
}

function makeOnePasswordServiceAccountAdapter(options: {
	readonly serviceAccountToken?: () => Effect.Effect<
		Redacted.Redacted<string> | undefined,
		SecretProviderError
	>;
	readonly integrationName?: string;
	readonly integrationVersion?: string;
}): SecretBackendAdapter {
	const loadClient = () =>
		Effect.gen(function* () {
			if (!options.serviceAccountToken) {
				return yield* Effect.fail(
					new SecretProviderError({
						code: "unconfigured",
						message: "1Password Service Account token is not configured",
					}),
				);
			}
			const tokenOpt = yield* options.serviceAccountToken();
			if (!tokenOpt) {
				return yield* Effect.fail(
					new SecretProviderError({
						code: "unconfigured",
						message: "1Password Service Account token is empty",
					}),
				);
			}
			const sdk = yield* Effect.tryPromise({
				try: () => import("@1password/sdk"),
				catch: (cause) =>
					new SecretProviderError({
						code: "unavailable",
						message: "Failed to load @1password/sdk",
						cause,
					}),
			});
			return yield* Effect.tryPromise({
				try: () =>
					sdk.createClient({
						auth: Redacted.value(tokenOpt),
						integrationName: options.integrationName ?? "Hudson Broker",
						integrationVersion: options.integrationVersion ?? "1.0.0",
					}),
				catch: (cause) =>
					new SecretProviderError({
						code: "auth_denied",
						message: `1Password Service Account authentication failed: ${String(cause)}`,
						cause,
					}),
			});
		});

	return {
		provider: "1password_service_account",
		status: () =>
			Effect.gen(function* () {
				if (!options.serviceAccountToken) {
					return {
						provider: "1password_service_account" as const,
						state: "unconfigured" as const,
						detail: "Service Account token not configured",
					};
				}
				const tokenRes = yield* options.serviceAccountToken().pipe(Effect.exit);
				if (Exit.isFailure(tokenRes) || !tokenRes.value) {
					return {
						provider: "1password_service_account" as const,
						state: "unconfigured" as const,
						detail: "Service Account token not configured",
					};
				}
				return {
					provider: "1password_service_account" as const,
					state: "ready" as const,
					detail: "1Password Service Account configured",
				};
			}),
		listEntries: () =>
			Effect.gen(function* () {
				const client = yield* loadClient();
				return yield* Effect.tryPromise({
					try: async () => {
						const vaults = await client.vaults.list();
						const entries: SecretMetadataEntry[] = [];
						for (const vault of vaults) {
							const items = await client.items.list(vault.id);
							for (const item of items) {
								const categoryRaw = String(item.category ?? "").toLowerCase();
								const category: SecretCategory =
									categoryRaw === "login"
										? "login"
										: categoryRaw === "creditcard"
											? "credit_card"
											: categoryRaw === "identity"
												? "identity"
												: categoryRaw === "apicredential"
													? "api_credential"
													: categoryRaw === "password"
														? "password"
														: categoryRaw === "securenote"
															? "secure_note"
															: "other";
								const origins = (item.websites ?? []).map((w) => w.url).filter(Boolean);
								entries.push({
									provider: "1password_service_account",
									vaultId: vault.id,
									vaultName: vault.title,
									itemId: item.id,
									title: item.title,
									category,
									origins,
									hasTotp: false,
									fieldLabels: [],
									tags: item.tags ?? [],
								});
							}
						}
						return entries;
					},
					catch: (cause) =>
						new SecretProviderError({
							code: "unavailable",
							message: `1Password Service Account list failed: ${String(cause)}`,
							cause,
						}),
				});
			}),
		resolveField: (vaultId, itemId, fieldLabel) =>
			Effect.gen(function* () {
				const client = yield* loadClient();
				return yield* Effect.tryPromise({
					try: async () => {
						const value = await client.secrets.resolve(`op://${vaultId}/${itemId}/${fieldLabel}`);
						return encodeSecretBytes(value);
					},
					catch: (cause) =>
						new SecretProviderError({
							code: "unavailable",
							message: `1Password secret resolution failed: ${String(cause)}`,
							cause,
						}),
				});
			}),
	};
}

function makeOpCliFallbackAdapter(options?: {
	readonly binary?: string;
	readonly account?: () => string | undefined;
	readonly runner?: (args: readonly string[]) => Effect.Effect<string, SecretProviderError>;
}): SecretBackendAdapter {
	const bin = options?.binary ?? "op";
	const runOp =
		options?.runner ??
		((args: readonly string[]) =>
			Effect.tryPromise({
				try: async () => {
					const proc = Bun.spawn([bin, ...args], {
						stdin: "ignore",
						stdout: "pipe",
						stderr: "pipe",
					});
					const [stdout, stderr, code] = await Promise.all([
						new Response(proc.stdout).text(),
						new Response(proc.stderr).text(),
						proc.exited,
					]);
					if (code !== 0) {
						throw new SecretProviderError({
							code: /locked|sign in/iu.test(stderr) ? "vault_locked" : "unavailable",
							message: stderr.trim() || `op CLI exited with status ${code}`,
						});
					}
					return stdout;
				},
				catch: (cause) =>
					cause instanceof SecretProviderError
						? cause
						: new SecretProviderError({
								code: "unconfigured",
								message: `op CLI unavailable: ${String(cause)}`,
								cause,
							}),
			}));
	const execOp = (args: readonly string[]) => {
		const account = options?.account?.();
		return runOp(account && args[0] !== "--version" ? ["--account", account, ...args] : args);
	};

	return {
		provider: "1password_desktop",
		status: () =>
			execOp(["--version"]).pipe(
				Effect.map((ver) => ({
					provider: "1password_desktop" as const,
					state: "ready" as const,
					detail: `op CLI ${ver.trim()}`,
				})),
				Effect.catch((err) =>
					Effect.succeed({
						provider: "1password_desktop" as const,
						state:
							err.code === "vault_locked" ? ("vault_locked" as const) : ("unconfigured" as const),
						detail: err.message,
					}),
				),
			),
		listEntries: () =>
			execOp(["item", "list", "--format=json"]).pipe(
				Effect.flatMap((json) =>
					Effect.try({
						try: () => {
							const parsed = JSON.parse(json) as ReadonlyArray<{
								id: string;
								title: string;
								category?: string;
								vault?: { id?: string; name?: string };
								urls?: ReadonlyArray<{ href?: string }>;
								tags?: readonly string[];
							}>;
							return parsed.map(
								(item): SecretMetadataEntry => ({
									provider: "1password_desktop",
									vaultId: item.vault?.id ?? "default",
									vaultName: item.vault?.name ?? "Default",
									itemId: item.id,
									title: item.title,
									category:
										item.category?.toLowerCase() === "login"
											? "login"
											: item.category?.toLowerCase() === "credit_card"
												? "credit_card"
												: "other",
									origins: (item.urls ?? []).map((u) => u.href ?? "").filter(Boolean),
									hasTotp: false,
									fieldLabels: [],
									tags: item.tags ?? [],
								}),
							);
						},
						catch: (cause) =>
							new SecretProviderError({
								code: "unavailable",
								message: `Invalid op CLI item JSON: ${String(cause)}`,
								cause,
							}),
					}),
				),
			),
		resolveField: (vaultId, itemId, fieldLabel) =>
			execOp(["read", `op://${vaultId}/${itemId}/${fieldLabel}`]).pipe(
				Effect.map((text) => encodeSecretBytes(text.replace(/\r?\n$/u, ""))),
			),
	};
}

export interface CompositeSecretProviderOptions {
	readonly adapters?: readonly SecretBackendAdapter[];
	readonly masterKey: Uint8Array<ArrayBuffer>;
	readonly policy?: SecretPolicy;
	readonly redactor?: Pick<RedactorService, "register">;
	readonly ttlMs?: number;
}

interface SealedVaultItem {
	readonly entry: SecretMetadataEntry;
	readonly sealedValue: Uint8Array<ArrayBuffer>;
	readonly sealedUsername?: Uint8Array<ArrayBuffer>;
	readonly sealedTotp?: Uint8Array<ArrayBuffer>;
	readonly sealedCard?: Uint8Array<ArrayBuffer>;
}

interface VaultSecretRow {
	readonly item_id: string;
	readonly handle: string;
	readonly title: string;
	readonly category: string;
	readonly scope: string;
	readonly owner_thread_id: string | null;
	readonly origins_json: string;
	readonly username_hint: string | null;
	readonly card_hint_json: string | null;
	readonly has_totp: number;
	readonly field_labels_json: string;
	readonly tags_json: string;
	readonly sealed_value: Uint8Array;
	readonly sealed_username: Uint8Array | null;
	readonly sealed_totp: Uint8Array | null;
	readonly sealed_card: Uint8Array | null;
}

function copyBytes(src: Uint8Array): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(new ArrayBuffer(src.byteLength));
	out.set(src);
	return out;
}

function vaultRowToSealedItem(row: VaultSecretRow): SealedVaultItem {
	const cardHint = row.card_hint_json
		? (JSON.parse(row.card_hint_json) as SecretMetadataEntry["cardHint"])
		: undefined;
	return {
		entry: {
			provider: "hudson_vault",
			vaultId: "hudson_vault",
			vaultName: "Hudson Vault",
			itemId: row.item_id,
			title: row.title,
			category: row.category as SecretCategory,
			origins: JSON.parse(row.origins_json) as string[],
			...(row.username_hint !== null ? { usernameHint: row.username_hint } : {}),
			...(cardHint !== undefined ? { cardHint } : {}),
			hasTotp: row.has_totp === 1,
			fieldLabels: JSON.parse(row.field_labels_json) as string[],
			tags: JSON.parse(row.tags_json) as string[],
			scope: row.scope === "thread" ? "thread" : "account",
			...(row.owner_thread_id !== null ? { ownerThreadId: row.owner_thread_id } : {}),
		},
		sealedValue: copyBytes(row.sealed_value),
		...(row.sealed_username !== null ? { sealedUsername: copyBytes(row.sealed_username) } : {}),
		...(row.sealed_totp !== null ? { sealedTotp: copyBytes(row.sealed_totp) } : {}),
		...(row.sealed_card !== null ? { sealedCard: copyBytes(row.sealed_card) } : {}),
	};
}

export function makeCompositeSecretProvider(
	ledger: BrokerLedgerService,
	options: CompositeSecretProviderOptions,
): Effect.Effect<SecretProviderService> {
	return Effect.gen(function* () {
		const ttlMs = options.ttlMs ?? SECRET_METADATA_TTL_MS;
		const policy = options.policy ?? {};

		const initialVaultMap = new Map<string, SealedVaultItem>();
		const persistedVaultRows = ledger.db
			.query<VaultSecretRow, []>(
				`SELECT item_id, handle, title, category, scope, owner_thread_id, origins_json,
				username_hint, card_hint_json, has_totp, field_labels_json, tags_json,
				sealed_value, sealed_username, sealed_totp, sealed_card
				FROM broker_vault_secret`,
			)
			.all();
		for (const row of persistedVaultRows) {
			initialVaultMap.set(row.item_id, vaultRowToSealedItem(row));
		}

		const vaultItemsRef = yield* Ref.make(initialVaultMap);
		type RefreshOutcome = {
			readonly provider: BpSecretProviderKind;
			readonly count: number;
			readonly stale: boolean;
			readonly error?: SecretProviderError;
		};
		const inFlightRefreshRef = yield* Ref.make(
			new Map<BpSecretProviderKind, Deferred.Deferred<RefreshOutcome, SecretProviderError>>(),
		);

		const loadVaultItem = (itemId: string): Effect.Effect<SealedVaultItem | undefined> =>
			Effect.gen(function* () {
				const cached = (yield* Ref.get(vaultItemsRef)).get(itemId);
				if (cached) return cached;
				const row = ledger.db
					.query<VaultSecretRow, [string]>(
						`SELECT item_id, handle, title, category, scope, owner_thread_id, origins_json,
						username_hint, card_hint_json, has_totp, field_labels_json, tags_json,
						sealed_value, sealed_username, sealed_totp, sealed_card
						FROM broker_vault_secret WHERE item_id = ?`,
					)
					.get(itemId);
				if (!row) return undefined;
				const item = vaultRowToSealedItem(row);
				yield* Ref.update(vaultItemsRef, (m) => {
					const next = new Map(m);
					next.set(itemId, item);
					return next;
				});
				return item;
			});

		const vaultAdapter: SecretBackendAdapter = {
			provider: "hudson_vault",
			status: () =>
				Effect.succeed({
					provider: "hudson_vault",
					state: "ready",
					detail: "Hudson sealed vault is ready",
				}),
			listEntries: () =>
				Ref.get(vaultItemsRef).pipe(Effect.map((map) => Array.from(map.values(), (v) => v.entry))),
			resolveLogin: (_vaultId, itemId) =>
				Effect.gen(function* () {
					const item = yield* loadVaultItem(itemId);
					if (!item) {
						return yield* Effect.fail(
							new SecretProviderError({
								code: "no_item",
								message: `Vault item not found: ${itemId}`,
							}),
						);
					}
					const password = yield* Effect.tryPromise({
						try: () =>
							openCustodyBytes(options.masterKey, `vault:${itemId}:value`, item.sealedValue),
						catch: (cause) =>
							new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
					});
					const username = item.sealedUsername
						? yield* Effect.tryPromise({
								try: () =>
									openCustodyBytes(
										options.masterKey,
										`vault:${itemId}:username`,
										item.sealedUsername as Uint8Array,
									),
								catch: (cause) =>
									new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
							}).pipe(Effect.onError(() => Effect.sync(() => zeroize(password))))
						: encodeSecretBytes(item.entry.usernameHint ?? "");
					return { username, password, hasTotp: item.entry.hasTotp };
				}),
			resolveTotp: (_vaultId, itemId) =>
				Effect.gen(function* () {
					const item = yield* loadVaultItem(itemId);
					if (!item?.sealedTotp) {
						return yield* Effect.fail(
							new SecretProviderError({ code: "no_code", message: "No TOTP configured" }),
						);
					}
					return yield* Effect.tryPromise({
						try: () =>
							openCustodyBytes(
								options.masterKey,
								`vault:${itemId}:totp`,
								item.sealedTotp as Uint8Array,
							),
						catch: (cause) =>
							new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
					});
				}),
			resolveCard: (_vaultId, itemId) =>
				Effect.gen(function* () {
					const item = yield* loadVaultItem(itemId);
					if (!item?.sealedCard) {
						return yield* Effect.fail(
							new SecretProviderError({ code: "no_item", message: "No card stored" }),
						);
					}
					return yield* Effect.acquireUseRelease(
						Effect.tryPromise({
							try: () =>
								openCustodyBytes(
									options.masterKey,
									`vault:${itemId}:card`,
									item.sealedCard as Uint8Array,
								),
							catch: (cause) =>
								new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
						}),
						(raw) =>
							Effect.sync(() => {
								const parsed = JSON.parse(textDecoder.decode(raw)) as {
									number: string;
									expMonth: string;
									expYear: string;
									cvc: string;
									brand?: string;
									last4?: string;
								};
								return {
									number: encodeSecretBytes(parsed.number),
									expMonth: encodeSecretBytes(parsed.expMonth),
									expYear: encodeSecretBytes(parsed.expYear),
									cvc: encodeSecretBytes(parsed.cvc),
									...(parsed.brand !== undefined ? { brand: parsed.brand } : {}),
									...(parsed.last4 !== undefined ? { last4: parsed.last4 } : {}),
								};
							}),
						(raw) => Effect.sync(() => zeroize(raw)),
					);
				}),
			resolveField: (_vaultId, itemId, _fieldLabel) =>
				Effect.gen(function* () {
					const item = yield* loadVaultItem(itemId);
					if (!item) {
						return yield* Effect.fail(
							new SecretProviderError({
								code: "no_item",
								message: `Vault item not found: ${itemId}`,
							}),
						);
					}
					return yield* Effect.tryPromise({
						try: () =>
							openCustodyBytes(options.masterKey, `vault:${itemId}:value`, item.sealedValue),
						catch: (cause) =>
							new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
					});
				}),
		};

		const readMeta = (key: string) =>
			ledger.db
				.query<{ value: string }, [string]>("SELECT value FROM broker_meta WHERE key = ?")
				.get(key)?.value;
		const storedConfig = JSON.parse(readMeta(ONE_PASSWORD_CONFIG) ?? "{}") as {
			readonly desktopEnabled?: boolean;
			readonly desktopAccount?: string;
			readonly allowedVaults?: readonly string[];
		};
		let onePassword = {
			desktopEnabled: storedConfig.desktopEnabled === true,
			...(storedConfig.desktopAccount ? { desktopAccount: storedConfig.desktopAccount } : {}),
			allowedVaults: [...(storedConfig.allowedVaults ?? [])],
		} as {
			readonly desktopEnabled: boolean;
			readonly desktopAccount?: string;
			readonly allowedVaults: readonly string[];
		};
		const allowedVaults = () =>
			onePassword.allowedVaults.length > 0 ? onePassword.allowedVaults : policy.allowedVaults;
		const serviceAccountConfigured = () => readMeta(ONE_PASSWORD_TOKEN) !== undefined;
		const serviceAccountToken = () =>
			Effect.gen(function* () {
				const sealed = readMeta(ONE_PASSWORD_TOKEN);
				if (sealed === undefined) return undefined;
				const opened = yield* Effect.tryPromise({
					try: () => openCustodyBytes(options.masterKey, ONE_PASSWORD_TOKEN, hexDecode(sealed)),
					catch: (cause) =>
						new SecretProviderError({
							code: "unavailable",
							message: "The stored 1Password service account token could not be opened.",
							cause,
						}),
				});
				const token = textDecoder.decode(opened);
				zeroize(opened);
				return Redacted.make(token);
			});
		const desktopCli = makeOpCliFallbackAdapter({ account: () => onePassword.desktopAccount });
		const switchedOff = (
			adapter: SecretBackendAdapter,
			on: () => boolean,
			detail: string,
		): SecretBackendAdapter => ({
			...adapter,
			status: () =>
				on()
					? adapter.status()
					: Effect.succeed({ provider: adapter.provider, state: "unconfigured" as const, detail }),
			listEntries: () => (on() ? adapter.listEntries() : Effect.succeed([])),
		});
		const allAdapters: readonly SecretBackendAdapter[] = [
			...(options.adapters ?? [
				switchedOff(
					desktopCli,
					() => onePassword.desktopEnabled,
					"1Password desktop integration is turned off.",
				),
				switchedOff(
					makeOnePasswordServiceAccountAdapter({ serviceAccountToken }),
					serviceAccountConfigured,
					"No 1Password service account token is configured.",
				),
			]),
			...(options.adapters?.some((a) => a.provider === "hudson_vault") ? [] : [vaultAdapter]),
		];

		const adapterByProvider = new Map<BpSecretProviderKind, SecretBackendAdapter>();
		for (const adapter of allAdapters) {
			adapterByProvider.set(adapter.provider, adapter);
		}

		const registerRedaction = (handle: string, bytes: Uint8Array): Effect.Effect<void> =>
			Effect.gen(function* () {
				if (!options.redactor || bytes.byteLength === 0) return;
				const text = textDecoder.decode(bytes);
				if (text.length > 0 && text.isWellFormed()) {
					yield* options.redactor
						.register(
							handle as Parameters<typeof options.redactor.register>[0],
							Redacted.make(text),
						)
						.pipe(Effect.ignore);
				}
			});

		const persistEntries = (
			provider: BpSecretProviderKind,
			entries: readonly SecretMetadataEntry[],
			nowMs: number,
		): Effect.Effect<number> =>
			ledger
				.withTx((db) => {
					db.query("DELETE FROM broker_secret_metadata WHERE provider = ?").run(provider);
					let inserted = 0;
					for (const entry of entries) {
						if (
							provider !== "hudson_vault" &&
							!isVaultAllowed(entry.vaultId, entry.vaultName, allowedVaults())
						) {
							continue;
						}
						const handle = makeSecretHandleId(provider, entry.vaultId, entry.itemId);
						const maskedHint =
							entry.usernameHint !== undefined ? maskUsernameHint(entry.usernameHint) : undefined;
						const summary: BpSecretMatchSummary = {
							handle,
							provider,
							vaultId: entry.vaultId,
							vaultName: entry.vaultName,
							itemId: entry.itemId,
							title: entry.title,
							category: entry.category,
							origins: [...entry.origins],
							...(maskedHint !== undefined ? { usernameHint: maskedHint } : {}),
							...(entry.cardHint !== undefined ? { cardHint: entry.cardHint } : {}),
							hasTotp: entry.hasTotp,
							fieldLabels: [...entry.fieldLabels],
							tags: [...entry.tags],
						};
						const entryScope: SecretScope =
							entry.ownerThreadId !== undefined ? "thread" : (entry.scope ?? "account");
						db.query(
							`INSERT INTO broker_secret_metadata (
								handle, provider, vault_id, vault_name, item_id, title, category, scope, owner_thread_id, origins_json, meta_json, fetched_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(handle) DO UPDATE SET
								vault_name = excluded.vault_name,
								title = excluded.title,
								category = excluded.category,
								scope = excluded.scope,
								owner_thread_id = excluded.owner_thread_id,
								origins_json = excluded.origins_json,
								meta_json = excluded.meta_json,
								fetched_at = excluded.fetched_at`,
						).run(
							handle,
							provider,
							entry.vaultId,
							entry.vaultName,
							entry.itemId,
							entry.title,
							entry.category,
							entryScope,
							entry.ownerThreadId ?? null,
							JSON.stringify(entry.origins),
							JSON.stringify(summary),
							nowMs,
						);
						inserted += 1;
					}
					db.query(
						`INSERT INTO broker_secret_refresh (provider, refreshed_at, stale, last_error)
						VALUES (?, ?, 0, NULL)
						ON CONFLICT(provider) DO UPDATE SET refreshed_at = excluded.refreshed_at, stale = 0, last_error = NULL`,
					).run(provider, nowMs);
					return inserted;
				})
				.pipe(Effect.orElseSucceed(() => 0));

		const readCachedCount = (provider: BpSecretProviderKind): number =>
			ledger.db
				.query<{ cnt: number }, [string]>(
					"SELECT COUNT(*) AS cnt FROM broker_secret_metadata WHERE provider = ?",
				)
				.get(provider)?.cnt ?? 0;

		const refreshOneProvider = (
			adapter: SecretBackendAdapter,
			force: boolean,
		): Effect.Effect<RefreshOutcome> =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				if (!force) {
					const refreshRow = ledger.db
						.query<{ refreshed_at: number; stale: number }, [string]>(
							"SELECT refreshed_at, stale FROM broker_secret_refresh WHERE provider = ?",
						)
						.get(adapter.provider);
					if (refreshRow && refreshRow.stale === 0 && nowMs - refreshRow.refreshed_at < ttlMs) {
						return {
							provider: adapter.provider,
							count: readCachedCount(adapter.provider),
							stale: false,
						};
					}
				}

				const myDeferred = yield* Deferred.make<RefreshOutcome, SecretProviderError>();

				const existingOrMine = yield* Ref.modify<
					Map<BpSecretProviderKind, Deferred.Deferred<RefreshOutcome, SecretProviderError>>,
					{
						readonly owner: boolean;
						readonly deferred: Deferred.Deferred<RefreshOutcome, SecretProviderError>;
					}
				>(inFlightRefreshRef, (map) => {
					const existing = map.get(adapter.provider);
					if (existing) {
						return [{ owner: false, deferred: existing }, map] as const;
					}
					const next = new Map(map);
					next.set(adapter.provider, myDeferred);
					return [{ owner: true, deferred: myDeferred }, next] as const;
				});

				if (!existingOrMine.owner) {
					return yield* Deferred.await(existingOrMine.deferred).pipe(
						Effect.catch((err) =>
							Effect.sync(() => ({
								provider: adapter.provider,
								count: readCachedCount(adapter.provider),
								stale: true,
								error: err,
							})),
						),
					);
				}

				const runRefresh = Effect.gen(function* () {
					const exit = yield* Effect.exit(adapter.listEntries());
					const ts = yield* Clock.currentTimeMillis;
					if (Exit.isSuccess(exit)) {
						const count = yield* persistEntries(adapter.provider, exit.value, ts);
						return {
							provider: adapter.provider,
							count,
							stale: false,
						};
					}
					const errCause = exit.cause;
					const errObj =
						errCause.reasons.length > 0 &&
						errCause.reasons[0]?._tag === "Fail" &&
						errCause.reasons[0].error instanceof SecretProviderError
							? errCause.reasons[0].error
							: new SecretProviderError({
									code: "unavailable",
									message: "Secret provider refresh failed",
								});
					const cachedCount = readCachedCount(adapter.provider);
					yield* ledger
						.withTx((db) => {
							db.query(
								`INSERT INTO broker_secret_refresh (provider, refreshed_at, stale, last_error)
								VALUES (?, ?, 1, ?)
								ON CONFLICT(provider) DO UPDATE SET stale = 1, last_error = excluded.last_error`,
							).run(adapter.provider, ts, errObj.message);
						})
						.pipe(Effect.ignore);
					return {
						provider: adapter.provider,
						count: cachedCount,
						stale: true,
						error: errObj,
					};
				});

				// invariant(03-host-broker §178): always settle coalesced Deferred and clear in-flight entry on success, error, or interrupt
				return yield* runRefresh.pipe(
					Effect.onExit((exit) =>
						Effect.gen(function* () {
							yield* Ref.update(inFlightRefreshRef, (map) => {
								const next = new Map(map);
								if (next.get(adapter.provider) === myDeferred) {
									next.delete(adapter.provider);
								}
								return next;
							});
							if (Exit.isSuccess(exit)) {
								yield* Deferred.succeed(myDeferred, exit.value).pipe(Effect.ignore);
							} else {
								yield* Deferred.fail(
									myDeferred,
									new SecretProviderError({
										code: "unavailable",
										message: "Secret refresh leader exited before completing",
									}),
								).pipe(Effect.ignore);
							}
						}),
					),
				);
			});

		const refreshMetadata: SecretProviderService["refreshMetadata"] = (opts) =>
			Effect.gen(function* () {
				const force = opts?.force ?? false;
				const refreshed = yield* Effect.forEach(
					allAdapters,
					(adapter) => refreshOneProvider(adapter, force),
					{ concurrency: "unbounded" },
				);
				return { refreshed };
			});

		interface CachedSecretRecord {
			readonly meta: BpSecretMatchSummary;
			readonly scope: SecretScope;
			readonly ownerThreadId?: string;
		}

		const readAllCached = (): readonly CachedSecretRecord[] => {
			const rows = ledger.db
				.query<{ meta_json: string; scope: string; owner_thread_id: string | null }, []>(
					"SELECT meta_json, scope, owner_thread_id FROM broker_secret_metadata ORDER BY title ASC, handle ASC",
				)
				.all();
			return rows.map((r) => ({
				meta: JSON.parse(r.meta_json) as BpSecretMatchSummary,
				scope: r.scope === "thread" ? "thread" : "account",
				...(r.owner_thread_id !== null ? { ownerThreadId: r.owner_thread_id } : {}),
			}));
		};

		const listMetadata: SecretProviderService["listMetadata"] = (filter) =>
			Effect.gen(function* () {
				yield* refreshMetadata({ force: false });
				const all = readAllCached();
				const queryLower = filter.query?.trim().toLowerCase();
				const vaultLower = filter.vault?.trim().toLowerCase();
				return all
					.filter((record) => {
						if (record.scope === "thread" || record.ownerThreadId !== undefined) {
							if (!filter.threadId || record.ownerThreadId !== filter.threadId) {
								return false;
							}
						}
						const item = record.meta;
						if (filter.category && item.category !== filter.category) return false;
						if (
							vaultLower &&
							item.vaultId.toLowerCase() !== vaultLower &&
							item.vaultName.toLowerCase() !== vaultLower
						) {
							return false;
						}
						if (filter.origin && !originMatches(item.origins, filter.origin)) return false;
						if (queryLower) {
							const haystack = [
								item.title,
								item.vaultName,
								item.usernameHint ?? "",
								...item.origins,
								...item.tags,
							]
								.join(" ")
								.toLowerCase();
							if (!haystack.includes(queryLower)) return false;
						}
						return true;
					})
					.map((r) => r.meta);
			});

		const lookupHandle = (handle: string): Effect.Effect<CachedSecretRecord, SecretProviderError> =>
			Effect.gen(function* () {
				if (!SECRET_HANDLE_PATTERN.test(handle)) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "invalid_handle",
							message: `Invalid secret handle format: ${handle}`,
						}),
					);
				}
				const readRow = () =>
					ledger.db
						.query<{ meta_json: string; scope: string; owner_thread_id: string | null }, [string]>(
							"SELECT meta_json, scope, owner_thread_id FROM broker_secret_metadata WHERE handle = ?",
						)
						.get(handle);
				let row = readRow();
				if (!row) {
					yield* refreshMetadata({ force: false });
					row = readRow();
				}
				if (!row) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "no_item",
							message: `Unknown secret handle: ${handle}`,
						}),
					);
				}
				return {
					meta: JSON.parse(row.meta_json) as BpSecretMatchSummary,
					scope: row.scope === "thread" ? "thread" : "account",
					...(row.owner_thread_id !== null ? { ownerThreadId: row.owner_thread_id } : {}),
				};
			});

		const checkPermissions = (
			record: CachedSecretRecord,
			opts: {
				readonly threadId?: string;
				readonly expectedOrigin?: string;
				readonly fieldLabel?: string;
				readonly purpose?: SecretPurpose;
			},
		): Effect.Effect<void, SecretProviderError> =>
			Effect.gen(function* () {
				const meta = record.meta;
				// invariant(03-host-broker §178): thread-owned secrets are strictly isolated to their owner thread
				if (record.scope === "thread" || record.ownerThreadId !== undefined) {
					if (!opts.threadId || record.ownerThreadId !== opts.threadId) {
						return yield* Effect.fail(
							new SecretProviderError({
								code: "permission_denied",
								message: `Secret '${meta.handle}' is owned by another thread`,
							}),
						);
					}
				}
				if (
					meta.provider !== "hudson_vault" &&
					!isVaultAllowed(meta.vaultId, meta.vaultName, allowedVaults())
				) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "permission_denied",
							message: `Vault '${meta.vaultName}' is outside allowed vaults`,
						}),
					);
				}
				if (
					opts.purpose === "command" &&
					(meta.category === "login" || meta.category === "credit_card")
				) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "permission_denied",
							message: `Secret '${meta.title}' with category '${meta.category}' is not permitted for command resolution`,
							cause: { reason: "category_not_permitted_for_command" },
						}),
					);
				}
				if (meta.origins.length > 0 && !opts.expectedOrigin) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "origin_mismatch",
							message: `Secret '${meta.title}' is origin-bound and requires expectedOrigin`,
						}),
					);
				}
				if (opts.expectedOrigin) {
					const normExpected = normalizeOrigin(opts.expectedOrigin);
					if (!normExpected) {
						return yield* Effect.fail(
							new SecretProviderError({
								code: "origin_mismatch",
								message: `Invalid origin: ${opts.expectedOrigin}`,
							}),
						);
					}
					if (policy.deniedOrigins?.some((d) => originMatches([d], normExpected))) {
						return yield* Effect.fail(
							new SecretProviderError({
								code: "permission_denied",
								message: `Origin '${normExpected}' is denied by policy`,
							}),
						);
					}
					if (opts.threadId && policy.threadOriginAllowlist?.[opts.threadId]) {
						const allowed = policy.threadOriginAllowlist[opts.threadId] ?? [];
						if (!originMatches(allowed, normExpected)) {
							return yield* Effect.fail(
								new SecretProviderError({
									code: "permission_denied",
									message: `Origin '${normExpected}' is not permitted for thread ${opts.threadId}`,
								}),
							);
						}
					}
					if (meta.origins.length > 0 && !originMatches(meta.origins, normExpected)) {
						return yield* Effect.fail(
							new SecretProviderError({
								code: "origin_mismatch",
								message: `Secret '${meta.title}' is not bound to origin ${normExpected}`,
							}),
						);
					}
				}
				if (
					opts.fieldLabel &&
					policy.allowedFields &&
					policy.allowedFields.length > 0 &&
					!policy.allowedFields.includes(opts.fieldLabel)
				) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "permission_denied",
							message: `Field '${opts.fieldLabel}' is not permitted by policy`,
						}),
					);
				}
			});

		const withResolvedSecret: SecretProviderService["withResolvedSecret"] = (req, use) =>
			Effect.gen(function* () {
				const record = yield* lookupHandle(req.handle);
				yield* checkPermissions(record, req);
				const meta = record.meta;
				const adapter = adapterByProvider.get(meta.provider);
				if (!adapter) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "unavailable",
							message: `Secret provider '${meta.provider}' is not mounted`,
						}),
					);
				}
				const acquireBytes =
					req.purpose === "totp" && adapter.resolveTotp
						? adapter.resolveTotp(meta.vaultId, meta.itemId)
						: adapter.resolveField
							? adapter.resolveField(meta.vaultId, meta.itemId, req.fieldLabel ?? "password")
							: Effect.fail(
									new SecretProviderError({
										code: "unavailable",
										message: `Provider '${meta.provider}' does not support purpose '${req.purpose}'`,
									}),
								);

				// invariant(03-host-broker §178): bracket acquire+use+release with zero unbracketed interrupt window
				return yield* Effect.acquireUseRelease(
					acquireBytes,
					(bytes) =>
						Effect.gen(function* () {
							yield* registerRedaction(meta.handle, bytes);
							return yield* use(Redacted.make(bytes), meta);
						}),
					(bytes) => Effect.sync(() => zeroize(bytes)),
				);
			});

		const withResolvedLogin: SecretProviderService["withResolvedLogin"] = (req, use) =>
			Effect.gen(function* () {
				const record = yield* lookupHandle(req.handle);
				yield* checkPermissions(record, req);
				const meta = record.meta;
				const adapter = adapterByProvider.get(meta.provider);
				if (!adapter?.resolveLogin) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "unavailable",
							message: `Provider '${meta.provider}' does not support login resolution`,
						}),
					);
				}
				// invariant(03-host-broker §178): bracket login secret lifetime with acquireUseRelease
				return yield* Effect.acquireUseRelease(
					adapter.resolveLogin(meta.vaultId, meta.itemId),
					(resolved) =>
						Effect.gen(function* () {
							yield* registerRedaction(meta.handle, resolved.password);
							return yield* use(
								{
									username: Redacted.make(resolved.username),
									password: Redacted.make(resolved.password),
									hasTotp: resolved.hasTotp,
								},
								meta,
							);
						}),
					(resolved) =>
						Effect.sync(() => {
							zeroize(resolved.username);
							zeroize(resolved.password);
						}),
				);
			});

		const withResolvedCard: SecretProviderService["withResolvedCard"] = (req, use) =>
			Effect.gen(function* () {
				const record = yield* lookupHandle(req.handle);
				yield* checkPermissions(record, req);
				const meta = record.meta;
				const adapter = adapterByProvider.get(meta.provider);
				if (!adapter?.resolveCard) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "unavailable",
							message: `Provider '${meta.provider}' does not support card resolution`,
						}),
					);
				}
				// invariant(03-host-broker §178): bracket card secret lifetime with acquireUseRelease
				return yield* Effect.acquireUseRelease(
					adapter.resolveCard(meta.vaultId, meta.itemId),
					(card) =>
						Effect.gen(function* () {
							yield* registerRedaction(meta.handle, card.number);
							yield* registerRedaction(meta.handle, card.cvc);
							return yield* use(
								{
									number: Redacted.make(card.number),
									expMonth: Redacted.make(card.expMonth),
									expYear: Redacted.make(card.expYear),
									cvc: Redacted.make(card.cvc),
									...(card.holder ? { holder: Redacted.make(card.holder) } : {}),
									...(card.postalCode ? { postalCode: Redacted.make(card.postalCode) } : {}),
									...(card.brand !== undefined ? { brand: card.brand } : {}),
									...(card.last4 !== undefined ? { last4: card.last4 } : {}),
								},
								meta,
							);
						}),
					(card) =>
						Effect.sync(() => {
							zeroize(card.number);
							zeroize(card.expMonth);
							zeroize(card.expYear);
							zeroize(card.cvc);
							if (card.holder) zeroize(card.holder);
							if (card.postalCode) zeroize(card.postalCode);
						}),
				);
			});

		const handleForName: SecretProviderService["handleForName"] = (name, _purpose, threadId) =>
			Effect.gen(function* () {
				const items = yield* listMetadata({
					query: name,
					...(threadId !== undefined ? { threadId } : {}),
				});
				const exact = items.find((i) => i.title.toLowerCase() === name.toLowerCase());
				if (exact) return exact.handle;
				if (items.length === 1 && items[0]) return items[0].handle;
				if (items.length > 1) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "ambiguous",
							message: `Multiple secrets matched name '${name}'`,
						}),
					);
				}
				return yield* Effect.fail(
					new SecretProviderError({
						code: "no_item",
						message: `No secret found with name '${name}'`,
					}),
				);
			});

		const storeVaultSecret: SecretProviderService["storeVaultSecret"] = (input) =>
			Effect.gen(function* () {
				const scope: SecretScope =
					input.ownerThreadId !== undefined
						? "thread"
						: input.scope === "account"
							? "account"
							: yield* Effect.fail(
									new SecretProviderError({
										code: "permission_denied",
										message: "Vault secret must specify ownerThreadId or explicit scope 'account'",
									}),
								);
				if (scope === "thread" && !input.ownerThreadId) {
					return yield* Effect.fail(
						new SecretProviderError({
							code: "permission_denied",
							message: "Thread-scoped vault secret requires ownerThreadId",
						}),
					);
				}
				const ownerThreadId = scope === "thread" ? input.ownerThreadId : undefined;
				const itemId = input.itemId ?? input.name;
				const handle = makeSecretHandleId("hudson_vault", "hudson_vault", itemId);
				const sealedValue = yield* Effect.tryPromise({
					try: () => sealCustodyBytes(options.masterKey, `vault:${itemId}:value`, input.value),
					catch: (cause) =>
						new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
				});
				const sealedUsername =
					input.username !== undefined
						? yield* Effect.tryPromise({
								try: async () => {
									const u = encodeSecretBytes(input.username as string);
									try {
										return await sealCustodyBytes(options.masterKey, `vault:${itemId}:username`, u);
									} finally {
										zeroize(u);
									}
								},
								catch: (cause) =>
									new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
							})
						: undefined;
				const sealedTotp =
					input.totp !== undefined
						? yield* Effect.tryPromise({
								try: async () => {
									const t = encodeSecretBytes(input.totp as string);
									try {
										return await sealCustodyBytes(options.masterKey, `vault:${itemId}:totp`, t);
									} finally {
										zeroize(t);
									}
								},
								catch: (cause) =>
									new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
							})
						: undefined;
				const sealedCard =
					input.card !== undefined
						? yield* Effect.tryPromise({
								try: async () => {
									const c = encodeSecretBytes(JSON.stringify(input.card));
									try {
										return await sealCustodyBytes(options.masterKey, `vault:${itemId}:card`, c);
									} finally {
										zeroize(c);
									}
								},
								catch: (cause) =>
									new SecretProviderError({ code: "unavailable", message: String(cause), cause }),
							})
						: undefined;

				const cardHint =
					input.card !== undefined
						? {
								...(input.card.brand !== undefined ? { brand: input.card.brand } : {}),
								last4: input.card.last4 ?? input.card.number.slice(-4),
								exp: `${input.card.expMonth}/${input.card.expYear}`,
							}
						: undefined;
				const fieldLabels = ["password", ...(input.username ? ["username"] : [])];
				const maskedHint =
					input.username !== undefined ? maskUsernameHint(input.username) : undefined;
				const entry: SecretMetadataEntry = {
					provider: "hudson_vault",
					vaultId: "hudson_vault",
					vaultName: "Hudson Vault",
					itemId,
					title: input.name,
					category: input.category,
					origins: [...input.origins],
					...(maskedHint !== undefined ? { usernameHint: maskedHint } : {}),
					...(cardHint !== undefined ? { cardHint } : {}),
					hasTotp: input.totp !== undefined,
					fieldLabels,
					tags: [],
					scope,
					...(ownerThreadId !== undefined ? { ownerThreadId } : {}),
				};
				const nowMs = yield* Clock.currentTimeMillis;
				const summary: BpSecretMatchSummary = {
					handle,
					provider: "hudson_vault",
					vaultId: "hudson_vault",
					vaultName: "Hudson Vault",
					itemId,
					title: entry.title,
					category: entry.category,
					origins: [...entry.origins],
					...(entry.usernameHint !== undefined ? { usernameHint: entry.usernameHint } : {}),
					...(cardHint !== undefined ? { cardHint } : {}),
					hasTotp: entry.hasTotp,
					fieldLabels,
					tags: [],
				};

				yield* ledger
					.withTx((db) => {
						db.query(
							`INSERT INTO broker_vault_secret (
								item_id, handle, title, category, scope, owner_thread_id, origins_json,
								username_hint, card_hint_json, has_totp, field_labels_json, tags_json,
								sealed_value, sealed_username, sealed_totp, sealed_card, created_at, updated_at
							) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(item_id) DO UPDATE SET
								handle = excluded.handle,
								title = excluded.title,
								category = excluded.category,
								scope = excluded.scope,
								owner_thread_id = excluded.owner_thread_id,
								origins_json = excluded.origins_json,
								username_hint = excluded.username_hint,
								card_hint_json = excluded.card_hint_json,
								has_totp = excluded.has_totp,
								field_labels_json = excluded.field_labels_json,
								tags_json = excluded.tags_json,
								sealed_value = excluded.sealed_value,
								sealed_username = excluded.sealed_username,
								sealed_totp = excluded.sealed_totp,
								sealed_card = excluded.sealed_card,
								updated_at = excluded.updated_at`,
						).run(
							itemId,
							handle,
							entry.title,
							entry.category,
							scope,
							ownerThreadId ?? null,
							JSON.stringify(entry.origins),
							entry.usernameHint ?? null,
							cardHint ? JSON.stringify(cardHint) : null,
							entry.hasTotp ? 1 : 0,
							JSON.stringify(fieldLabels),
							JSON.stringify([]),
							sealedValue,
							sealedUsername ?? null,
							sealedTotp ?? null,
							sealedCard ?? null,
							nowMs,
							nowMs,
						);
						db.query(
							`INSERT INTO broker_secret_metadata (
								handle, provider, vault_id, vault_name, item_id, title, category, scope, owner_thread_id, origins_json, meta_json, fetched_at
							) VALUES (?, 'hudson_vault', 'hudson_vault', 'Hudson Vault', ?, ?, ?, ?, ?, ?, ?, ?)
							ON CONFLICT(handle) DO UPDATE SET
								title = excluded.title,
								category = excluded.category,
								scope = excluded.scope,
								owner_thread_id = excluded.owner_thread_id,
								origins_json = excluded.origins_json,
								meta_json = excluded.meta_json,
								fetched_at = excluded.fetched_at`,
						).run(
							handle,
							itemId,
							entry.title,
							entry.category,
							scope,
							ownerThreadId ?? null,
							JSON.stringify(entry.origins),
							JSON.stringify(summary),
							nowMs,
						);
						db.query(
							`INSERT INTO broker_secret_refresh (provider, refreshed_at, stale, last_error)
							VALUES ('hudson_vault', ?, 0, NULL)
							ON CONFLICT(provider) DO UPDATE SET refreshed_at = excluded.refreshed_at, stale = 0, last_error = NULL`,
						).run(nowMs);
					})
					.pipe(
						Effect.mapError(
							(err) =>
								new SecretProviderError({
									code: "unavailable",
									message: err.message,
									cause: err,
								}),
						),
					);

				yield* Ref.update(vaultItemsRef, (map) => {
					const next = new Map(map);
					next.set(itemId, {
						entry,
						sealedValue,
						...(sealedUsername !== undefined ? { sealedUsername } : {}),
						...(sealedTotp !== undefined ? { sealedTotp } : {}),
						...(sealedCard !== undefined ? { sealedCard } : {}),
					});
					return next;
				});
				return handle;
			});

		const vaultFailure = (err: { readonly message: string }) =>
			new SecretProviderError({ code: "unavailable", message: err.message, cause: err });
		const deleteVaultSecret: SecretProviderService["deleteVaultSecret"] = (itemId) =>
			Effect.gen(function* () {
				const deleted = yield* ledger
					.withTx((db) => {
						const row = db
							.query<{ handle: string }, [string]>(
								"SELECT handle FROM broker_vault_secret WHERE item_id = ? AND scope = 'account'",
							)
							.get(itemId);
						if (!row) return false;
						db.query("DELETE FROM broker_vault_secret WHERE item_id = ?").run(itemId);
						db.query("DELETE FROM broker_secret_metadata WHERE handle = ?").run(row.handle);
						return true;
					})
					.pipe(Effect.mapError(vaultFailure));
				if (deleted)
					yield* Ref.update(vaultItemsRef, (map) => {
						const next = new Map(map);
						next.delete(itemId);
						return next;
					});
				return deleted;
			});
		const listAccountVaultSecrets: SecretProviderService["listAccountVaultSecrets"] = () =>
			ledger
				.withTx((db) =>
					db
						.query<{ name: string; handle: string; setAt: number; origins: string }, []>(
							"SELECT title AS name, handle, updated_at AS setAt, origins_json AS origins FROM broker_vault_secret WHERE scope = 'account' ORDER BY title",
						)
						.all()
						.map(({ origins, ...item }) => {
							const [origin] = JSON.parse(origins) as readonly string[];
							return origin === undefined ? item : { ...item, origin };
						}),
				)
				.pipe(Effect.mapError(vaultFailure));

		const status: SecretProviderService["status"] = () =>
			Effect.gen(function* () {
				const providers = yield* Effect.forEach(allAdapters, (a) => a.status(), {
					concurrency: "unbounded",
				});
				const states = providers.map((p) => p.state);
				const overall: SecretProviderState = states.includes("ready")
					? "ready"
					: (states.find(
							(s) => s === "vault_locked" || s === "auth_denied" || s === "rate_limited",
						) ?? "unconfigured");
				return {
					state: overall,
					providers,
					allowedVaults: [...(allowedVaults() ?? [])],
				};
			});

		const ownerProviders: SecretProviderService["ownerProviders"] = () =>
			Effect.forEach(
				allAdapters,
				(adapter) =>
					Effect.map(adapter.status(), (current): OwnerSecretProviderRow => {
						const refreshed = ledger.db
							.query<{ refreshed_at: number; stale: number; last_error: string | null }, [string]>(
								"SELECT refreshed_at, stale, last_error FROM broker_secret_refresh WHERE provider = ?",
							)
							.get(adapter.provider);
						const failed =
							current.state === "ready" && refreshed?.stale === 1 && refreshed.last_error !== null;
						const onePasswordRow = adapter.provider !== "hudson_vault";
						return {
							provider: adapter.provider,
							state: failed ? "unavailable" : current.state,
							desktopEnabled: onePassword.desktopEnabled,
							...(onePassword.desktopAccount !== undefined &&
							adapter.provider === "1password_desktop"
								? { desktopAccount: onePassword.desktopAccount }
								: {}),
							serviceAccountConfigured: serviceAccountConfigured(),
							allowedVaults: onePasswordRow ? [...(allowedVaults() ?? [])] : [],
							...(refreshed && refreshed.stale === 0
								? { lastRefreshedAt: refreshed.refreshed_at }
								: {}),
							detail: failed ? (refreshed?.last_error ?? current.detail) : current.detail,
						};
					}),
				{ concurrency: "unbounded" },
			);

		const configureOnePassword: SecretProviderService["configureOnePassword"] = (input) =>
			Effect.gen(function* () {
				if (input.desktopEnabled === true && !onePassword.desktopEnabled) {
					const probe = yield* desktopCli.status();
					if (probe.state !== "ready")
						return yield* new SecretProviderError({
							code: "unavailable",
							message: `1Password desktop integration needs the 1Password CLI (op) on this host with the desktop app's CLI integration turned on: ${probe.detail}`,
						});
				}
				const next = {
					desktopEnabled: input.desktopEnabled ?? onePassword.desktopEnabled,
					...(input.desktopAccount === null || input.desktopAccount?.trim() === ""
						? {}
						: input.desktopAccount !== undefined
							? { desktopAccount: input.desktopAccount.trim() }
							: onePassword.desktopAccount !== undefined
								? { desktopAccount: onePassword.desktopAccount }
								: {}),
					allowedVaults: [
						...new Set(
							(input.allowedVaults ?? onePassword.allowedVaults)
								.map((vault) => vault.trim())
								.filter(Boolean),
						),
					],
				};
				const token =
					typeof input.serviceAccountToken === "string"
						? encodeSecretBytes(input.serviceAccountToken.trim())
						: undefined;
				const sealed =
					token === undefined
						? undefined
						: yield* Effect.tryPromise({
								try: () => sealCustodyBytes(options.masterKey, ONE_PASSWORD_TOKEN, token),
								catch: (cause) =>
									new SecretProviderError({
										code: "unavailable",
										message: "The 1Password service account token could not be sealed.",
										cause,
									}),
							}).pipe(Effect.ensuring(Effect.sync(() => zeroize(token))));
				yield* ledger
					.withTx((db) => {
						const put = db.query(
							"INSERT INTO broker_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
						);
						put.run(ONE_PASSWORD_CONFIG, JSON.stringify(next));
						if (sealed !== undefined) put.run(ONE_PASSWORD_TOKEN, hexEncode(sealed));
						else if (input.serviceAccountToken === null)
							db.query("DELETE FROM broker_meta WHERE key = ?").run(ONE_PASSWORD_TOKEN);
						db.query(
							"UPDATE broker_secret_refresh SET stale = 1, last_error = NULL WHERE provider != 'hudson_vault'",
						).run();
					})
					.pipe(
						Effect.mapError(
							(cause) =>
								new SecretProviderError({
									code: "unavailable",
									message: "The 1Password settings could not be saved.",
									cause,
								}),
						),
					);
				onePassword = next;
				return { configured: next.desktopEnabled || serviceAccountConfigured() };
			});

		return {
			ownerProviders,
			configureOnePassword,
			status,
			refreshMetadata,
			listMetadata,
			handleForName,
			withResolvedSecret,
			withResolvedLogin,
			withResolvedCard,
			storeVaultSecret,
			deleteVaultSecret,
			listAccountVaultSecrets,
		} satisfies SecretProviderService;
	});
}
