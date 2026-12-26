/**
 * DateTime — immutable UTC datetime value object for the Ream framework.
 *
 * Zones, DST transitions, SQL/RFC parsing and recurrences belong to the Rust
 * `chronos-engine`, with no TS fallback: they are too complex to mirror, and
 * without the binary they throw a clear "build the engine" message. Plain UTC
 * steps and calendar fields are integer arithmetic, done here on epoch
 * milliseconds (see `utc.ts`): crossing into the engine cost more than the work.
 *
 * @implements Epic 36 — Chronos
 */

import {
	Duration,
	type DurationObject,
	type DurationUnit,
} from "./Duration.js";
import {
	E_CHRONOS_CONFLICTING_FIELDS,
	E_CHRONOS_INTERNAL,
	E_CHRONOS_INVALID_ARGUMENT,
	E_CHRONOS_INVALID_DATE,
	E_CHRONOS_INVALID_LOCALE,
	E_CHRONOS_INVALID_RANGE,
	E_CHRONOS_INVALID_UNIT_VALUE,
	E_CHRONOS_MISSING_UNIT,
	E_CHRONOS_OUT_OF_RANGE,
	E_CHRONOS_UNSUPPORTED_UNIT,
} from "./errors.js";
import { formatLuxon } from "./format.js";
import { nativeChronos } from "./native.js";
import {
	type CalendarDay,
	dayOfMs,
	daysInYearOf,
	dayToIsoWeek,
	dayToOrdinal,
	isoWeekday,
	isoWeeksInYear,
	isoWeekToDay,
	ordinalToDay,
	type ParsedFields,
	type ParsedText,
	parseWithFormat,
	utcDayMs,
} from "./parse.js";
import {
	addUtc,
	diffUtc,
	endOfUtc,
	MAX_MS,
	MIN_MS,
	startOfUtc,
} from "./utc.js";

export type DateUnit =
	| "second"
	| "minute"
	| "hour"
	| "day"
	| "week"
	| "month"
	| "year";
export type BoundUnit =
	| "second"
	| "minute"
	| "hour"
	| "day"
	| "week"
	| "month"
	| "year";
export type DateInput = string | Date | DateTime;
export interface DateRange {
	start: DateInput;
	end: DateInput;
}
export interface RangeCompareOptions {
	inclusiveStart?: boolean;
	inclusiveEnd?: boolean;
}
export interface RangeRelation {
	overlaps: boolean;
	aContainsB: boolean;
	bContainsA: boolean;
	aStartInB: boolean;
	aEndInB: boolean;
	bStartInA: boolean;
	bEndInA: boolean;
}
export interface CalendarParts {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	millisecond: number;
	weekday: number;
	weekNumber: number;
	weekYear: number;
	ordinal: number;
	quarter: number;
	daysInMonth: number;
	daysInYear: number;
	isLeapYear: boolean;
}

// ─── Internal helpers ────────────────────────────────────────

const MONTH_NAMES = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];

function isLeapYearOf(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysPerMonthOf(year: number): number[] {
	return [
		31,
		isLeapYearOf(year) ? 29 : 28,
		31,
		30,
		31,
		30,
		31,
		31,
		30,
		31,
		30,
		31,
	];
}

function daysInMonthOf(year: number, month: number): number {
	// Callers pass a validated 1-12 month, so the lookup lands; the fallback is
	// where that is stated instead of asserted past.
	return daysPerMonthOf(year)[month - 1] ?? 31;
}

/**
 * The only strings a `DateTime` reads: ISO 8601 calendar dates, optionally with
 * a time (`T` or, as SQL writes it, a space) and an offset (`Z`, `±HH`,
 * `±HHMM`, `±HH:MM`). Anything else is refused: V8's fallback parser turns
 * `"1"` or `"foo 2026"` into a date, and reads an offset-less time in the
 * HOST zone, so the same text named a different instant on every machine.
 */
const ISO_8601 =
	/^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(?:\s?([Zz])|\s?([+-])(\d{2})(?::?(\d{2}))?)?)?$/;

/**
 * Since 1973 every offset of the tz database is a whole number of minutes
 * (Liberia left -0:44:30 in January 1972): the engine's `zoneOffset`, which
 * answers in minutes, is then exact.
 */
const WHOLE_MINUTE_OFFSETS_FROM_MS = 94_694_400_000; // 1973-01-01

interface WallClock {
	year: number;
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
	millisecond: number;
}

/**
 * Refuse a wall-clock value that does not exist, instead of sliding to the
 * next one that does.
 *
 * `new Date('2026-02-30')` answers 2026-03-02 and `Date.UTC(…, 10, 90)` reads
 * minute 90 as 11:30: the overflow semantics are right for arithmetic — adding
 * a month to January 31st has to land somewhere — and wrong for reading input,
 * where the same slide turns a typo into a fact. Only the written value is
 * examined, never the instant it resolves to, so an offset that legitimately
 * moves the UTC day ('2026-08-10T23:00:00-05:00' → the 11th) is untouched.
 */
function assertWallClock(c: WallClock, raw: string): void {
	const integer = (unit: string, value: number, min: number, max: number) => {
		if (!Number.isInteger(value) || value < min || value > max) {
			throw new E_CHRONOS_INVALID_DATE([
				`Invalid date '${raw}': ${unit} ${String(value)} is out of range (${min}-${max}).`,
			]);
		}
	};
	integer("year", c.year, 0, 9999);
	if (!Number.isInteger(c.month) || c.month < 1 || c.month > 12) {
		throw new E_CHRONOS_INVALID_DATE([
			`Invalid date '${raw}': there is no month ${String(c.month)}.`,
		]);
	}
	const lastDay = daysInMonthOf(c.year, c.month);
	if (!Number.isInteger(c.day) || c.day < 1 || c.day > lastDay) {
		throw new E_CHRONOS_INVALID_DATE([
			`Invalid date '${raw}': ${MONTH_NAMES[c.month - 1]} ${c.year} has ${lastDay} days, so there is no day ${String(c.day)}.`,
		]);
	}
	integer("hour", c.hour, 0, 23);
	integer("minute", c.minute, 0, 59);
	integer("second", c.second, 0, 59);
	integer("millisecond", c.millisecond, 0, 999);
}

/** Epoch milliseconds of a UTC wall clock; years 0-99 stay literal (Date.UTC maps them to 19xx). */
function utcMs(c: WallClock): number {
	const d = new Date(0);
	d.setUTCFullYear(c.year, c.month - 1, c.day);
	d.setUTCHours(c.hour, c.minute, c.second, c.millisecond);
	return d.getTime();
}

const pad = (n: number, width = 2): string => String(n).padStart(width, "0");

/** Epoch milliseconds of a wall clock read in `zone`. */
function wallClockMs(c: WallClock, zone: string): number {
	if (zone === "UTC") return utcMs(c);
	const naive = `${pad(c.year, 4)}-${pad(c.month)}-${pad(c.day)}T${pad(c.hour)}:${pad(c.minute)}:${pad(c.second)}`;
	return Date.parse(nativeChronos().fromLocal(naive, zone)) + c.millisecond;
}

/** The instant itself, refusing what chronos cannot hold. */
function heldMs(ms: number, input: () => string): number {
	if (!Number.isFinite(ms)) {
		throw new E_CHRONOS_INVALID_DATE([`Invalid date ${input()}`]);
	}
	if (ms < MIN_MS || ms > MAX_MS) {
		throw new E_CHRONOS_OUT_OF_RANGE([
			`Date ${input()} is out of range: years are limited to 0000-9999.`,
		]);
	}
	return ms;
}

