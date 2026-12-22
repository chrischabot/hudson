import { dlopen, FFIType, ptr } from "bun:ffi";
import { readFileSync } from "node:fs";

export const PARENT_TOOL_SLICE = "hudson-tools.slice";
const PR_SET_NO_NEW_PRIVS = 38;
const PR_SET_SECCOMP = 22;
const SECCOMP_MODE_FILTER = 2;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO_EPERM = 0x00050001;
const SECCOMP_RET_ALLOW = 0x7fff0000;

const LANDLOCK_CREATE_RULESET_VERSION = 1;
export const LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET = 1n << 0n;
export const LANDLOCK_SCOPE_SIGNAL = 1n << 1n;

const AUDIT_ARCH_X86_64 = 0xc000003e;
const AUDIT_ARCH_AARCH64 = 0xc00000b7;
const SYS_PRLIMIT64_X86_64 = 302;
const SYS_PRLIMIT64_X32 = 0x40000000 + 302;
const SYS_PRLIMIT64_AARCH64 = 261;

const SYS_LANDLOCK_CREATE_RULESET = 444;
const SYS_LANDLOCK_RESTRICT_SELF = 446;

interface BpfInsn {
	readonly code: number;
	readonly jt: number;
	readonly jf: number;
	readonly k: number;
}

const BPF_LD_W_ABS = 0x20;
const BPF_JMP_JEQ_K = 0x15;
const BPF_JMP_JSET_K = 0x45;
const BPF_ALU_AND_K = 0x54;
const BPF_RET_K = 0x06;

const insn = (code: number, jt: number, jf: number, k: number): BpfInsn => ({
	code,
	jt,
	jf,
	k: k >>> 0,
});

export function buildSeccompPrlimit64Filter(arch: "arm64" | "x64"): {
	readonly insns: readonly BpfInsn[];
	readonly bytes: Uint8Array;
} {
	const insns: BpfInsn[] =
		arch === "arm64"
			? [
					insn(BPF_LD_W_ABS, 0, 0, 4),
					insn(BPF_JMP_JEQ_K, 1, 0, AUDIT_ARCH_AARCH64),
					insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
					insn(BPF_LD_W_ABS, 0, 0, 0),
					insn(BPF_JMP_JEQ_K, 0, 7, SYS_PRLIMIT64_AARCH64),
					insn(BPF_LD_W_ABS, 0, 0, 16),
					insn(BPF_JMP_JEQ_K, 5, 0, 0),
					insn(BPF_LD_W_ABS, 0, 0, 32),
					insn(BPF_JMP_JEQ_K, 0, 2, 0),
					insn(BPF_LD_W_ABS, 0, 0, 36),
					insn(BPF_JMP_JEQ_K, 1, 0, 0),
					insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EPERM),
					insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
				]
			: [
					insn(BPF_LD_W_ABS, 0, 0, 4),
					insn(BPF_JMP_JEQ_K, 1, 0, AUDIT_ARCH_X86_64),
					insn(BPF_RET_K, 0, 0, SECCOMP_RET_KILL_PROCESS),
					insn(BPF_LD_W_ABS, 0, 0, 0),
					insn(BPF_JMP_JSET_K, 0, 2, 0x40000000),
					insn(BPF_JMP_JEQ_K, 2, 0, SYS_PRLIMIT64_X32),
					insn(BPF_JMP_JEQ_K, 0, 8, SYS_PRLIMIT64_X86_64),
					insn(BPF_ALU_AND_K, 0, 0, 0xffffffff),
					insn(BPF_JMP_JEQ_K, 0, 6, SYS_PRLIMIT64_X86_64),
					insn(BPF_LD_W_ABS, 0, 0, 16),
					insn(BPF_JMP_JEQ_K, 4, 0, 0),
					insn(BPF_LD_W_ABS, 0, 0, 32),
					insn(BPF_JMP_JEQ_K, 0, 2, 0),
					insn(BPF_LD_W_ABS, 0, 0, 36),
					insn(BPF_JMP_JEQ_K, 1, 0, 0),
					insn(BPF_RET_K, 0, 0, SECCOMP_RET_ERRNO_EPERM),
					insn(BPF_RET_K, 0, 0, SECCOMP_RET_ALLOW),
				];

	const bytes = new Uint8Array(insns.length * 8);
	const dv = new DataView(bytes.buffer);
	for (let i = 0; i < insns.length; i++) {
		const row = insns[i];
		if (!row) continue;
		const off = i * 8;
		dv.setUint16(off, row.code, true);
		dv.setUint8(off + 2, row.jt);
		dv.setUint8(off + 3, row.jf);
		dv.setUint32(off + 4, row.k, true);
	}
	return { insns, bytes };
}

