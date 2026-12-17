import { dirname, join, resolve } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import {
	assertPrivateDirectorySync,
	type DirectoryIdentity,
	ensurePrivateDirectorySync,
} from "@hudson/store/fs";

export const helperSocketPath = (runnerSocket: string, threadId: string) =>
	join(dirname(runnerSocket), `helper-${sha256Hex(threadId).slice(0, 16)}.sock`);

export interface HostLayout {
	readonly home: string;
	readonly hostDb: string;
	readonly daemonLock: string;
	readonly daemonJson: string;
	readonly daemonSock: string;
	readonly ownerSock: string;
	readonly runnerSock: string;
	readonly brokerSock: string;
	readonly blobsDir: string;
	readonly threadsDir: string;
	readonly quarantineDir: string;
	readonly trashDir: string;
	readonly movesDir: string;
	readonly configDir: string;
	readonly releasesDir: string;
	readonly serviceJson: string;
	readonly identityJson: string;
	readonly logsDir: string;
	readonly skillsDir: string;
	readonly exportsDir: string;
}

export function resolveHostLayout(homePath: string): HostLayout {
	const home = resolve(homePath);
	return Object.freeze({
		home,
		hostDb: join(home, "host.sqlite"),
		daemonLock: join(home, "daemon.lock"),
		daemonJson: join(home, "daemon.json"),
		daemonSock: join(home, "daemon.sock"),
		ownerSock: join(home, "owner.sock"),
		runnerSock: join(home, "runner.sock"),
		brokerSock: join(home, "broker.sock"),
		blobsDir: join(home, "blobs"),
		threadsDir: join(home, "threads"),
		quarantineDir: join(home, "quarantine"),
		trashDir: join(home, "trash"),
		movesDir: join(home, "moves"),
		configDir: join(home, "config"),
		releasesDir: join(home, "releases"),
		serviceJson: join(home, "service.json"),
		identityJson: join(home, "identity.json"),
		logsDir: join(home, "logs"),
		skillsDir: join(home, "skills"),
		exportsDir: join(home, "exports"),
	});
}

interface EnsuredHostLayout {
	readonly layout: HostLayout;
	readonly homeIdentity: DirectoryIdentity;
}

export function ensureHostLayoutSync(homePath: string): EnsuredHostLayout {
	const homeIdentity = ensurePrivateDirectorySync(resolve(homePath), { recursive: true });
	const canonicalHome = homeIdentity.canonicalPath;
	const layout = resolveHostLayout(canonicalHome);

	const requiredDirs: readonly string[] = [
		layout.blobsDir,
		layout.threadsDir,
		layout.quarantineDir,
		layout.trashDir,
		layout.movesDir,
		layout.configDir,
		layout.releasesDir,
		layout.logsDir,
		layout.skillsDir,
		layout.exportsDir,
	];

	for (const dir of requiredDirs) {
		ensurePrivateDirectorySync(dir, { stopAt: canonicalHome });
	}

	assertPrivateDirectorySync(canonicalHome);
	return { layout, homeIdentity };
}
