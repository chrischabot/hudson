const activePids = new Set<number>();
let exitHookRegistered = false;
let signalHooksRegistered = false;

export function killProcessGroup(pid: number, signal: NodeJS.Signals) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return;
	if (process.platform !== "win32") {
		try {
			process.kill(-pid, signal);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ESRCH" && code !== "EPERM") throw error;
		}
	}
	try {
		process.kill(pid, signal);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
	}
}

function cleanupAllActivePids() {
	if (activePids.size === 0) return;
	const pids = [...activePids];
	activePids.clear();
	for (const pid of pids) {
		try {
			killProcessGroup(pid, "SIGKILL");
		} catch {}
	}
}

function unregisterSignalHooks() {
	if (!signalHooksRegistered) return;
	signalHooksRegistered = false;
	process.off("SIGINT", onSigInt);
	process.off("SIGTERM", onSigTerm);
}

function onSigInt() {
	cleanupAllActivePids();
	unregisterSignalHooks();
	process.kill(process.pid, "SIGINT");
}

function onSigTerm() {
	cleanupAllActivePids();
	unregisterSignalHooks();
	process.kill(process.pid, "SIGTERM");
}

function ensureHooks() {
	if (!exitHookRegistered) {
		exitHookRegistered = true;
		process.once("exit", cleanupAllActivePids);
	}
	if (!signalHooksRegistered) {
		signalHooksRegistered = true;
		process.on("SIGINT", onSigInt);
		process.on("SIGTERM", onSigTerm);
	}
}

export function trackProcessGroup(pid: number) {
	if (!Number.isSafeInteger(pid) || pid <= 0) return;
	ensureHooks();
	activePids.add(pid);
}

export function untrackProcessGroup(pid: number) {
	activePids.delete(pid);
}

export function trackSubprocess(proc: { readonly pid: number; readonly exited: Promise<unknown> }) {
	trackProcessGroup(proc.pid);
	void proc.exited.then(
		() => untrackProcessGroup(proc.pid),
		() => untrackProcessGroup(proc.pid),
	);
}

export async function terminateProcessGroup(
	proc: {
		readonly pid: number;
		readonly exitCode: number | null;
		readonly signalCode: number | NodeJS.Signals | null;
		readonly exited: Promise<unknown>;
		kill(signal?: number | NodeJS.Signals): void;
	},
	graceMs = 10_000,
) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (proc.exitCode === null && proc.signalCode === null) {
			try {
				proc.kill("SIGTERM");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
			}
			timer = setTimeout(() => {
				try {
					killProcessGroup(proc.pid, "SIGKILL");
				} catch {}
			}, graceMs);
		}
		await proc.exited;
		if (proc.signalCode === "SIGKILL" || proc.exitCode !== 0) {
			killProcessGroup(proc.pid, "SIGKILL");
		}
	} finally {
		if (timer !== undefined) clearTimeout(timer);
		untrackProcessGroup(proc.pid);
	}
}