export function parseMountinfoHidepid(mountinfoText: string): {
	readonly foundProc: boolean;
	readonly hidepid: string | undefined;
	readonly safe: boolean;
} {
	for (const line of mountinfoText.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const sepIdx = trimmed.indexOf(" - ");
		if (sepIdx < 0) continue;
		const pre = trimmed.slice(0, sepIdx).split(" ");
		const post = trimmed.slice(sepIdx + 3).split(" ");
		const mountPoint = pre[4];
		const fsType = post[0];
		const superOpts = (post[2] ?? "").split(",");
		if (mountPoint !== "/proc" || fsType !== "proc") continue;
		const mountOpts = (pre[5] ?? "").split(",");
		for (const opt of [...mountOpts, ...superOpts]) {
			if (opt.startsWith("hidepid=")) {
				const value = opt.slice("hidepid=".length).toLowerCase();
				return {
					foundProc: true,
					hidepid: value,
					safe: value === "0" || value === "off",
				};
			}
		}
		return { foundProc: true, hidepid: "0", safe: true };
	}
	return { foundProc: false, hidepid: undefined, safe: false };
}

export function assertProcHidepidZeroSync(): void {
	if (process.platform !== "linux") return;
	const text = readFileSync("/proc/self/mountinfo", "utf8");
	const parsed = parseMountinfoHidepid(text);
	if (!parsed.safe) {
		throw new Error(
			`Refusing external confinement under /proc hidepid=${String(parsed.hidepid ?? "missing")}`,
		);
	}
}

interface LinuxExternalConfinementResult {
	readonly applied: boolean;
	readonly landlockAbi: number;
	readonly seccompApplied: boolean;
}

const openLinuxConfinementLib = () =>
	dlopen("libc.so.6", {
		prctl: {
			args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],
			returns: FFIType.i32,
		},
		syscall: {
			args: [FFIType.i64, FFIType.u64, FFIType.u64, FFIType.u64],
			returns: FFIType.i64,
		},
		close: { args: [FFIType.i32], returns: FFIType.i32 },
	});

export function applyLinuxExternalPreExecConfinement(): LinuxExternalConfinementResult {
	if (process.platform !== "linux") {
		return { applied: false, landlockAbi: 0, seccompApplied: false };
	}
	assertProcHidepidZeroSync();
	let lib: ReturnType<typeof openLinuxConfinementLib>;
	try {
		lib = openLinuxConfinementLib();
	} catch {
		throw new Error("Failed to load libc.so.6 for Linux external confinement");
	}
	const { prctl, syscall, close } = lib.symbols;

	if (prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0) {
		throw new Error("prctl(PR_SET_NO_NEW_PRIVS) failed");
	}

	let landlockAbi = 0;
	const abiRaw = Number(
		syscall(SYS_LANDLOCK_CREATE_RULESET, 0n, 0n, BigInt(LANDLOCK_CREATE_RULESET_VERSION)),
	);
	if (abiRaw >= 1) {
		landlockAbi = abiRaw;
		if (landlockAbi >= 6) {
			const attr = new Uint8Array(24);
			const adv = new DataView(attr.buffer);
			adv.setBigUint64(0, 0n, true);
			adv.setBigUint64(8, 0n, true);
			adv.setBigUint64(16, LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET | LANDLOCK_SCOPE_SIGNAL, true);
			const rulesetFd = Number(syscall(SYS_LANDLOCK_CREATE_RULESET, BigInt(ptr(attr)), 24n, 0n));
			if (rulesetFd < 0) {
				throw new Error("landlock_create_ruleset(v6 scope) failed");
			}
			try {
				if (Number(syscall(SYS_LANDLOCK_RESTRICT_SELF, BigInt(rulesetFd), 0n, 0n)) !== 0) {
					throw new Error("landlock_restrict_self(v6 scope) failed");
				}
			} finally {
				close(rulesetFd);
			}
		}
	}

	const arch = process.arch === "arm64" ? "arm64" : "x64";
	const filter = buildSeccompPrlimit64Filter(arch);
	const fprog = new Uint8Array(16);
	const fdv = new DataView(fprog.buffer);
	fdv.setUint16(0, filter.insns.length, true);
	fdv.setBigUint64(8, BigInt(ptr(filter.bytes)), true);
	if (prctl(PR_SET_SECCOMP, BigInt(SECCOMP_MODE_FILTER), BigInt(ptr(fprog)), 0n, 0n) !== 0) {
		throw new Error("prctl(PR_SET_SECCOMP, prlimit64) failed");
	}

	return { applied: true, landlockAbi, seccompApplied: true };
}

function sanitizeUnitComponent(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^-+|-+$/gu, "");
	return cleaned.slice(0, 32) || "default";
}

