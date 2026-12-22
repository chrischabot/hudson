import { readFile } from "node:fs/promises";
import { endianness } from "node:os";
import * as Effect from "effect/Effect";

interface TcpEndpoint {
	readonly address: string;
	readonly port: number;
}

const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

const isLoopbackAddress = (address: string): boolean => LOOPBACK_ADDRESSES.has(address);

const hexPort = (endpoint: string): number => Number.parseInt(endpoint.split(":")[1] ?? "", 16);

const isLittleEndian = endianness() === "LE";

const isLoopbackHexIp = (endpoint: string, isV6: boolean): boolean => {
	const hexIp = endpoint.split(":")[0]?.toUpperCase() ?? "";
	if (!isV6) {
		if (!/^[0-9A-F]{8}$/u.test(hexIp)) return false;
		const firstOctet = isLittleEndian ? hexIp.slice(6, 8) : hexIp.slice(0, 2);
		return firstOctet === "7F";
	}
	if (!/^[0-9A-F]{32}$/u.test(hexIp)) return false;
	const v6Loopback = isLittleEndian
		? "00000000000000000000000001000000"
		: "00000000000000000000000000000001";
	const v4MappedLoopback = isLittleEndian ? "0000000000000000FFFF0000" : "00000000000000000000FFFF";
	if (hexIp === v6Loopback) return true;
	if (hexIp.startsWith(v4MappedLoopback)) {
		const tail = hexIp.slice(24);
		return (isLittleEndian ? tail.slice(6, 8) : tail.slice(0, 2)) === "7F";
	}
	return false;
};

// external(proc-net-tcp): in /proc/net/tcp the whitespace columns are sl, local_address, rem_address, st, queues, timer, retransmits, uid; st=01 is TCP_ESTABLISHED and ports/IPs are hex.
const procPeerUid = (client: TcpEndpoint, server: TcpEndpoint) =>
	Effect.promise(async () => {
		for (const [table, isV6] of [
			["/proc/net/tcp", false],
			["/proc/net/tcp6", true],
		] as const) {
			const text = await readFile(table, "utf8").catch(() => "");
			for (const line of text.split("\n").slice(1)) {
				const columns = line.trim().split(/\s+/u);
				const [, local, remote, state, , , , uid] = columns;
				if (local === undefined || remote === undefined || state !== "01" || uid === undefined)
					continue;
				if (!isLoopbackHexIp(local, isV6) || !isLoopbackHexIp(remote, isV6)) continue;
				if (hexPort(local) === client.port && hexPort(remote) === server.port) {
					const parsed = Number.parseInt(uid, 10);
					return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
				}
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
