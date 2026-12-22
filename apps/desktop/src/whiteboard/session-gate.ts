import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schedule from "effect/Schedule";
import * as SynchronizedRef from "effect/SynchronizedRef";
import { BoardFault } from "./document.ts";

const VERIFIED_CODEX_SESSION_BRAND: unique symbol = Symbol("@hudson/desktop/VerifiedCodexSession");

export interface VerifiedCodexSession {
	readonly _tag: "VerifiedCodexSession";
	readonly [VERIFIED_CODEX_SESSION_BRAND]: true;
	readonly accountId: string;
	readonly planType: string;
	readonly ordinaryUsageAllowed: true;
	readonly verifiedAtMs: number;
}

type SessionGateState =
	| {
			readonly _tag: "Unverified";
			readonly boundAccountId?: string | undefined;
			readonly lastBalance?: number | undefined;
	  }
	| {
			readonly _tag: "Verified";
			readonly session: VerifiedCodexSession;
			readonly lastBalance?: number | undefined;
	  }
	| {
			readonly _tag: "Revoked";
			readonly reason: string;
			readonly boundAccountId?: string | undefined;
	  };

export interface ClockTimerHandle {
	readonly cancel: () => void;
}

export function clockNowMs(): number {
	return Effect.runSync(Clock.currentTimeMillis);
}

export function scheduleClockTimeout(ms: number, onTimeout: () => void): ClockTimerHandle {
	const fiber = Effect.runFork(
		Effect.sleep(Duration.millis(Math.max(0, ms))).pipe(Effect.andThen(Effect.sync(onTimeout))),
	);
	let cancelled = false;
	return {
		cancel: () => {
			if (cancelled) return;
			cancelled = true;
			Effect.runFork(Fiber.interrupt(fiber));
		},
	};
}

export function scheduleClockInterval(ms: number, onTick: () => void): ClockTimerHandle {
	const delay = Duration.millis(Math.max(1, ms));
	const fiber = Effect.runFork(
		Effect.sleep(delay).pipe(
			Effect.andThen(Effect.sync(onTick)),
			Effect.repeat(Schedule.spaced(delay)),
		),
	);
	let cancelled = false;
	return {
		cancel: () => {
			if (cancelled) return;
			cancelled = true;
			Effect.runFork(Fiber.interrupt(fiber));
		},
	};
}

type Fields = Readonly<Record<string, unknown>>;

const asFields = (value: unknown): Fields =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};

const INCLUDED_PLANS = new Set(["free", "go", "plus", "pro", "prolite", "promax"]);

function isIncludedPlan(plan: unknown): plan is string {
	return typeof plan === "string" && INCLUDED_PLANS.has(plan);
}

function evaluateRateLimits(limits: Fields, requireWindow: boolean): boolean {
	const main = asFields(limits.primary).usedPercent;
	const secondary = asFields(limits.secondary).usedPercent;
	const valid = (v: unknown) => typeof v === "number" && v >= 0 && v < 95;
	return (
		!limits.rateLimitReachedType &&
		!limits.spendControlReached &&
		(main === undefined ? !requireWindow : valid(main)) &&
		(secondary === undefined || valid(secondary))
	);
}

const LIMIT_FAULT_MESSAGE =
	"Your ChatGPT included usage has reached its limit. Voice stopped before paid credits could be used.";

interface CodexSessionGate {
	readonly verify: (
		readAccount: Effect.Effect<Fields, BoardFault>,
		readRateLimits: Effect.Effect<Fields, BoardFault>,
	) => Effect.Effect<VerifiedCodexSession, BoardFault>;
	readonly onAccountUpdated: (params: Fields) => Effect.Effect<boolean>;
	readonly onRateLimitsUpdated: (params: Fields) => Effect.Effect<boolean>;
	readonly currentSession: () => Effect.Effect<VerifiedCodexSession | undefined>;
	readonly requireSession: () => Effect.Effect<VerifiedCodexSession, BoardFault>;
	readonly checkLimits: (limits: Fields, requireWindow?: boolean) => Effect.Effect<boolean>;
}

