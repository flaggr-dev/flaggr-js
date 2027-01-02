import type { EvaluationContext } from "./types";

const UNSAFE_JSON_STRING_RE = /["\\\x00-\x1f\uD800-\uDFFF]/;

function escapeJsonString(str: string): string {
  if (!UNSAFE_JSON_STRING_RE.test(str)) {
    return `"${str}"`;
  }
  return JSON.stringify(str);
}

function serializePrimitive(value: unknown): string {
  const t = typeof value;
  if (t === "string") return escapeJsonString(value as string);
  if (t === "number") return Number.isFinite(value as number) ? String(value) : "null";
  if (t === "boolean") return (value as boolean) ? "true" : "false";
  if (value === null) return "null";
  if (t === "bigint") return `${String(value)}n`;
  return "null";
}

function serializeValue(value: unknown, seen: Set<object>): string {
  if (value === null) return "null";
  const t = typeof value;
  if (t !== "object") {
    return serializePrimitive(value);
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? "Date(Invalid)" : `Date(${value.toISOString()})`;
  }
  if (value instanceof RegExp) {
    return `RegExp(${escapeJsonString(value.source)},${escapeJsonString(value.flags)})`;
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    const items: string[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      items[i] = serializeValue(value[i], seen);
    }
    seen.delete(value);
    return `[${items.join(",")}]`;
  }
  return serializeObject(value as Record<string, unknown>, seen);
}

function serializeObject(obj: Record<string, unknown>, seen: Set<object>): string {
  if (seen.has(obj)) return "[Circular]";
  seen.add(obj);
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const val = obj[key];
    const t = typeof val;
    if (val === undefined || t === "function" || t === "symbol") continue;
    parts.push(`${escapeJsonString(key)}:${serializeValue(val, seen)}`);
  }
  seen.delete(obj);
  return `{${parts.join(",")}}`;
}

/**
 * Compute a deterministic, collision-free, cycle-safe canonical fingerprint of an
 * evaluation context from its current own enumerable property values.
 *
 * Never memoizes by object identity (so in-place mutations always produce a new
 * key) and never reads inherited prototype properties.
 */
export function canonicalizeContext(
  context: EvaluationContext | Record<string, unknown> | undefined
): string {
  if (!context || typeof context !== "object") return "{}";
  const keys = Object.keys(context);
  const len = keys.length;
  if (len === 0) return "{}";

  // Fast path for the common case: 1-4 flat primitive properties.
  if (len <= 4) {
    const kArr: string[] = [];
    const vArr: string[] = [];
    for (let i = 0; i < len; i++) {
      const k = keys[i];
      const v = (context as Record<string, unknown>)[k];
      const t = typeof v;
      if (v === undefined || t === "function" || t === "symbol") continue;
      if (v !== null && t === "object") {
        return serializeObject(context as Record<string, unknown>, new Set());
      }
      kArr.push(k);
      vArr.push(serializePrimitive(v));
    }

    const n = kArr.length;
    if (n === 0) return "{}";
    if (n === 1) {
      return `{${escapeJsonString(kArr[0])}:${vArr[0]}}`;
    }
    if (n === 2) {
      if (kArr[0] <= kArr[1]) {
        return `{${escapeJsonString(kArr[0])}:${vArr[0]},${escapeJsonString(kArr[1])}:${vArr[1]}}`;
      }
      return `{${escapeJsonString(kArr[1])}:${vArr[1]},${escapeJsonString(kArr[0])}:${vArr[0]}}`;
    }

    // Insertion sort for 3-4 items (UTF-16 code unit order matches Array.prototype.sort).
    for (let i = 1; i < n; i++) {
      const tk = kArr[i];
      const tv = vArr[i];
      let j = i - 1;
      while (j >= 0 && kArr[j] > tk) {
        kArr[j + 1] = kArr[j];
        vArr[j + 1] = vArr[j];
        j--;
      }
      kArr[j + 1] = tk;
      vArr[j + 1] = tv;
    }

    let out = `{${escapeJsonString(kArr[0])}:${vArr[0]}`;
    for (let i = 1; i < n; i++) {
      out += `,${escapeJsonString(kArr[i])}:${vArr[i]}`;
    }
    return `${out}}`;
  }

  return serializeObject(context as Record<string, unknown>, new Set());
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function cloneNested(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (Array.isArray(value)) {
    const arr: unknown[] = new Array(value.length);
    seen.set(value, arr);
    for (let i = 0; i < value.length; i++) {
      arr[i] = cloneNested(value[i], seen);
    }
    return arr;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    // Non-plain object (e.g., class instance): keep reference rather than stripping methods.
    return value;
  }
  const copy: Record<string, unknown> = {};
  seen.set(value, copy);
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    setOwnProperty(copy, k, cloneNested((value as Record<string, unknown>)[k], seen));
  }
  return copy;
}

/**
 * Create an isolated snapshot of an evaluation context so subsequent caller
 * mutations (shallow or nested plain objects/arrays) cannot alter stored state.
 * Only own enumerable properties are copied.
 */
export function snapshotContext<T extends Record<string, unknown>>(context: T): T {
  const keys = Object.keys(context);
  const out: Record<string, unknown> = {};
  let seen: WeakMap<object, unknown> | undefined;
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = context[k];
    if (v !== null && typeof v === "object") {
      if (!seen) {
        seen = new WeakMap<object, unknown>();
        seen.set(context, out);
      }
      setOwnProperty(out, k, cloneNested(v, seen));
    } else {
      setOwnProperty(out, k, v);
    }
  }
  return out as T;
}

/** FNV-1a 32-bit — stable non-cryptographic key component for scoping cache keys. */
export function fnv32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}
