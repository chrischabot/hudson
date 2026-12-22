import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { constantTimeEqual } from "@hudson/protocol/crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const PROBE_PREFIX = "hudson-sim-local-";
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function probeDir(): string {
	return process.platform === "win32" ? tmpdir() : "/tmp";
}

interface LocalProbeHandle {
	readonly token: string;
	readonly id: string;
	readonly path: string;
	readonly dispose: () => void;
}

export function createLocalProbe(baseDir = probeDir()): LocalProbeHandle {
	const id = crypto.randomUUID();
	let secret = crypto.randomUUID();
	while (secret === id) {
		secret = crypto.randomUUID();
	}
	const path = join(baseDir, `${PROBE_PREFIX}${id}`);
	const fd = openSync(
		path,
		constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
		0o600,
	);
	try {
		const bytes = textEncoder.encode(secret);
		writeSync(fd, bytes, 0, bytes.byteLength, 0);
	} finally {
		closeSync(fd);
	}
	return {
		token: `${id}:${secret}`,
		id,
		path,
		dispose: () => {
			try {
				unlinkSync(path);
			} catch {}
		},
	};
}

export function verifyLocalProbe(probe: string, baseDir = probeDir()): boolean {
	const colon = probe.indexOf(":");
	if (colon <= 0 || probe.indexOf(":", colon + 1) !== -1) return false;
	const id = probe.slice(0, colon);
	const secret = probe.slice(colon + 1);
	if (!UUID_RE.test(id) || !UUID_RE.test(secret)) return false;
	if (id.toLowerCase() === secret.toLowerCase()) return false;

	const path = join(baseDir, `${PROBE_PREFIX}${id}`);
	let lst: ReturnType<typeof lstatSync>;
	try {
		lst = lstatSync(path);
	} catch {
		return false;
	}
	if (lst.isSymbolicLink() || lst.isFIFO() || lst.isSocket() || !lst.isFile()) {
		return false;
	}

	let fd: number | undefined;
	try {
		const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
		fd = openSync(path, flags);
		const fst = fstatSync(fd);
		if (!fst.isFile()) return false;
		if (typeof process.geteuid === "function" && fst.uid !== process.geteuid()) {
			return false;
		}
		if ((fst.mode & 0o777) !== 0o600) {
			return false;
		}
		if (fst.size !== 36) {
			return false;
		}
		const buf = Buffer.alloc(36);
		const read = readSync(fd, buf, 0, 36, 0);
		if (read !== 36) return false;
		const stored = textDecoder.decode(buf);
		return constantTimeEqual(textEncoder.encode(stored), textEncoder.encode(secret));
	} catch {
		return false;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
	}
}
