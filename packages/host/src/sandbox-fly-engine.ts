import { base64UrlEncode, hexEncode, sha256 } from "@hudson/protocol/crypto";
import * as Effect from "effect/Effect";
import {
	CLI_SELF,
	CONTAINER_GUEST_HOME,
	type ContainerEngine,
	type ContainerSpec,
	isQualifiedContainerImage,
} from "./environments.ts";
import { type HostCallError, type HostStoreError, TerminalContainerError } from "./errors.ts";
import { FLY_GUEST_LINK_PORT, flyEdge, flyGuestLinkKey } from "./fly-guest-link.ts";
import type { HostIdentityRecord } from "./identity.ts";
import { FlyMachines, flyApp, flyDailyQuote } from "./sandbox-fly.ts";
import { makeProviderKeys, type ProviderKeys } from "./sandbox-provider-keys.ts";
import type { HostStoreWorkerService } from "./store.ts";

const encoder = new TextEncoder();

const flyVolumeName = (name: string) =>
	`hv_${hexEncode(sha256(encoder.encode(name))).slice(0, 26)}`;

const failure = (code: TerminalContainerError["code"], message: string) =>
	new TerminalContainerError({ engine: "fly", code, message });

const terminal = (error: HostCallError | HostStoreError) =>
	failure(
		error._tag === "HostCallError" && (error.code === "invalid" || error.code === "conflict")
			? "lifecycle_conflict"
			: "engine_unavailable",
		error.message,
	);

export class FlyContainerEngine implements ContainerEngine {
	readonly kind = "fly" as const;
	readonly #keys: ProviderKeys;
	readonly #identity: HostIdentityRecord;
	readonly #home: string;

	constructor(store: HostStoreWorkerService, identity: HostIdentityRecord, home: string) {
		this.#keys = makeProviderKeys(store, identity);
		this.#identity = identity;
		this.#home = home;
	}

	#api<A>(
		work: (api: FlyMachines) => Effect.Effect<A, HostCallError>,
	): Effect.Effect<A, TerminalContainerError> {
		return this.#keys.flyAccess().pipe(
			Effect.flatMap((access) => work(new FlyMachines(access))),
			Effect.mapError(terminal),
		);
	}

	probe() {
		return this.#api(() =>
			Effect.succeed({
				engine: "fly" as const,
				product: "Fly Machines",
				version: "v1",
				os: "linux",
				arch: "x64" as const,
				rootless: true,
				supportsLiveLimits: false,
				defaultIdleSeconds: null,
			}),
		);
	}

	create(spec: ContainerSpec): Effect.Effect<string, TerminalContainerError> {
		const self = this;
		return Effect.gen(function* () {
			if (
				(spec.binds ?? []).length > 0 ||
				spec.dockerSocketMount ||
				spec.privileged ||
				spec.sshAgent ||
				(spec.devices ?? []).length > 0 ||
				(spec.capabilities ?? []).length > 0 ||
				spec.pidMode !== undefined
			)
				return yield* failure(
					"unsupported_feature",
					"A Fly machine cannot mount host paths, the engine socket, devices or an SSH agent",
				);
			if (!isQualifiedContainerImage(spec.imageRef))
				return yield* failure(
					"image_invalid",
					`Container image must be digest-pinned: ${spec.imageRef}`,
				);
			const size = { cpu: spec.cpu ?? 2, memoryMb: spec.memoryMb ?? 4096 };
			const region = spec.region ?? "iad";
			if (flyDailyQuote(size, region) === null)
				return yield* failure(
					"unsupported_feature",
					`Fly has no shared machine with ${size.cpu} CPUs and ${size.memoryMb} MiB in ${region}`,
				);
			const link = flyGuestLinkKey(self.#identity.x25519PrivateKey, spec.containerHostId);
			const created = yield* self
				.#api((api) =>
					api.ensureApp("personal").pipe(
						Effect.andThen(api.ensurePublicAddress()),
						Effect.andThen(
							api.provision({
								owner: { key: "hudson_container", value: spec.containerHostId },
								volume: flyVolumeName(spec.homeVolume),
								mount: CONTAINER_GUEST_HOME,
								image: spec.imageRef,
								region,
								...size,
								diskGb: spec.diskGb ?? 1,
								command: spec.command ?? ["hudson", "container-init"],
								env: {
									HUDSON_HOME: CONTAINER_GUEST_HOME,
									...spec.env,
									HUDSON_PARENT_NOISE: base64UrlEncode(self.#identity.x25519PublicKey),
									HUDSON_GUEST_LINK_KEY: base64UrlEncode(link.privateKey),
									HUDSON_GUEST_LINK_PORT: String(FLY_GUEST_LINK_PORT),
								},
								services: [
									{
										protocol: "tcp",
										internal_port: FLY_GUEST_LINK_PORT,
										ports: [{ port: 443, handlers: ["tls", "http"] }],
										autostart: false,
										autostop: "off",
									},
								],
								restart: "always",
							}),
						),
					),
				)
				.pipe(Effect.ensuring(Effect.sync(() => link.privateKey.fill(0))));
			return created.machine;
		});
	}

	start(id: string) {
		return this.#api((api) => api.start(id));
	}

	stop(id: string) {
		return this.#api((api) => api.stop(id));
	}

	remove(id: string) {
		return this.#api((api) => api.remove(id));
	}

	removeVolumes(volumes: readonly string[]) {
		return this.#api((api) => api.removeVolumes(volumes.map(flyVolumeName)));
	}

	volumeExists(volume: string) {
		return this.#api((api) =>
			api.volumes().pipe(Effect.map((all) => all.some((v) => v.name === flyVolumeName(volume)))),
		);
	}

	inspect(id: string) {
		return this.#api((api) =>
			api.machine(id).pipe(
				Effect.map((machine) =>
					machine.state === "destroyed"
						? null
						: {
								id: machine.id,
								running: machine.state === "started",
								labels: machine.config.metadata ?? {},
							},
				),
				Effect.catchIf(
					(error) => error.code === "not_found",
					() => Effect.succeed(null),
				),
			),
		);
	}

	exec(id: string, command: readonly string[], workdir?: string) {
		return this.#api((api) =>
			api.exec(
				id,
				workdir === undefined
					? command
					: [
							"/bin/sh",
							"-c",
							'cd -- "$1" && shift && exec "$@"',
							"hudson-exec",
							workdir,
							...command,
						],
			),
		).pipe(Effect.mapError((error) => failure("exec_failed", error.message)));
	}

	processes(): Effect.Effect<number, TerminalContainerError> {
		return Effect.fail(failure("unsupported_feature", "Fly machines do not list their processes"));
	}

	update(): Effect.Effect<void, TerminalContainerError> {
		return Effect.fail(
			failure("unsupported_feature", "Fly machines change size by recreation, not while running"),
		);
	}

	attach(containerHostId: string, objectId: string | null, command: readonly string[]) {
		const app = flyApp(this.#identity.hostId);
		return this.#keys.settings().pipe(
			Effect.map((settings) => [
				...CLI_SELF,
				"sandbox",
				"fly-attach",
				"--home",
				this.#home,
				"--guest",
				containerHostId,
				"--machine",
				objectId ?? "",
				"--edge",
				flyEdge(settings["sandbox.fly.edge"], app),
				"--",
				...command,
			]),
			Effect.mapError(terminal),
		);
	}
}