/**
 * Fill the units a `fromFormat` text left out, as Luxon's `fromObject` does:
 * the units larger than the largest one written come from `now`, the smaller
 * ones take their minimum. A text naming a week (`kkkk`, `W`) or only a
 * weekday is read on the ISO week calendar, one naming an ordinal (`o`) on the
 * ordinal calendar. Every unit is range-checked; hour 24 is accepted at
 * 24:00:00.000 and is midnight of the next day, as Luxon reads it.
 */
function resolveParsedFields(
	f: ParsedFields,
	now: WallClock,
	raw: string,
): WallClock {
	const hasOrdinal = f.ordinal !== undefined;
	const hasMonthDay = f.month !== undefined || f.day !== undefined;
	const hasGregorian = f.year !== undefined || hasMonthDay;
	const weekDefined = f.weekYear !== undefined || f.weekNumber !== undefined;
	if ((hasGregorian || hasOrdinal) && weekDefined) {
		throw new E_CHRONOS_CONFLICTING_FIELDS([
			"Can't mix weekYear/weekNumber units with year/month/day or ordinals",
		]);
	}
	if (hasMonthDay && hasOrdinal) {
		throw new E_CHRONOS_CONFLICTING_FIELDS([
			"Can't mix ordinal dates with month/day",
		]);
	}
	let found = false;
	const take = (given: number | undefined, current: number, min: number) => {
		if (given !== undefined) {
			found = true;
			return given;
		}
		return found ? min : current;
	};
	const range = (unit: string, value: number, min: number, max: number) => {
		if (!Number.isInteger(value) || value < min || value > max) {
			throw new E_CHRONOS_INVALID_DATE([
				`Invalid date '${raw}': ${unit} ${String(value)} is out of range (${min}-${max}).`,
			]);
		}
	};
	const nowDay: CalendarDay = {
		year: now.year,
		month: now.month,
		day: now.day,
	};
	let day: CalendarDay;
	if (weekDefined || (f.weekday !== undefined && !hasGregorian)) {
		const nowWeek = dayToIsoWeek(nowDay);
		const weekYear = take(f.weekYear, nowWeek.weekYear, 1);
		const weekNumber = take(f.weekNumber, nowWeek.weekNumber, 1);
		const weekday = take(f.weekday, nowWeek.weekday, 1);
		range("weekYear", weekYear, 0, 9999);
		range("weekNumber", weekNumber, 1, isoWeeksInYear(weekYear));
		range("weekday", weekday, 1, 7);
		day = isoWeekToDay(weekYear, weekNumber, weekday);
	} else if (hasOrdinal) {
		const year = take(f.year, now.year, 1);
		const ordinal = take(f.ordinal, dayToOrdinal(nowDay), 1);
		range("year", year, 0, 9999);
		range("ordinal", ordinal, 1, daysInYearOf(year));
		day = ordinalToDay(year, ordinal);
	} else {
		day = {
			year: take(f.year, now.year, 1),
			month: take(f.month, now.month, 1),
			day: take(f.day, now.day, 1),
		};
	}
	const clock: WallClock = {
		...day,
		hour: take(f.hour, now.hour, 0),
		minute: take(f.minute, now.minute, 0),
		second: take(f.second, now.second, 0),
		millisecond: take(f.millisecond, now.millisecond, 0),
	};
	const endOfDay =
		clock.hour === 24 &&
		clock.minute === 0 &&
		clock.second === 0 &&
		clock.millisecond === 0;
	assertWallClock(endOfDay ? { ...clock, hour: 0 } : clock, raw);
	const out = endOfDay
		? {
				...clock,
				...dayOfMs(utcDayMs(clock.year, clock.month, clock.day + 1)),
				hour: 0,
			}
		: clock;
	assertWallClock(out, raw);
	if (
		f.weekday !== undefined &&
		hasGregorian &&
		isoWeekday(out) !== f.weekday
	) {
		throw new E_CHRONOS_INVALID_DATE([
			`Invalid date '${raw}': weekday ${f.weekday} does not fall on ${pad(out.year, 4)}-${pad(out.month)}-${pad(out.day)}.`,
		]);
	}
	return out;
}

/** Now as a wall clock in `zone`, or at a fixed `offset` (minutes) when the text gave one. */
function nowWallClock(zone: string, offset: number | undefined): WallClock {
	if (offset === undefined) {
		const { year, month, day, hour, minute, second, millisecond } =
			DateTime.now(zone).calendar;
		return { year, month, day, hour, minute, second, millisecond };
	}
	const d = new Date(Date.now() + offset * 60_000);
	return {
		year: d.getUTCFullYear(),
		month: d.getUTCMonth() + 1,
		day: d.getUTCDate(),
		hour: d.getUTCHours(),
		minute: d.getUTCMinutes(),
		second: d.getUTCSeconds(),
		millisecond: d.getUTCMilliseconds(),
	};
}

/**
 * The instant of a parsed wall clock. An offset alone fixes it. A zone and an
 * offset together: the offset settles the hour a zone repeats when its clocks
 * go back, as long as the zone has that offset then; otherwise the zone wins.
 */
function instantOfParsed(
	c: WallClock,
	parsed: ParsedText,
	wallZone: string,
): number {
	if (parsed.offset !== undefined) {
		const atOffset = utcMs(c) - parsed.offset * 60_000;
		if (parsed.zone === undefined) return atOffset;
		const zoneOffset =
			parsed.zone === "UTC"
				? 0
				: nativeChronos().zoneOffset(
						new Date(heldMs(atOffset, () => `'${parsed.zone}'`)).toISOString(),
						parsed.zone,
					);
		if (zoneOffset === parsed.offset) return atOffset;
	}
	return wallClockMs(c, wallZone);
}

/** Read an ISO 8601 string; an offset-less one is a wall clock in `zone`. */
function parseIso(raw: string, zone: string): number {
	const m = ISO_8601.exec(raw);
	if (!m) {
		throw new E_CHRONOS_INVALID_DATE([
			`Invalid date '${raw}': expected ISO 8601 (YYYY-MM-DD, optionally with THH:mm[:ss[.SSS]] and an offset).`,
		]);
	}
	const c: WallClock = {
		year: Number(m[1]),
		month: Number(m[2]),
		day: Number(m[3]),
		hour: Number(m[4] ?? 0),
		minute: Number(m[5] ?? 0),
		second: Number(m[6] ?? 0),
		millisecond: Math.floor(Number(`0.${m[7] ?? "0"}`) * 1000),
	};
	assertWallClock(c, raw);
	let ms: number;
	if (m[8] !== undefined) {
		ms = utcMs(c);
	} else if (m[9] !== undefined) {
		const hours = Number(m[10]);
		const minutes = Number(m[11] ?? 0);
		if (hours > 23 || minutes > 59) {
			throw new E_CHRONOS_INVALID_DATE([
				`Invalid date '${raw}': the offset is out of range.`,
			]);
		}
		const sign = m[9] === "-" ? -1 : 1;
		ms = utcMs(c) - sign * (hours * 60 + minutes) * 60_000;
	} else {
		ms = wallClockMs(c, zone);
	}
	return heldMs(ms, () => `'${raw}'`);
}

