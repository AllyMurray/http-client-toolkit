import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { SQLiteCacheStore } from './sqlite-cache-store.js';

describe('SQLiteCacheStore', () => {
  let store: SQLiteCacheStore;
  const testDbPath = path.join(__dirname, 'test-cache.db');

  it('drops stale tag associations on read expiration', async () => {
    await store.setWithTags('key', 1, -1, ['tag']);
    expect(await store.get('key')).toBeUndefined();
    await store.set('key', 2, 60);
    expect(await store.invalidateByTag('tag')).toBe(0);
    expect(await store.get('key')).toBe(2);
  });
  it('clears only literal, case-sensitive prefixes', async () => {
    for (const key of ['api_:x', 'api1:x', 'API_:x'])
      await store.set(key, 1, 60);
    await store.clear('api_:');
    expect(await store.get('api_:x')).toBeUndefined();
    expect(await store.get('api1:x')).toBe(1);
    expect(await store.get('API_:x')).toBe(1);
  });
  beforeEach(() => {
    // Clean up any existing test database
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }

    store = new SQLiteCacheStore({ database: testDbPath });
  });

  afterEach(() => {
    if (store) {
      store.destroy();
    }
    if (fs.existsSync(testDbPath)) {
      fs.unlinkSync(testDbPath);
    }
  });

  describe('basic operations', () => {
    it('should set and get values', async () => {
      await store.set('key1', 'value1', 60);
      const value = await store.get('key1');
      expect(value).toBe('value1');
    });

    it('should return undefined for non-existent keys', async () => {
      const value = await store.get('non-existent');
      expect(value).toBeUndefined();
    });

    it('should overwrite existing values', async () => {
      await store.set('key1', 'value1', 60);
      await store.set('key1', 'value2', 60);
      const value = await store.get('key1');
      expect(value).toBe('value2');
    });

    it('should delete values', async () => {
      await store.set('key1', 'value1', 60);
      await store.delete('key1');
      const value = await store.get('key1');
      expect(value).toBeUndefined();
    });

    it('should handle deletion of non-existent keys', async () => {
      await expect(store.delete('non-existent')).resolves.toBeUndefined();
    });

    it('should clear all values', async () => {
      await store.set('key1', 'value1', 60);
      await store.set('key2', 'value2', 60);
      await store.clear();

      const value1 = await store.get('key1');
      const value2 = await store.get('key2');

      expect(value1).toBeUndefined();
      expect(value2).toBeUndefined();
    });

    it('should clear only entries matching the scope prefix', async () => {
      await store.set('scopeA:key1', 'a1', 60);
      await store.set('scopeA:key2', 'a2', 60);
      await store.set('scopeB:key1', 'b1', 60);

      await store.clear('scopeA:');

      expect(await store.get('scopeA:key1')).toBeUndefined();
      expect(await store.get('scopeA:key2')).toBeUndefined();
      expect(await store.get('scopeB:key1')).toBe('b1');
    });

    it('should clear all entries when no scope is provided', async () => {
      await store.set('scopeA:key1', 'a1', 60);
      await store.set('scopeB:key1', 'b1', 60);

      await store.clear();

      expect(await store.get('scopeA:key1')).toBeUndefined();
      expect(await store.get('scopeB:key1')).toBeUndefined();
    });
  });

  describe('TTL functionality', () => {
    it('should expire values after TTL', async () => {
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      try {
        await store.set('key1', 'value1', 0.05);
        clock.mockReturnValue(start + 49);
        expect(await store.get('key1')).toBe('value1');
        clock.mockReturnValue(start + 50);
        expect(await store.get('key1')).toBeUndefined();
      } finally {
        clock.mockRestore();
      }
    });

    it('should not expire values before TTL', async () => {
      await store.set('key1', 'value1', 10); // 10 seconds TTL

      // Should be available after a short delay
      await new Promise((resolve) => setTimeout(resolve, 10));

      const value = await store.get('key1');
      expect(value).toBe('value1');
    });

    it('should handle zero TTL', async () => {
      await store.set('key1', 'value1', 0);

      // Should not expire
      const value = await store.get('key1');
      expect(value).toBe('value1');
    });

    it('should handle negative TTL', async () => {
      await store.set('key1', 'value1', -1);

      // Should be expired immediately
      const value = await store.get('key1');
      expect(value).toBeUndefined();
    });
  });

  describe('data types', () => {
    it('should handle string values', async () => {
      await store.set('key1', 'string value', 60);
      const value = await store.get('key1');
      expect(value).toBe('string value');
    });

    it('should handle number values', async () => {
      await store.set('key1', 42, 60);
      const value = await store.get('key1');
      expect(value).toBe(42);
    });

    it('should handle boolean values', async () => {
      await store.set('key1', true, 60);
      const value = await store.get('key1');
      expect(value).toBe(true);
    });

    it('should handle object values', async () => {
      const obj = { id: 1, name: 'test', nested: { value: 'nested' } };
      await store.set('key1', obj, 60);
      const value = await store.get('key1');
      expect(value).toEqual(obj);
    });

    it('should handle array values', async () => {
      const arr = [1, 2, 3, { id: 4 }];
      await store.set('key1', arr, 60);
      const value = await store.get('key1');
      expect(value).toEqual(arr);
    });

    it('should handle null values', async () => {
      await store.set('key1', null, 60);
      const value = await store.get('key1');
      expect(value).toBeNull();
    });

    it('should handle undefined values', async () => {
      await store.set('key1', undefined, 60);
      const value = await store.get('key1');
      expect(value).toBeUndefined();
    });
  });

  describe('persistence', () => {
    it('should persist data across store instances', async () => {
      await store.set('persistent', 'value', 60);
      store.destroy();

      // Create new store instance with same database
      const newStore = new SQLiteCacheStore({ database: testDbPath });
      const value = await newStore.get('persistent');
      expect(value).toBe('value');

      newStore.destroy();
    });

    it('should handle database file creation', () => {
      const newDbPath = path.join(__dirname, 'new-cache.db');

      try {
        expect(fs.existsSync(newDbPath)).toBe(false);

        const newStore = new SQLiteCacheStore({ database: newDbPath });
        expect(fs.existsSync(newDbPath)).toBe(true);

        newStore.destroy();
      } finally {
        if (fs.existsSync(newDbPath)) {
          fs.unlinkSync(newDbPath);
        }
      }
    });
  });

  describe('cleanup functionality', () => {
    it('should automatically clean up expired items', async () => {
      // Create store with very short cleanup interval
      const cleanupStore = new SQLiteCacheStore({
        database: testDbPath,
        cleanupIntervalMs: 10,
      });

      await cleanupStore.set('key1', 'value1', 0.001); // 1ms TTL

      // Wait for cleanup to run
      await new Promise((resolve) => setTimeout(resolve, 50));

      const value = await cleanupStore.get('key1');
      expect(value).toBeUndefined();

      cleanupStore.destroy();
    });

    it('should not clean up unexpired items', async () => {
      // Create store with very short cleanup interval
      const cleanupStore = new SQLiteCacheStore({
        database: testDbPath,
        cleanupIntervalMs: 10,
      });

      await cleanupStore.set('key1', 'value1', 10); // 10 seconds TTL

      // Wait for cleanup to run
      await new Promise((resolve) => setTimeout(resolve, 50));

      const value = await cleanupStore.get('key1');
      expect(value).toBe('value1');

      cleanupStore.destroy();
    });

    it('should not clean up non-expiring items', async () => {
      const cleanupStore = new SQLiteCacheStore({
        database: testDbPath,
        cleanupIntervalMs: 10,
      });

      await cleanupStore.set('permanent', 'value', 0);

      await new Promise((resolve) => setTimeout(resolve, 50));

      const value = await cleanupStore.get('permanent');
      expect(value).toBe('value');

      cleanupStore.destroy();
    });

    it('should handle cleanup interval of 0 (disabled)', async () => {
      const noCleanupStore = new SQLiteCacheStore({
        database: testDbPath,
        cleanupIntervalMs: 0,
      });

      expect(
        (noCleanupStore as unknown as { cleanupInterval?: NodeJS.Timeout })
          .cleanupInterval,
      ).toBeUndefined();

      // Should work without automatic cleanup
      await noCleanupStore.set('key1', 'value1', 60);
      const value = await noCleanupStore.get('key1');
      expect(value).toBe('value1');

      noCleanupStore.destroy();
    });
  });

  describe('concurrent access', () => {
    it('should handle many concurrent operations', async () => {
      const promises: Array<Promise<void>> = [];

      // Set 50 values concurrently
      for (let i = 0; i < 50; i++) {
        promises.push(store.set(`key${i}`, `value${i}`, 60));
      }

      await Promise.all(promises);

      // Get all values
      const getPromises: Array<Promise<unknown>> = [];
      for (let i = 0; i < 50; i++) {
        getPromises.push(store.get(`key${i}`));
      }

      const values = await Promise.all(getPromises);

      // Check all values are correct
      for (let i = 0; i < 50; i++) {
        expect(values[i]).toBe(`value${i}`);
      }
    });

    it('should handle concurrent access from multiple store instances', async () => {
      const store2 = new SQLiteCacheStore({ database: testDbPath });

      try {
        // Set values from both stores
        await Promise.all([
          store.set('key1', 'from-store1', 60),
          store2.set('key2', 'from-store2', 60),
        ]);

        // Read from both stores
        const value1FromStore2 = await store2.get('key1');
        const value2FromStore1 = await store.get('key2');

        expect(value1FromStore2).toBe('from-store1');
        expect(value2FromStore1).toBe('from-store2');
      } finally {
        store2.destroy();
      }
    });
  });

  describe('listEntries', () => {
    it('should return an empty array when cache is empty', async () => {
      const entries = await store.listEntries();
      expect(entries).toEqual([]);
    });

    it('should list all non-expired entries', async () => {
      await store.set('key1', 'value1', 60);
      await store.set('key2', 'value2', 60);

      const entries = await store.listEntries();
      expect(entries).toHaveLength(2);
      expect(entries[0]!.hash).toBe('key1');
      expect(entries[1]!.hash).toBe('key2');
      expect(entries[0]!.expiresAt).toBeGreaterThan(0);
      expect(entries[0]!.createdAt).toBeGreaterThan(0);
    });

    it('should exclude expired entries', async () => {
      await store.set('expired', 'value', 0.001);
      await store.set('valid', 'value', 60);

      await new Promise((resolve) => setTimeout(resolve, 20));

      const entries = await store.listEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.hash).toBe('valid');
    });

    it('should support pagination with offset and limit', async () => {
      for (let i = 0; i < 5; i++) {
        await store.set(`key${i}`, `value${i}`, 60);
      }

      const page1 = await store.listEntries(0, 2);
      expect(page1).toHaveLength(2);

      const page2 = await store.listEntries(2, 2);
      expect(page2).toHaveLength(2);

      const page3 = await store.listEntries(4, 2);
      expect(page3).toHaveLength(1);
    });

    it('should include permanent entries (ttl=0)', async () => {
      await store.set('permanent', 'value', 0);

      const entries = await store.listEntries();
      expect(entries).toHaveLength(1);
      expect(entries[0]!.hash).toBe('permanent');
      expect(entries[0]!.expiresAt).toBe(0);
    });
  });

  describe('edge cases', () => {
    it('should handle very large values', async () => {
      const largeValue = 'x'.repeat(100000); // 100KB string
      await store.set('large', largeValue, 60);
      const value = await store.get('large');
      expect(value).toBe(largeValue);
    });

    it('should handle special characters in keys', async () => {
      const specialKey = 'key-with-特殊字符-and-émojis-🚀';
      await store.set(specialKey, 'special value', 60);
      const value = await store.get(specialKey);
      expect(value).toBe('special value');
    });

    it('should handle special characters in values', async () => {
      const specialValue =
        'value-with-特殊字符-and-émojis-🚀-and-quotes-"test"-and-apostrophes-\'test\'';
      await store.set('special', specialValue, 60);
      const value = await store.get('special');
      expect(value).toBe(specialValue);
    });

    it('should handle JSON serialization errors gracefully', async () => {
      // Create a circular reference
      const circular: { name: string; self?: unknown } = { name: 'test' };
      circular.self = circular; // This creates the actual circular reference

      // Should handle serialization error gracefully
      await expect(store.set('circular', circular, 60)).rejects.toThrow();
    });

    it('should handle database errors gracefully', async () => {
      // Close the database to simulate an error
      store.destroy();

      // Operations should fail gracefully
      await expect(store.get('key')).rejects.toThrow();
      await expect(store.set('key', 'value', 60)).rejects.toThrow();
      await expect(store.delete('key')).rejects.toThrow();
      await expect(store.clear()).rejects.toThrow();
    });
  });

  describe('destroy', () => {
    it('should close database connection when destroyed', () => {
      expect(() => store.destroy()).not.toThrow();
    });

    it('should be safe to call destroy multiple times', () => {
      expect(() => {
        store.destroy();
        store.destroy();
      }).not.toThrow();
    });

    it('should handle operations after destroy', async () => {
      store.destroy();

      // Should throw errors after destruction
      await expect(store.get('key')).rejects.toThrow();
      await expect(store.set('key', 'value', 60)).rejects.toThrow();
    });

    it('should throw when listing entries after destroy', async () => {
      store.destroy();
      await expect(store.listEntries()).rejects.toThrow(
        'Cache store has been destroyed',
      );
    });
  });

  describe('statistics and internals', () => {
    it('returns cache statistics', async () => {
      await store.set('active', 'value', 60);
      await store.set('expired', 'value', -1);

      const stats = await (store as SQLiteCacheStore).getStats();
      expect(stats.totalItems).toBeGreaterThanOrEqual(1);
      expect(stats.expiredItems).toBeGreaterThanOrEqual(0);
      expect(stats.databaseSizeKB).toBeGreaterThanOrEqual(0);
    });

    it('falls back to zero DB size when pragma values are not numeric', async () => {
      const privateStore = store as unknown as {
        sqlite: {
          pragma: (name: string, options: { simple: boolean }) => unknown;
        };
      };
      const originalPragma = privateStore.sqlite.pragma;
      privateStore.sqlite.pragma = () => 'not-a-number';

      try {
        const stats = await (store as SQLiteCacheStore).getStats();
        expect(stats.databaseSizeKB).toBe(0);
      } finally {
        privateStore.sqlite.pragma = originalPragma;
      }
    });

    it('falls back to zero counts when stats queries return empty sets', async () => {
      const privateStore = store as unknown as {
        db: {
          select: () => {
            from: () => {
              where?: () => Promise<Array<{ count?: number }>>;
              then?: unknown;
            };
          };
        };
      };

      const originalSelect = privateStore.db.select;
      privateStore.db.select = (() => ({
        from: () => ({
          where: async () => [],
          then: undefined,
        }),
      })) as typeof originalSelect;

      try {
        const stats = await (store as SQLiteCacheStore).getStats();
        expect(stats.totalItems).toBe(0);
        expect(stats.expiredItems).toBe(0);
      } finally {
        privateStore.db.select = originalSelect;
      }
    });

    it('drops corrupted cache rows when value cannot be deserialized', async () => {
      const now = Date.now();
      const privateStore = store as unknown as {
        db: {
          select: () => {
            from: () => {
              where: () => {
                limit: () => Promise<
                  Array<{
                    hash: string;
                    value: unknown;
                    expiresAt: number;
                    createdAt: number;
                  }>
                >;
              };
            };
          };
        };
      };

      const originalSelect = privateStore.db.select;
      privateStore.db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                hash: 'corrupt',
                value: { not: 'a-json-string' },
                expiresAt: now + 60_000,
                createdAt: now,
              },
            ],
          }),
        }),
      })) as typeof originalSelect;

      try {
        await expect(store.get('corrupt')).resolves.toBeUndefined();
      } finally {
        privateStore.db.select = originalSelect;
      }
    });

    it('covers defensive branch when select result row is undefined', async () => {
      const privateStore = store as unknown as {
        db: {
          select: () => {
            from: () => {
              where: () => { limit: () => Promise<Array<unknown>> };
            };
          };
        };
      };

      const originalSelect = privateStore.db.select;
      privateStore.db.select = (() => ({
        from: () => ({
          where: () => ({
            limit: async () => [undefined],
          }),
        }),
      })) as typeof originalSelect;

      try {
        await expect(store.get('undefined-row')).resolves.toBeUndefined();
      } finally {
        privateStore.db.select = originalSelect;
      }
    });

    it('covers non-Error serialization failure formatting path', async () => {
      const stringifySpy = vi
        .spyOn(JSON, 'stringify')
        .mockImplementation(() => {
          throw 'boom';
        });

      try {
        await expect(store.set('serialize-fail', 'value', 60)).rejects.toThrow(
          /Failed to serialize value: boom/,
        );
      } finally {
        stringifySpy.mockRestore();
      }
    });

    it('allows sharing an external sqlite connection', async () => {
      const sqlite = new Database(testDbPath);
      const sharedStore = new SQLiteCacheStore({ database: sqlite });

      try {
        await sharedStore.set('shared', 'value', 60);
        await sharedStore.close();

        const row = sqlite
          .prepare('SELECT value FROM cache WHERE hash = ?')
          .get('shared') as { value: Buffer | string } | undefined;
        expect(row).toBeDefined();
        expect(row?.value).toBeDefined();
      } finally {
        sqlite.close();
      }
    });

    it('can run cleanupExpiredItems private helper', async () => {
      const now = Date.now();
      const sqlite = (store as unknown as { sqlite: Database.Database }).sqlite;
      sqlite
        .prepare(
          `INSERT INTO cache (hash, value, expires_at, created_at) VALUES (?, ?, ?, ?)`,
        )
        .run('expired-private', '"v"', now - 1_000, now - 2_000);

      await (
        store as unknown as {
          cleanupExpiredItems: () => Promise<void>;
        }
      ).cleanupExpiredItems();

      await expect(store.get('expired-private')).resolves.toBeUndefined();
    });
  });

  describe('configuration', () => {
    it('should use custom cleanup interval', () => {
      const customStore = new SQLiteCacheStore({
        database: testDbPath,
        cleanupIntervalMs: 5000,
      });

      // Should have created the store without throwing
      expect(customStore).toBeDefined();

      customStore.destroy();
    });

    it('should handle in-memory database', async () => {
      const memoryStore = new SQLiteCacheStore({ database: ':memory:' });

      try {
        await memoryStore.set('test', 'value', 60);
        const value = await memoryStore.get('test');
        expect(value).toBe('value');
      } finally {
        memoryStore.destroy();
      }
    });
  });

  describe('size guard (maxEntrySizeBytes)', () => {
    it('should skip caching values that exceed maxEntrySizeBytes', async () => {
      const smallLimitStore = new SQLiteCacheStore({
        database: testDbPath,
        maxEntrySizeBytes: 100, // 100 bytes limit
      });

      try {
        const largeValue = 'x'.repeat(200); // 200 bytes string

        await expect(
          smallLimitStore.set('too-big', largeValue, 60),
        ).resolves.toBeUndefined();

        const value = await smallLimitStore.get('too-big');
        expect(value).toBeUndefined();
      } finally {
        smallLimitStore.destroy();
      }
    });

    it('should cache values that are within maxEntrySizeBytes', async () => {
      const smallLimitStore = new SQLiteCacheStore({
        database: testDbPath,
        maxEntrySizeBytes: 100, // 100 bytes limit
      });

      try {
        const smallValue = 'x'.repeat(50); // 50 bytes string

        await smallLimitStore.set('fits', smallValue, 60);
        const value = await smallLimitStore.get('fits');
        expect(value).toBe(smallValue);
      } finally {
        smallLimitStore.destroy();
      }
    });
  });

  describe('tag-based invalidation', () => {
    it('setWithTags stores a value that can be retrieved with get', async () => {
      await store.setWithTags('key1', 'value1', 60, ['tag-a']);
      const value = await store.get('key1');
      expect(value).toBe('value1');
    });

    it('invalidateByTag deletes all entries with that tag', async () => {
      await store.setWithTags('user1', 'alice', 60, ['users']);
      await store.setWithTags('user2', 'bob', 60, ['users']);
      await store.setWithTags('other1', 'data', 60, ['other']);

      const count = await store.invalidateByTag('users');
      expect(count).toBe(2);

      expect(await store.get('user1')).toBeUndefined();
      expect(await store.get('user2')).toBeUndefined();
      expect(await store.get('other1')).toBe('data');
    });

    it('invalidateByTags deletes entries across multiple tags', async () => {
      await store.setWithTags('entry-a', 'a', 60, ['alpha']);
      await store.setWithTags('entry-b', 'b', 60, ['beta']);
      await store.setWithTags('entry-c', 'c', 60, ['gamma']);

      const count = await store.invalidateByTags(['alpha', 'beta']);
      expect(count).toBe(2);

      expect(await store.get('entry-a')).toBeUndefined();
      expect(await store.get('entry-b')).toBeUndefined();
      expect(await store.get('entry-c')).toBe('c');
    });

    it('invalidateByTag returns 0 for unknown tag', async () => {
      await store.setWithTags('key1', 'value1', 60, ['known']);
      const count = await store.invalidateByTag('unknown');
      expect(count).toBe(0);

      // Original entry is untouched
      expect(await store.get('key1')).toBe('value1');
    });

    it('invalidateByTags returns 0 for empty array', async () => {
      await store.setWithTags('key1', 'value1', 60, ['tag-a']);
      const count = await store.invalidateByTags([]);
      expect(count).toBe(0);

      // Original entry is untouched
      expect(await store.get('key1')).toBe('value1');
    });

    it('invalidateByTags returns 0 for non-existent tags', async () => {
      await store.setWithTags('key1', 'value1', 60, ['tag-a']);
      const count = await store.invalidateByTags(['unknown-tag']);
      expect(count).toBe(0);

      // Original entry is untouched
      expect(await store.get('key1')).toBe('value1');
    });

    it('re-tagging replaces old associations', async () => {
      await store.setWithTags('key1', 'v1', 60, ['old-tag']);
      await store.setWithTags('key1', 'v2', 60, ['new-tag']);

      // Old tag should no longer invalidate the entry
      const countOld = await store.invalidateByTag('old-tag');
      expect(countOld).toBe(0);
      expect(await store.get('key1')).toBe('v2');

      // New tag should invalidate the entry
      const countNew = await store.invalidateByTag('new-tag');
      expect(countNew).toBe(1);
      expect(await store.get('key1')).toBeUndefined();
    });

    it('delete removes tag associations', async () => {
      await store.setWithTags('key1', 'value1', 60, ['tag-a']);
      await store.delete('key1');

      // Tag should no longer reference anything
      const count = await store.invalidateByTag('tag-a');
      expect(count).toBe(0);
    });

    it('clear removes all tag associations', async () => {
      // Unscoped clear
      await store.setWithTags('key1', 'value1', 60, ['tag-a']);
      await store.setWithTags('key2', 'value2', 60, ['tag-b']);
      await store.clear();

      expect(await store.invalidateByTag('tag-a')).toBe(0);
      expect(await store.invalidateByTag('tag-b')).toBe(0);

      // Scoped clear
      await store.setWithTags('scopeA:key1', 'a1', 60, ['tag-x']);
      await store.setWithTags('scopeB:key1', 'b1', 60, ['tag-y']);
      await store.clear('scopeA:');

      expect(await store.invalidateByTag('tag-x')).toBe(0);
      expect(await store.get('scopeB:key1')).toBe('b1');
    });

    it('entry with multiple tags is deleted by any of them', async () => {
      await store.setWithTags('multi', 'value', 60, ['tag-a', 'tag-b']);

      const count = await store.invalidateByTag('tag-a');
      expect(count).toBe(1);
      expect(await store.get('multi')).toBeUndefined();

      // tag-b should also have been cleaned up since the hash was removed
      const countB = await store.invalidateByTag('tag-b');
      expect(countB).toBe(0);
    });

    it('invalidateByTags deduplicates hashes across tags', async () => {
      await store.setWithTags('shared', 'value', 60, ['tag-a', 'tag-b']);

      // Both tags point to the same hash; count should be 1, not 2
      const count = await store.invalidateByTags(['tag-a', 'tag-b']);
      expect(count).toBe(1);
      expect(await store.get('shared')).toBeUndefined();
    });

    it('cleanup of expired items cleans up tag associations', async () => {
      await store.setWithTags('expiring', 'value', 0.001, ['tag-exp']);
      await store.setWithTags('permanent', 'value', 60, ['tag-perm']);

      // Wait for the entry to expire
      await new Promise((resolve) => setTimeout(resolve, 20));

      await store.cleanup();

      // Expired entry's tags should be cleaned up
      const countExp = await store.invalidateByTag('tag-exp');
      expect(countExp).toBe(0);

      // Permanent entry should still be accessible
      expect(await store.get('permanent')).toBe('value');
    });

    it('throws when called after destroy', async () => {
      store.destroy();

      await expect(
        store.setWithTags('key', 'value', 60, ['tag']),
      ).rejects.toThrow('Cache store has been destroyed');

      await expect(store.invalidateByTag('tag')).rejects.toThrow(
        'Cache store has been destroyed',
      );

      await expect(store.invalidateByTags(['tag'])).rejects.toThrow(
        'Cache store has been destroyed',
      );
    });
  });
});

it('preserves tags on oversized replacements', async () => {
  const cache = new SQLiteCacheStore({ maxEntrySizeBytes: 5 });
  try {
    await cache.setWithTags('x', 'ok', 10, ['before']);
    await cache.setWithTags('x', 'too large', 10, ['after']);
    expect(await cache.invalidateByTag('after')).toBe(0);
    expect(await cache.invalidateByTag('before')).toBe(1);
  } finally {
    await cache.close();
  }
});
