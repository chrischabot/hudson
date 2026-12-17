import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { InferenceProfileId, ThreadId } from "@hudson/protocol/ids";
import {
	PROVIDER_LIFETIMES,
	SANDBOX_PROVIDERS,
	type SandboxProvider,
} from "@hudson/protocol/keeper";
import type { SspParams } from "@hudson/protocol/ssp";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { asRecord, generateDaemonUlid, mapStoreErr } from "../call-support.ts";
import {
	acceptGuestEnrolment,
	type ContainerRow,
	type ContainerSpec,
	containerJournal,
	GUEST_ENROLMENT_KEY,
	GUEST_PARENT_FILE,
	type GuestParentPin,
	isQualifiedContainerImage,
	REGISTERED_SANDBOX_PROVIDERS,
	type SandboxRow,
	type SignedContainerEnrollment,
	sandboxEngineFor,
	type ToolsRoute,
	toolsSocketPath,
	unregisteredSandboxProvider,
} from "../environments.ts";
import { HostCallError, type HostStoreError, type TerminalContainerError } from "../errors.ts";
import { readHostLogs } from "../fleet.ts";
import { guestName } from "../guests.ts";
import { FLY_REGION_MARKUP, FLY_SIZES, flyDailyQuote } from "../sandbox-fly.ts";
import { validProviderKey } from "../sandbox-provider-keys.ts";
import {
	contracted,
	ownerOnly,
	type SspDeps,
	type SspHandler,
	type SspHandlers,
} from "./context.ts";

const invalid = (message: string) => new HostCallError({ code: "invalid", message });
const DISALLOWED_MOUNT_PATH_RE = /[,\0\r\n]/u;

const toCallError = (error: TerminalContainerError | HostStoreError | HostCallError) =>
	error._tag === "TerminalContainerError"
		? new HostCallError({
				code:
					error.code === "engine_unavailable"
						? "unavailable"
						: error.code === "unsupported_feature" || error.code === "image_invalid"
							? "unsupported"
							: "conflict",
				message: error.message,
				details: { engine: error.engine, problem: error.code },
			})
		: mapStoreErr(error);

const text = (value: unknown) =>
	typeof value === "string" && value.length > 0 ? value : undefined;
const positive = (value: unknown) =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
const some = <K extends string, V>(key: K, value: V | undefined) =>
	(value === undefined ? {} : { [key]: value }) as { readonly [P in K]?: V };

const sandboxProvider = (value: unknown) => {
	const provider = text(value) ?? "docker";
	if (!(SANDBOX_PROVIDERS as readonly string[]).includes(provider))
		return Effect.fail(invalid(`Unknown sandbox provider ${provider}`));
	return REGISTERED_SANDBOX_PROVIDERS.includes(provider as SandboxProvider)
		? Effect.succeed(provider as SandboxProvider)
		: Effect.fail(unregisteredSandboxProvider(provider));
};

const imageRef = (params: Record<string, unknown>) => {
	const image = text(params.image);
	const digest = text(params.imageDigest);
	const ref = image?.includes("@") ? image : image && digest ? `${image}@${digest}` : undefined;
	if (ref === undefined || !isQualifiedContainerImage(ref))
		return Effect.fail(
			invalid("A container needs a registry image pinned by digest (image and imageDigest)"),
		);
	return Effect.succeed(ref);
};

const containerSpecFrom = (params: Record<string, unknown>) =>
	Effect.gen(function* () {
		const limits = asRecord(params.limits);
		const options = asRecord(params.options);
		const binds: { source: string; target: string; readOnly?: boolean }[] = [];
		for (const mount of Array.isArray(params.mounts) ? params.mounts : []) {
			const record = asRecord(mount);
			const source = text(record.source);
			const target = text(record.target);
			if (
				(source !== undefined && DISALLOWED_MOUNT_PATH_RE.test(source)) ||
				(target !== undefined && DISALLOWED_MOUNT_PATH_RE.test(target))
			) {
				return yield* invalid("Mount path contains disallowed characters.");
			}
			if (!source || !isAbsolute(source) || !existsSync(source) || !statSync(source).isDirectory())
				return yield* invalid(
					`Mount source must be an existing absolute directory: ${String(source)}`,
				);
			binds.push({
				source,
				target: source,
				...(record.readOnly === true ? { readOnly: true } : {}),
			});
		}
		const spec: Partial<ContainerSpec> = {
			...(binds.length > 0 ? { binds } : {}),
			...(params.network === "none" ? { network: "none" as const } : {}),
			...some("cpu", positive(limits.cpus)),
			...some("memoryMb", positive(limits.memoryMiB)),
			...some("pids", positive(limits.pids)),
			...(options.privileged === true ? { privileged: true } : {}),
			...(options.engineSocket === true ? { dockerSocketMount: true } : {}),
			...(options.sshAgent === true ? { sshAgent: true } : {}),
			...(Array.isArray(options.devices) ? { devices: options.devices.map(String) } : {}),
			...(Array.isArray(options.capabilities)
				? { capabilities: options.capabilities.map(String) }
				: {}),
		};
		return spec;
	});

