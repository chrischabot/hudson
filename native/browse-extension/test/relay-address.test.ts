import { describe, expect, test } from "bun:test";
import { relayTarget } from "../src/background/agent-relay/discovery.ts";
import { RELAY_ADDRESS_KEY, relayAddress } from "../src/shared/protocol.ts";

describe("Plan 022: extension relayAddress & relayTarget wss:// enforcement", () => {
	test("rejects cleartext ws:// for remote hosts while defaulting remote hosts to wss:// and allowing ws:// on loopback", () => {
		expect(relayAddress("ws://remote.example:9222")).toBeUndefined();
		expect(relayAddress("WS://remote.example:9222/extension")).toBeUndefined();
		expect(relayAddress("ws://192.168.1.10:9222")).toBeUndefined();
		expect(relayAddress("ws://")).toBeUndefined();
		expect(relayAddress("wss://")).toBeUndefined();

		expect(relayAddress("remote.example:9222")).toEqual({
			scheme: "wss",
			host: "remote.example",
			port: 9222,
		});
		expect(relayAddress("wss://remote.example:9222/extension")).toEqual({
			scheme: "wss",
			host: "remote.example",
			port: 9222,
		});
		expect(relayAddress("remote.example")).toEqual({
			scheme: "wss",
			host: "remote.example",
		});

		expect(relayAddress("127.0.0.1:9222")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 9222,
		});
		expect(relayAddress("localhost:19988")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 19988,
		});
		expect(relayAddress("[::1]:19988")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 19988,
		});
		expect(relayAddress("ws://127.0.0.1:9222")).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 9222,
		});
		expect(relayAddress("wss://127.0.0.1:19988")).toEqual({
			scheme: "wss",
			host: "127.0.0.1",
			port: 19988,
		});
		expect(relayAddress(undefined)).toEqual({ scheme: "ws", host: "127.0.0.1" });
		expect(relayAddress("")).toEqual({ scheme: "ws", host: "127.0.0.1" });

		expect(relayTarget({ [RELAY_ADDRESS_KEY]: "remote.example:9222" })).toEqual({
			scheme: "wss",
			host: "remote.example",
			port: 9222,
			automatic: false,
		});
		expect(relayTarget({ [RELAY_ADDRESS_KEY]: "ws://remote.example:9222" })).toEqual({
			scheme: "ws",
			host: "127.0.0.1",
			port: 19988,
			automatic: true,
		});
		expect(relayTarget({ [RELAY_ADDRESS_KEY]: "wss://127.0.0.1" })).toEqual({
			scheme: "wss",
			host: "127.0.0.1",
			port: 19988,
			automatic: true,
		});
	});
});
