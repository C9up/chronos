/**
 * UTC calendar steps on epoch milliseconds.
 *
 * In UTC a day is always 86 400 s, so these are a few integer operations, far
 * less than one crossing into the engine costs. They answer only what they are
 * sure of: `undefined` (a unit they do not know, a result outside years
 * 0000-9999) means "ask the engine", which answers or refuses with its own
 * words. The engine stays the reference; `utc-equivalence.test.ts` compares
 * the two.
 */

/** First and last instants a value may hold: what a four-digit ISO year writes. */
export const MIN_MS = -62_167_219_200_000; // 0000-01-01T00:00:00.000Z
export const MAX_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

const DAY_MS = 86_400_000;
/** 1970-01-05, a Monday. */
const FIRST_MONDAY_MS = 4 * DAY_MS;

function fixedUnitMs(unit: string): number | undefined {
	switch (unit) {
		case "second":
			return 1_000;
		case "minute":
			return 60_000;
		case "hour":
			return 3_600_000;
		case "day":
			return DAY_MS;
		case "week":
			return 7 * DAY_MS;
		default:
			return undefined;
	}
}

/** `ms` moved by whole months, the day clamped to the target month's last. */
function addMonths(ms: number, months: number): number {
	const d = new Date(ms);
	const day = d.getUTCDate();
	d.setUTCDate(1);
	d.setUTCMonth(d.getUTCMonth() + months);
	const last = new Date(d);
	last.setUTCMonth(d.getUTCMonth() + 1, 0);
	d.setUTCDate(Math.min(day, last.getUTCDate()));
	return d.getTime();
}

const held = (ms: number): number | undefined =>
	ms >= MIN_MS && ms <= MAX_MS ? ms : undefined;

export function addUtc(
	ms: number,
	amount: number,
	unit: string,
): number | undefined {
	const fixed = fixedUnitMs(unit);
	if (fixed !== undefined) return held(ms + amount * fixed);
	if (unit === "month") return held(addMonths(ms, amount));
	if (unit === "year") return held(addMonths(ms, amount * 12));
	return undefined;
}

export function startOfUtc(ms: number, unit: string): number | undefined {
	const fixed = fixedUnitMs(unit);
	if (fixed !== undefined) {
		const origin = unit === "week" ? FIRST_MONDAY_MS : 0;
		return held(Math.floor((ms - origin) / fixed) * fixed + origin);
	}
	if (unit !== "month" && unit !== "year") return undefined;
	const d = new Date(ms);
	if (unit === "month") d.setUTCDate(1);
	else d.setUTCMonth(0, 1);
	return d.setUTCHours(0, 0, 0, 0);
}

export function endOfUtc(ms: number, unit: string): number | undefined {
	const start = startOfUtc(ms, unit);
	if (start === undefined) return undefined;
	const fixed = fixedUnitMs(unit);
	if (fixed !== undefined) return held(start + fixed - 1);
	return held(addMonths(start, unit === "month" ? 1 : 12) - 1);
}

/** `a - b` in days or weeks, signed and fractional; `undefined` for another unit. */
export function diffUtc(
	a: number,
	b: number,
	unit: string,
): number | undefined {
	if (unit !== "day" && unit !== "week") return undefined;
	const step = unit === "day" ? DAY_MS : 7 * DAY_MS;
	const gap = Math.abs(a - b);
	// Whole units and their remainder apart, as the engine adds them up: one
	// division of the gap would round the last digit differently.
	const whole = Math.floor(gap / step);
	const value = whole + (gap - whole * step) / step;
	return a >= b ? value : -value;
}
