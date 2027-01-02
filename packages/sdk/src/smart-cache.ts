/**
 * Smart cache with stale-while-revalidate and contextual partitioning.
 *
 * Features:
 *  - Fresh / Stale / Expired cache states
 *  - Background revalidation on stale hits
 *  - Contextual cache keys (only relevant context fields matter)
 *  - LRU eviction when maxEntries exceeded
 *  - Cache analytics (hit/miss/stale counters)
 */

import type { FlagValue, EvaluationContext, EvaluationResult } from "./types";
import { canonicalizeContext, snapshotContext } from "./context-key";

export interface SmartCacheConfig {
  /** How long data is "fresh" — serve without revalidation (ms). Default: 10_000 */
  freshTtl: number;
  /** How long stale data can be served while revalidating (ms). Default: 60_000 */
  staleTtl: number;
  /** Max cache entries — LRU eviction. Default: 500 */
  maxEntries: number;
  /** Enable contextual cache partitioning. Default: true */
  contextPartitioning: boolean;
}

export type CacheStatus = "fresh" | "stale" | "expired" | "miss";

export interface CacheResult<T extends FlagValue = FlagValue> {
  status: CacheStatus;
  value?: EvaluationResult<T>;
}

export interface CacheStats {
  hits: number;
  misses: number;
  staleHits: number;
  evictions: number;
  size: number;
  hitRate: number;
}

interface CacheEntry<T extends FlagValue = FlagValue> {
  value: EvaluationResult<T>;
  freshUntil: number;
  staleUntil: number;
  lastAccessed: number;
}

const DEFAULT_CONFIG: SmartCacheConfig = {
  freshTtl: 10_000,
  staleTtl: 60_000,
  maxEntries: 500,
  contextPartitioning: true,
};

export class SmartCache {
  /** Two-level map: flagKey → canonicalContextPartitionKey → CacheEntry */
  private entries: Map<string, Map<string, CacheEntry>> = new Map();
  private totalEntries = 0;
  private config: SmartCacheConfig;
  /** Revalidation callbacks registered by consumer */
  private revalidator: ((flagKey: string, context?: EvaluationContext) => Promise<EvaluationResult | null>) | null = null;
  /** Track which (flagKey, ctxKey) pairs are being revalidated to avoid duplicate fetches */
  private pendingRevalidations: Set<string> = new Set();

  // Analytics
  private _hits = 0;
  private _misses = 0;
  private _staleHits = 0;
  private _evictions = 0;
  /** Monotonic counter for LRU ordering (Date.now() has insufficient resolution) */
  private _accessCounter = 0;

  /** Mapping from flagKey → sorted, deduplicated list of context properties used in targeting */
  private relevantFields: Map<string, string[]> = new Map();

