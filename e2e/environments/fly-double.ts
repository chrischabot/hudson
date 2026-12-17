import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { Server, ServerWebSocket, Subprocess } from "bun";

interface Volume {
	id: string;
	name: string;
	region: string;
	size_gb: number;
	state: string;
	attached_machine_id: string | null;
	app: string;
}

interface MachineConfig {
	image: string;
	guest: { cpus: number; memory_mb: number; cpu_kind: string };
	mounts?: { volume: string; path: string }[];
	init?: { exec?: string[] };
	env?: Record<string, string>;
	metadata?: Record<string, string>;
	services?: {
		internal_port: number;
		protocol: string;
		ports: { port: number; handlers: string[] }[];
	}[];
	restart?: { policy: string };
}

interface Machine {
	id: string;
	name: string;
	state: string;
	region: string;
	app: string;
	config: MachineConfig;
	port?: number | undefined;
	process?: Subprocess;
}

const VOLUME_NAME_RE = /^[a-z0-9_]{1,30}$/u;

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : 0;
			server.close(() => resolve(port));
		});
	});

const id = () => crypto.randomUUID().replaceAll("-", "").slice(0, 14);

const json = (body: unknown, status = 200) => Response.json(body, { status });

// external(https://docs.fly.io/machines/api/): a faithful in-process stand-in for the Fly Machines REST API and the Fly Proxy edge. Each machine runs its init command as a local process; its volume mounts become local directories and its service port a loopback port.
export async function startFlyDouble(input: {
	readonly dir: string;
	readonly token: string;
	readonly hudson: string;
}) {
	const apps = new Set<string>();
	const ips = new Map<string, { ip: string; shared: boolean }[]>();
	const volumes = new Map<string, Volume>();
	const machines = new Map<string, Machine>();
	const log = join(input.dir, "fly.log");
	const volumeDir = (volume: Volume) => join(input.dir, "fly-volumes", volume.id);

	const local = (machine: Machine, value: string) => {
		for (const mount of machine.config.mounts ?? []) {
			const volume = volumes.get(mount.volume);
			if (!volume) continue;
			if (value === mount.path) return volumeDir(volume);
			if (value.startsWith(`${mount.path}/`))
				return join(volumeDir(volume), value.slice(mount.path.length + 1));
		}
		return value;
	};

	const halt = async (machine: Machine, state: string) => {
		const proc = machine.process;
		delete machine.process;
		if (proc && proc.exitCode === null) {
			proc.kill("SIGTERM");
			const stopped = await Promise.race([proc.exited, Bun.sleep(5_000).then(() => undefined)]);
			if (stopped === undefined) proc.kill("SIGKILL");
		}
		machine.state = state;
	};

	const boot = async (machine: Machine) => {
		const exec = machine.config.init?.exec ?? [];
		const service = machine.config.services?.[0];
		machine.port = service ? await freePort() : undefined;
		if (exec[0] === "hudson") {
			const env: Record<string, string> = {};
			for (const [key, value] of Object.entries(machine.config.env ?? {}))
				env[key] =
					service && value === String(service.internal_port)
						? String(machine.port)
						: local(machine, value);
			machine.process = Bun.spawn([input.hudson, ...exec.slice(1)], {
				env: { ...env, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "en_US.UTF-8" },
				stdin: "ignore",
				stdout: "ignore",
				stderr: Bun.file(join(input.dir, `fly-${machine.id}.stderr`)),
			});
		}
		machine.state = "started";
	};

	const route = async (request: Request): Promise<Response> => {
		const url = new URL(request.url);
		appendFileSync(log, `${JSON.stringify({ method: request.method, path: url.pathname })}\n`);
		const auth = request.headers.get("authorization");
		if (auth !== `Bearer ${input.token}` && auth !== input.token)
			return json({ error: "unauthorized" }, 401);
		const body =
			request.method === "POST"
				? ((await request.json().catch(() => ({}))) as Record<string, unknown>)
				: {};
		const parts = url.pathname.split("/").filter(Boolean);
		if (parts[0] !== "v1" || parts[1] !== "apps") return json({ error: "not found" }, 404);
		if (parts.length === 2 && request.method === "POST") {
			const name = String(body.app_name);
			if (apps.has(name)) return json({ error: "already exists" }, 409);
			apps.add(name);
			return json({ id: name, created_at: Date.now() }, 201);
		}
		const app = parts[2] ?? "";
		if (!apps.has(app)) return json({ error: "app not found" }, 404);
		const [, , , collection, ref, action] = parts;
		if (collection === undefined) return json({ name: app, status: "deployed" });
		if (collection === "ip_assignments") {
			if (request.method === "GET") return json({ ips: ips.get(app) ?? [] });
			if (body.type !== "shared_v4") return json({ error: "unsupported type" }, 422);
			const assigned = { ip: "66.241.125.240", shared: true };
			ips.set(app, [...(ips.get(app) ?? []), assigned]);
			return json({ ...assigned, region: "global", service_name: null });
		}
		if (collection === "volumes") {
			if (request.method === "GET" && ref === undefined)
				return json([...volumes.values()].filter((v) => v.app === app));
			if (request.method === "POST") {
				const name = String(body.name);
				if (!VOLUME_NAME_RE.test(name)) return json({ error: `invalid volume name ${name}` }, 422);
				const volume: Volume = {
					id: `vol_${id()}`,
					name,
					region: String(body.region),
					size_gb: Number(body.size_gb ?? 1),
					state: "created",
					attached_machine_id: null,
					app,
				};
				volumes.set(volume.id, volume);
				mkdirSync(volumeDir(volume), { recursive: true });
				return json(volume, 201);
			}
			const volume = volumes.get(ref ?? "");
			if (!volume || volume.app !== app) return json({ error: "volume not found" }, 404);
			if (volume.attached_machine_id !== null && machines.has(volume.attached_machine_id))
				return json({ error: "volume is attached" }, 412);
			volumes.delete(volume.id);
			rmSync(volumeDir(volume), { recursive: true, force: true });
			return json({ ...volume, state: "destroyed" });
		}
		if (collection !== "machines") return json({ error: "not found" }, 404);
		if (ref === undefined && request.method === "GET") {
			const filters = [...url.searchParams].filter(([key]) => key.startsWith("metadata."));
			return json(
				[...machines.values()].filter(
					(m) =>
						m.app === app &&
						filters.every(([key, value]) => m.config.metadata?.[key.slice(9)] === value),
				),
			);
		}
		if (ref === undefined && request.method === "POST") {
			const config = body.config as MachineConfig;
			for (const mount of config.mounts ?? []) {
				const volume = volumes.get(mount.volume);
				if (!volume || volume.app !== app) return json({ error: "mount volume not found" }, 422);
				if (volume.attached_machine_id !== null && machines.has(volume.attached_machine_id))
					return json({ error: "volume is already attached" }, 422);
			}
			const machine: Machine = {
				id: id(),
				name: String(body.name),
				state: "created",
				region: String(body.region),
				app,
				config,
			};
			for (const mount of config.mounts ?? []) {
				const volume = volumes.get(mount.volume);
				if (volume) volume.attached_machine_id = machine.id;
			}
			machines.set(machine.id, machine);
			await boot(machine);
			return json(machine);
		}
		const machine = machines.get(ref ?? "");
		if (!machine || machine.app !== app) return json({ error: "machine not found" }, 404);
		if (action === undefined && request.method === "GET") return json(machine);
		if (action === undefined && request.method === "DELETE") {
			await halt(machine, "destroyed");
			machines.delete(machine.id);
			for (const volume of volumes.values())
				if (volume.attached_machine_id === machine.id) volume.attached_machine_id = null;
			return json({ ok: true });
		}
		if (action === undefined && request.method === "POST") {
			await halt(machine, "stopped");
			machine.config = body.config as MachineConfig;
			await boot(machine);
			return json(machine);
		}
		if (action === "start") {
			if (machine.state !== "started") await boot(machine);
			return json({ ok: true });
		}
		if (action === "stop" || action === "suspend") {
			await halt(machine, action === "stop" ? "stopped" : "suspended");
			return json({ ok: true });
		}
		if (action === "wait") {
			const want = url.searchParams.get("state");
			return machine.state === want ? json({ ok: true }) : json({ error: "timeout" }, 408);
		}
		if (action === "exec") {
			if (machine.state !== "started") return json({ error: "machine is not started" }, 412);
			const [command = "", ...args] = (body.command as string[]).map((arg) => local(machine, arg));
			const home = local(machine, machine.config.env?.HUDSON_HOME ?? "");
			const proc = Bun.spawn(command === "hudson" ? [input.hudson, ...args] : [command, ...args], {
				cwd: input.dir,
				env: {
					PATH: process.env.PATH ?? "/usr/bin:/bin",
					LANG: "en_US.UTF-8",
					...(command === "hudson" ? { HUDSON_HOME: home } : {}),
				},
				stdin: typeof body.stdin === "string" ? new TextEncoder().encode(body.stdin) : "ignore",
				stdout: "pipe",
				stderr: "pipe",
			});
			const [stdout, stderr, exitCode] = await Promise.all([
				new Response(proc.stdout).text(),
				new Response(proc.stderr).text(),
				proc.exited,
			]);
			appendFileSync(
				join(input.dir, "fly-exec.log"),
				`${JSON.stringify({ machine: machine.id, command: body.command })}\n`,
			);
			return json({ exit_code: exitCode, stdout, stderr });
		}
		return json({ error: "not found" }, 404);
	};

	const api = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: route });

	interface Pipe {
		readonly target: string;
		upstream?: WebSocket;
		readonly queued: (string | ArrayBuffer | Uint8Array<ArrayBuffer>)[];
	}
	const edge: Server<Pipe> = Bun.serve<Pipe>({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, server) => {
			const pinned = request.headers.get("fly-force-instance-id");
			appendFileSync(
				log,
				`${JSON.stringify({ edge: pinned, state: pinned ? machines.get(pinned)?.state : null })}\n`,
			);
			const machine = pinned ? machines.get(pinned) : undefined;
			if (!machine) return new Response("no machine matches the request", { status: 502 });
			if ((ips.get(machine.app) ?? []).length === 0)
				return new Response("the app has no public address", { status: 503 });
			const service = machine.config.services?.find((s) =>
				s.ports.some((p) => p.port === 443 && p.handlers.includes("http")),
			);
			if (machine.state !== "started" || !service || machine.port === undefined)
				return new Response("the machine serves no http service", { status: 503 });
			const target = `ws://127.0.0.1:${machine.port}${new URL(request.url).pathname}`;
			return server.upgrade(request, { data: { target, queued: [] } })
				? undefined
				: new Response("upgrade failed", { status: 400 });
		},
		websocket: {
			open: (ws: ServerWebSocket<Pipe>) => {
				const upstream = new WebSocket(ws.data.target);
				upstream.binaryType = "arraybuffer";
				upstream.onopen = () => {
					for (const message of ws.data.queued.splice(0)) upstream.send(message);
				};
				upstream.onmessage = (event: MessageEvent<ArrayBuffer>) =>
					ws.send(new Uint8Array(event.data));
				upstream.onclose = (event) => ws.close(event.code === 1005 ? 1000 : event.code);
				upstream.onerror = () => ws.close(1011, "the machine refused the connection");
				ws.data.upstream = upstream;
			},
			message: (ws, message) => {
				const upstream = ws.data.upstream;
				if (upstream?.readyState === WebSocket.OPEN) upstream.send(message);
				else ws.data.queued.push(message);
			},
			close: (ws) => ws.data.upstream?.close(),
		},
	});

	return {
		api: `http://127.0.0.1:${api.port}`,
		edge: `http://127.0.0.1:${edge.port}`,
		apps: () => [...apps],
		ips: (app: string) => ips.get(app) ?? [],
		machines: () => [...machines.values()].map(({ process: _p, ...rest }) => rest),
		volumes: () => [...volumes.values()],
		volumeDir: (volumeId: string) => join(input.dir, "fly-volumes", volumeId),
		stop: async () => {
			for (const machine of machines.values()) await halt(machine, "stopped");
			api.stop(true);
			edge.stop(true);
		},
	};
}
