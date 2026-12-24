/**
 * The engine of an `@c9up/orbit` app: the native module `ChronosEngine`, whose
 * arguments cross as JSON, or a refusal that says what the app lacks.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const calls: unknown[][] = [];

/** The methods of the app's `ChronosEngine`, or `null` when it has none. */
let methods: string[] | null = null;

// The registry orbit's host installs, once: orbit keeps the first it finds.
Reflect.set(globalThis, "__orbitNative", {
	describe: () =>
		methods &&
		JSON.stringify({ id: 1, methods: methods.map((m) => [m, "sync"]) }),
	call: (_module: number, method: number, args: string) => {
		calls.push([methods?.[method], ...JSON.parse(args)]);
		return 'v"2026-01-15T10:00:00.000Z"';
	},
	callAsync: () => {},
	setEmitter: () => {},
});

afterEach(() => {
	vi.resetModules();
});

describe("chronos > the engine of an orbit app", () => {
	it("is absent, with what to do about it, when the app has no such module", async () => {
		const engine = await import("../../src/engine.rn.js");

		expect(engine.native).toBeUndefined();
		expect(engine.unavailableFix).toContain("ChronosEngine");
	});

	it("is its native module, a zone left out sent as null", async () => {
		methods = ["add", "parseSql"];
		const engine = await import("../../src/engine.rn.js");

		expect(engine.native?.add("2026-01-14T10:00:00.000Z", 1, "day")).toBe(
			"2026-01-15T10:00:00.000Z",
		);
		engine.native?.parseSql("2026-01-15 10:00:00");
		expect(calls).toEqual([
			["add", "2026-01-14T10:00:00.000Z", 1, "day"],
			["parseSql", "2026-01-15 10:00:00", null],
		]);
	});
});
