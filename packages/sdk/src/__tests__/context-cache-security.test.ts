import { afterEach, describe, expect, it, vi } from "vitest";
import { FlaggrClient } from "../client";
import { canonicalizeContext } from "../context-key";
import type { EvaluationContext } from "../types";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("canonicalizeContext", () => {
  it("is key-order invariant for both fast-path (<=4 keys) and recursive (>4 keys) objects", () => {
    expect(canonicalizeContext({ a: 1, b: 2 })).toBe(canonicalizeContext({ b: 2, a: 1 }));
    expect(canonicalizeContext({ d: 4, b: 2, c: 3, a: 1 })).toBe(
      canonicalizeContext({ a: 1, b: 2, c: 3, d: 4 })
    );
    expect(
      canonicalizeContext({ e: 5, c: 3, a: 1, d: 4, b: 2 })
    ).toBe(canonicalizeContext({ a: 1, b: 2, c: 3, d: 4, e: 5 }));
    expect(
      canonicalizeContext({ outer: { z: 1, a: 2 }, k: "v" })
    ).toBe(canonicalizeContext({ k: "v", outer: { a: 2, z: 1 } }));
  });

  it("prevents quote/delimiter injection collisions in keys and values", () => {
    const a = canonicalizeContext({ a: '1","b":"2' });
    const b = canonicalizeContext({ a: "1", b: "2" });
    expect(a).not.toBe(b);
  });

  it("handles circular references, BigInt, Date, undefined, and shared DAG objects safely", () => {
    const circular: Record<string, unknown> = { targetingKey: "u1" };
    circular.self = circular;
    expect(() => canonicalizeContext(circular as EvaluationContext)).not.toThrow();
    expect(canonicalizeContext(circular as EvaluationContext)).toContain("[Circular]");

    const circularArr: unknown[] = [1];
    circularArr.push(circularArr);
    expect(() => canonicalizeContext({ list: circularArr } as unknown as EvaluationContext)).not.toThrow();

    // BigInt tagged so it cannot collide with strings or numbers
    const withBigInt = canonicalizeContext({ id: 42n } as unknown as EvaluationContext);
    const withNum = canonicalizeContext({ id: 42 });
    const withStr = canonicalizeContext({ id: "42n" });
    expect(withBigInt).toBe('{"id":42n}');
    expect(withBigInt).not.toBe(withNum);
    expect(withBigInt).not.toBe(withStr);

    // Date tagged so it cannot collide with strings
    const d = new Date("2026-06-01T00:00:00.000Z");
    const withDate = canonicalizeContext({ since: d } as unknown as EvaluationContext);
    const withIsoStr = canonicalizeContext({ since: d.toISOString() });
    expect(withDate).not.toBe(withIsoStr);

    // Undefined omitted cleanly on objects
    expect(canonicalizeContext({ a: 1, b: undefined })).toBe(canonicalizeContext({ a: 1 }));
    expect(canonicalizeContext({ a: undefined })).toBe("{}");

    // Non-circular shared sub-objects serialize fully (not marked [Circular])
    const shared = { role: "admin" };
    const dag = canonicalizeContext({ a: shared, b: shared } as unknown as EvaluationContext);
    expect(dag).toBe('{"a":{"role":"admin"},"b":{"role":"admin"}}');
  });

  it("ignores inherited prototype properties", () => {
    const proto = { plan: "enterprise", admin: true };
    const ctx = Object.create(proto) as EvaluationContext;
    expect(canonicalizeContext(ctx)).toBe("{}");
    ctx.targetingKey = "u1";
    expect(canonicalizeContext(ctx)).toBe('{"targetingKey":"u1"}');
  });
});

