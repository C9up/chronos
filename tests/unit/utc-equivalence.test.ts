/**
 * UTC steps and calendar fields are computed here instead of in the engine.
 * The engine stays the reference: on seeded random instants, both must answer
 * the same, refusals included.
 */
import { describe, expect, it } from "vitest";
import { type BoundUnit, DateTime, type DateUnit } from "../../src/index.js";
import { nativeChronos } from "../../src/native.js";
import {
	addUtc,
	diffUtc,
	endOfUtc,
	MAX_MS,
	MIN_MS,
	startOfUtc,
} from "../../src/utc.js";

const UNITS: readonly (DateUnit & BoundUnit)[] = [
	"second",
	"minute",
	"hour",
	"day",
	"week",
	"month",
	"year",
];

function generator(seed: number): () => number {
	let state = seed;
	return () => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state / 2147483648;
	};
}

const random = generator(3611);
const between = (low: number, high: number): number =>
	Math.floor(low + random() * (high - low + 1));
const iso = (ms: number): string => new Date(ms).toISOString();

/** Edges first, then the whole range, then this era; often on a month's end. */
const INSTANTS: readonly number[] = [
	MIN_MS,
	MIN_MS + 1,
	MAX_MS,
	MAX_MS - 86_400_000,
	0,
	-1,
	Date.UTC(2024, 1, 29, 23, 59, 59, 999),
	Date.UTC(2023, 0, 31),
	Date.UTC(2100, 1, 28),
	...Array.from({ length: 150 }, () => between(MIN_MS, MAX_MS)),
	...Array.from({ length: 150 }, () => between(0, Date.UTC(2060, 0, 1))),
	...Array.from({ length: 100 }, () =>
		Date.UTC(between(1900, 2100), between(1, 12), 0, 12, 30, 15, 500),
	),
];

/** The engine's answer as milliseconds, or `undefined` where it refuses. */
function engineMs(run: () => string): number | undefined {
	try {
		const ms = Date.parse(run());
		return ms >= MIN_MS && ms <= MAX_MS ? ms : undefined;
	} catch {
		return undefined;
	}
}

describe("chronos > UTC arithmetic answers what the engine answers", () => {
	const engine = nativeChronos();

	it("adds and subtracts every unit", () => {
		const different: string[] = [];
		for (const ms of INSTANTS) {
			for (const unit of UNITS) {
				for (const amount of [
					1,
					-1,
					between(-40, 40),
					between(-100_000, 100_000),
				]) {
					const expected = engineMs(() => engine.add(iso(ms), amount, unit));
					const got = addUtc(ms, amount, unit);
					if (got !== expected)
						different.push(
							`${iso(ms)} + ${amount} ${unit}: ${got} ${expected}`,
						);
				}
			}
		}
		expect(different).toEqual([]);
	});

	it("finds the start and the end of every unit", () => {
		const different: string[] = [];
		for (const ms of INSTANTS) {
			for (const unit of UNITS) {
				const start = engineMs(() => engine.startOf(iso(ms), unit));
				const end = engineMs(() => engine.endOf(iso(ms), unit));
				if (startOfUtc(ms, unit) !== start)
					different.push(`start ${unit} ${iso(ms)}`);
				// Undefined asks the engine: a silence is safe, an answer must match.
				const gotEnd = endOfUtc(ms, unit);
				if (gotEnd !== undefined && gotEnd !== end)
					different.push(`end ${unit} ${iso(ms)}`);
			}
		}
		expect(different).toEqual([]);
	});

	it("counts days and weeks to the last digit", () => {
		const different: string[] = [];
		for (const [i, a] of INSTANTS.entries()) {
			const b = INSTANTS[(i * 7 + 3) % INSTANTS.length] ?? 0;
			for (const other of [b, a, a + 1 > MAX_MS ? a : a + 1]) {
				for (const unit of ["day", "week"]) {
					const expected = engine.diffInZone(iso(a), iso(other), unit, "UTC");
					if (diffUtc(a, other, unit) !== expected)
						different.push(`${iso(a)} - ${iso(other)} ${unit}`);
				}
			}
		}
		expect(different).toEqual([]);
	});

	it("reads the same calendar and the same format", () => {
		const pattern = "YYYY|YY-MM-DD[T YYYY]HH:mm:ss Z é[open";
		for (const ms of INSTANTS) {
			const value = DateTime.fromMillis(ms);
			expect(value.calendar).toEqual(engine.calendarParts(iso(ms)));
			expect(value.format(pattern)).toBe(engine.format(iso(ms), pattern));
		}
	});

	it("leaves a unit it does not know to the engine", () => {
		expect(addUtc(0, 1, "quarter")).toBeUndefined();
		expect(startOfUtc(0, "Month")).toBeUndefined();
		expect(endOfUtc(0, "decade")).toBeUndefined();
		expect(diffUtc(0, 1, "month")).toBeUndefined();
	});
});

describe("chronos > a zoned wall clock", () => {
	it("is the engine's, in every zone", () => {
		const engine = nativeChronos();
		const different: string[] = [];
		for (const zone of Intl.supportedValuesOf("timeZone")) {
			try {
				engine.validateTimezone(zone);
			} catch {
				continue;
			}
			const instants = [
				Date.UTC(1973, 0, 1),
				Date.UTC(1972, 11, 31, 23, 59, 59, 999),
				between(Date.UTC(1850, 0, 1), Date.UTC(1972, 0, 1)),
				...Array.from({ length: 6 }, () =>
					between(Date.UTC(1973, 0, 1), Date.UTC(2050, 0, 1)),
				),
			];
			for (const ms of instants) {
				const c = DateTime.fromMillis(ms).setZone(zone).calendar;
				const two = (n: number): string => String(n).padStart(2, "0");
				const got = `${c.year}-${two(c.month)}-${two(c.day)}T${two(c.hour)}:${two(c.minute)}:${two(c.second)}`;
				const expected = engine.toZone(iso(ms), zone).iso.slice(0, 19);
				if (got !== expected) different.push(`${zone} ${got} ${expected}`);
			}
		}
		expect(different).toEqual([]);
	});

	it("hands out a calendar the caller may change", () => {
		const value = DateTime.fromISO("2026-06-05T14:30:00Z");
		value.calendar.year = 1;
		expect(value.year).toBe(2026);
	});

	it("refuses a wall clock before year 0000", () => {
		const first = DateTime.fromMillis(MIN_MS).setZone("America/New_York");
		expect(() => first.calendar).toThrow("Cannot parse ISO for calendar");
	});
});
