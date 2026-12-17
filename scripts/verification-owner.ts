import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { openOwnerSocket } from "@hudson/client/owner-socket";

export type Row = Record<string, unknown>;
export const isRow = (value: unknown): value is Row =>
	typeof value === "object" && value !== null && !Array.isArray(value);
export const asRow = (value: unknown) => (isRow(value) ? value : {});
export const array = (value: unknown) => (Array.isArray(value) ? value.filter(isRow) : []);
export class CheckFailed extends Error {}
export function fail(message: string): never {
	throw new CheckFailed(message);
}
export async function verificationOwner(
	home = process.env.HUDSON_HOME || join(homedir(), ".hudson"),
) {
	const discovery = asRow(JSON.parse(await readFile(join(home, "daemon.json"), "utf8")));
	if (typeof discovery.ownerSock !== "string" || typeof discovery.ownerToken !== "string")
		fail("Start the Hudson daemon for the profile being verified.");
	const call = openOwnerSocket(
		{ ownerSock: discovery.ownerSock, ownerToken: discovery.ownerToken },
		90000,
	);
	return { home, call };
}

export async function verificationEntries(
	call: ReturnType<typeof openOwnerSocket>,
	thread: unknown,
) {
	if (typeof thread !== "string") fail("Missing verification thread.");
	const pages: Row[][] = [];
	let before: number | undefined;
	while (true) {
		const page = await call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
			limit: 200,
			...(before === undefined ? {} : { before }),
		});
		if (!Array.isArray(page.entries) || !page.entries.every(isRow))
			fail("Invalid verification transcript.");
		pages.push(page.entries);
		if (!page.more) return pages.reverse().flat();
		if (
			typeof page.before !== "number" ||
			!Number.isSafeInteger(page.before) ||
			(before !== undefined && page.before >= before)
		)
			fail("Missing or repeated transcript cursor.");
		before = page.before;
	}
}

export function receiptStatus(receipt: Row) {
	const nested = typeof receipt.runId === "string" && receipt.runId.startsWith("exec:");
	if (
		nested
			? receipt.state !== "settled" || receipt.interrupted === true
			: receipt.interrupted !== false
	)
		return "interrupted";
	if (receipt.isError !== false || !isRow(receipt.result) || receipt.result.isError === true)
		return "tool_error";
	if (receipt.result.truncated || receipt.result.savedRef) return "truncated";
	return "ok";
}

export function receiptDiagnostic(receipt: Row) {
	const status = receiptStatus(receipt);
	return { status, category: status === "tool_error" ? toolErrorCategory(receipt) : status };
}

function toolErrorCategory(receipt: Row) {
	const result = asRow(receipt.result);
	const structured = asRow(result.structured);
	const message = array(result.content)
		.map((part) => part.text)
		.join("\n");
	if (structured.state === "input_required") return "input required";
	if (structured.state === "cancelled") return "cancelled";
	if (structured.code === "timeout" || /timed? out|timeout|deadline/iu.test(message))
		return "timeout";
	if (/rate limit|too many requests|\b429\b/iu.test(message)) return "rate limit";
	if (/no file at/iu.test(message)) return "file missing";
	if (/Codex declined/iu.test(message)) return "declined by Codex";
	if (/connection closed|disconnected/iu.test(message)) return "connection closed";
	if (/unknown tool|not registered|tool not found/iu.test(message)) return "tool unavailable";
	if (/invalid arguments|invalid input|invalid params/iu.test(message)) return "invalid arguments";
	if (structured.state === "unknown") return "unknown outcome";
	return "tool error";
}
