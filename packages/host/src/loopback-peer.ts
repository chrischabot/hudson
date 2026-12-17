import { readFile } from "node:fs/promises";
import * as Effect from "effect/Effect";

interface TcpEndpoint {
	readonly address: string;
	readonly port: number;
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const isLoopbackAddress = (address: string): boolean => LOOPBACK_ADDRESSES.has(address);

const hexPort = (endpoint: string): number => Number.parseInt(endpoint.split(":")[1] ?? "", 16);

// external(proc-net-tcp): in /proc/net/tcp the whitespace columns are sl, local_address, rem_address, st, queues, timer, retransmits, uid; ports are big-endian hex after the colon.
const procPeerUid = (client: TcpEndpoint, server: TcpEndpoint) =>
	Effect.promise(async () => {
		for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
			const text = await readFile(table, "utf8").catch(() => "");
			for (const line of text.split("\n").slice(1)) {
				const columns = line.trim().split(/\s+/u);
				const [, local, remote, , , , , uid] = columns;
				if (local === undefined || remote === undefined || uid === undefined) continue;
				if (hexPort(local) === client.port && hexPort(remote) === server.port)
					return Number.parseInt(uid, 10);
			}
		}
		return undefined;
	});

// external(lsof-field-output): lsof -F emits a process set (p pid, u uid) followed by file sets whose n field reads LOCAL->REMOTE.
const lsofPeerUid = (client: TcpEndpoint, server: TcpEndpoint) =>
	Effect.promise(async () => {
		const child = Bun.spawn(
			[
				"/usr/sbin/lsof",
				"-nP",
				`-iTCP@${client.address.includes(":") ? `[${client.address}]` : client.address}:${client.port}`,
				"-sTCP:ESTABLISHED",
				"-Fpun",
			],
			{ stdout: "pipe", stderr: "ignore" },
		);
		const text = await new Response(child.stdout).text();
		await child.exited;
		let uid: number | undefined;
		for (const line of text.split("\n")) {
			if (line.startsWith("p")) uid = undefined;
			else if (line.startsWith("u")) uid = Number.parseInt(line.slice(1), 10);
			else if (line.startsWith("n")) {
				const [local, remote] = line.slice(1).split("->");
				if (local?.endsWith(`:${client.port}`) && remote?.endsWith(`:${server.port}`)) return uid;
			}
		}
		return undefined;
	});

export function loopbackPeerUid(
	client: TcpEndpoint,
	server: TcpEndpoint,
): Effect.Effect<number | undefined> {
	if (!isLoopbackAddress(client.address)) return Effect.succeed(undefined);
	if (process.platform === "linux") return procPeerUid(client, server);
	if (process.platform === "darwin") return lsofPeerUid(client, server);
	return Effect.succeed(undefined);
}