describe("FlaggrClient mutated-context & cache security regressions", () => {
  it("PoC: mutating a per-call context object does not return stale cached value", async () => {
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        flagKey: string;
        context?: { plan?: string };
      };
      const value = body.context?.plan === "pro";
      return {
        ok: true,
        json: async () => ({ value, reason: "TARGETING_MATCH" }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "billing",
      cacheTtl: 60_000,
    });

    const ctx: EvaluationContext = { targetingKey: "u1", plan: "pro" };
    const first = await client.evaluate("paid", false, ctx);
    expect(first.value).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // In-place mutation of the exact same object reference
    ctx.plan = "free";
    const second = await client.evaluate("paid", false, ctx);
    expect(second.value).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    client.destroy();
  });

  it("detects in-place mutation of nested context objects", async () => {
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        context?: { attrs?: { tier?: string } };
      };
      return {
        ok: true,
        json: async () => ({
          value: body.context?.attrs?.tier === "pro",
          reason: "TARGETING_MATCH",
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "billing",
      cacheTtl: 60_000,
    });

    const ctx = { targetingKey: "u1", attrs: { tier: "pro" } } as EvaluationContext;
    expect((await client.evaluate("paid", false, ctx)).value).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    (ctx.attrs as Record<string, unknown>).tier = "free";
    expect((await client.evaluate("paid", false, ctx)).value).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    client.destroy();
  });

  it("isolates base context from caller mutation after constructor and setContext", async () => {
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        context?: { plan?: string; nested?: { tier?: string } };
      };
      return {
        ok: true,
        json: async () => ({
          value: `${body.context?.plan ?? "none"}:${body.context?.nested?.tier ?? "none"}`,
          reason: "TARGETING_MATCH",
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const initialCtx: EvaluationContext = {
      targetingKey: "u1",
      plan: "pro",
      nested: { tier: "gold" },
    };
    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "billing",
      context: initialCtx,
      cacheTtl: 0,
    });

    // Mutate caller's object after passing to constructor
    initialCtx.plan = "free";
    (initialCtx.nested as Record<string, unknown>).tier = "bronze";

    expect((await client.evaluate("tier", "none")).value).toBe("pro:gold");

    // Now test setContext isolation
    const nextCtx: EvaluationContext = {
      targetingKey: "u2",
      plan: "enterprise",
      nested: { tier: "platinum" },
    };
    client.setContext(nextCtx);
    nextCtx.plan = "tampered";
    (nextCtx.nested as Record<string, unknown>).tier = "tampered";

    expect((await client.evaluate("tier", "none")).value).toBe("enterprise:platinum");

    client.destroy();
  });

  it("does not deduplicate or cross-poison cache when context is mutated while request is in flight", async () => {
    const resolvers: Array<() => void> = [];
    const seenPlans: string[] = [];

    const fetchMock = vi.fn((_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { context?: { plan?: string } };
      const plan = body.context?.plan ?? "unknown";
      seenPlans.push(plan);
      return new Promise((resolve) => {
        resolvers.push(() =>
          resolve({
            ok: true,
            json: async () => ({ value: plan === "pro", reason: "TARGETING_MATCH" }),
          })
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "billing",
      cacheTtl: 60_000,
    });

    const ctx: EvaluationContext = { targetingKey: "u1", plan: "pro" };
    const p1 = client.evaluate("paid", false, ctx);
    await Promise.resolve();

    // Mutate context while p1 is still in flight
    ctx.plan = "free";
    const p2 = client.evaluate("paid", false, ctx);
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(seenPlans).toEqual(["pro", "free"]);

    // Resolve p1 (pro -> true) first, then p2 (free -> false)
    resolvers[0]();
    resolvers[1]();

    expect((await p1).value).toBe(true);
    expect((await p2).value).toBe(false);

    // Cache lookup for free must return false, NOT p1's true!
    expect((await client.evaluate("paid", false, { targetingKey: "u1", plan: "free" })).value).toBe(false);
    expect((await client.evaluate("paid", false, { targetingKey: "u1", plan: "pro" })).value).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    client.destroy();
  });

  it("treats differently ordered equivalent contexts as the same cache entry", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ value: "same", reason: "TARGETING_MATCH" }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "web",
      cacheTtl: 60_000,
    });

    await client.evaluate("flag", "x", { a: 1, b: 2 });
    await client.evaluate("flag", "x", { b: 2, a: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    client.destroy();
  });

  it("handles flag keys containing '|' without cache, refresh, or inflight collisions", async () => {
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        flagKey?: string;
        flags?: Array<{ key: string }>;
        context?: Record<string, unknown>;
      };
      if (String(url).endsWith("/batch")) {
        return {
          ok: true,
          json: async () => ({
            flags: (body.flags ?? []).map((f) => ({
              key: f.key,
              value: `refreshed:${f.key}`,
              reason: "STATIC",
            })),
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          value: `${body.flagKey}:${JSON.stringify(body.context ?? {})}`,
          reason: "TARGETING_MATCH",
        }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "web",
      cacheTtl: 60_000,
    });

    // Previously `a` with context `{}` produced key `a|{}` colliding with flagKey `a|{}`!
    const r1 = await client.evaluate("a", "", { b: 1 });
    const r2 = await client.evaluate('a|{"b":1}', "");
    expect(r1.value).toBe('a:{"b":1}');
    expect(r2.value).toBe('a|{"b":1}:{}');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // refresh() must refresh base-cached flag keys even when they contain `|`
    await client.refresh();
    const batchCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/batch"));
    expect(batchCall).toBeDefined();
    const batchBody = JSON.parse(String(batchCall![1]?.body)) as { flagKeys: string[] };
    expect(batchBody.flagKeys).toContain('a|{"b":1}');

    client.destroy();
  });

  it("does not read Object.prototype properties from config.defaults", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "web",
      defaults: { "real-flag": true },
    });

    expect(client.evaluateSync("toString", false)).toEqual({ value: false, reason: "DEFAULT" });
    expect(client.evaluateSync("constructor", "fallback")).toEqual({
      value: "fallback",
      reason: "DEFAULT",
    });
    expect(client.evaluateSync("__proto__", 7)).toEqual({ value: 7, reason: "DEFAULT" });

    const remoteErr = await client.evaluate("toString", false);
    expect(remoteErr.value).toBe(false);
    expect(remoteErr.reason).toBe("ERROR");

    client.destroy();
  });

  it("bounds memory usage by evicting oldest entries past maxCacheEntries", async () => {
    let seq = 0;
    const fetchMock = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { context?: { user?: number } };
      return {
        ok: true,
        json: async () => ({ value: `v${++seq}-u${body.context?.user}`, reason: "TARGETING_MATCH" }),
      };
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new FlaggrClient({
      apiUrl: "https://flaggr.test",
      serviceId: "web",
      cacheTtl: 60_000,
      maxCacheEntries: 3,
    });

    await client.evaluate("f", "", { user: 1 });
    await client.evaluate("f", "", { user: 2 });
    await client.evaluate("f", "", { user: 3 });
    await client.evaluate("f", "", { user: 4 }); // evicts user: 1
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // user: 2, 3, 4 are still cached
    await client.evaluate("f", "", { user: 2 });
    await client.evaluate("f", "", { user: 3 });
    await client.evaluate("f", "", { user: 4 });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    // user: 1 was evicted -> triggers a fresh fetch
    await client.evaluate("f", "", { user: 1 });
    expect(fetchMock).toHaveBeenCalledTimes(5);

    client.destroy();
  });
});
