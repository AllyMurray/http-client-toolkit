import type { CacheStore } from '@http-client-toolkit/core';
// We use fast-safe-stringify instead of JSON.stringify so that
// 1) objects containing circular references don’t throw, and
// 2) we get a deterministic string length for accurate memory-usage
//    calculations.  A normal JSON.stringify would either error or
//    force us to fallback to a rough 1 KB estimate, under-reporting
//    large cyclic payloads.
import safeStringify from 'fast-safe-stringify';

interface CacheItem<T> {
  value: T;
  expiresAt: number;
  lastAccessed: number;
  size: number; // bytes occupied by this entry
}

export interface InMemoryCacheStoreOptions {
  /** Cleanup interval in milliseconds. Set to 0 to disable automatic cleanup. Default: 60000 (1 minute) */
  cleanupIntervalMs?: number;
  /** Maximum number of items to store. When exceeded, least recently used items are evicted. Default: 1000 */
  maxItems?: number;
  /** Maximum memory usage in bytes (rough estimate). When exceeded, least recently used items are evicted. Default: 50MB */
  maxMemoryBytes?: number;
  /** When evicting items, remove this percentage of LRU items. Default: 0.1 (10%) */
  evictionRatio?: number;
}

export class InMemoryCacheStore<T = unknown> implements CacheStore<T> {
  private cache = new Map<string, CacheItem<T>>();
  private tagToHashes = new Map<string, Set<string>>();
  private hashToTags = new Map<string, Set<string>>();
  private cleanupInterval?: NodeJS.Timeout;
  private readonly maxItems: number;
  private readonly maxMemoryBytes: number;
  private readonly evictionRatio: number;
  private totalSize = 0; // running total of memory usage in bytes

  constructor(options: InMemoryCacheStoreOptions = {}) {
    const cleanupIntervalMs = options.cleanupIntervalMs ?? 60000; // 1 minute default
    this.maxItems = options.maxItems ?? 1000;
    this.maxMemoryBytes = options.maxMemoryBytes ?? 50 * 1024 * 1024; // 50MB default
    this.evictionRatio = options.evictionRatio ?? 0.1;

    if (cleanupIntervalMs > 0) {
      this.cleanupInterval = setInterval(() => {
        this.cleanup();
      }, cleanupIntervalMs);
      // Allow the Node.js process to exit naturally if this timer is the only event loop item
      if (typeof this.cleanupInterval.unref === 'function') {
        this.cleanupInterval.unref();
      }
    }
  }

  async get(hash: string): Promise<T | undefined> {
    const item = this.cache.get(hash);

    if (!item) {
      return undefined;
    }

    if (item.expiresAt > 0 && Date.now() > item.expiresAt) {
      this.totalSize -= item.size;
      this.cache.delete(hash);
      this.removeTagAssociations(hash);
      return undefined;
    }

    // Update last accessed time for LRU
    item.lastAccessed = Date.now();
    // Re-set the item to trigger map ordering update
    this.cache.set(hash, item);
    return item.value;
  }

  async set(hash: string, value: T, ttlSeconds: number): Promise<void> {
    const now = Date.now();
    const expiresAt = ttlSeconds === 0 ? 0 : now + ttlSeconds * 1000;

    // If replacing an existing entry, subtract its size first
    const existing = this.cache.get(hash);
    if (existing) {
      this.totalSize -= existing.size;
    }

    const entrySize = this.estimateEntrySize(hash, value);
    this.totalSize += entrySize;

    this.cache.set(hash, {
      value,
      expiresAt,
      lastAccessed: now,
      size: entrySize,
    });

    // Check if we need to evict items
    this.enforceMemoryLimits();
  }

  async delete(hash: string): Promise<void> {
    const existing = this.cache.get(hash);
    if (existing) {
      this.totalSize -= existing.size;
    }
    this.cache.delete(hash);
    this.removeTagAssociations(hash);
  }