  constructor(config: Partial<SmartCacheConfig> = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * Set the revalidation function called on stale cache hits.
   */
  setRevalidator(fn: (flagKey: string, context?: EvaluationContext) => Promise<EvaluationResult | null>): void {
    this.revalidator = fn;
  }

  /**
   * Register which context fields are relevant for a flag's targeting rules.
   * This enables contextual cache partitioning — only relevant fields
   * contribute to the cache key.
   */
  setRelevantFields(flagKey: string, fields: string[]): void {
    // Copy & sort without mutating the caller's array.
    this.relevantFields.set(flagKey, [...new Set(fields)].sort());
  }

  /**
   * Compute the collision-free canonical context partition key for a flag.
   */
  private getContextPartitionKey(flagKey: string, context?: EvaluationContext): string {
    if (!this.config.contextPartitioning || !context) {
      return "";
    }

    const fields = this.relevantFields.get(flagKey);
    if (!fields || fields.length === 0) {
      return "";
    }

    const projected: Record<string, unknown> = {};
    let count = 0;
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i];
      if (Object.prototype.hasOwnProperty.call(context, field)) {
        const val = context[field];
        if (val !== undefined) {
          if (field === "__proto__") {
            Object.defineProperty(projected, field, {
              value: val,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          } else {
            projected[field] = val;
          }
          count++;
        }
      }
    }

    if (count === 0) return "";
    return canonicalizeContext(projected);
  }

  /**
   * Generate a collision-free cache key incorporating relevant context fields.
   */
  getCacheKey(flagKey: string, context?: EvaluationContext): string {
    const ctxKey = this.getContextPartitionKey(flagKey, context);
    const encodedFlag = JSON.stringify(flagKey);
    return ctxKey ? `${encodedFlag}:${ctxKey}` : encodedFlag;
  }

  /**
   * Get a value from the cache.
   */
  get<T extends FlagValue = FlagValue>(flagKey: string, context?: EvaluationContext): CacheResult<T> {
    const ctxKey = this.getContextPartitionKey(flagKey, context);
    const perFlag = this.entries.get(flagKey);
    const entry = perFlag?.get(ctxKey) as CacheEntry<T> | undefined;

    if (!entry) {
      this._misses++;
      return { status: "miss" };
    }

    const now = Date.now();

    if (now < entry.freshUntil) {
      this._hits++;
      entry.lastAccessed = ++this._accessCounter;
      return { status: "fresh", value: entry.value };
    }

    if (now < entry.staleUntil) {
      this._staleHits++;
      entry.lastAccessed = ++this._accessCounter;
      // Trigger background revalidation with a snapshotted context bound to (flagKey, ctxKey)
      this.triggerRevalidation(flagKey, ctxKey, context);
      return { status: "stale", value: entry.value };
    }

    // Expired — remove and report miss
    if (perFlag && perFlag.delete(ctxKey)) {
      this.totalEntries--;
      if (perFlag.size === 0) this.entries.delete(flagKey);
    }
    this._misses++;
    return { status: "expired" };
  }

  /**
   * Store a value in the cache.
   */
  set<T extends FlagValue = FlagValue>(
    flagKey: string,
    result: EvaluationResult<T>,
    context?: EvaluationContext
  ): void {
    const ctxKey = this.getContextPartitionKey(flagKey, context);
    this.setByPartitionKey(flagKey, ctxKey, result);
  }

  private setByPartitionKey<T extends FlagValue = FlagValue>(
    flagKey: string,
    ctxKey: string,
    result: EvaluationResult<T>
  ): void {
    if (this.config.maxEntries <= 0) return;

    const now = Date.now();
    let perFlag = this.entries.get(flagKey);
    const alreadyExists = perFlag?.has(ctxKey) ?? false;

    // Evict if at capacity
    if (!alreadyExists && this.totalEntries >= this.config.maxEntries) {
      this.evictLRU();
      // Re-fetch in case eviction emptied and removed `perFlag`
      perFlag = this.entries.get(flagKey);
    }

    if (!perFlag) {
      perFlag = new Map();
      this.entries.set(flagKey, perFlag);
    }

    if (!alreadyExists) {
      this.totalEntries++;
    }

    perFlag.set(ctxKey, {
      value: result as EvaluationResult,
      freshUntil: now + this.config.freshTtl,
      staleUntil: now + this.config.freshTtl + this.config.staleTtl,
      lastAccessed: ++this._accessCounter,
    });
  }

  /**
   * Invalidate a specific flag's cache entry.
   */
  invalidate(flagKey: string, context?: EvaluationContext): void {
    const perFlag = this.entries.get(flagKey);
    if (!perFlag) return;
    const ctxKey = this.getContextPartitionKey(flagKey, context);
    if (perFlag.delete(ctxKey)) {
      this.totalEntries--;
      if (perFlag.size === 0) this.entries.delete(flagKey);
    }
  }

  /**
   * Invalidate all entries for a flag key (across all context partitions) in O(1).
   */
  invalidateAll(flagKey: string): void {
    const perFlag = this.entries.get(flagKey);
    if (perFlag) {
      this.totalEntries -= perFlag.size;
      this.entries.delete(flagKey);
    }
  }

  /**
   * Clear the entire cache.
   */
  clear(): void {
    this.entries.clear();
    this.totalEntries = 0;
  }

  /**
   * Get cache analytics.
   */
  getStats(): CacheStats {
    const total = this._hits + this._misses + this._staleHits;
    return {
      hits: this._hits,
      misses: this._misses,
      staleHits: this._staleHits,
      evictions: this._evictions,
      size: this.totalEntries,
      hitRate: total > 0 ? (this._hits + this._staleHits) / total : 0,
    };
  }

  /**
   * Reset analytics counters.
   */
  resetStats(): void {
    this._hits = 0;
    this._misses = 0;
    this._staleHits = 0;
    this._evictions = 0;
  }

  // ── Private ──

  private triggerRevalidation(
    flagKey: string,
    ctxKey: string,
    context?: EvaluationContext
  ): void {
    const pendingKey = ctxKey ? `${JSON.stringify(flagKey)}:${ctxKey}` : JSON.stringify(flagKey);
    if (!this.revalidator || this.pendingRevalidations.has(pendingKey)) return;

    this.pendingRevalidations.add(pendingKey);
    const contextSnapshot = context ? snapshotContext(context) : undefined;

    this.revalidator(flagKey, contextSnapshot)
      .then((result) => {
        if (result) {
          this.setByPartitionKey(flagKey, ctxKey, result);
        }
      })
      .catch(() => {
        // Revalidation failed — stale value continues to serve
      })
      .finally(() => {
        this.pendingRevalidations.delete(pendingKey);
      });
  }

  private evictLRU(): void {
    let oldestFlag: string | null = null;
    let oldestCtx: string | null = null;
    let oldestAccess = Infinity;

    for (const [flagKey, perFlag] of this.entries) {
      for (const [ctxKey, entry] of perFlag) {
        if (entry.lastAccessed < oldestAccess) {
          oldestAccess = entry.lastAccessed;
          oldestFlag = flagKey;
          oldestCtx = ctxKey;
        }
      }
    }

    if (oldestFlag !== null && oldestCtx !== null) {
      const perFlag = this.entries.get(oldestFlag);
      if (perFlag && perFlag.delete(oldestCtx)) {
        this.totalEntries--;
        this._evictions++;
        if (perFlag.size === 0) this.entries.delete(oldestFlag);
      }
    }
  }
}