export const makeEnvironmentsHandlers = (deps: SspDeps): SspHandlers => {
	const { environment, identity, layout, store, telemetry } = deps;
	const { containers, fleet, sandboxes } = environment;

	const hostState = (row: ContainerRow) =>
		Effect.gen(function* () {
			const journal = containerJournal(row);
			const guest = yield* fleet.resolve(guestName(row)).pipe(Effect.option);
			const facts = guest._tag === "Some" ? guest.value.facts : {};
			const exported = yield* environment.guests
				.exports(row.container_host_id)
				.pipe(Effect.orElseSucceed(() => null));
			return {
				containerHostId: row.container_host_id,
				hostId: guest._tag === "Some" ? guest.value.hostId : null,
				enrolment: facts.enrolment ?? null,
				...(typeof facts.enrolmentProblem === "string"
					? { enrolmentProblem: facts.enrolmentProblem }
					: {}),
				...(exported !== null ? { exports: exported } : {}),
				state: row.observed_state,
				name: journal.name,
				engine: row.engine,
				image: row.image_ref,
				epoch: row.epoch,
				desired: row.desired_state,
				...(journal.error !== undefined ? { problem: journal.error } : {}),
			};
		});

	const settled = (row: ContainerRow) =>
		environment.syncGuest(row).pipe(Effect.andThen(hostState(row)));

	const engines = () =>
		Effect.forEach(
			containers.engines.filter((engine) => engine.kind !== "fly"),
			(engine) =>
				engine.probe().pipe(
					Effect.map((facts) => ({
						kind: engine.kind,
						product: facts.product,
						version: facts.version,
						...(facts.apiVersion !== undefined ? { apiVersion: facts.apiVersion } : {}),
						rootless: facts.rootless,
						os: facts.os,
						arch: facts.arch,
						boundary: engine.kind === "apple" ? "vm" : "namespace",
						available: true,
						problems: [] as string[],
					})),
					Effect.catch((error) =>
						Effect.succeed({
							kind: engine.kind,
							product: engine.kind === "apple" ? "Apple container" : "Docker",
							version: "",
							rootless: false,
							os: "",
							arch: "",
							boundary: engine.kind === "apple" ? "vm" : "namespace",
							available: false,
							problems: [error.message],
						}),
					),
				),
		);

	const createContainer = (
		params: Record<string, unknown>,
		reqId: string,
		nowMs: number,
	): Effect.Effect<ContainerRow, HostCallError> =>
		Effect.gen(function* () {
			const name = text(params.name);
			if (!name || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name))
				return yield* invalid("A container host needs a name of letters, digits, '.', '_' or '-'");
			const engine =
				params.engine === "apple" ? "apple" : params.engine === "docker" ? "docker" : undefined;
			if (engine === undefined) return yield* invalid("Choose the docker or apple engine");
			const spec = yield* containerSpecFrom(params);
			return yield* containers
				.create({
					requestId: reqId,
					containerHostId: `cth_${generateDaemonUlid(nowMs)}`,
					name,
					kind: "host",
					engine,
					spec: {
						...spec,
						imageRef: yield* imageRef(params),
						labels: {},
						command: ["hudson", "container-init"],
					},
				})
				.pipe(Effect.mapError(toCallError));
		});

	const containerAction =
		(
			act: (
				id: string,
				params: Record<string, unknown>,
			) => Effect.Effect<ContainerRow, HostCallError>,
		): SspHandler =>
		({ params }) =>
			Effect.gen(function* () {
				const id = text(params.containerHostId);
				if (!id) return yield* invalid("containerHostId is required");
				return yield* settled(yield* act(id, params));
			});

	const guardThreads = (id: string, params: Record<string, unknown>) =>
		Effect.gen(function* () {
			if (params.threads === "discard") return;
			const guest = yield* fleet.resolve(id).pipe(Effect.option);
			if (guest._tag === "None" || guest.value.state !== "ready") return;
			const listed = yield* fleet.call(id, "thread.list", { limit: 1 }).pipe(Effect.option);
			if (
				listed._tag === "Some" &&
				Array.isArray(listed.value.threads) &&
				listed.value.threads.length > 0
			)
				return yield* new HostCallError({
					code: "conflict",
					message: `Container host ${id} still holds threads; move them out or pass threads: "discard"`,
				});
		});

	const sandboxView = (row: SandboxRow) => ({
		sandboxId: row.sandbox_id,
		threadId: row.thread_id || null,
		provider: row.provider,
		custody: row.custody,
		state: row.state,
		substate: row.substate,
		epoch: row.epoch,
		updatedMs: row.updated_ms,
	});

	const sandboxAction =
		(
			act: (
				id: string,
			) => Effect.Effect<SandboxRow, TerminalContainerError | HostStoreError | HostCallError>,
		): SspHandler =>
		({ params }) =>
			Effect.gen(function* () {
				const id = text(params.sandboxId);
				if (!id) return yield* invalid("sandboxId is required");
				return sandboxView(yield* act(id).pipe(Effect.mapError(toCallError)));
			});

	const guestRow = (row: SandboxRow) =>
		store.read((tx) =>
			row.custody === "host_kept" && row.provider_handle
				? tx.get<ContainerRow>(
						"SELECT * FROM containers WHERE container_host_id = ?",
						row.provider_handle,
					)
				: undefined,
		);

	const guestSettled = (
		id: string,
		act: Effect.Effect<SandboxRow, TerminalContainerError | HostStoreError | HostCallError>,
		exportFirst = false,
	) =>
		Effect.gen(function* () {
			const before = yield* guestRow(yield* sandboxes.row(id));
			if (exportFirst && before?.observed_state === "running")
				yield* environment.guests.quiesce(before, "wait");
			const row = yield* act;
			const after = yield* guestRow(row);
			if (after) yield* environment.syncGuest(after);
			return row;
		});

	const startSandboxHost = (params: Record<string, unknown>, reqId: string, nowMs: number) =>
		Effect.gen(function* () {
			const provider = yield* sandboxProvider(params.provider);
			const sandboxId = `sbx_${generateDaemonUlid(nowMs)}`;
			const row = yield* sandboxes
				.create({
					requestId: reqId,
					sandboxId,
					threadId: "",
					provider,
					mode: "host",
					imageRef: yield* imageRef(params),
					workspace: null,
					...some("cpu", positive(params.cpu)),
					...some("memoryMb", positive(params.memoryMb)),
					...some("diskGb", positive(params.diskGb)),
					...some("region", text(params.region)),
				})
				.pipe(Effect.mapError(toCallError));
			const container = yield* containers
				.row(row.provider_handle ?? "")
				.pipe(Effect.mapError(toCallError));
			yield* environment.syncGuest(container);
			return sandboxView(row);
		});

	const hostAdd: SspHandler = ({ params, reqId, nowMs }) =>
		Effect.gen(function* () {
			if (params.mode === "ssh") {
				const alias = text(params.alias);
				if (!alias) return yield* invalid("An SSH host needs an alias");
				const port = params.port;
				return yield* fleet.addSsh({
					alias,
					...some("hostname", text(params.hostname)),
					...some("user", text(params.user)),
					...some("port", typeof port === "number" ? port : undefined),
					...some("identityFile", text(params.identityFile)),
				});
			}
			if (params.mode === "container") {
				const { mode: _mode, ...rest } = params;
				const row = yield* createContainer(rest, reqId, nowMs);
				return { ...(yield* settled(row)), name: containerJournal(row).name };
			}
			if (params.mode === "sandbox") {
				const { mode: _mode, ...rest } = params;
				return yield* startSandboxHost(rest, reqId, nowMs);
			}
			return yield* invalid("Add a host over ssh, as a container or as a sandbox");
		});

	const hostDetail: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const ref = text(params.host);
			if (!ref || ref === identity.hostId || ref === "local")
				return {
					name: "local",
					mode: "local",
					hostId: identity.hostId,
					state: "ready",
					facts: {
						principalId: identity.principalId,
						version: deps.version,
						platform: process.platform,
						arch: process.arch,
						homePath: layout.home,
					},
				};
			const host = yield* fleet.resolve(ref);
			const facts = yield* fleet.call(ref, "host.facts", {}, 20_000).pipe(Effect.option);
			const status = yield* fleet.call(ref, "host.status", {}, 20_000).pipe(Effect.option);
			if (facts._tag === "None" && host.state === "ready")
				yield* fleet.setState(host.name, "unreachable");
			return {
				...host,
				state:
					facts._tag === "Some" ? "ready" : host.state === "ready" ? "unreachable" : host.state,
				facts: { ...host.facts, ...(facts._tag === "Some" ? facts.value : {}) },
				...(status._tag === "Some"
					? {
							activeRunners: status.value.activeRunners ?? 0,
							suspensions: status.value.suspensions ?? [],
						}
					: {}),
			};
		});

	const hostLogs: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const limit =
				typeof params.limit === "number" && Number.isSafeInteger(params.limit)
					? Math.max(1, Math.min(2_000, params.limit))
					: 200;
			const threadId = text(params.threadId);
			const ref = text(params.hostId);
			if (ref && ref !== identity.hostId && ref !== "local")
				return {
					...(yield* fleet.call(ref, "host.logs", { limit, ...(threadId ? { threadId } : {}) })),
					route: (yield* fleet.resolve(ref)).name,
				};
			return {
				hostId: identity.hostId,
				lines: yield* readHostLogs(telemetry.log, { limit, ...(threadId ? { threadId } : {}) }),
			};
		});

	const environmentList: SspHandler = () =>
		Effect.gen(function* () {
			const rows = yield* containers.list().pipe(Effect.mapError(mapStoreErr));
			return {
				modes: environment.modes,
				engines: yield* engines(),
				containers: yield* Effect.forEach(rows, hostState),
				sandboxes: (yield* sandboxes.list().pipe(Effect.mapError(mapStoreErr))).map(sandboxView),
				hosts: yield* fleet.list(),
			};
		});

	const sandboxPreflight: SspHandler = ({ params }) =>
		Effect.gen(function* () {
			const spec = asRecord(params.spec);
			const provider = (text(spec.provider) ?? "docker") as SandboxProvider;
			if (!(SANDBOX_PROVIDERS as readonly string[]).includes(provider))
				return yield* invalid(`Unknown sandbox provider ${provider}`);
			const lifetime = PROVIDER_LIFETIMES[provider];
			const engineKind = sandboxEngineFor(provider);
			const engineFacts =
				engineKind === undefined
					? undefined
					: (yield* engines()).find((e) => e.kind === engineKind);
			const flyKey = yield* sandboxes.keys.has("fly").pipe(Effect.mapError(mapStoreErr));
			const cpu = positive(spec.cpu) ?? 2;
			const memoryMb = positive(spec.memoryMb) ?? 4096;
			const diskGb = positive(spec.diskGb);
			const region = text(spec.region) ?? "iad";
			const quote = (size: { readonly cpu: number; readonly memoryMb: number }) =>
				provider === "fly"
					? {
							...size,
							...some("diskGb", diskGb),
							costPerDay: flyDailyQuote({ ...size, ...some("diskGb", diskGb) }, region),
							costBasis: "Fly Machines shared CPU list price",
						}
					: { ...size, costPerDay: null, costBasis: "local engine" };
			const refusal = REGISTERED_SANDBOX_PROVIDERS.includes(provider)
				? undefined
				: unregisteredSandboxProvider(provider).message;
			const size = quote({ cpu, memoryMb });
			return {
				keptBy: "host",
				provider,
				providers: [
					...(engineKind !== undefined || provider === "docker"
						? [{ id: "docker", label: "Docker on this host" }]
						: []),
					{ id: "fly", label: "Fly Machines" },
				],
				region: provider === "fly" ? region : null,
				...(provider === "fly" ? { regions: Object.keys(FLY_REGION_MARKUP) } : {}),
				maxSessionMs: lifetime.maxSessionMs,
				ceiling: lifetime.maxSessionMs === null ? "none" : "provider",
				turnover: lifetime.turnover,
				inferenceCustody: "own_session",
				sessionStore: null,
				size,
				sizes:
					provider === "fly" ? FLY_SIZES.map(quote) : [size, quote({ cpu: 4, memoryMb: 8192 })],
				hasProviderKey: provider === "fly" ? flyKey : engineKind !== undefined,
				admission:
					refusal !== undefined
						? "provider_unavailable"
						: provider === "fly"
							? size.costPerDay === null
								? "size_unavailable"
								: flyKey
									? "ready"
									: "provider_key_missing"
							: engineFacts?.available
								? "ready"
								: "engine_unavailable",
				...(refusal !== undefined ? { problems: [refusal] } : {}),
				...(engineFacts && !engineFacts.available ? { problems: engineFacts.problems } : {}),
			};
		});

	return {
		"environment.list": environmentList,
		"container.engines": () => engines().pipe(Effect.map((list) => ({ engines: list }))),
		"container.create": ownerOnly(({ params, reqId, nowMs }) =>
			createContainer(params, reqId, nowMs).pipe(Effect.flatMap(settled)),
		),
		"container.start": ownerOnly(
			containerAction((id) => containers.start(id).pipe(Effect.mapError(toCallError))),
		),
		"container.stop": ownerOnly(
			containerAction((id, params) =>
				Effect.gen(function* () {
					const row = yield* containers.row(id).pipe(Effect.mapError(toCallError));
					if (row.observed_state === "running")
						yield* environment.guests.quiesce(
							row,
							params.liveCommands === "stop" ? "stop" : "wait",
						);
					return yield* containers.stop(id).pipe(Effect.mapError(toCallError));
				}),
			),
		),
		"container.recreate": ownerOnly(
			containerAction((id, params) =>
				Effect.gen(function* () {
					const changes = asRecord(params.changes);
					const spec = yield* containerSpecFrom(changes);
					const ref = changes.image !== undefined ? yield* imageRef(changes) : undefined;
					return yield* containers
						.recreate(id, { ...spec, ...(ref !== undefined ? { imageRef: ref } : {}) })
						.pipe(Effect.mapError(toCallError));
				}),
			),
		),
		"container.destroy": ownerOnly(
			containerAction((id, params) =>
				Effect.gen(function* () {
					if (params.threads === "evacuate") {
						let row = yield* containers.row(id).pipe(Effect.mapError(toCallError));
						if (row.observed_state !== "running") {
							row = yield* containers.start(id).pipe(Effect.mapError(toCallError));
							yield* environment.syncGuest(row);
							yield* Effect.gen(function* () {
								const host = yield* fleet.resolve(guestName(row));
								if (host.state !== "ready" || host.facts.networks === undefined)
									return yield* new HostCallError({
										code: "unavailable",
										message: `Container host ${id} is not ready yet`,
									});
							}).pipe(Effect.retry({ times: 120, schedule: Schedule.spaced(500) }));
						}
						yield* environment.guests.evacuate(
							row,
							params.liveCommands === "stop" ? "stop" : "wait",
						);
					} else yield* guardThreads(id, params);
					return yield* containers
						.destroy(id, params.keepVolumes === true)
						.pipe(Effect.mapError(toCallError));
				}),
			),
		),
		"workspace.list": contracted(({ params }) =>
			Effect.gen(function* () {
				const { threadId } = params as SspParams<"workspace.list">;
				const rows = yield* store
					.read((tx) =>
						tx.all<{
							readonly thread_id: string;
							readonly directory_path: string;
							readonly title: string;
						}>(
							`SELECT thread_id, directory_path, title FROM threads WHERE lifecycle != 'deleted'${threadId === undefined ? "" : " AND thread_id = ?"}`,
							...(threadId === undefined ? [] : [threadId]),
						),
					)
					.pipe(Effect.mapError(mapStoreErr));
				return {
					workspaces: rows.map((r) => ({
						threadId: r.thread_id,
						path: r.directory_path,
						label: r.title || r.thread_id,
						kind: "thread",
					})),
				};
			}),
		),
		"fs.list": ({ params }) =>
			Effect.gen(function* () {
				const dir =
					typeof params.path === "string" && params.path.length > 0
						? resolve(params.path)
						: layout.home;
				if (!existsSync(dir)) {
					return yield* Effect.fail(
						new HostCallError({ code: "not_found", message: `Path not found: ${dir}` }),
					);
				}
				const entries = readdirSync(dir, { withFileTypes: true }).map((e) => ({
					name: e.name,
					path: join(dir, e.name),
					kind: e.isDirectory() ? "directory" : e.isFile() ? "file" : "other",
				}));
				return { path: dir, parent: dirname(dir) === dir ? null : dirname(dir), entries };
			}),
		"sandbox.preflight": sandboxPreflight,
		"sandbox.provider.set": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const provider = yield* sandboxProvider(params.provider);
				const key = yield* validProviderKey(provider, params.key);
				yield* sandboxes.keys.set(provider, key).pipe(Effect.mapError(toCallError));
				return {};
			}),
		),
		"sandbox.provider.remove": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const provider = yield* sandboxProvider(params.provider);
				yield* sandboxes.keys.remove(provider).pipe(Effect.mapError(mapStoreErr));
				return {};
			}),
		),
		"sandbox.provider.replica": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const provider = yield* sandboxProvider(params.provider);
				const action = params.action === "remove" ? "remove" : "set";
				const key = action === "set" ? yield* validProviderKey(provider, params.key) : undefined;
				const change = { provider, action, revision: Number(params.sourceRevision) } as const;
				const applied = yield* sandboxes.keys
					.accept({ ...change, source: text(params.sourceHostId) ?? "", ...some("key", key) })
					.pipe(Effect.mapError(toCallError));
				return { applied };
			}),
		),
		"sandbox.resume": ownerOnly(sandboxAction((id) => guestSettled(id, sandboxes.resume(id)))),
		"sandbox.release": ownerOnly(
			sandboxAction((id) => guestSettled(id, sandboxes.release(id, "released"), true)),
		),
		"sandbox.reclaim": ownerOnly(
			sandboxAction((id) => guestSettled(id, sandboxes.release(id, "destroyed"))),
		),
		"sandbox.resize": ownerOnly(({ params }) =>
			Effect.gen(function* () {
				const sandboxId = text(params.sandboxId);
				const cpu = positive(params.cpu);
				const memoryMb = positive(params.memoryMb);
				if (!sandboxId || cpu === undefined || memoryMb === undefined)
					return yield* invalid("sandbox.resize needs sandboxId, cpu and memoryMb");
				const row = yield* sandboxes
					.resize({
						sandboxId,
						expectEpoch: typeof params.expectEpoch === "number" ? params.expectEpoch : 0,
						cpu,
						memoryMb,
						turnover: params.turnover === "now" ? "now" : "next",
					})
					.pipe(Effect.mapError(toCallError));
				return { epoch: row.epoch, scheduled: true };
			}),
		),
		"host.add": ownerOnly(hostAdd),
		"host.list": () =>
			fleet.list().pipe(
				Effect.map((hosts) => ({
					hosts: [
						{ name: "local", mode: "local", hostId: identity.hostId, state: "ready" },
						...hosts,
					],
				})),
			),
		"host.detail": ownerOnly(hostDetail),
		"host.route": ownerOnly(({ params }) =>
			fleet
				.resolve(text(params.host) ?? "")
				.pipe(Effect.map((host) => ({ name: host.name, hostId: host.hostId, route: host.route }))),
		),
		"host.logs": ownerOnly(hostLogs),
		"host.enrol": ownerOnly(({ params, nowMs }) =>
			Effect.gen(function* () {
				const pin = yield* Effect.try({
					try: () => {
						const raw = JSON.parse(
							readFileSync(join(layout.home, GUEST_PARENT_FILE), "utf8"),
						) as Record<string, unknown>;
						if (
							typeof raw.parentHostId !== "string" ||
							typeof raw.parentKeyPem !== "string" ||
							typeof raw.containerHostId !== "string"
						)
							throw new Error("malformed");
						return raw as unknown as GuestParentPin;
					},
					catch: () =>
						new HostCallError({
							code: "not_authorised",
							message: "This host holds no parent pin, so it accepts no enrolment certificate",
						}),
				});
				const prior = (yield* store
					.getKv(GUEST_ENROLMENT_KEY)
					.pipe(Effect.mapError(mapStoreErr))) as SignedContainerEnrollment | null;
				const grant = asRecord(params.enrolment) as unknown as SignedContainerEnrollment;
				const refusal = yield* Effect.sync(() => {
					try {
						return acceptGuestEnrolment({
							grant,
							pin,
							guestPrincipal: identity.principalId,
							nowMs,
							...(prior ? { prior } : {}),
						});
					} catch {
						return "it is malformed";
					}
				});
				if (refusal !== undefined)
					return yield* new HostCallError({
						code: "not_authorised",
						message: `This host refused the enrolment certificate: ${refusal}`,
					});
				yield* store.setKv(GUEST_ENROLMENT_KEY, grant).pipe(Effect.mapError(mapStoreErr));
				return {
					epoch: grant.epoch,
					expiresAtMs: grant.expiresAtMs,
					parentLink: join(layout.home, "links", "parent.sock"),
				};
			}),
		),
	};
};

