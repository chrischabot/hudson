import { expect, test } from "bun:test";
import {
	computeLeaseRenewalAtMs,
	computeLeaseRenewalDelayMs,
	LEASE_RENEW_BEFORE_MS,
	LEASE_RENEW_JITTER_MS,
} from "@hudson/inference";
import * as fc from "fast-check";

const sample = fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true });
const lifetime = fc.integer({ min: 0, max: 7 * 24 * 3_600_000 });
const instant = fc.integer({ min: 0, max: 4_102_444_800_000 });

test("a credential lease always renews inside the jitter window and never after expiry", () => {
	fc.assert(
		fc.property(instant, lifetime, sample, (now, lifetimeMs, r) => {
			const delay = computeLeaseRenewalDelayMs(lifetimeMs, r);
			const at = computeLeaseRenewalAtMs(now + lifetimeMs, r);
			expect(delay).toBeGreaterThanOrEqual(0);
			expect(delay).toBeLessThanOrEqual(lifetimeMs);
			expect(Math.abs(at - (now + lifetimeMs - LEASE_RENEW_BEFORE_MS))).toBeLessThanOrEqual(
				LEASE_RENEW_JITTER_MS,
			);
			if (lifetimeMs > LEASE_RENEW_BEFORE_MS + LEASE_RENEW_JITTER_MS) {
				expect(now + delay).toBe(at);
				expect(lifetimeMs - delay).toBeGreaterThanOrEqual(
					LEASE_RENEW_BEFORE_MS - LEASE_RENEW_JITTER_MS,
				);
			} else {
				expect(delay).toBe(Math.max(0, at - now));
			}
		}),
		{ numRuns: 2000 },
	);
});

test("renewal timing refuses inputs that could schedule a renewal at an undefined time", () => {
	fc.assert(
		fc.property(
			fc.oneof(
				fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
				lifetime,
			),
			fc.oneof(fc.constantFrom(Number.NaN, -0.5, 1, 1.5), sample),
			(value, r) => {
				const valid = Number.isFinite(value) && r >= 0 && r < 1;
				if (valid) {
					expect(() => computeLeaseRenewalDelayMs(value, r)).not.toThrow();
					expect(() => computeLeaseRenewalAtMs(value, r)).not.toThrow();
				} else {
					expect(() => computeLeaseRenewalDelayMs(value, r)).toThrow(RangeError);
					expect(() => computeLeaseRenewalAtMs(value, r)).toThrow(RangeError);
				}
			},
		),
		{ numRuns: 1000 },
	);
});