function toMs(value: DateInput, zone = "UTC"): number {
	if (value instanceof DateTime) return value.toMillis();
	if (value instanceof Date) {
		return heldMs(value.getTime(), () => "(JS Date)");
	}
	if (typeof value !== "string") {
		throw new E_CHRONOS_INVALID_ARGUMENT([
			`Invalid date input: expected a string, a Date or a DateTime, got ${typeof value}`,
		]);
	}
	return parseIso(value, zone);
}

const CASUAL_UNIT_MS: Readonly<Record<string, number>> = {
	second: 1_000,
	minute: 60_000,
	hour: 3_600_000,
	day: 86_400_000,
	week: 604_800_000,
	month: 30 * 86_400_000,
	year: 365 * 86_400_000,
};

/** Milliseconds in one unit on Luxon's casual matrix; throws on an unknown unit. */
function casualUnitMs(unit: string): number {
	const singular = unit.endsWith("s") ? unit.slice(0, -1) : unit;
	const ms = Object.hasOwn(CASUAL_UNIT_MS, singular)
		? CASUAL_UNIT_MS[singular]
		: undefined;
	if (ms === undefined) {
		throw new E_CHRONOS_UNSUPPORTED_UNIT([`Unsupported unit: ${unit}`]);
	}
	return ms;
}

const DIFF_ORDER: readonly DurationUnit[] = [
	"years",
	"months",
	"weeks",
	"days",
	"hours",
	"minutes",
	"seconds",
	"milliseconds",
];
const CALENDAR_UNITS: ReadonlySet<DurationUnit> = new Set([
	"years",
	"months",
	"weeks",
	"days",
]);

/** A unit `toRelative` and `toRelativeCalendar` can count in. */
export type RelativeUnit =
	| "years"
	| "months"
	| "weeks"
	| "days"
	| "hours"
	| "minutes"
	| "seconds";
export type RelativeUnitLike =
	| RelativeUnit
	| "year"
	| "month"
	| "week"
	| "day"
	| "hour"
	| "minute"
	| "second";
export type RelativeRounding = "trunc" | "expand" | "round" | "floor" | "ceil";

interface RelativeFormatOptions {
	/** Compared against; now, in this value's zone, by default. */
	base?: DateInput;
	/** Overrides this value's locale. */
	locale?: Intl.LocalesArgument;
	style?: Intl.RelativeTimeFormatStyle;
	/** Reaches the formatter; the engine may not honour it. */
	numberingSystem?: string;
}

export interface ToRelativeOptions extends RelativeFormatOptions {
	/** One unit, or the units to pick the largest non-zero one from. */
	unit?: RelativeUnitLike | readonly RelativeUnitLike[];
	/** Round the count (default), or keep two decimals. */
	round?: boolean;
	/** How the count is rounded; toward zero by default. */
	rounding?: RelativeRounding;
	/** Milliseconds added away from the base before counting. */
	padding?: number;
}

export interface ToRelativeCalendarOptions extends RelativeFormatOptions {
	unit?: RelativeUnitLike;
}

const RELATIVE_UNITS: readonly RelativeUnit[] = [
	"years",
	"months",
	"weeks",
	"days",
	"hours",
	"minutes",
	"seconds",
];
const TO_RELATIVE_UNITS: readonly RelativeUnit[] = [
	"years",
	"months",
	"days",
	"hours",
	"minutes",
	"seconds",
];
const TO_RELATIVE_CALENDAR_UNITS: readonly RelativeUnit[] = [
	"years",
	"months",
	"days",
];
const BOUND_OF: Readonly<Record<RelativeUnit, BoundUnit>> = {
	years: "year",
	months: "month",
	weeks: "week",
	days: "day",
	hours: "hour",
	minutes: "minute",
	seconds: "second",
};

function relativeUnitOf(unit: unknown): RelativeUnit {
	const plural =
		typeof unit === "string" && !unit.endsWith("s") ? `${unit}s` : unit;
	const found = RELATIVE_UNITS.find((u) => u === plural);
	if (found === undefined) {
		throw new E_CHRONOS_UNSUPPORTED_UNIT([
			`Unsupported relative unit: ${String(unit)}`,
		]);
	}
	return found;
}

/** Round to `digits` decimals the way the reference library's `roundTo` does. */
function roundTo(value: number, digits: number, rounding: unknown): number {
	const factor = 10 ** digits;
	switch (rounding) {
		case "expand":
			return value > 0
				? Math.ceil(value * factor) / factor
				: Math.floor(value * factor) / factor;
		case "trunc":
			return Math.trunc(value * factor) / factor;
		case "round":
			return Math.round(value * factor) / factor;
		case "floor":
			return Math.floor(value * factor) / factor;
		case "ceil":
			return Math.ceil(value * factor) / factor;
		default:
			throw new E_CHRONOS_INVALID_ARGUMENT([
				`Value rounding ${String(rounding)} is out of range`,
			]);
	}
}

/**
 * The reference library's `diffRelative`: count `end - start` in the first
 * unit (largest first) that reaches 1, or in the one unit asked for.
 * `calendary` counts calendar boundaries crossed (yesterday is 1 day back at
 * 23:59 as at 00:01) and rounds to the nearest; otherwise the count is the
 * calendar-aware diff, truncated unless `rounding` says otherwise.
 */
function diffRelative(
	start: DateTime,
	end: DateTime,
	opts: RelativeFormatOptions & {
		units: readonly RelativeUnit[];
		unit: RelativeUnit | undefined;
		calendary: boolean;
		numeric: "always" | "auto";
		round?: boolean;
		rounding?: RelativeRounding;
	},
): string {
	const round = opts.round ?? true;
	const rounding = opts.rounding ?? "trunc";
	// NAMED DEVIATION: the reference library prints English (en, en-US) from a
	// hand-written table and every other locale through Intl. Every locale goes
	// through Intl here, so en-US gets CLDR's own short and narrow forms
	// ("2d ago" in narrow, where the table prints "2 days ago"); the long style,
	// the default, reads the same.
	const intlOptions: Intl.RelativeTimeFormatOptions & {
		numberingSystem?: string;
	} = {
		numeric: opts.numeric,
		style: opts.style ?? "long",
	};
	if (opts.numberingSystem !== undefined) {
		intlOptions.numberingSystem = opts.numberingSystem;
	}
	const formatter = new Intl.RelativeTimeFormat(
		opts.locale ?? end.locale,
		intlOptions,
	);
	const format = (count: number, unit: RelativeUnit): string =>
		formatter.format(
			roundTo(
				count,
				round || opts.calendary ? 0 : 2,
				opts.calendary ? "round" : rounding,
			),
			unit,
		);
	const differ = (unit: RelativeUnit): number => {
		if (opts.calendary) {
			const bound = BOUND_OF[unit];
			if (end.hasSame(start, bound)) return 0;
			return end.startOf(bound).diff(start.startOf(bound), unit).as(unit);
		}
		return end.diff(start, unit).as(unit);
	};

	if (opts.unit !== undefined) return format(differ(opts.unit), opts.unit);
	for (const unit of opts.units) {
		const count = differ(unit);
		if (Math.abs(count) >= 1) return format(count, unit);
	}
	const last = opts.units.at(-1);
	if (last === undefined) {
		throw new E_CHRONOS_MISSING_UNIT(["No unit to count in"]);
	}
	return format(start.toMillis() > end.toMillis() ? -0 : 0, last);
}

