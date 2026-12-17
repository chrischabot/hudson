const DAY_MS = 86_400_000;

interface LocalDate {
	readonly year: number;
	readonly month: number;
	readonly day: number;
}

export const validZone = (zone: string): boolean => {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
};

const wallClock = (at: number, zone: string) => {
	const parts = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone: zone,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hourCycle: "h23",
		})
			.formatToParts(at)
			.map((part) => [part.type, Number(part.value)]),
	);
	return {
		year: parts.year ?? 1970,
		month: parts.month ?? 1,
		day: parts.day ?? 1,
		asUtc: Date.UTC(
			parts.year ?? 1970,
			(parts.month ?? 1) - 1,
			parts.day ?? 1,
			parts.hour ?? 0,
			parts.minute ?? 0,
			parts.second ?? 0,
		),
	};
};

export const parseDate = (value: string): LocalDate | undefined => {
	const [year = 0, month = 0, day = 0] = value.split("-").map(Number);
	const check = new Date(Date.UTC(year, month - 1, day));
	return check.getUTCFullYear() === year &&
		check.getUTCMonth() === month - 1 &&
		check.getUTCDate() === day
		? { year, month, day }
		: undefined;
};

export const addDays = (date: LocalDate, days: number): LocalDate => {
	const next = new Date(Date.UTC(date.year, date.month - 1, date.day) + days * DAY_MS);
	return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
};

// invariant(mission-control-14): a local day starts at the first instant that carries its date in the named zone, so a 23 or 25 hour day and a midnight that does not exist both resolve to one boundary.
export function startOfDay(date: LocalDate, zone: string): number {
	const target = Date.UTC(date.year, date.month - 1, date.day);
	const offsets = [target - DAY_MS, target, target + DAY_MS].map(
		(at) => wallClock(at, zone).asUtc - at,
	);
	const exact = [...new Set(offsets)]
		.map((offset) => target - offset)
		.filter((at) => wallClock(at, zone).asUtc === target)
		.sort((a, b) => a - b)[0];
	if (exact !== undefined) return exact;
	let low = target - DAY_MS;
	let high = target + DAY_MS;
	while (high - low > 1000) {
		const middle = Math.floor((low + high) / 2000) * 1000;
		if (wallClock(middle, zone).asUtc >= target) high = middle;
		else low = middle;
	}
	return high;
}

export const localDate = (at: number, zone: string): LocalDate => wallClock(at, zone);

export function weekdayStart(
	now: number,
	zone: string,
	weekday: number,
	weeksAgo: number,
): LocalDate {
	const today = localDate(now, zone);
	const current = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
	const monday = addDays(today, -((current + 6) % 7));
	return addDays(monday, ((weekday + 6) % 7) - 7 * weeksAgo);
}

export const zoneCity = (zone: string): string =>
	(zone.split("/").at(-1) ?? zone).replaceAll("_", " ");

export const dayLabel = (at: number, zone: string): string =>
	new Intl.DateTimeFormat("en-GB", {
		timeZone: zone,
		weekday: "short",
		day: "numeric",
		month: "short",
	})
		.format(at)
		.replace(",", "");
