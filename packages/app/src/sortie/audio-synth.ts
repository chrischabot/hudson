import type { SortieAudioSnapshot, SortieMode } from "./types.ts";

export const SORTIE_CEILING_DBFS = -9 as const;
export const SORTIE_CEILING_LINEAR = 10 ** (SORTIE_CEILING_DBFS / 20);

type SortieCueKind = "pulse" | "select" | "alert";

interface AudioContextLike {
	readonly state: string;
	readonly currentTime: number;
	readonly destination: unknown;
	resume?: () => Promise<void>;
	close?: () => Promise<void>;
	createOscillator?: () => {
		type: string;
		frequency: { setValueAtTime: (value: number, time: number) => void };
		connect: (target: unknown) => void;
		start: (time?: number) => void;
		stop: (time?: number) => void;
	};
	createGain?: () => {
		gain: {
			value: number;
			setValueAtTime: (value: number, time: number) => void;
			exponentialRampToValueAtTime: (value: number, time: number) => void;
		};
		connect: (target: unknown) => void;
	};
	createDynamicsCompressor?: () => {
		threshold: { value: number };
		knee: { value: number };
		ratio: { value: number };
		attack: { value: number };
		release: { value: number };
		connect: (target: unknown) => void;
	};
}

export interface SortieAudioSynth {
	readonly snapshot: () => SortieAudioSnapshot;
	readonly setEnabled: (enabled: boolean) => SortieAudioSnapshot;
	readonly setMuted: (muted: boolean) => SortieAudioSnapshot;
	readonly syncMode: (mode: SortieMode) => SortieAudioSnapshot;
	readonly triggerCue: (kind: SortieCueKind, mode: SortieMode) => SortieAudioSnapshot;
	readonly dispose: () => Promise<void>;
}

function resolveAudioContextCtor(): (new () => AudioContextLike) | undefined {
	const g = globalThis as {
		readonly AudioContext?: new () => AudioContextLike;
		readonly webkitAudioContext?: new () => AudioContextLike;
	};
	return g.AudioContext ?? g.webkitAudioContext;
}

export function clampLinearToMinus9Dbfs(gain: number): number {
	if (!Number.isFinite(gain) || gain <= 0) return 0;
	return Math.min(SORTIE_CEILING_LINEAR, gain);
}

export function createSortieAudioSynth(options?: {
	readonly enabled?: boolean;
	readonly muted?: boolean;
}): SortieAudioSynth {
	const Ctor = resolveAudioContextCtor();
	const available = typeof Ctor === "function";
	let enabled = options?.enabled ?? false;
	let muted = options?.muted ?? false;
	let voicesTriggered = 0;
	let ctx: AudioContextLike | null = null;
	let masterGain: ReturnType<NonNullable<AudioContextLike["createGain"]>> | null = null;

	const ensurePipeline = () => {
		if (!available || !Ctor) return false;
		if (ctx === null) {
			try {
				ctx = new Ctor();
				const gain = ctx.createGain?.();
				const comp = ctx.createDynamicsCompressor?.();
				if (gain && comp && ctx.destination) {
					comp.threshold.value = SORTIE_CEILING_DBFS;
					comp.knee.value = 3;
					comp.ratio.value = 12;
					comp.attack.value = 0.002;
					comp.release.value = 0.08;
					gain.gain.value = clampLinearToMinus9Dbfs(SORTIE_CEILING_LINEAR);
					gain.connect(comp);
					comp.connect(ctx.destination);
					masterGain = gain;
				}
			} catch {
				ctx = null;
				masterGain = null;
				return false;
			}
		}
		if (ctx && ctx.state === "suspended") {
			void ctx.resume?.().catch(() => {});
		}
		return ctx !== null;
	};

	const activeGainLinear = (): number =>
		enabled && !muted ? clampLinearToMinus9Dbfs(SORTIE_CEILING_LINEAR) : 0;

	const snapshot = (): SortieAudioSnapshot => ({
		available,
		enabled,
		muted,
		ceilingDbfs: SORTIE_CEILING_DBFS,
		ceilingLinear: SORTIE_CEILING_LINEAR,
		activeGainLinear: activeGainLinear(),
		voicesTriggered,
	});

	return {
		snapshot,
		setEnabled: (next) => {
			enabled = next;
			if (masterGain && ctx) {
				masterGain.gain.setValueAtTime(activeGainLinear(), ctx.currentTime);
			}
			return snapshot();
		},
		setMuted: (next) => {
			muted = next;
			if (masterGain && ctx) {
				masterGain.gain.setValueAtTime(activeGainLinear(), ctx.currentTime);
			}
			return snapshot();
		},
		syncMode: (mode) => {
			if (mode === "calm") {
				muted = true;
			}
			if (masterGain && ctx) {
				masterGain.gain.setValueAtTime(activeGainLinear(), ctx.currentTime);
			}
			return snapshot();
		},
		triggerCue: (kind, mode) => {
			if (!enabled || muted || mode === "calm") return snapshot();
			voicesTriggered += 1;
			if (!ensurePipeline() || !ctx || !masterGain) return snapshot();
			const osc = ctx.createOscillator?.();
			const env = ctx.createGain?.();
			if (!osc || !env) return snapshot();
			const now = ctx.currentTime;
			const freq = kind === "alert" ? 660 : kind === "select" ? 523.25 : 392;
			const duration = kind === "alert" ? 0.14 : 0.08;
			osc.type = kind === "alert" ? "triangle" : "sine";
			osc.frequency.setValueAtTime(freq, now);
			env.gain.setValueAtTime(clampLinearToMinus9Dbfs(SORTIE_CEILING_LINEAR * 0.5), now);
			env.gain.exponentialRampToValueAtTime(0.0001, now + duration);
			osc.connect(env);
			env.connect(masterGain);
			osc.start(now);
			osc.stop(now + duration);
			return snapshot();
		},
		dispose: async () => {
			const current = ctx;
			ctx = null;
			masterGain = null;
			if (current?.close) {
				await current.close().catch(() => {});
			}
		},
	};
}
