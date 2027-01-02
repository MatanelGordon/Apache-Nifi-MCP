/** How the fields of a request body that come from different places become one (ADR-0014). */

type JsonObject = Readonly<Record<string, unknown>>;

/** What JSON text calls an object: no array, no null and no instance of a class. */
function isObject(value: unknown): value is JsonObject {
	if (value === null || typeof value !== 'object') return false;

	const prototype: unknown = Object.getPrototypeOf(value);

	return prototype === Object.prototype || prototype === null;
}

/**
 * `over` on top of `under`. Where both have an object under the same key, the two are merged the same
 * way. Anything else in `over` takes the place of what is below it, an array too. Neither is written to.
 */
export function mergeBody(under: JsonObject, over: JsonObject): JsonObject {
	const merged = Object.entries(over).map(([key, value]) => {
		// Only a key of its own: `under.__proto__` would be the prototype of every object.
		const below = Object.hasOwn(under, key) ? under[key] : undefined;

		return [key, isObject(below) && isObject(value) ? mergeBody(below, value) : value] as const;
	});

	// Spread and `fromEntries` define keys, so a key named `__proto__` stays a key.
	return { ...under, ...Object.fromEntries(merged) };
}
