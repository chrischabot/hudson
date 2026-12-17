import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";

const FLY_DEFAULT_ENDPOINT = "https://api.machines.dev";
export const FLY_WORKSPACE = "/workspace";

interface FlyOwner {
	readonly key: "hudson_sandbox" | "hudson_container";
	readonly value: string;
}

export interface FlyAccess {
	readonly endpoint: string;
	readonly token: string;
	readonly app: string;
}

const Ident = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/u));

const FlyMachine = Schema.Struct({
	id: Ident,
	name: Schema.String,
	state: Schema.String,
	region: Schema.String,
	config: Schema.Struct({
		metadata: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		guest: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
	}),
});
type FlyMachine = typeof FlyMachine.Type;

const FlyVolume = Schema.Struct({
	id: Ident,
	name: Schema.String,
	region: Schema.String,
	state: Schema.String,
	attached_machine_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const FlyExecResult = Schema.Struct({
	exit_code: Schema.Int,
	stdout: Schema.optionalKey(Schema.NullOr(Schema.String)),
	stderr: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export const flyApp = (hostId: string) => `hudson-${hostId.replace(/^host_/u, "").toLowerCase()}`;

export const flyEndpoint = (value: unknown): string => {
	if (typeof value !== "string" || value.length === 0) return FLY_DEFAULT_ENDPOINT;
	const url = URL.parse(value);
	const loopback = url && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
	return url && (url.protocol === "https:" || (url.protocol === "http:" && loopback))
		? url.origin
		: FLY_DEFAULT_ENDPOINT;
};

const failure = (status: number, method: string, path: string) =>
	new HostCallError({
		code:
			status === 401 || status === 403
				? "not_authorised"
				: status === 404
					? "not_found"
					: status === 409
						? "conflict"
						: status === 400 || status === 422
							? "invalid"
							: "unavailable",
		message: `Fly Machines ${method} ${path.split("?")[0]} answered HTTP ${status}`,
		details: { provider: "fly", status },
	});

const decode =
	<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
	(value: unknown): Effect.Effect<S["Type"], HostCallError> =>
		Schema.decodeUnknownEffect(schema)(value).pipe(
			Effect.mapError(
				(error) =>
					new HostCallError({
						code: "incompatible",
						message: `Fly Machines answered an unexpected shape: ${error.message}`,
					}),
			),
		) as Effect.Effect<S["Type"], HostCallError>;

export class FlyMachines {
	readonly #access: FlyAccess;

	constructor(access: FlyAccess) {
		this.#access = access;
	}

	get app(): string {
		return this.#access.app;
	}

	#call(
		method: "GET" | "POST" | "DELETE",
		part: string,
		body?: unknown,
	): Effect.Effect<unknown, HostCallError> {
		const path = part.startsWith("/v1/apps") ? part : `/v1/apps/${this.#access.app}${part}`;
		const token = this.#access.token;
		return Effect.tryPromise({
			try: async (signal) => {
				const response = await fetch(new URL(path, this.#access.endpoint), {
					method,
					headers: {
						authorization: token.startsWith("FlyV1 ") ? token : `Bearer ${token}`,
						...(body === undefined ? {} : { "content-type": "application/json" }),
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					redirect: "error",
					signal,
				});
				if (!response.ok) {
					await response.body?.cancel();
					throw failure(response.status, method, path);
				}
				const text = await response.text();
				return text.length === 0 ? {} : (JSON.parse(text) as unknown);
			},
			catch: (error) =>
				error instanceof HostCallError
					? error
					: new HostCallError({
							code: "unavailable",
							message: `Fly Machines is unreachable: ${error instanceof Error ? error.message : String(error)}`,
							details: { provider: "fly" },
						}),
		});
	}

	ensureApp(org: string): Effect.Effect<void, HostCallError> {
		return this.#call("GET", "").pipe(
			Effect.catchIf(
				(error) => error.code === "not_found",
				() =>
					this.#call("POST", "/v1/apps", { app_name: this.#access.app, org_slug: org }).pipe(
						Effect.catchIf(
							(error) => error.code === "conflict",
							() => Effect.void,
						),
					),
			),
			Effect.asVoid,
		);
	}

	machine(id: string): Effect.Effect<FlyMachine, HostCallError> {
		return this.#call("GET", `/machines/${id}`).pipe(Effect.flatMap(decode(FlyMachine)));
	}

	machines(owner: FlyOwner): Effect.Effect<readonly FlyMachine[], HostCallError> {
		return this.#call("GET", `/machines?metadata.${owner.key}=${owner.value}`).pipe(
			Effect.flatMap(decode(Schema.Array(FlyMachine))),
			Effect.map((all) =>
				all.filter(
					(m) => m.config.metadata?.[owner.key] === owner.value && m.state !== "destroyed",
				),
			),
		);
	}

	volumes(): Effect.Effect<readonly (typeof FlyVolume.Type)[], HostCallError> {
		return this.#call("GET", "/volumes").pipe(
			Effect.flatMap(decode(Schema.Array(FlyVolume))),
			Effect.map((all) => all.filter((v) => v.state !== "destroyed")),
		);
	}

	ensurePublicAddress(): Effect.Effect<void, HostCallError> {
		return this.#call("GET", "/ip_assignments").pipe(
			Effect.flatMap(
				decode(Schema.Struct({ ips: Schema.Array(Schema.Struct({ ip: Schema.String })) })),
			),
			Effect.flatMap((listed) =>
				listed.ips.length > 0
					? Effect.void
					: this.#call("POST", "/ip_assignments", { type: "shared_v4" }),
			),
			Effect.asVoid,
		);
	}

	provision(input: {
		readonly owner: FlyOwner;
		readonly volume: string;
		readonly mount: string;
		readonly image: string;
		readonly region: string;
		readonly cpu: number;
		readonly memoryMb: number;
		readonly diskGb: number;
		readonly command: readonly string[];
		readonly env?: Readonly<Record<string, string>>;
		readonly services?: readonly unknown[];
		readonly restart: "no" | "always";
	}): Effect.Effect<{ readonly machine: string; readonly volume: string }, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			const [found] = yield* self.machines(input.owner);
			const disk =
				(yield* self.volumes()).find((v) => v.name === input.volume) ??
				(yield* self
					.#call("POST", "/volumes", {
						name: input.volume,
						region: input.region,
						size_gb: input.diskGb,
						encrypted: true,
					})
					.pipe(Effect.flatMap(decode(FlyVolume))));
			const machine =
				found ??
				(yield* self
					.#call("POST", "/machines", {
						name: `${input.owner.value.slice(0, 3)}-${input.owner.value.slice(4).toLowerCase()}`,
						region: input.region,
						config: {
							image: input.image,
							guest: { cpu_kind: "shared", cpus: input.cpu, memory_mb: input.memoryMb },
							mounts: [{ volume: disk.id, path: input.mount }],
							init: { exec: [...input.command] },
							metadata: { [input.owner.key]: input.owner.value },
							restart: { policy: input.restart },
							...(input.env === undefined ? {} : { env: input.env }),
							...(input.services === undefined ? {} : { services: input.services }),
						},
					})
					.pipe(Effect.flatMap(decode(FlyMachine))));
			yield* self.wait(machine.id, "started");
			return { machine: machine.id, volume: disk.id };
		});
	}

	wait(id: string, state: "started" | "stopped" | "suspended"): Effect.Effect<void, HostCallError> {
		return this.machine(id).pipe(
			Effect.flatMap((m) =>
				m.state === state
					? Effect.void
					: this.#call("GET", `/machines/${id}/wait?state=${state}&timeout=60`),
			),
			Effect.asVoid,
		);
	}

	suspend(id: string): Effect.Effect<void, HostCallError> {
		return this.machine(id).pipe(
			Effect.flatMap((m) =>
				m.state === "suspended"
					? Effect.void
					: this.#call("POST", `/machines/${id}/suspend`).pipe(
							Effect.andThen(this.wait(id, "suspended")),
						),
			),
		);
	}

	stop(id: string): Effect.Effect<void, HostCallError> {
		return this.machine(id).pipe(
			Effect.flatMap((m) =>
				m.state === "stopped"
					? Effect.void
					: this.#call("POST", `/machines/${id}/stop`).pipe(
							Effect.andThen(this.wait(id, "stopped")),
						),
			),
		);
	}

	start(
		id: string,
		resize?: { readonly cpu: number; readonly memoryMb: number },
	): Effect.Effect<void, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			const raw = yield* self.#call("GET", `/machines/${id}`);
			const current = yield* decode(FlyMachine)(raw);
			if (resize)
				yield* self.#call("POST", `/machines/${id}`, {
					config: {
						...(raw as { readonly config: Record<string, unknown> }).config,
						guest: { cpu_kind: "shared", cpus: resize.cpu, memory_mb: resize.memoryMb },
					},
				});
			else if (current.state !== "started") yield* self.#call("POST", `/machines/${id}/start`);
			yield* self.wait(id, "started");
		});
	}

	remove(id: string): Effect.Effect<void, HostCallError> {
		return this.#call("DELETE", `/machines/${id}?force=true`).pipe(
			Effect.catchIf(
				(error) => error.code === "not_found",
				() => Effect.void,
			),
			Effect.asVoid,
		);
	}

	removeVolumes(names: readonly string[]): Effect.Effect<void, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			for (const volume of (yield* self.volumes()).filter((v) => names.includes(v.name)))
				yield* self.#call("DELETE", `/volumes/${volume.id}`).pipe(
					Effect.catchIf(
						(error) => error.code === "not_found",
						() => Effect.void,
					),
				);
		}).pipe(
			Effect.catchIf(
				(error) => error.code === "not_found",
				() => Effect.void,
			),
		);
	}

	destroy(owner: FlyOwner, volume: string): Effect.Effect<void, HostCallError> {
		const self = this;
		return Effect.gen(function* () {
			for (const machine of yield* self.machines(owner)) yield* self.remove(machine.id);
			yield* self.removeVolumes([volume]);
		}).pipe(
			Effect.catchIf(
				(error) => error.code === "not_found",
				() => Effect.void,
			),
		);
	}

	exec(
		machine: string,
		command: readonly string[],
		options: { readonly stdin?: string; readonly timeoutMs?: number } = {},
	): Effect.Effect<
		{ readonly exitCode: number; readonly stdout: string; readonly stderr: string },
		HostCallError
	> {
		return this.#call("POST", `/machines/${machine}/exec`, {
			command,
			timeout: Math.min(600, Math.max(1, Math.ceil((options.timeoutMs ?? 600_000) / 1000))),
			...(options.stdin === undefined ? {} : { stdin: options.stdin }),
		}).pipe(
			Effect.flatMap(decode(FlyExecResult)),
			Effect.map((out) => ({
				exitCode: out.exit_code,
				stdout: out.stdout ?? "",
				stderr: out.stderr ?? "",
			})),
		);
	}
}