export function buildTransientSubSliceUnit(key: string, id: string): string {
	return `hudson-tools-${sanitizeUnitComponent(key)}-${sanitizeUnitComponent(id)}.slice`;
}

export function buildTransientScopeUnit(uuid: string): string {
	return `hudson-tool-${sanitizeUnitComponent(uuid)}.scope`;
}

export function buildSystemdScopeArgv(options: {
	readonly scopeUnit: string;
	readonly subSlice: string;
	readonly ownerUnit?: string;
	readonly cwd?: string;
	readonly expandEnvironmentSupported?: boolean;
	readonly commandArgv: readonly [string, ...string[]];
}): readonly [string, ...string[]] {
	const args: string[] = [
		"systemd-run",
		"--user",
		"--scope",
		`--unit=${options.scopeUnit}`,
		`--slice=${options.subSlice}`,
		"-p",
		"TimeoutStopSec=3s",
	];
	if (options.ownerUnit) {
		args.push("-p", `BindsTo=${options.ownerUnit}`, "-p", `After=${options.ownerUnit}`);
	}
	if (options.expandEnvironmentSupported !== false) {
		args.push("--expand-environment=no");
	}
	if (options.cwd) {
		args.push(`--working-directory=${options.cwd}`);
	}
	args.push("--", ...options.commandArgv);
	return args as [string, ...string[]];
}

export function buildOomWatchWrapper(options: {
	readonly ownerPid: number;
	readonly unitName: string;
	readonly runtimeDir: string;
	readonly command: string;
}): string {
	const sq = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
	const oomMarker = `${options.runtimeDir}/${options.unitName}.oom`;
	return [
		`owner=${options.ownerPid}`,
		`marker=${sq(oomMarker)}`,
		`cmd=${sq(options.command)}`,
		'self_pid=$(cut -d" " -f1 /proc/self/stat 2>/dev/null || echo 0)',
		'if [ -w /proc/self/oom_score_adj ]; then cur=$(cat /proc/self/oom_score_adj 2>/dev/null || echo 0); nxt=$((cur + 100)); [ "$nxt" -gt 1000 ] && nxt=1000; printf %s "$nxt" > /proc/self/oom_score_adj 2>/dev/null || true; fi',
		'cg=$(awk -F: "/^0::/{print \\$3}" /proc/self/cgroup 2>/dev/null)',
		'( while kill -0 "$owner" 2>/dev/null; do',
		'  if [ -n "$cg" ] && [ -r "/sys/fs/cgroup$cg/memory.events" ]; then',
		'    ok=$(awk "/^oom_kill /{print \\$2}" "/sys/fs/cgroup$cg/memory.events" 2>/dev/null || echo 0)',
		'    if [ "$' +
			'{ok:-0}" -gt 0 ]; then printf 1 > "$marker.tmp" && mv -f "$marker.tmp" "$marker"; break; fi',
		"  fi",
		'  kill -0 "$self_pid" 2>/dev/null || break',
		"  sleep 0.5",
		"done ) </dev/null >/dev/null 2>&1 &",
		'exec /bin/sh -c "$cmd"',
	].join("\n");
}

function readCgroupOomKillCount(cgroupDir: string | undefined): number {
	if (!cgroupDir) return 0;
	try {
		const raw = readFileSync(`${cgroupDir}/memory.events`, "utf8");
		const m = /^oom_kill\s+(\d+)/mu.exec(raw);
		return m?.[1] ? Number(m[1]) : 0;
	} catch {
		return 0;
	}
}

export function inspectOomKilled(options: {
	readonly unitName: string;
	readonly runtimeDir?: string;
	readonly scopeCgroupDir?: string;
	readonly subSliceCgroupDir?: string;
	readonly systemdResult?: string;
}): boolean {
	if (options.systemdResult === "oom-kill") return true;
	if (readCgroupOomKillCount(options.scopeCgroupDir) > 0) return true;
	if (readCgroupOomKillCount(options.subSliceCgroupDir) > 0) return true;
	if (options.runtimeDir) {
		try {
			const val = readFileSync(`${options.runtimeDir}/${options.unitName}.oom`, "utf8").trim();
			if (val === "1") return true;
		} catch {}
	}
	return false;
}

export function renderToolScopesDropIn(): string {
	return [
		"[Unit]",
		"Description=Hudson transient tool slice",
		"",
		"[Slice]",
		"MemoryHigh=80%",
		"MemoryMax=90%",
		"",
		"[Service]",
		"ExecStartPre=-/bin/sh -c 'systemctl --user stop --no-block \"hudson-tool-*.scope\" 2>/dev/null || true'",
	].join("\n");
}
