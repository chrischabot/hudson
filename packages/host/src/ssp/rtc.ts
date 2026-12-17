import * as Effect from "effect/Effect";
import { HostCallError } from "../errors.ts";
import type { SspDeps, SspHandlers } from "./context.ts";
import { decodeSspParams } from "./settings.ts";

const rtcUnavailable = () =>
	Effect.fail(
		new HostCallError({
			code: "unavailable",
			message: "WebRTC signalling is unavailable on this host.",
		}),
	);

export const makeRtcHandlers = (deps: SspDeps): SspHandlers => ({
	"rtc.offer": ({ params }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeSspParams("rtc.offer", params)) as {
				readonly attempt: string;
				readonly sdp: string;
			};
			const rtc = deps.nativeCarriers?.rtc;
			if (!rtc) return yield* rtcUnavailable();
			return yield* rtc.offer({ attempt: decoded.attempt, sdp: decoded.sdp });
		}),
	"rtc.candidate": ({ params }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeSspParams("rtc.candidate", params)) as {
				readonly attempt: string;
				readonly candidate: string | null;
				readonly mid: string | null;
			};
			const rtc = deps.nativeCarriers?.rtc;
			if (!rtc) return yield* rtcUnavailable();
			return yield* rtc.candidate({
				attempt: decoded.attempt,
				candidate: decoded.candidate,
				mid: decoded.mid,
			});
		}),
	"rtc.cancel": ({ params }) =>
		Effect.gen(function* () {
			const decoded = (yield* decodeSspParams("rtc.cancel", params)) as {
				readonly attempt: string;
			};
			const rtc = deps.nativeCarriers?.rtc;
			if (!rtc) return yield* rtcUnavailable();
			return yield* rtc.cancel({ attempt: decoded.attempt });
		}),
});