  async clear(scope?: string): Promise<void> {
    if (!scope) {
      this.cache.clear();
      this.tagToHashes.clear();
      this.hashToTags.clear();
      this.totalSize = 0;
      return;
    }

    const toDelete: Array<string> = [];
    for (const key of this.cache.keys()) {
      if (key.startsWith(scope)) {
        toDelete.push(key);
      }
    }
    for (const key of toDelete) {
      const item = this.cache.get(key);
      if (item) {
        this.totalSize -= item.size;
      }
      this.cache.delete(key);
      this.removeTagAssociations(key);
    }
  }

  async setWithTags(
    hash: string,
    value: T,
    ttlSeconds: number,
    tags: Array<string>,
  ): Promise<void> {
    await this.set(hash, value, ttlSeconds);
    if (!this.cache.has(hash)) return;

    // Remove old tag associations for this hash
    this.removeTagAssociations(hash);

    // Set up new associations
    this.hashToTags.set(hash, new Set(tags));
    for (const tag of tags) {
      let hashes = this.tagToHashes.get(tag);
      if (!hashes) {
        hashes = new Set();
        this.tagToHashes.set(tag, hashes);
      }
      hashes.add(hash);
    }
  }

  async invalidateByTag(tag: string): Promise<number> {
    const hashes = this.tagToHashes.get(tag);
    if (!hashes || hashes.size === 0) return 0;

    let count = 0;
    for (const hash of hashes) {
      const existing = this.cache.get(hash);
      if (existing) {
        this.totalSize -= existing.size;
        this.cache.delete(hash);
        count++;
      }
      // Clean up this hash's tag associations (removing from other tags too)
      const associatedTags = this.hashToTags.get(hash);
      if (associatedTags) {
        for (const t of associatedTags) {
          if (t !== tag) {
            this.tagToHashes.get(t)?.delete(hash);
          }
        }
        this.hashToTags.delete(hash);
      }
    }
    this.tagToHashes.delete(tag);
    return count;
  }

  async invalidateByTags(tags: Array<string>): Promise<number> {
    // Collect all unique hashes across all tags
    const allHashes = new Set<string>();
    for (const tag of tags) {
      const hashes = this.tagToHashes.get(tag);
      if (hashes) {
        for (const h of hashes) allHashes.add(h);
      }
    }

    let count = 0;
    for (const hash of allHashes) {
      const existing = this.cache.get(hash);
      if (existing) {
        this.totalSize -= existing.size;
        this.cache.delete(hash);
        count++;
      }
      // Clean up all tag associations for this hash
      const associatedTags = this.hashToTags.get(hash);
      if (associatedTags) {
        for (const t of associatedTags) {
          this.tagToHashes.get(t)?.delete(hash);
        }
        this.hashToTags.delete(hash);
      }
    }

    // Clean up empty tag sets
    for (const tag of tags) {
      const remaining = this.tagToHashes.get(tag);
      if (remaining && remaining.size === 0) {
        this.tagToHashes.delete(tag);
      }
    }

    return count;
  }

  private removeTagAssociations(hash: string): void {
    const tags = this.hashToTags.get(hash);
    if (!tags) return;
    for (const tag of tags) {
      const hashes = this.tagToHashes.get(tag);
      if (hashes) {
        hashes.delete(hash);
        if (hashes.size === 0) {
          this.tagToHashes.delete(tag);
        }
      }
    }
    this.hashToTags.delete(hash);
  }

  /**
   * Get statistics about cache usage
   */
  getStats(): {
    totalItems: number;
    expired: number;
    memoryUsageBytes: number;
    maxItems: number;
    maxMemoryBytes: number;
    memoryUtilization: number;
    itemUtilization: number;
  } {
    const now = Date.now();
    let expired = 0;

    for (const [_hash, item] of this.cache) {
      if (item.expiresAt > 0 && now > item.expiresAt) {
        expired++;
      }
    }

    // Rough estimate of memory usage
    const memoryUsageBytes = this.calculateMemoryUsage();

    return {
      totalItems: this.cache.size,
      expired,
      memoryUsageBytes,
      maxItems: this.maxItems,
      maxMemoryBytes: this.maxMemoryBytes,
      memoryUtilization: memoryUsageBytes / this.maxMemoryBytes,
      itemUtilization: this.cache.size / this.maxItems,
    };
  }

