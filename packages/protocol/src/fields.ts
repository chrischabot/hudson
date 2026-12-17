import * as Schema from "effect/Schema";

const pattern = (regExp: RegExp) => Schema.String.pipe(Schema.check(Schema.isPattern(regExp)));
const ISO_DATE =
	"(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8])))";
const ISO_TIME = "T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d+)?";

export const knownOperationStatuses = new Set<string>(["applied", "refused", "needs_owner"]);
export const knownAnswerFailureReasons = new Set<string>([
	"already_resolved",
	"stale",
	"invalid",
	"forbidden",
	"not_found",
]);

export function isValidIanaTimeZone(zone: string): boolean {
	if (zone.startsWith("+") || zone.startsWith("-")) return false;
	try {
		return Boolean(Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone);
	} catch {
		return false;
	}
}

export const NonNegInt = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
export const PosInt = Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(1)));
export const NonNegNum = Schema.Finite.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0)));
export const NonEmptyText = Schema.String.pipe(Schema.check(Schema.isMinLength(1)));
export const AnyObject = Schema.Record(Schema.String, Schema.Unknown);

export const IsoDate = pattern(new RegExp(`^${ISO_DATE}$`, "u"));
export const IsoDateTime = pattern(
	new RegExp(`^${ISO_DATE}${ISO_TIME}(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$`, "u"),
);
export const IsoUtcDateTime = pattern(new RegExp(`^${ISO_DATE}${ISO_TIME}Z$`, "u"));
export const ClockTime = pattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/u);

export const ValidUrl = Schema.String.pipe(
	Schema.check(Schema.makeFilter((value) => URL.parse(value) !== null)),
);
export const HttpsUrl = Schema.String.pipe(
	Schema.check(Schema.makeFilter((value) => URL.parse(value)?.protocol === "https:")),
);
export const HttpUrl = Schema.String.pipe(
	Schema.check(
		Schema.makeFilter((value) => {
			const parsed = URL.parse(value);
			return parsed !== null && (parsed.protocol === "http:" || parsed.protocol === "https:");
		}),
	),
);
export const WsUrl = Schema.String.pipe(
	Schema.check(Schema.makeFilter((value) => URL.parse(value)?.protocol === "ws:")),
);

export const UuidString = pattern(
	/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/u,
);
export const EmailString = pattern(
	/^(?!\.)(?!.*\.\.)([A-Za-z0-9_'+\-.]*)[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/u,
);
export const SemverString = pattern(
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[\w.-]+)?(?:\+[\w.-]+)?$/u,
);
export const Base64String = pattern(
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u,
);
export const Base64UrlString = pattern(/^[A-Za-z0-9_-]*$/u);
export const Base64Url16 = pattern(/^[A-Za-z0-9_-]{21}[AQgw]$/u);
export const Base64Url32 = pattern(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
export const Base64Url64 = pattern(/^[A-Za-z0-9_-]{85}[AQgw]$/u);
export const CompactJws = pattern(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);

export const Hex64 = pattern(/^[a-f0-9]{64}$/u);
export const Sha256Hex = pattern(/^[0-9a-f]{64}$/u);
export const GitObjectId = pattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
export const CurrencyCode = pattern(/^[A-Z]{3}$/u);
export const SingleLine = pattern(/^[^\r\n\0]*$/u);
export const DecimalCounter = pattern(/^[1-9][0-9]*$/u);
export const ProfileSlug = pattern(/^[a-z0-9][a-z0-9_-]{0,47}$/u);
export const SettingSlug = pattern(/^[a-z0-9][a-z0-9._-]{0,79}$/u);
export const SpaceSlug = pattern(/^[a-z0-9][a-z0-9-]{0,63}$/u);
export const NameSlug = pattern(/^[a-z][a-z0-9_-]{0,63}$/u);
export const TraceParent = pattern(
	/^00-(?!0{32}-)[a-f0-9]{32}-(?!0{16}-)[a-f0-9]{16}-[a-f0-9]{2}$/u,
);
