/**
 * The engine of an `@c9up/orbit` app: its native module `ChronosEngine`, built
 * into the app from the same Rust. The app's bundler takes this file in place
 * of engine.ts (the `react-native` condition of `#engine`).
 */

import { hasNativeModule, nativeModule } from "@c9up/orbit/modules";
import type { NativeChronos } from "./native.js";

const NAME = "ChronosEngine";

export let native: NativeChronos | undefined;
export let loadError: unknown;
export const unavailableFix = `the app has no ${NAME} native module: build it with a version of @c9up/orbit that has one`;
export const host = "Orbit";

try {
	if (hasNativeModule(NAME)) {
		const engine = nativeModule<NativeChronos>(NAME);
		native = {
			...engine,
			// JSON has no `undefined`: a zone left out crosses as null.
			parseSql: (input, zone) => engine.parseSql(input, zone ?? null),
		};
	}
} catch (error) {
	loadError = error;
}
