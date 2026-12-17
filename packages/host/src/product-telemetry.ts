import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Timing, type TimingService } from "@hudson/shared/timing";
import { atomicPublishSync } from "@hudson/store/fs";
import { runningBuildId } from "@hudson/telemetry/crash-record";
import {
	type CrashReportTarget,
	makeProductTelemetry,
	type ProductArch,
	type ProductOs,
	type ProductStorage,
} from "@hudson/telemetry/product";
import { Redactor, type RedactorService } from "@hudson/telemetry/redact";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

const DAY_MS = 86_400_000;
const STORAGE_FILE = "product-telemetry.json";
const CRASH_FILE = /^(\d+)\.[0-9a-f]{32}-(?:runner|daemon|broker|cli)\.json$/u;

type ProductTelemetry = Effect.Success<ReturnType<typeof makeProductTelemetry>>;

interface ProductChoice {
	readonly usage: boolean;
	readonly crashes: boolean;
	readonly origin: string | undefined;
}

function productChoice(settings: Readonly<Record<string, unknown>>): ProductChoice {
	const raw = settings["telemetry.product.origin"];
	const url = typeof raw === "string" && raw !== "" ? URL.parse(raw) : null;
	return {
		usage: settings["telemetry.product.usage"] === true,
		crashes: settings["telemetry.product.crashes"] === true,
		origin:
			url && (url.protocol === "https:" || url.protocol === "http:") && !url.username
				? url.origin
				: undefined,
	};
}

function fileProductStorage(home: string): ProductStorage {
	const path = join(home, STORAGE_FILE);
	const read = (): Record<string, string> => {
		try {
			const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
			if (parsed === null || typeof parsed !== "object") return {};
			return Object.fromEntries(
				Object.entries(parsed).filter(
					(entry): entry is [string, string] => typeof entry[1] === "string",
				),
			);
		} catch {
			return {};
		}
	};
	const write = (items: Record<string, string>) => {
		if (Object.keys(items).length === 0) rmSync(path, { force: true });
		else atomicPublishSync(path, JSON.stringify(items), home);
	};
	return {
		getItem: (key) => read()[key] ?? null,
		setItem: (key, value) => write({ ...read(), [key]: value }),
		removeItem: (key) => {
			const items = read();
			if (!(key in items)) return;
			delete items[key];
			write(items);
		},
	};
}

const productOs = (): ProductOs | undefined =>
	process.platform === "darwin"
		? "macos"
		: process.platform === "linux"
			? "linux"
			: process.platform === "win32"
				? "windows"
				: undefined;

const productArch = (): ProductArch | undefined =>
	process.arch === "arm64" || process.arch === "x64" ? process.arch : undefined;

function recentCrashRecords(home: string, nowMs: number) {
	const directory = join(home, "crashes");
	let names: string[];
	try {
		names = readdirSync(directory);
	} catch {
		return [];
	}
	const records: { readonly name: string; readonly buildId: string; readonly stderr: string }[] =
		[];
	for (const name of names.sort()) {
		const match = CRASH_FILE.exec(name);
		if (!match || Number(match[1]) < nowMs - DAY_MS) continue;
		try {
			const parsed: unknown = JSON.parse(readFileSync(join(directory, name), "utf8"));
			if (
				parsed !== null &&
				typeof parsed === "object" &&
				"buildId" in parsed &&
				typeof parsed.buildId === "string" &&
				"stderr" in parsed &&
				typeof parsed.stderr === "string"
			)
				records.push({ name, buildId: parsed.buildId, stderr: parsed.stderr });
		} catch {}
	}
	return records;
}

export function startHostProductTelemetry(input: {
	readonly home: string;
	readonly version: string;
	readonly settings: Effect.Effect<Record<string, unknown>>;
	readonly redactor: RedactorService;
	readonly timing?: TimingService | undefined;
	readonly onChange?: (choice: ProductChoice) => void;
}): Effect.Effect<void, never, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const storage = fileProductStorage(input.home);
		const buildId = runningBuildId();
		const os = productOs();
		const arch = productArch();
		let current:
			| {
					readonly key: string;
					readonly scope: Scope.Closeable;
					readonly product: ProductTelemetry;
			  }
			| undefined;

		const instance = (origin: string | undefined) =>
			Effect.gen(function* () {
				const key = origin ?? "";
				if (current?.key === key) return current.product;
				if (current) yield* Scope.close(current.scope, Exit.void);
				current = undefined;
				const child = yield* Scope.fork(scope);
				const make = makeProductTelemetry({
					storage,
					...(origin !== undefined ? { endpoint: new URL("/v1/batches", origin).href } : {}),
				}).pipe(Scope.provide(child), Effect.provideService(Redactor, input.redactor));
				const product = yield* input.timing
					? make.pipe(Effect.provideService(Timing, input.timing))
					: make;
				current = { key, scope: child, product };
				return product;
			});

		let previous = "";
		const sync = Effect.gen(function* () {
			const choice = productChoice(yield* input.settings);
			const signature = JSON.stringify(choice);
			if (signature !== previous) {
				previous = signature;
				input.onChange?.(choice);
			}
			const product = yield* instance(choice.origin);
			const consent = product.consent();
			if (consent.usage !== choice.usage || consent.crashes !== choice.crashes)
				yield* product.setConsent({ usage: choice.usage, crashes: choice.crashes });
			if (os === undefined || arch === undefined) return;
			const nowMs = input.timing ? input.timing.wallMs() : yield* Clock.currentTimeMillis;
			if (choice.usage)
				yield* product.observe(
					{
						kind: "active_install",
						fields: {
							appVersion: input.version,
							runnerVersion: input.version,
							os,
							arch,
							crashCountsObserved: choice.crashes,
						},
					},
					`active_install:${Math.floor(nowMs / DAY_MS)}`,
				);
			if (!choice.crashes) return;
			for (const record of recentCrashRecords(input.home, nowMs)) {
				if (record.buildId !== buildId) continue;
				const report = product.formatCrashReport({
					buildId: input.version,
					os,
					arch,
					target: `bun-${process.platform}-${process.arch}` as CrashReportTarget,
					stack: record.stderr,
				});
				if (report) yield* product.observe(report, `crash_report:${record.name}`);
			}
		});

		yield* Effect.forkIn(
			Effect.forever(sync.pipe(Effect.ignore, Effect.andThen(Effect.sleep(5_000)))),
			scope,
		);
	});
}