  /**
   * Clean up expired cache entries
   */
  cleanup(): void {
    const now = Date.now();
    const toDelete: Array<string> = [];

    for (const [hash, item] of this.cache) {
      if (item.expiresAt > 0 && now > item.expiresAt) {
        toDelete.push(hash);
      }
    }

    for (const hash of toDelete) {
      const item = this.cache.get(hash);
      if (item) {
        this.totalSize -= item.size;
      }
      this.cache.delete(hash);
      this.removeTagAssociations(hash);
    }
  }

  /**
   * Enforce memory and item count limits using LRU eviction
   */
  private enforceMemoryLimits(): void {
    // Check item count limit
    if (this.cache.size > this.maxItems) {
      this.evictLRUItems(this.cache.size - this.maxItems);
    }

    // Check memory usage limit
    const memoryUsage = this.totalSize;
    if (memoryUsage > this.maxMemoryBytes) {
      const itemsToEvict = Math.max(
        1,
        Math.floor(this.cache.size * this.evictionRatio),
      );
      this.evictLRUItems(itemsToEvict);
    }
  }

  /**
   * Evict the least recently used items
   */
  private evictLRUItems(count: number): void {
    // Sort entries by last accessed time (oldest first)
    const entries = Array.from(this.cache.entries()).sort(
      ([, a], [, b]) => a.lastAccessed - b.lastAccessed,
    );

    // Remove the oldest entries
    for (
      let i = 0;
      i < entries.length && (i < count || this.totalSize > this.maxMemoryBytes);
      i++
    ) {
      const entry = entries[i];
      if (entry) {
        const [key, item] = entry;
        this.totalSize -= item.size;
        this.cache.delete(key);
        this.removeTagAssociations(key);
      }
    }
  }

  /**
   * Calculate rough memory usage
   */
  private calculateMemoryUsage(): number {
    // O(1) – maintained incrementally
    return this.totalSize;
  }

  /**
   * Get items sorted by last accessed time (for debugging/monitoring)
   */
  getLRUItems(
    limit: number = 10,
  ): Array<{ hash: string; lastAccessed: Date; size: number }> {
    const entries = Array.from(this.cache.entries())
      .sort(([, a], [, b]) => a.lastAccessed - b.lastAccessed)
      .slice(0, limit);

    return entries.map(([hash, item]) => ({
      hash,
      lastAccessed: new Date(item.lastAccessed),
      size: item.size,
    }));
  }

  /**
   * List cache entries with pagination
   */
  listEntries(
    offset: number = 0,
    limit: number = 50,
  ): Array<{
    hash: string;
    expiresAt: number;
    lastAccessed: number;
    size: number;
  }> {
    const now = Date.now();
    const entries: Array<{
      hash: string;
      expiresAt: number;
      lastAccessed: number;
      size: number;
    }> = [];

    for (const [hash, item] of this.cache) {
      const isExpired = item.expiresAt > 0 && now > item.expiresAt;
      if (!isExpired) {
        entries.push({
          hash,
          expiresAt: item.expiresAt,
          lastAccessed: item.lastAccessed,
          size: item.size,
        });
      }
    }

    return entries.slice(offset, offset + limit);
  }

  /**
   * Destroy the cache and cleanup resources
   */
  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }
    this.cache.clear();
    this.tagToHashes.clear();
    this.hashToTags.clear();
    this.totalSize = 0;
  }

  /**
   * Estimate the size in bytes of a cache entry (key + value + metadata)
   */
  private estimateEntrySize(hash: string, value: unknown): number {
    let size = 0;

    // Hash key size (UTF-16 => 2 bytes per char)
    size += hash.length * 2;

    // Metadata size (expiresAt & lastAccessed)
    size += 16;

    // Value size via safe-stringify
    try {
      const json = safeStringify(value) ?? '';
      size += json.length * 2;
    } catch {
      size += 1024; // fallback estimate
    }

    return size;
  }
}