export const placeThread = (
	deps: SspDeps,
	input: {
		readonly threadId: string;
		readonly params: Record<string, unknown>;
		readonly directory: string;
		readonly requestId: string;
	},
): Effect.Effect<
	| { readonly kind: "local"; readonly toolsRoute?: ToolsRoute }
	| { readonly kind: "remote"; readonly result: Record<string, unknown> },
	HostCallError
> =>
	Effect.gen(function* () {
		const { placement: rawPlacement, directoryPath: _local, ...forward } = input.params;
		const placement = asRecord(rawPlacement);
		const host = text(placement.host);
		if (host !== undefined && host !== deps.identity.hostId) {
			const target = yield* deps.environment.fleet.resolve(host);
			if (
				(target.mode === "container" || target.mode === "sandbox") &&
				target.facts.enrolment !== undefined &&
				typeof forward.inferenceProfileId === "string"
			) {
				const profileId = Schema.decodeUnknownOption(InferenceProfileId)(
					forward.inferenceProfileId,
				);
				const threadId = Schema.decodeUnknownOption(ThreadId)(input.threadId);
				if (profileId._tag === "Some" && threadId._tag === "Some")
					yield* deps.environment.guests.lendProfile(target, profileId.value, threadId.value);
			}
			const result = yield* deps.environment.fleet.call(target.name, "thread.create", {
				...forward,
				threadId: input.threadId,
			});
			return {
				kind: "remote" as const,
				result: { ...result, hostId: target.hostId ?? result.hostId },
			};
		}
		const sandbox = asRecord(placement.sandbox);
		if (Object.keys(sandbox).length === 0) return { kind: "local" as const };
		if (sandbox.mode === "host")
			return yield* invalid(
				"Start a whole-thread sandbox with host.add mode sandbox, then place the thread on that host",
			);
		const provider = yield* sandboxProvider(sandbox.provider);
		const image = asRecord(sandbox.image);
		if (image.kind !== "oci" || typeof image.ref !== "string")
			return yield* invalid("A tools sandbox needs an OCI image pinned by digest");
		const workspace = join(input.directory, "workspace");
		ensurePrivateDirectorySync(workspace, { recursive: true });
		const nowMs = yield* Clock.currentTimeMillis;
		const row = yield* deps.environment.sandboxes
			.create({
				requestId: `thread:${input.requestId}`,
				sandboxId: `sbx_${generateDaemonUlid(nowMs)}`,
				threadId: input.threadId,
				provider,
				mode: "tools",
				imageRef: image.ref,
				workspace,
				...some("cpu", positive(sandbox.cpu)),
				...some("memoryMb", positive(sandbox.memoryMb)),
				...some("diskGb", positive(sandbox.diskGb)),
				...some("region", text(sandbox.region)),
			})
			.pipe(Effect.mapError(toCallError));
		const toolsRoute: ToolsRoute = {
			...deps.environment.sandboxes.toolsRoute(row),
			socket: toolsSocketPath(deps.layout.home),
		};
		return { kind: "local" as const, toolsRoute };
	});

export const wakeThreadSandbox = (deps: SspDeps, threadId: string) =>
	deps.environment.sandboxes.wake(threadId).pipe(Effect.mapError(toCallError));
