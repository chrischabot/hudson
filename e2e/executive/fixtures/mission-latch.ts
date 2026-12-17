import { Database } from "bun:sqlite";
import { channel } from "node:diagnostics_channel";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function observePhase(name: string, listener: (event: unknown) => void) {
	const phase = channel(name);
	phase.subscribe(listener);
	process.once("exit", () => phase.unsubscribe(listener));
}

export function installMissionLatch(root: string) {
	const armStage = (
		stage: string,
		requestId: string,
		runnerInstanceId = process.env.HUDSON_RUNNER_INSTANCE,
	) => {
		const arm = join(root, `arm-${stage}`);
		if (!existsSync(arm)) return false;
		unlinkSync(arm);
		const marker = join(root, `reached-${stage}`);
		writeFileSync(
			`${marker}.tmp`,
			JSON.stringify({
				pid: process.pid,
				stage,
				requestId,
				runnerInstanceId,
			}),
		);
		renameSync(`${marker}.tmp`, marker);
		return true;
	};
	const stop = (stage: string, requestId: string, runnerInstanceId?: string) => {
		if (!armStage(stage, requestId, runnerInstanceId)) return;
		Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
	};
	observePhase("hudson.rp.request", (event) => {
		const { method, tool, thread, runner, id } = event as Record<string, unknown>;
		if (
			typeof method === "string" &&
			typeof thread === "string" &&
			typeof runner === "string" &&
			(method === "credential.token" || method.startsWith("inference."))
		)
			stop(`before:${method}-${thread}`, String(id), runner);
		if (
			method === "mission.tool" &&
			tool === "principal_mount" &&
			typeof thread === "string" &&
			typeof runner === "string"
		)
			stop(`before:principal-mount-${thread}`, String(id), runner);
	});
	const thread = process.env.HUDSON_THREAD_ID;
	observePhase("hudson.mission.phase", (event) => {
		const { stage, requestId } = event as { stage: string; requestId: string };
		if (thread && stage === "after:tool-receipt") stop(`${stage}-${thread}`, requestId);
		const waitUntil = (event as { waitUntil?: unknown }).waitUntil;
		const hasWaitUntil = typeof waitUntil === "function";
		const pause = join(root, `pause-${stage}`);
		if (existsSync(pause)) {
			unlinkSync(pause);
			writeFileSync(join(root, `paused-${stage}`), requestId);
			if (hasWaitUntil)
				(waitUntil as (p: Promise<void>) => void)(
					(async () => {
						while (!existsSync(join(root, `resume-${stage}`))) await Bun.sleep(15);
					})(),
				);
		}
		if (hasWaitUntil) {
			if (armStage(stage, requestId)) {
				(waitUntil as (p: Promise<void>) => void)(
					new Promise<never>(() => {
						process.once("SIGTERM", () => process.exit(143));
						process.once("SIGINT", () => process.exit(130));
					}),
				);
			}
		} else {
			stop(stage, requestId);
		}
	});
	if (thread)
		observePhase("hudson.runner.phase", (event) => {
			const stage = String(event);
			if (!existsSync(join(root, `arm-${stage}`))) return;
			const db = new Database(join(root, "threads", thread, "thread.sqlite"), { readonly: true });
			const row = db
				.query<{ request_id: string }, []>(
					"SELECT request_id FROM thread_submissions ORDER BY id DESC LIMIT 1",
				)
				.get();
			db.close();
			if (!row) throw new Error("Crash boundary without accepted delivery");
			stop(stage, row.request_id);
		});
}
if (process.env.HUDSON_RUNNER_SOCKET) {
	const root = dirname(process.env.HUDSON_RUNNER_SOCKET);
	installMissionLatch(root);
	const realNow = Date.now.bind(Date);
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const parked = new Map<unknown, { readonly at: number; readonly fire: () => void }>();
	let skewMs = 0;
	const readSkew = () => {
		try {
			skewMs = Number(readFileSync(join(root, "runner-clock"), "utf8")) || 0;
		} catch {}
		const now = Date.now();
		for (const [handle, timer] of parked) {
			if (timer.at > now) continue;
			parked.delete(handle);
			realClearTimeout(handle as ReturnType<typeof setTimeout>);
			timer.fire();
		}
	};
	globalThis.setTimeout = ((
		callback: (...args: unknown[]) => void,
		ms?: number,
		...args: unknown[]
	) => {
		const delay = Number(ms ?? 0);
		if (typeof callback !== "function" || !(delay >= 1_000))
			return realSetTimeout(callback, ms, ...args);
		const handle = realSetTimeout(() => {
			parked.delete(handle);
			callback(...args);
		}, delay);
		parked.set(handle, { at: Date.now() + delay, fire: () => callback(...args) });
		return handle;
	}) as typeof setTimeout;
	globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
		parked.delete(handle);
		realClearTimeout(handle);
	}) as typeof clearTimeout;
	readSkew();
	setInterval(readSkew, 20).unref();
	Date.now = () => realNow() + skewMs;
}
