import { constants } from "node:fs";
import { open, realpath, unlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { brokerFault } from "@hudson/broker/errors";
import type { BpClientResponse } from "@hudson/broker/transport";
import { sha256Hex } from "@hudson/protocol/canonical";
import { DEFAULT_MAX_DECODED_BYTES } from "@hudson/protocol/limits";
import * as Effect from "effect/Effect";

export function receiveBrokerReply(
	socket: string,
	threadId: string,
	method: string,
	reply: BpClientResponse,
) {
	const { staged, result } = reply;
	if (!staged) return Effect.succeed(reply);
	const invalid = () =>
		brokerFault(
			"unavailable",
			{ reason: "invalid_staged_reply" },
			{ message: `The complete ${method} reply could not be verified.` },
		);
	if (
		!Number.isSafeInteger(staged.bytes) ||
		staged.bytes < 1 ||
		typeof staged.path !== "string" ||
		typeof staged.sha256 !== "string" ||
		!/^[0-9a-f]{64}$/u.test(staged.sha256)
	)
		return Effect.fail(invalid());
	if (staged.bytes > DEFAULT_MAX_DECODED_BYTES)
		return Effect.fail(
			brokerFault(
				"too_large",
				{ bytes: staged.bytes, limit: DEFAULT_MAX_DECODED_BYTES },
				{
					message: `${method} returned ${staged.bytes} bytes, more than the ${DEFAULT_MAX_DECODED_BYTES}-byte local decoding limit. Narrow the request.`,
				},
			),
		);
	return Effect.tryPromise({
		try: async (): Promise<BpClientResponse> => {
			const root = resolve(dirname(socket), "broker", "spill");
			const dir = join(root, threadId);
			const name = basename(staged.path);
			if (
				dirname(dir) !== root ||
				dirname(resolve(staged.path)) !== dir ||
				!/^spill-[0-9a-f]{24}-[0-9a-f]{12}\.bin$/u.test(name) ||
				!name.endsWith(`-${staged.sha256.slice(0, 12)}.bin`) ||
				(await realpath(dir)) !== join(await realpath(dirname(socket)), "broker", "spill", threadId)
			)
				throw invalid();
			const file = await open(
				staged.path,
				constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
			);
			try {
				const info = await file.stat();
				if (!info.isFile() || info.size !== staged.bytes) throw invalid();
				const body = await file.readFile();
				if (body.byteLength !== staged.bytes || sha256Hex(body) !== staged.sha256) throw invalid();
				if (
					result !== null &&
					typeof result === "object" &&
					"spilled" in result &&
					result.spilled === true
				) {
					if (
						!("method" in result) ||
						result.method !== method ||
						!("bytes" in result) ||
						result.bytes !== staged.bytes
					)
						throw invalid();
					const parsed: unknown = JSON.parse(
						new TextDecoder("utf-8", { fatal: true }).decode(body),
					);
					await unlink(staged.path);
					return { result: parsed };
				}
				await unlink(staged.path);
				return { result, body };
			} finally {
				await file.close();
			}
		},
		catch: invalid,
	});
}