export function makeCodexSessionGate(): Effect.Effect<CodexSessionGate> {
	return Effect.gen(function* () {
		const stateRef = yield* SynchronizedRef.make<SessionGateState>({ _tag: "Unverified" });

		const checkBalanceAndLimits = (
			limits: Fields,
			prevBalance: number | undefined,
			requireWindow: boolean,
		): { readonly ok: boolean; readonly nextBalance: number | undefined } => {
			if (limits.planType != null && !isIncludedPlan(limits.planType)) {
				return { ok: false, nextBalance: prevBalance };
			}
			const reported = asFields(limits.credits).balance;
			let nextBalance = prevBalance;
			if (typeof reported === "string" && reported.trim() && Number.isFinite(Number(reported))) {
				const parsed = Number(reported);
				if (prevBalance !== undefined && parsed < prevBalance) {
					return { ok: false, nextBalance: prevBalance };
				}
				nextBalance = parsed;
			}
			return { ok: evaluateRateLimits(limits, requireWindow), nextBalance };
		};

		const verify: CodexSessionGate["verify"] = (readAccount, readRateLimits) =>
			SynchronizedRef.modifyEffect(stateRef, (state) =>
				Effect.gen(function* () {
					const [accountResp, usageResp] = yield* Effect.all([readAccount, readRateLimits], {
						concurrency: "unbounded",
					});
					const account = asFields(accountResp.account);
					if (account.type !== "chatgpt") {
						const reason = "Sign in to Codex with ChatGPT. Whiteboard voice never uses an API key.";
						return yield* Effect.fail(new BoardFault(reason));
					}
					if (!isIncludedPlan(account.planType)) {
						return yield* Effect.fail(
							new BoardFault(
								"Whiteboard voice requires included usage on a personal ChatGPT plan.",
							),
						);
					}
					if (typeof usageResp.accountId !== "string" || !usageResp.accountId.trim()) {
						return yield* Effect.fail(new BoardFault(LIMIT_FAULT_MESSAGE));
					}
					const boundAccountId =
						state._tag === "Verified" ? state.session.accountId : state.boundAccountId;
					if (boundAccountId && boundAccountId !== usageResp.accountId) {
						return yield* Effect.fail(
							new BoardFault("Your Codex account changed. Reconnect to start a new conversation."),
						);
					}
					const limits = asFields(usageResp.rateLimits);
					const prevBalance = state._tag === "Revoked" ? undefined : state.lastBalance;
					const { ok, nextBalance } = checkBalanceAndLimits(limits, prevBalance, true);
					if (usageResp.ordinaryUsageAllowed !== true || !ok) {
						return yield* Effect.fail(new BoardFault(LIMIT_FAULT_MESSAGE));
					}
					const nowMs = yield* Clock.currentTimeMillis;
					const session: VerifiedCodexSession = {
						_tag: "VerifiedCodexSession",
						[VERIFIED_CODEX_SESSION_BRAND]: true,
						accountId: usageResp.accountId,
						planType: account.planType,
						ordinaryUsageAllowed: true,
						verifiedAtMs: nowMs,
					};
					return [
						session,
						{ _tag: "Verified" as const, session, lastBalance: nextBalance },
					] as const;
				}),
			);

		const onAccountUpdated: CodexSessionGate["onAccountUpdated"] = (params) =>
			SynchronizedRef.modify(stateRef, (state) => {
				const authOk = params.authMode === "chatgpt";
				const planOk = params.planType === undefined || isIncludedPlan(params.planType);
				const usageOk = params.ordinaryUsageAllowed !== false;
				if (!authOk || !planOk || !usageOk) {
					const boundAccountId =
						state._tag === "Verified" ? state.session.accountId : state.boundAccountId;
					return [
						false,
						{
							_tag: "Revoked" as const,
							reason: !authOk
								? "Codex sign-in changed away from ChatGPT."
								: "Codex account usage is no longer eligible.",
							boundAccountId,
						},
					] as const;
				}
				return [true, state] as const;
			});

		const onRateLimitsUpdated: CodexSessionGate["onRateLimitsUpdated"] = (params) =>
			SynchronizedRef.modify(stateRef, (state) => {
				const limits = asFields(params.rateLimits ?? params);
				const prevBalance = state._tag === "Revoked" ? undefined : state.lastBalance;
				const { ok, nextBalance } = checkBalanceAndLimits(limits, prevBalance, false);
				if (params.ordinaryUsageAllowed === false || !ok) {
					const boundAccountId =
						state._tag === "Verified" ? state.session.accountId : state.boundAccountId;
					return [
						false,
						{
							_tag: "Revoked" as const,
							reason: LIMIT_FAULT_MESSAGE,
							boundAccountId,
						},
					] as const;
				}
				const nextState: SessionGateState =
					state._tag === "Verified"
						? { ...state, lastBalance: nextBalance }
						: state._tag === "Unverified"
							? { ...state, lastBalance: nextBalance }
							: state;
				return [true, nextState] as const;
			});

		const checkLimits: CodexSessionGate["checkLimits"] = (limits, requireWindow = false) =>
			SynchronizedRef.modify(stateRef, (state) => {
				const prevBalance = state._tag === "Revoked" ? undefined : state.lastBalance;
				const { ok, nextBalance } = checkBalanceAndLimits(limits, prevBalance, requireWindow);
				const nextState: SessionGateState =
					state._tag === "Verified"
						? { ...state, lastBalance: nextBalance }
						: state._tag === "Unverified"
							? { ...state, lastBalance: nextBalance }
							: state;
				return [ok, nextState] as const;
			});

		const currentSession: CodexSessionGate["currentSession"] = () =>
			SynchronizedRef.get(stateRef).pipe(
				Effect.map((state) => (state._tag === "Verified" ? state.session : undefined)),
			);

		const requireSession: CodexSessionGate["requireSession"] = () =>
			SynchronizedRef.get(stateRef).pipe(
				Effect.flatMap((state) =>
					state._tag === "Verified"
						? Effect.succeed(state.session)
						: Effect.fail(
								new BoardFault(
									state._tag === "Revoked"
										? state.reason
										: "Codex session must be verified before starting whiteboard actions.",
								),
							),
				),
			);

		return {
			verify,
			onAccountUpdated,
			onRateLimitsUpdated,
			currentSession,
			requireSession,
			checkLimits,
		};
	});
}