export const FLY_REGION_MARKUP: Readonly<Record<string, number>> = {
	ams: 1.038461538,
	arn: 1.038461538,
	cdg: 1.134615385,
	dfw: 1.25,
	ewr: 1,
	fra: 1.153846154,
	gru: 1.615384615,
	iad: 1,
	jnb: 1.302884615,
	lax: 1.199519231,
	lhr: 1.134615385,
	nrt: 1.307692308,
	ord: 1.25,
	sin: 1.269230769,
	sjc: 1.192307692,
	syd: 1.269230769,
	yyz: 1.115384615,
};

export const FLY_SIZES: readonly { readonly cpu: number; readonly memoryMb: number }[] = [
	1, 2, 4, 6, 8,
].flatMap((cpu) => [256, 512, 1024, 2048].map((m) => ({ cpu, memoryMb: m * cpu })));

// external(https://fly.io/docs/about/pricing/): shared-cpu per-second rates and the 15 cents per GB-month volume price, read 2026-11-19.
export const flyDailyQuote = (
	size: { readonly cpu: number; readonly memoryMb: number; readonly diskGb?: number },
	region: string,
) => {
	const markup = FLY_REGION_MARKUP[region];
	if (
		markup === undefined ||
		!FLY_SIZES.some((s) => s.cpu === size.cpu && s.memoryMb === size.memoryMb)
	)
		return null;
	const perSecond =
		size.cpu * 0.0000008465 + (size.memoryMb / 1024 - size.cpu * 0.25) * 0.000002316;
	const volume = ((size.diskGb ?? 1) * 0.15) / 30;
	return { minor: Math.round((86_400 * perSecond * markup + volume) * 100), currency: "USD" };
};