function durationUnitOf(unit: string): DurationUnit {
	const plural = unit.endsWith("s") ? unit : `${unit}s`;
	const found = DIFF_ORDER.find((u) => u === plural);
	if (found === undefined) {
		throw new E_CHRONOS_UNSUPPORTED_UNIT([`Unsupported unit: ${unit}`]);
	}
	return found;
}

function isCalendarUnit(unit: DateUnit): boolean {
	return (
		unit === "day" || unit === "week" || unit === "month" || unit === "year"
	);
}

/**
 * Format from a pre-composed ISO string by extracting components directly
 * from the string (no `new Date()` which normalizes to UTC).
 */
function formatFromIsoString(iso: string, pattern: string): string {
	const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/.exec(iso);
	if (!match) {
		throw new E_CHRONOS_INTERNAL([`Cannot parse ISO for format: ${iso}`]);
	}
	// Every group in the pattern is required, so a match carries all six.
	const [, y, mo, d, h, mi, s] = match;
	if (
		y === undefined ||
		mo === undefined ||
		d === undefined ||
		h === undefined ||
		mi === undefined ||
		s === undefined
	) {
		throw new E_CHRONOS_INTERNAL([`Cannot parse ISO for format: ${iso}`]);
	}
	const tokens: Record<string, string> = {
		YYYY: y,
		YY: y.slice(-2),
		MM: mo,
		DD: d,
		HH: h,
		mm: mi,
		ss: s,
		Z: iso.slice(-6),
	};
	let out = "";
	let i = 0;
	while (i < pattern.length) {
		if (pattern[i] === "[") {
			i++;
			while (i < pattern.length && pattern[i] !== "]") {
				out += pattern[i];
				i++;
			}
			if (i < pattern.length) i++;
			continue;
		}
		let matched = false;
		for (const key of ["YYYY", "YY", "MM", "DD", "HH", "mm", "ss", "Z"]) {
			if (pattern.startsWith(key, i)) {
				out += tokens[key];
				i += key.length;
				matched = true;
				break;
			}
		}
		if (!matched) {
			out += pattern[i];
			i++;
		}
	}
	return out;
}

/** The calendar of a wall clock, given as the instant UTC reads it at. */
function calendarPartsOf(wallMs: number): CalendarParts {
	const d = new Date(wallMs);
	const year = d.getUTCFullYear();
	const month = d.getUTCMonth() + 1;
	const day = d.getUTCDate();
	const isLeapYear = isLeapYearOf(year);
	const daysPerMonth = daysPerMonthOf(year);
	let ordinal = day;
	for (let m = 1; m < month; m++) ordinal += daysPerMonth[m - 1] ?? 31;
	const weekday = d.getUTCDay() || 7;
	// The ISO week belongs to the year its Thursday falls in.
	const thursday = ordinal + 4 - weekday;
	const daysInYear = isLeapYear ? 366 : 365;
	let weekYear = year;
	let thursdayOrdinal = thursday;
	if (thursday < 1) {
		weekYear = year - 1;
		thursdayOrdinal = thursday + (isLeapYearOf(weekYear) ? 366 : 365);
	} else if (thursday > daysInYear) {
		weekYear = year + 1;
		thursdayOrdinal = thursday - daysInYear;
	}
	return {
		year,
		month,
		day,
		hour: d.getUTCHours(),
		minute: d.getUTCMinutes(),
		second: d.getUTCSeconds(),
		millisecond: d.getUTCMilliseconds(),
		weekday,
		weekNumber: Math.ceil(thursdayOrdinal / 7),
		weekYear,
		ordinal,
		quarter: Math.ceil(month / 3),
		daysInMonth: daysPerMonth[month - 1] ?? 31,
		daysInYear,
		isLeapYear,
	};
}

// ─── Range helpers (no NAPI needed — pure ms comparison) ─────

function normalizeRange(range: DateRange): { start: number; end: number } {
	const start = toMs(range.start);
	const end = toMs(range.end);
	if (Number.isNaN(start) || Number.isNaN(end)) {
		throw new E_CHRONOS_INVALID_RANGE(["Invalid date range"]);
	}
	if (start > end) {
		throw new E_CHRONOS_INVALID_RANGE([
			"Invalid date range: start must be <= end",
		]);
	}
	return { start, end };
}
function rangeContains(
	outer: DateRange,
	inner: DateRange,
	opt: RangeCompareOptions = {},
): boolean {
	const o = normalizeRange(outer);
	const i = normalizeRange(inner);
	return (
		((opt.inclusiveStart ?? true) ? i.start >= o.start : i.start > o.start) &&
		((opt.inclusiveEnd ?? true) ? i.end <= o.end : i.end < o.end)
	);
}
function pointInRange(
	point: number,
	range: { start: number; end: number },
	opt: RangeCompareOptions,
): boolean {
	return (
		((opt.inclusiveStart ?? true)
			? point >= range.start
			: point > range.start) &&
		((opt.inclusiveEnd ?? true) ? point <= range.end : point < range.end)
	);
}
function rangesOverlap(
	a: DateRange,
	b: DateRange,
	opt: RangeCompareOptions = {},
): boolean {
	const na = normalizeRange(a);
	const nb = normalizeRange(b);
	// Two ranges that merely touch share exactly one instant: the later one's
	// start and the earlier one's end. It belongs to both only when BOTH bounds
	// are closed — with `||`, `[a,b)` and `[b,c)` were called overlapping even
	// though b is in neither the first range nor... it is in the second's start
	// only. An `&&` is what "the touching point is in both" means.
	const inc = (opt.inclusiveStart ?? true) && (opt.inclusiveEnd ?? true);
	return inc
		? Math.max(na.start, nb.start) <= Math.min(na.end, nb.end)
		: Math.max(na.start, nb.start) < Math.min(na.end, nb.end);
}

// ─── Zone validation ─────────────────────────────────────────

/**
 * Zones the engine has already accepted, exactly as it names them.
 *
 * Every derived value (`plus`, `startOf`, …) is built through the constructor
 * with the zone of the value it came from, so without this each one would pay
 * a native call to re-validate a zone that was checked on the way in. Only a
 * name equal to the engine's canonical spelling is remembered: the set is then
 * bounded by the tz database, whatever spellings a caller sends.
 */
const acceptedZones = new Set<string>(["UTC"]);

/**
 * Throw on a zone the tz database does not know — the one check behind every
 * entry that takes a zone (`new DateTime(input, zone)`, `DateTime.now(zone)`,
 * `setZone`), so all three refuse the same names with the same message.
 */
function assertZone(zone: string): void {
	if (acceptedZones.has(zone)) return;
	const canonical = nativeChronos().validateTimezone(zone);
	if (canonical === zone) acceptedZones.add(zone);
}

// ─── DateTime class ──────────────────────────────────────────

export class DateTime {
	/** The instant, in epoch milliseconds. */
	#ms: number;
	#zone: string;
	/** The three below are read from `#ms` and `#zone` on first use. */
	#isoText: string | undefined;
	#offsetMinutes: number | undefined;
	#parts: CalendarParts | undefined;
	/** Locale for names in `toFormat` and for `toLocaleString`; en-US unless set. */
	#locale = "en-US";

	/**
	 * @throws on a zone the tz database does not know. An unknown zone used to
	 * be stored as given and break later, on the first offset or format.
	 */
	constructor(input: string | Date = new Date(), zone = "UTC") {
		assertZone(zone);
		this.#ms = toMs(input, zone);
		this.#zone = zone;
	}

