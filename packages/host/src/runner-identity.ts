import { readProcessIdentitySync } from "@hudson/store/fs";

export function verifyRunnerProcessIdentity(pid: number): {
	readonly alive: boolean;
	readonly bootId?: string;
	readonly processStart?: string;
} {
	try {
		process.kill(pid, 0);
	} catch {
		return { alive: false };
	}
	try {
		const id = readProcessIdentitySync(pid);
		return { alive: true, bootId: id.bootId, processStart: id.processStart };
	} catch {
		return { alive: false };
	}
}
