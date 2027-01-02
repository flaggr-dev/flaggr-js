import { afterEach, describe, expect, it, vi } from "vitest";
import { SmartCache } from "../smart-cache";
import type { EvaluationContext } from "../types";

afterEach(() => {
  vi.useRealTimers();
});

describe("SmartCache security hardening", () => {
  it("does not mutate the caller's relevantFields array", () => {
    const cache = new SmartCache();
    const fields = ["plan", "country", "tier"];
    cache.setRelevantFields("checkout", fields);
    expect(fields).toEqual(["plan", "country", "tier"]);
  });

  it("avoids delimiter and type collisions in contextual cache keys", () => {
    const cache = new SmartCache({ freshTtl: 10_000, staleTtl: 60_000 });
    cache.setRelevantFields("flag", ["a", "b"]);

    // Delimiter injection: previously "a=1|b=2|b=3" vs "a=1|b=2|3"
    cache.set("flag", { value: "first", reason: "TARGETING_MATCH" }, { a: "1|b=2", b: "3" });
    cache.set("flag", { value: "second", reason: "TARGETING_MATCH" }, { a: "1", b: "2|3" });

    expect(cache.get("flag", { a: "1|b=2", b: "3" }).value?.value).toBe("first");
    expect(cache.get("flag", { a: "1", b: "2|3" }).value?.value).toBe("second");

    // Type distinction: number 1 vs string "1"
    cache.set("flag", { value: "num", reason: "TARGETING_MATCH" }, { a: 1 });
    cache.set("flag", { value: "str", reason: "TARGETING_MATCH" }, { a: "1" });
    expect(cache.get("flag", { a: 1 }).value?.value).toBe("num");
    expect(cache.get("flag", { a: "1" }).value?.value).toBe("str");
  });

  it("ignores inherited prototype properties on context objects", () => {
    const cache = new SmartCache({ freshTtl: 10_000, staleTtl: 60_000 });
    cache.setRelevantFields("flag", ["toString", "plan"]);

    const protoCtx = Object.create({ plan: "pro" }) as EvaluationContext;
    cache.set("flag", { value: "base", reason: "DEFAULT" }, {});

    // Inherited `plan` and `Object.prototype.toString` must not partition the key
    expect(cache.get("flag", protoCtx).value?.value).toBe("base");
    expect(cache.getCacheKey("flag", protoCtx)).toBe(cache.getCacheKey("flag", {}));
  });

  it("invalidateAll(flagKey) does not collide with flag keys containing ':'", () => {
    const cache = new SmartCache({ freshTtl: 10_000, staleTtl: 60_000 });
    cache.setRelevantFields("foo", ["env"]);
    cache.set("foo", { value: "a", reason: "STATIC" }, { env: "prod" });
    cache.set("foo:bar", { value: "b", reason: "STATIC" });
    cache.set("foo:bar:baz", { value: "c", reason: "STATIC" });

    cache.invalidateAll("foo");

    expect(cache.get("foo", { env: "prod" }).status).toBe("miss");
    expect(cache.get("foo:bar").value?.value).toBe("b");
    expect(cache.get("foo:bar:baz").value?.value).toBe("c");
    expect(cache.getStats().size).toBe(2);
  });

  it("prevents async revalidation from poisoning another context when caller mutates context", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);

    const cache = new SmartCache({ freshTtl: 10, staleTtl: 100 });
    cache.setRelevantFields("paid", ["plan"]);

    let resolveReval!: (res: { value: boolean; reason: "TARGETING_MATCH" }) => void;
    const seenContexts: Array<EvaluationContext | undefined> = [];
    cache.setRevalidator(async (_flagKey, ctx) => {
      seenContexts.push(ctx ? { ...ctx } : undefined);
      return new Promise((resolve) => {
        resolveReval = resolve;
      });
    });

    const ctx: EvaluationContext = { targetingKey: "u1", plan: "pro" };
    cache.set("paid", { value: true, reason: "TARGETING_MATCH" }, ctx);

    // Move into stale window and trigger revalidation for plan: "pro"
    vi.setSystemTime(20);
    expect(cache.get("paid", ctx).status).toBe("stale");

    // Mutate caller context while revalidation is in flight!
    ctx.plan = "free";

    // Revalidation resolves with pro's updated value (`true`)
    resolveReval({ value: true, reason: "TARGETING_MATCH" });
    await vi.runAllTimersAsync();
    await Promise.resolve();

    // Revalidator must have received the unmutated snapshot ("pro")
    expect(seenContexts[0]?.plan).toBe("pro");

    // `plan: "free"` must NOT have been poisoned with `true`!
    expect(cache.get("paid", { targetingKey: "u1", plan: "free" }).status).toBe("miss");
    // `plan: "pro"` must have the fresh revalidated value
    expect(cache.get("paid", { targetingKey: "u1", plan: "pro" })).toMatchObject({
      status: "fresh",
      value: { value: true },
    });
  });
});