	static from(input: DateInput): DateTime {
		if (input instanceof DateTime) return input.#derive(input.#ms);
		return new DateTime(input);
	}

	/** A value derived from this one: same zone (unless given) and locale. */
	#derive(input: number | string | Date, zone = this.#zone): DateTime {
		const out = new DateTime(
			typeof input === "number" ? new Date(input) : input,
			zone,
		);
		out.#locale = this.#locale;
		return out;
	}

	/** The canonical UTC text of the instant, as the engine takes it. */
	get #iso(): string {
		this.#isoText ??= new Date(this.#ms).toISOString();
		return this.#isoText;
	}

	/** The calendar on this value's wall clock; shared, so never handed out. */
	get #calendar(): CalendarParts {
		this.#parts ??= calendarPartsOf(this.#wallMs());
		return this.#parts;
	}

	#wallMs(): number {
		if (this.#zone === "UTC") return this.#ms;
		if (this.#ms >= WHOLE_MINUTE_OFFSETS_FROM_MS) {
			return this.#ms + this.offset * 60_000;
		}
		// `1911-03-10T23:50:39.000+00:09`: the clock keeps the seconds the
		// written offset drops.
		const { iso } = nativeChronos().toZone(this.#iso, this.#zone);
		const seconds = /^\d{4}-/.test(iso)
			? Date.parse(`${iso.slice(0, 19)}Z`)
			: Number.NaN;
		if (Number.isNaN(seconds)) {
			throw new E_CHRONOS_INTERNAL([`Cannot parse ISO for calendar: ${iso}`]);
		}
		return seconds + new Date(this.#ms).getUTCMilliseconds();
	}

	/** Now, or the given wall clock, in the host's zone (Luxon's `DateTime.local`). */
	static local(
		year?: number,
		month = 1,
		day = 1,
		hour = 0,
		minute = 0,
		second = 0,
		millisecond = 0,
	): DateTime {
		const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		if (year === undefined) return DateTime.now(zone);
		return DateTime.fromObject(
			{ year, month, day, hour, minute, second, millisecond },
			{ zone },
		);
	}

	/** Now, or the given wall clock, in UTC (Luxon's `DateTime.utc`). */
	static utc(
		year?: number,
		month = 1,
		day = 1,
		hour = 0,
		minute = 0,
		second = 0,
		millisecond = 0,
	): DateTime {
		if (year === undefined) return DateTime.now();
		return DateTime.fromObject({
			year,
			month,
			day,
			hour,
			minute,
			second,
			millisecond,
		});
	}
	static now(zone?: string): DateTime {
		return new DateTime(new Date(), zone ?? "UTC");
	}
	static fromMillis(ms: number): DateTime {
		if (typeof ms !== "number") {
			throw new E_CHRONOS_INVALID_ARGUMENT([
				`fromMillis expects a number, got ${typeof ms}`,
			]);
		}
		return new DateTime(new Date(ms));
	}
	static fromSeconds(seconds: number): DateTime {
		// Same guard as fromMillis: `seconds * 1000` would turn "12" into 12 s
		// and null into the epoch.
		if (typeof seconds !== "number") {
			throw new E_CHRONOS_INVALID_ARGUMENT([
				`fromSeconds expects a number, got ${seconds === null ? "null" : typeof seconds}`,
			]);
		}
		return new DateTime(new Date(seconds * 1000));
	}
	static fromUnix(seconds: number): DateTime {
		return DateTime.fromSeconds(seconds);
	}
	static fromJSDate(date: Date): DateTime {
		if (!Number.isFinite(date.getTime())) {
			throw new E_CHRONOS_INVALID_DATE(["Invalid Date"]);
		}
		return new DateTime(date);
	}
	/**
	 * Read an ISO 8601 string. An offset-less one is a wall clock in
	 * `options.zone` (UTC by default), and the result is in that zone.
	 */
	static fromISO(text: string, options: { zone?: string } = {}): DateTime {
		return new DateTime(text, options.zone ?? "UTC");
	}

	/**
	 * Build from calendar fields, read as a wall clock in `options.zone` (UTC by
	 * default). Every field is checked: an integer within its range (minute
	 * 0-59, …), and a year read literally (50 is year 0050, not 1950).
	 */
	static fromObject(
		obj: {
			year: number;
			month: number;
			day: number;
			hour?: number;
			minute?: number;
			second?: number;
			millisecond?: number;
			/** @deprecated spelled `millisecond`, as Luxon does. */
			ms?: number;
		},
		options: { zone?: string } = {},
	): DateTime {
		const zone = options.zone ?? "UTC";
		assertZone(zone);
		const c: WallClock = {
			year: obj.year,
			month: obj.month,
			day: obj.day,
			hour: obj.hour ?? 0,
			minute: obj.minute ?? 0,
			second: obj.second ?? 0,
			millisecond: obj.millisecond ?? obj.ms ?? 0,
		};
		assertWallClock(c, JSON.stringify(obj));
		return new DateTime(
			new Date(heldMs(wallClockMs(c, zone), () => JSON.stringify(obj))),
			zone,
		);
	}
	static fromRFC2822(input: string): DateTime {
		return new DateTime(nativeChronos().parseRfc2822(input));
	}
	/**
	 * Read a SQL literal: `YYYY-MM-DD`, or `YYYY-MM-DD HH:mm[:ss[.fff]]` with an
	 * optional offset (`+00`, `+02:00` — PostgreSQL's `timestamptz` text) or
	 * IANA zone. Without one, the value is a wall clock in `options.zone` (UTC
	 * by default), and the result is in that zone.
	 */
	static fromSQL(input: string, options: { zone?: string } = {}): DateTime {
		const zone = options.zone ?? "UTC";
		assertZone(zone);
		return new DateTime(
			nativeChronos().parseSql(input, zone === "UTC" ? undefined : zone),
			zone,
		);
	}
	static fromHTTP(input: string): DateTime {
		return new DateTime(nativeChronos().parseHttp(input));
	}

	/**
	 * Read `text` written with Luxon's format tokens (`dd/MM/yyyy HH:mm`,
	 * `dd LLL yyyy 'at' h:mm a`, `kkkk-'W'WW-c`, macros such as `D` or `f`), as
	 * Luxon's `fromFormat`. Units the format leaves out are filled as Luxon
	 * fills them: larger ones from now, smaller ones with their minimum
	 * (`HH:mm` is today at that time, `MMMM` the 1st of that month this year).
	 *
	 * The wall clock is read in the zone the text names (`z`), else at the
	 * offset it writes (`Z`, `ZZ`, `ZZZ`), else in `options.zone` (UTC by
	 * default); the result is in `options.zone`. Names are matched in
	 * `options.locale` (en-US by default), which the result keeps.
	 *
	 * Two deviations, named: text that does not match the format, or names a
	 * date that does not exist, throws instead of returning an invalid value
	 * (chronos has no invalid DateTime); and there is no `setZone` option, since
	 * a chronos zone is an IANA name and an offset alone names none.
	 */
	static fromFormat(
		text: string,
		format: string,
		options: { zone?: string; locale?: string } = {},
	): DateTime {
		if (typeof text !== "string" || typeof format !== "string") {
			throw new E_CHRONOS_INVALID_ARGUMENT([
				"fromFormat requires an input string and a format",
			]);
		}
		const zone = options.zone ?? "UTC";
		assertZone(zone);
		const locale = options.locale ?? "en-US";
		const parsed = parseWithFormat(text, format, locale);
		if (
			parsed === null ||
			(Object.keys(parsed.fields).length === 0 && parsed.zone === undefined)
		) {
			throw new E_CHRONOS_INVALID_DATE([
				`Invalid date '${text}': it does not match the format '${format}'.`,
			]);
		}
		if (parsed.zone !== undefined) assertZone(parsed.zone);
		const wallZone = parsed.zone ?? zone;
		const clock = resolveParsedFields(
			parsed.fields,
			nowWallClock(wallZone, parsed.offset),
			text,
		);
		const ms = instantOfParsed(clock, parsed, wallZone);
		const out = new DateTime(new Date(heldMs(ms, () => `'${text}'`)), zone);
		out.#locale = locale;
		return out;
	}

	// ─── Timezone ───────────────────────────────────────────

	get zoneName(): string {
		return this.#zone;
	}
	get offset(): number {
		if (this.#zone === "UTC") return 0;
		this.#offsetMinutes ??= nativeChronos().zoneOffset(this.#iso, this.#zone);
		return this.#offsetMinutes;
	}

	/**
	 * The same instant in another zone, or — with `keepLocalTime` — the same
	 * wall clock in another zone (a different instant), as Luxon's `setZone`.
	 */
	setZone(zone: string, options: { keepLocalTime?: boolean } = {}): DateTime {
		assertZone(zone);
		if (!options.keepLocalTime) return this.#derive(this.#ms, zone);
		return this.#derive(new Date(wallClockMs(this.#calendar, zone)), zone);
	}
	toUTC(): DateTime {
		return this.#derive(this.#ms, "UTC");
	}

	get locale(): string {
		return this.#locale;
	}

	/** A copy whose names (`toFormat`) and `toLocaleString` default use `locale`. */
	setLocale(locale: string): DateTime {
		let canonical: string | undefined;
		try {
			[canonical] = Intl.getCanonicalLocales(locale);
		} catch (cause) {
			throw new E_CHRONOS_INVALID_LOCALE([locale], { cause });
		}
		if (canonical === undefined) {
			throw new E_CHRONOS_INVALID_LOCALE([locale]);
		}
		const out = this.#derive(this.#ms);
		out.#locale = canonical;
		return out;
	}

	/** Always true: chronos refuses invalid input instead of building an invalid value. */
	get isValid(): boolean {
		return true;
	}

	/**
	 * A copy with some calendar fields replaced, read on this value's wall
	 * clock (Luxon's `set`). Changing the month keeps the day within it unless
	 * the day is given too.
	 *
	 * @throws RangeError on a field out of range.
	 */
	set(values: {
		year?: number;
		month?: number;
		day?: number;
		hour?: number;
		minute?: number;
		second?: number;
		millisecond?: number;
	}): DateTime {
		const c = this.#calendar;
		const mixed: WallClock = {
			year: values.year ?? c.year,
			month: values.month ?? c.month,
			day: values.day ?? c.day,
			hour: values.hour ?? c.hour,
			minute: values.minute ?? c.minute,
			second: values.second ?? c.second,
			millisecond: values.millisecond ?? c.millisecond,
		};
		if (
			values.day === undefined &&
			Number.isInteger(mixed.month) &&
			mixed.month >= 1 &&
			mixed.month <= 12
		) {
			mixed.day = Math.min(mixed.day, daysInMonthOf(mixed.year, mixed.month));
		}
		assertWallClock(mixed, JSON.stringify(values));
		return this.#derive(new Date(wallClockMs(mixed, this.#zone)));
	}

	toZonedISO(): string {
		if (this.#zone === "UTC") return this.#iso;
		return nativeChronos().toZone(this.#iso, this.#zone).iso;
	}

	// ─── Arithmetic ─────────────────────────────────────────

	/**
	 * Move by `amount` units. The whole part moves on the calendar (in the
	 * value's zone for day/week/month/year); a fraction is carried as elapsed
	 * time at Luxon's casual lengths (day 24 h, month 30 days, year 365 days),
	 * so `plus(1.5, "day")` is one calendar day and twelve hours.
	 *
	 * @throws RangeError on a non-finite amount (NaN, ±Infinity, a non-number),
	 * which the native boundary would otherwise read as 0, and on a result
	 * outside years 0000-9999.
	 */
	plus(amount: number, unit: DateUnit): DateTime;
	/**
	 * Move by a duration, as Luxon's `plus(duration)`: whole years and months
	 * first (one step, so Feb 29 + 1 year 1 month is Mar 29), then whole weeks
	 * and days, both on the zone's calendar, then fractions and clock units as
	 * elapsed time.
	 */
	plus(duration: Duration | DurationObject): DateTime;
	plus(
		amountOrDuration: number | Duration | DurationObject,
		unit?: DateUnit,
	): DateTime {
		if (typeof amountOrDuration === "object" && amountOrDuration !== null) {
			return this.#plusDuration(
				amountOrDuration instanceof Duration
					? amountOrDuration
					: Duration.fromObject(amountOrDuration),
			);
		}
		if (unit === undefined) {
			throw new E_CHRONOS_MISSING_UNIT(["plus(amount, unit) needs a unit"]);
		}
		return this.#plusUnit(amountOrDuration, unit);
	}

	#plusDuration(duration: Duration): DateTime {
		const v = duration.toObject();
		const months = Math.trunc(v.years) * 12 + Math.trunc(v.months);
		const days = Math.trunc(v.weeks) * 7 + Math.trunc(v.days);
		const elapsed = Duration.fromObject({
			years: v.years - Math.trunc(v.years),
			months: v.months - Math.trunc(v.months),
			weeks: v.weeks - Math.trunc(v.weeks),
			days: v.days - Math.trunc(v.days),
			hours: v.hours,
			minutes: v.minutes,
			seconds: v.seconds,
			milliseconds: v.milliseconds,
		}).as("milliseconds");
		let out: DateTime = this.#plusUnit(months, "month");
		if (days !== 0) out = out.#plusUnit(days, "day");
		if (elapsed === 0) return out;
		return this.#derive(new Date(out.toMillis() + Math.round(elapsed)));
	}

	#plusUnit(amount: number, unit: DateUnit): DateTime {
		if (typeof amount !== "number" || !Number.isFinite(amount)) {
			throw new E_CHRONOS_INVALID_UNIT_VALUE([
				`Invalid unit value ${String(amount)}: plus/minus take a finite number`,
			]);
		}
		const unitMs = casualUnitMs(unit);
		const whole = Math.trunc(amount);
		if (!Number.isSafeInteger(whole)) {
			throw new E_CHRONOS_OUT_OF_RANGE([
				`plus(${amount}, '${unit}') is out of range: years are limited to 0000-9999`,
			]);
		}
		const shifted = whole === 0 ? this.#ms : this.#shift(whole, unit);
		return this.#derive(shifted + Math.round((amount - whole) * unitMs));
	}

	#shift(whole: number, unit: DateUnit): number {
		if (this.#zone !== "UTC" && isCalendarUnit(unit)) {
			return Date.parse(
				nativeChronos().addInZone(this.#iso, whole, unit, this.#zone),
			);
		}
		return (
			addUtc(this.#ms, whole, unit) ??
			Date.parse(nativeChronos().add(this.#iso, whole, unit))
		);
	}
	minus(amount: number, unit: DateUnit): DateTime;
	/** Move back by a duration — `plus` of its negation, as in Luxon. */
	minus(duration: Duration | DurationObject): DateTime;
	minus(
		amountOrDuration: number | Duration | DurationObject,
		unit?: DateUnit,
	): DateTime {
		if (typeof amountOrDuration === "object" && amountOrDuration !== null) {
			const duration =
				amountOrDuration instanceof Duration
					? amountOrDuration
					: Duration.fromObject(amountOrDuration);
			return this.#plusDuration(duration.negate());
		}
		if (unit === undefined) {
			throw new E_CHRONOS_MISSING_UNIT(["minus(amount, unit) needs a unit"]);
		}
		// Checked before negating: `-"1"` would turn a string into a number.
		if (typeof amountOrDuration !== "number") {
			throw new E_CHRONOS_INVALID_UNIT_VALUE([
				`Invalid unit value ${String(amountOrDuration)}: plus/minus take a finite number`,
			]);
		}
		return this.#plusUnit(-amountOrDuration, unit);
	}

	/**
	 * `this - other` as a Duration in the given unit(s), as Luxon's `diff`:
	 * calendar units are counted on this value's calendar (a day across a DST
	 * change is one day), the lowest unit keeps its fraction, and clock units
	 * take what is left. `.as(unit)` reads it as a number.
	 */
	diff(
		other: DateInput,
		unit:
			| DateUnit
			| DurationUnit
			| "millisecond"
			| ReadonlyArray<DateUnit | DurationUnit | "millisecond"> = "milliseconds",
	): Duration {
		const units = (Array.isArray(unit) ? unit : [unit]).map(durationUnitOf);
		const ordered = DIFF_ORDER.filter((u) => units.includes(u));
		if (ordered.length === 0) {
			throw new E_CHRONOS_MISSING_UNIT(["diff needs a unit"]);
		}
		const o = DateTime.from(other).setZone(this.#zone);
		const thisIsLater = this.toMillis() >= o.toMillis();
		const earlier = thisIsLater ? o : this;
		const later = thisIsLater ? this : o;

		const calendar = ordered.filter((u) => CALENDAR_UNITS.has(u));
		const clock = ordered.filter((u) => !CALENDAR_UNITS.has(u));
		const results: DurationObject = {};
		let cursor = earlier;
		for (const u of calendar) {
			results[u] = Math.trunc(later.#diffNumber(cursor, u));
			cursor = earlier.plus(results);
		}
		let out: Duration;
		const lowest = calendar.at(-1);
		if (clock.length === 0 && lowest !== undefined) {
			results[lowest] =
				(results[lowest] ?? 0) + later.#diffNumber(cursor, lowest);
			out = Duration.fromObject(results);
		} else {
			out = Duration.fromMillis(later.toMillis() - cursor.toMillis())
				.shiftTo(...clock)
				.plus(results);
		}
		return thisIsLater ? out : out.negate();
	}

	/** `this - other` in one unit, as a fractional number (calendar-aware). */
	#diffNumber(other: DateTime, unit: DurationUnit): number {
		const singular = unit.slice(0, -1);
		const n = nativeChronos();
		if (!CALENDAR_UNITS.has(unit)) return n.diff(this.#iso, other.#iso, unit);
		const days =
			this.#zone === "UTC" ? diffUtc(this.#ms, other.#ms, singular) : undefined;
		return days ?? n.diffInZone(this.#iso, other.#iso, singular, this.#zone);
	}

	// ─── Comparison ─────────────────────────────────────────

	/**
	 * Same instant — and, against another DateTime, same zone and locale, as
	 * Luxon's `equals`. Compare `toMillis()` (or use `<`, `>`) for the instant
	 * alone.
	 */
	equals(other: DateInput): boolean {
		if (other instanceof DateTime) {
			return (
				this.#ms === other.#ms &&
				this.#zone === other.#zone &&
				this.#locale === other.#locale
			);
		}
		return this.#ms === toMs(other);
	}
	isBefore(other: DateInput): boolean {
		return toMs(this) < toMs(other);
	}
	isAfter(other: DateInput): boolean {
		return toMs(this) > toMs(other);
	}
	/** Whether `other` falls in the same `unit` as this value, on this value's calendar. */
	hasSame(other: DateInput, unit: BoundUnit): boolean {
		const o = DateTime.from(other).setZone(this.#zone);
		return this.startOf(unit).toMillis() === o.startOf(unit).toMillis();
	}
	isSameDay(other: DateInput): boolean {
		return this.hasSame(other, "day");
	}

	// ─── Boundaries ─────────────────────────────────────────

	/**
	 * Truncate to the start of `unit`.
	 *
	 * A zoned value goes through the engine, and so does a unit `startOfUtc`
	 * does not know; a test holds `startOfUtc` to the engine's answers, so the
	 * two cannot drift.
	 */
	startOf(unit: BoundUnit): DateTime {
		if (this.#zone === "UTC") {
			return this.#derive(
				startOfUtc(this.#ms, unit) ?? nativeChronos().startOf(this.#iso, unit),
			);
		}
		return this.#derive(
			nativeChronos().startOfInZone(this.#iso, unit, this.#zone),
		);
	}

	/** The last instant of `unit` — see {@link startOf} on the shared routine. */
	endOf(unit: BoundUnit): DateTime {
		if (this.#zone === "UTC") {
			return this.#derive(
				endOfUtc(this.#ms, unit) ?? nativeChronos().endOf(this.#iso, unit),
			);
		}
		return this.#derive(
			nativeChronos().endOfInZone(this.#iso, unit, this.#zone),
		);
	}

	// ─── Range ──────────────────────────────────────────────

	isWithin(range: DateRange, options: RangeCompareOptions = {}): boolean {
		return rangeContains(range, { start: this, end: this }, options);
	}

	// ─── Formatting ─────────────────────────────────────────

	/**
	 * Format with chronos's moment-style tokens (`YYYY`, `YY`, `MM`, `DD`,
	 * `HH`, `mm`, `ss`, `Z`; `[text]` is literal) on this value's wall clock.
	 * Luxon's tokens (`yyyy`, `dd`, `LLL`, …) are {@link toFormat}.
	 */
	format(pattern = "YYYY-MM-DD HH:mm:ss"): string {
		if (this.#zone !== "UTC") {
			return formatFromIsoString(
				nativeChronos().toZone(this.#iso, this.#zone).iso,
				pattern,
			);
		}
		if (typeof pattern !== "string") {
			return nativeChronos().format(this.#iso, pattern);
		}
		return formatFromIsoString(`${this.#iso.slice(0, -1)}+00:00`, pattern);
	}

	/**
	 * Format with Luxon's tokens (`yyyy-MM-dd HH:mm`, `dd LLL yyyy`, `EEEE`,
	 * `ZZ`, macros such as `DD` or `t`; `'quoted'` text is literal), on this
	 * value's wall clock. {@link format} keeps chronos's moment-style tokens.
	 */
	toFormat(pattern: string): string {
		return this.#luxonFormat(pattern, false);
	}

	/** `allowZ`: a UTC value writes its offset as `Z` (ISO and SQL output). */
	#luxonFormat(pattern: string, allowZ = true): string {
		return formatLuxon(pattern, {
			parts: this.#calendar,
			ts: this.#ms,
			offset: this.offset,
			zone: this.#zone,
			locale: this.#locale,
			allowZ: allowZ && this.#zone === "UTC",
		});
	}

	toDate(): Date {
		return new Date(this.#ms);
	}

	/**
	 * ISO 8601 on this value's wall clock, as Luxon's `toISO`: `…Z` in UTC,
	 * the local offset (`2026-08-10T12:00:00.000+02:00`) in any other zone —
	 * the same instant either way.
	 */
	toISO(
		options: { suppressMilliseconds?: boolean; includeOffset?: boolean } = {},
	): string {
		const plain =
			options.suppressMilliseconds !== true && options.includeOffset !== false;
		if (this.#zone === "UTC" && plain) return this.#iso;
		return this.#luxonFormat(`yyyy-MM-dd'T'${this.#timeFormat(options)}`);
	}

	#timeFormat(options: {
		suppressMilliseconds?: boolean;
		includeOffset?: boolean;
	}): string {
		const ms =
			options.suppressMilliseconds === true && this.millisecond === 0
				? ""
				: ".SSS";
		return `HH:mm:ss${ms}${options.includeOffset === false ? "" : "ZZ"}`;
	}

	/** `yyyy-MM-dd` on this value's calendar. */
	toISODate(): string {
		return this.#luxonFormat("yyyy-MM-dd");
	}

	/** `HH:mm:ss.SSS` plus the offset, on this value's wall clock. */
	toISOTime(
		options: { suppressMilliseconds?: boolean; includeOffset?: boolean } = {},
	): string {
		return this.#luxonFormat(this.#timeFormat(options));
	}

	/** `yyyy-MM-dd`, as SQL writes a date. */
	toSQLDate(): string {
		return this.toISODate();
	}

	/** `HH:mm:ss.SSS +02:00` (`Z` in UTC), as Luxon's `toSQLTime`. */
	toSQLTime(options: { includeOffset?: boolean } = {}): string {
		return this.#luxonFormat(
			options.includeOffset === false ? "HH:mm:ss.SSS" : "HH:mm:ss.SSS ZZ",
		);
	}

	/** `yyyy-MM-dd HH:mm:ss.SSS +02:00`, as Luxon's `toSQL`. */
	toSQL(options: { includeOffset?: boolean } = {}): string {
		return `${this.toSQLDate()} ${this.toSQLTime(options)}`;
	}

	toString(): string {
		return this.toISO();
	}
	toJSON(): string {
		return this.toISO();
	}
	toMillis(): number {
		return this.#ms;
	}
	/** Epoch milliseconds, so `a < b` and `a - b` work as with Luxon. */
	valueOf(): number {
		return this.toMillis();
	}
	toSeconds(): number {
		return Math.floor(this.toMillis() / 1000);
	}

	toLocaleString(
		locale?: Intl.LocalesArgument,
		options?: Intl.DateTimeFormatOptions,
	): string {
		// The value's own zone, UTC included: without it Intl falls back to the
		// host's zone and the same value prints differently per machine.
		return new Intl.DateTimeFormat(locale ?? this.#locale, {
			timeZone: this.#zone,
			...options,
		}).format(this.toDate());
	}

	/**
	 * This value relative to `base` (now by default), as Luxon's `toRelative`:
	 * "in 1 day", "48 hours ago". The count is the calendar-aware diff in the
	 * largest unit that reaches 1, truncated toward zero, always as a number
	 * ("1 day ago", never "yesterday": that is {@link toRelativeCalendar}).
	 * Formatted in this value's locale unless `locale` is given.
	 *
	 * NAMED DEVIATION: no `quarters` unit, as chronos's Duration has none.
	 */
	toRelative(options: ToRelativeOptions = {}): string {
		const base =
			options.base === undefined
				? DateTime.now(this.#zone)
				: DateTime.from(options.base);
		const padding = options.padding
			? this.toMillis() < base.toMillis()
				? -options.padding
				: options.padding
			: 0;
		let units = TO_RELATIVE_UNITS;
		let unit: RelativeUnit | undefined;
		if (Array.isArray(options.unit)) {
			units = options.unit.map(relativeUnitOf);
		} else if (options.unit !== undefined) {
			unit = relativeUnitOf(options.unit);
		}
		return diffRelative(
			base,
			padding === 0 ? this : this.plus({ milliseconds: padding }),
			{ ...options, numeric: "always", units, unit, calendary: false },
		);
	}

	/**
	 * This value relative to `base`'s calendar, as Luxon's
	 * `toRelativeCalendar`: "yesterday", "next month", "3 days ago". Counts the
	 * calendar boundaries crossed in years, months, then days, or in `unit`.
	 */
	toRelativeCalendar(options: ToRelativeCalendarOptions = {}): string {
		const base =
			options.base === undefined
				? DateTime.now(this.#zone)
				: DateTime.from(options.base);
		return diffRelative(base, this, {
			...options,
			numeric: "auto",
			units: TO_RELATIVE_CALENDAR_UNITS,
			unit:
				options.unit === undefined ? undefined : relativeUnitOf(options.unit),
			calendary: true,
		});
	}

	// ─── Calendar accessors ─────────────────────────────────

	get calendar(): CalendarParts {
		return { ...this.#calendar };
	}
	get weekday(): number {
		return this.#calendar.weekday;
	}
	get weekNumber(): number {
		return this.#calendar.weekNumber;
	}
	get weekYear(): number {
		return this.#calendar.weekYear;
	}
	get ordinal(): number {
		return this.#calendar.ordinal;
	}
	get quarter(): number {
		return this.#calendar.quarter;
	}
	get daysInMonth(): number {
		return this.#calendar.daysInMonth;
	}
	get daysInYear(): number {
		return this.#calendar.daysInYear;
	}
	get isInLeapYear(): boolean {
		return this.#calendar.isLeapYear;
	}
	get year(): number {
		return this.#calendar.year;
	}
	get month(): number {
		return this.#calendar.month;
	}
	get day(): number {
		return this.#calendar.day;
	}
	get hour(): number {
		return this.#calendar.hour;
	}
	get minute(): number {
		return this.#calendar.minute;
	}
	get second(): number {
		return this.#calendar.second;
	}
	get millisecond(): number {
		return this.#calendar.millisecond;
	}
}

// ─── Standalone range helpers ────────────────────────────────

export function inRange(
	input: DateInput,
	range: DateRange,
	options: RangeCompareOptions = {},
): boolean {
	return DateTime.from(input).isWithin(range, options);
}
export function containsRange(
	outer: DateRange,
	inner: DateRange,
	options: RangeCompareOptions = {},
): boolean {
	return rangeContains(outer, inner, options);
}
export function overlapsRange(
	a: DateRange,
	b: DateRange,
	options: RangeCompareOptions = {},
): boolean {
	return rangesOverlap(a, b, options);
}
export function analyzeRange(
	a: DateRange,
	b: DateRange,
	options: RangeCompareOptions = {},
): RangeRelation {
	const na = normalizeRange(a);
	const nb = normalizeRange(b);
	return {
		overlaps: rangesOverlap(a, b, options),
		aContainsB: rangeContains(a, b, options),
		bContainsA: rangeContains(b, a, options),
		aStartInB: pointInRange(na.start, nb, options),
		aEndInB: pointInRange(na.end, nb, options),
		bStartInA: pointInRange(nb.start, na, options),
		bEndInA: pointInRange(nb.end, na, options),
	};
}
