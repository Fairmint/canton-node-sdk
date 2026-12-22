export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** True for strings with a non-whitespace character. */
export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

/** Excludes NaN. */
export function isNumber(value: unknown): value is number {
  return typeof value === 'number' && !Number.isNaN(value);
}

function hasProperty<K extends string, V>(
  obj: unknown,
  key: K,
  guard: (value: unknown) => value is V
): obj is Record<K, V> {
  return isRecord(obj) && key in obj && guard(obj[key]);
}

export function hasStringProperty<K extends string>(obj: unknown, key: K): obj is Record<K, string> {
  return hasProperty(obj, key, isString);
}

export function extractString(value: unknown): string | undefined {
  return isString(value) ? value : undefined;
}
