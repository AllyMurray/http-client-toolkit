import {
  spyOn,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
} from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { RateLimitConfig } from '@http-client-toolkit/core';
import Database from 'better-sqlite3';
import { SqliteAdaptiveRateLimitStore } from './sqlite-adaptive-rate-limit-store.js';

describe('SqliteAdaptiveRateLimitStore', () => {
  let store: SqliteAdaptiveRateLimitStore;
  let testDirPath: string;
  let testDbPath: string;
  let now: number;
  const defaultConfig: RateLimitConfig = { limit: 200, windowMs: 3600000 }; // 1 hour

  it('releases the slot at the exact expiry reported by the store', async () => {
    const clock = spyOn(Date, 'now').mockReturnValue(1800000000000);
    try {
      store.setResourceConfig('receipt', { limit: 1, windowMs: 999.5 });
      expect(await store.acquireWithWindow('receipt', 'user')).toEqual({
        resetTime: new Date(1800000001000),
      });
      clock.mockReturnValue(1800000000999);
      expect(await store.acquireWithWindow('receipt', 'user')).toBe(false);
      clock.mockReturnValue(1800000001000);
      expect(await store.acquireWithWindow('receipt', 'user')).toEqual({
        resetTime: new Date(1800000002000),
      });
    } finally {
      clock.mockRestore();
    }
  });
  it('returns the expiry of the recorded charge and refuses a second charge', async () => {
    store.setResourceConfig('receipt', { limit: 1, windowMs: 12345 });
    const before = Date.now();
    const grant = await store.acquireWithWindow('receipt', 'user');
    if (!grant) throw new Error('expected a grant');
    expect(grant.resetTime.getTime()).toBeGreaterThanOrEqual(before + 12345);
    expect(grant.resetTime.getTime()).toBeLessThanOrEqual(Date.now() + 12345);
    expect(await store.acquireWithWindow('receipt', 'user')).toBe(false);
  });
  it('applies the client default to unconfigured resources', async () => {
    store.setResourceConfig('custom', { limit: 10, windowMs: 5000 });
    store.setResourceConfig('__default__', { limit: 3, windowMs: 1000 });
    expect(store.getResourceConfig('missing').limit).toBe(3);
    expect(store.getResourceConfig('custom').limit).toBe(10);
  });
  it('reserves capacity before concurrent callers can reuse it', async () => {
    store.setResourceConfig('race', { limit: 1, windowMs: 10000 });
    const acquire = () => store.acquire('race', 'user');
    expect(await Promise.all([acquire(), acquire()])).toEqual([true, false]);
  });
  it('counts both priorities against the resource limit', async () => {
    store.setResourceConfig('mixed', { limit: 20, windowMs: 60000 });
    for (let i = 0; i < 19; i++) await store.record('mixed', 'background');
    expect(await store.acquire('mixed', 'user')).toBe(true);
    expect(await store.acquire('mixed', 'user')).toBe(false);
  });
  beforeEach(() => {
    now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    testDirPath = fs.mkdtempSync(
      path.join(os.tmpdir(), 'sqlite-adaptive-rate-limit-'),
    );
    testDbPath = path.join(testDirPath, 'test-adaptive-rate-limit.db');

    store = new SqliteAdaptiveRateLimitStore({
      database: testDbPath,
      defaultConfig,
      adaptiveConfig: {
        monitoringWindowMs: 1000, // 1 second for fast tests
        highActivityThreshold: 5,
        moderateActivityThreshold: 2,
        recalculationIntervalMs: 100, // 100ms for fast tests
        sustainedInactivityThresholdMs: 2000, // 2 seconds for fast tests
        backgroundPauseOnIncreasingTrend: true,
        maxUserScaling: 2.0,
        minUserReserved: 10,
      },
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (store) {
      await store.close();
    }
    if (testDirPath && fs.existsSync(testDirPath)) {
      fs.rmSync(testDirPath, { recursive: true, force: true });
    }
  });

  describe('basic adaptive operations', () => {
    it('should allow user and background requests within limits', async () => {
      const resource = 'test-resource';

      // Test user requests
      const userCanProceed = await store.canProceed(resource, 'user');
      expect(userCanProceed).toBe(true);
      await store.record(resource, 'user');

      // Test background requests
      const backgroundCanProceed = await store.canProceed(
        resource,
        'background',
      );
      expect(backgroundCanProceed).toBe(true);
      await store.record(resource, 'background');
    });

    it('should provide adaptive status information', async () => {
      const resource = 'test-resource';

      const status = await store.getStatus(resource);
      expect(status).toHaveProperty('remaining');
      expect(status).toHaveProperty('resetTime');
      expect(status).toHaveProperty('limit');
      expect(status).toHaveProperty('adaptive');
      expect(status.adaptive).toHaveProperty('userReserved');
      expect(status.adaptive).toHaveProperty('backgroundMax');
      expect(status.adaptive).toHaveProperty('backgroundPaused');
      expect(status.adaptive).toHaveProperty('recentUserActivity');
      expect(status.adaptive).toHaveProperty('reason');
    });
  });

  describe('adaptive capacity allocation', () => {
    it('should start with recent zero activity allocation', async () => {
      const resource = 'test-resource';

      const status = await store.getStatus(resource);
      // With 0 user activity and no requests at all, it falls into "Initial state" strategy
      // which uses 30% base allocation (60 requests for 200 limit)
      expect(status.adaptive?.userReserved).toBe(60); // 30% of 200 = 60
      expect(status.adaptive?.backgroundMax).toBe(140); // 200 - 60 = 140
      expect(status.adaptive?.backgroundPaused).toBe(false);
      expect(status.adaptive?.reason).toContain('Initial state');
    });

    it('should adapt to moderate user activity', async () => {
      const resource = 'test-resource';

      // Simulate moderate user activity (3 requests)
      for (let i = 0; i < 3; i++) {
        await store.record(resource, 'user');
      }

      // Advance past the recalculation interval
      now += 150;

      const status = await store.getStatus(resource);
      expect(status.adaptive?.userReserved).toBeGreaterThan(60); // Should get more than default
      expect(status.adaptive?.backgroundMax).toBeLessThan(140); // Background gets less
      expect(status.adaptive?.backgroundPaused).toBe(false);
      expect(status.adaptive?.reason).toContain('dynamic scaling');
    });

    it('should pause background on high user activity', async () => {
      const resource = 'test-resource';

      // Simulate high user activity (6 requests, above threshold of 5)
      for (let i = 0; i < 6; i++) {
        await store.record(resource, 'user');
      }

      // Advance past the recalculation interval
      now += 150;

      const status = await store.getStatus(resource);
      expect(status.adaptive?.userReserved).toBeGreaterThan(100); // Users get significant capacity
      expect(status.adaptive?.backgroundPaused).toBe(true); // Background should be paused
      expect(status.adaptive?.reason).toContain('High user activity');
    });

    it('should scale up background during sustained inactivity', async () => {
      const resource = 'test-resource';

      // First, establish some baseline activity that will age out
      await store.record(resource, 'user');

      // Advance past the sustained inactivity threshold
      now += 2100; // Just over 2 seconds

      // Advance past the recalculation interval
      now += 150;

      const status = await store.getStatus(resource);
      expect(status.adaptive?.userReserved).toBe(1);
      expect(status.adaptive?.backgroundMax).toBe(199);
      expect(status.adaptive?.backgroundPaused).toBe(false);
      expect(status.adaptive?.reason).toContain('Sustained zero activity');
    });
  });

  describe('priority-based request handling', () => {
    it('should block background requests when paused', async () => {
      const resource = 'test-resource';

      // Create high user activity to pause background
      for (let i = 0; i < 6; i++) {
        await store.record(resource, 'user');
      }

      // Advance past the recalculation interval
      now += 150;

      // Background requests should be blocked
      const backgroundCanProceed = await store.canProceed(
        resource,
        'background',
      );
      expect(backgroundCanProceed).toBe(false);

      // User requests should still work
      const userCanProceed = await store.canProceed(resource, 'user');
      expect(userCanProceed).toBe(true);
    });

    it('should handle priority-specific wait times', async () => {
      const resource = 'test-resource';

      // Create scenario where background is paused
      for (let i = 0; i < 6; i++) {
        await store.record(resource, 'user');
      }

      now += 150;

      const backgroundWaitTime = await store.getWaitTime(
        resource,
        'background',
      );
      expect(backgroundWaitTime).toBeGreaterThan(0); // Should have wait time

      const userWaitTime = await store.getWaitTime(resource, 'user');
      expect(userWaitTime).toBeLessThanOrEqual(backgroundWaitTime); // User should wait less
    });

    it('computes wait time from oldest timestamp when capacity is exhausted', async () => {
      const resource = 'bounded-background';
      store.setResourceConfig(resource, { limit: 2, windowMs: 5000 });

      await store.record(resource, 'background');

      const waitTime = await store.getWaitTime(resource, 'background');
      expect(waitTime).toBeGreaterThan(0);
      expect(waitTime).toBeLessThanOrEqual(5000);
    });

    it('returns zero wait time when oldest result is missing', async () => {
      const resource = 'missing-oldest';
      store.setResourceConfig(resource, { limit: 2, windowMs: 5000 });
      await store.record(resource, 'background');

      const privateStore = store as unknown as {
        sqlite: {
          prepare: (sqlText: string) => {
            get: (
              ...args: Array<unknown>
            ) => undefined | { timestamp?: number };
          };
        };
      };

      const originalPrepare = privateStore.sqlite.prepare;
      privateStore.sqlite.prepare = ((sqlText: unknown) => {
        const stmt = originalPrepare.call(
          privateStore.sqlite as unknown as object,
          sqlText as never,
        );
        if (
          typeof sqlText === 'string' &&
          sqlText.includes('SELECT timestamp')
        ) {
          return {
            get: () => undefined,
          };
        }
        return stmt;
      }) as typeof originalPrepare;

      try {
        await expect(store.getWaitTime(resource, 'background')).resolves.toBe(
          0,
        );
      } finally {
        privateStore.sqlite.prepare = originalPrepare;
      }
    });

    it('returns zero wait time when oldest timestamp is falsy', async () => {
      const resource = 'zero-oldest-ts';
      store.setResourceConfig(resource, { limit: 2, windowMs: 5000 });
      await store.record(resource, 'background');

      const privateStore = store as unknown as {
        sqlite: {
          prepare: (sqlText: string) => {
            get: (
              ...args: Array<unknown>
            ) => undefined | { timestamp?: number };
          };
        };
      };

      const originalPrepare = privateStore.sqlite.prepare;
      privateStore.sqlite.prepare = ((sqlText: unknown) => {
        const stmt = originalPrepare.call(
          privateStore.sqlite as unknown as object,
          sqlText as never,
        );
        if (
          typeof sqlText === 'string' &&
          sqlText.includes('SELECT timestamp')
        ) {
          return {
            get: () => ({ timestamp: 0 }),
          };
        }
        return stmt;
      }) as typeof originalPrepare;

      try {
        await expect(store.getWaitTime(resource, 'background')).resolves.toBe(
          0,
        );
      } finally {
        privateStore.sqlite.prepare = originalPrepare;
      }
    });
  });

  describe('database persistence', () => {
    it('should persist priority information in database', async () => {
      const resource = 'test-resource';

      // Record requests with different priorities
      await store.record(resource, 'user');
      await store.record(resource, 'background');
      await store.record(resource, 'user');

      // Close and recreate store to test persistence
      await store.close();

      store = new SqliteAdaptiveRateLimitStore({
        database: testDbPath,
        defaultConfig,
        adaptiveConfig: {
          monitoringWindowMs: 1000,
          recalculationIntervalMs: 100,
        },
      });

      // Should load previous activity from database
      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBeGreaterThan(0);
    });

    it('should handle database cleanup correctly', async () => {
      const resource = 'test-resource';

      // Add some requests
      for (let i = 0; i < 5; i++) {
        await store.record(resource, 'user');
        await store.record(resource, 'background');
      }

      // Clear all data
      await store.clear();

      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(0);
      expect(status.remaining).toBe(200); // Should be back to full capacity
    });

    it('reset clears persisted and in-memory state for a resource', async () => {
      const resource = 'reset-resource';

      await store.record(resource, 'user');
      await store.reset(resource);

      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(0);
      expect(status.remaining).toBeGreaterThan(0);
    });
  });

  describe('resource configuration', () => {
    it('should support per-resource rate limits', async () => {
      const resource1 = 'resource-1';
      const resource2 = 'resource-2';

      // Set different config for resource1
      const customConfig: RateLimitConfig = { limit: 100, windowMs: 1800000 };
      store.setResourceConfig(resource1, customConfig);

      const status1 = await store.getStatus(resource1);
      const status2 = await store.getStatus(resource2);

      expect(status1.limit).toBe(100);
      expect(status2.limit).toBe(200); // Default
    });

    it('should adapt capacity based on resource-specific limits', async () => {
      const resource = 'small-resource';

      // Set smaller limit
      store.setResourceConfig(resource, { limit: 50, windowMs: 3600000 });

      const status = await store.getStatus(resource);
      expect(status.limit).toBe(50);
      // With 0 activity and no requests, uses initial state strategy (30% of 50 = 15)
      expect(status.adaptive?.userReserved).toBe(15); // 30% of 50 = 15
      expect(status.adaptive?.backgroundMax).toBe(35); // 50 - 15 = 35
    });

    it('returns configured resource config', () => {
      const config: RateLimitConfig = { limit: 77, windowMs: 1234 };
      store.setResourceConfig('cfg', config);

      expect(store.getResourceConfig('cfg')).toEqual(config);
    });

    it('returns default resource config for unknown resource', () => {
      expect(store.getResourceConfig('unknown-cfg')).toEqual(defaultConfig);
    });
  });

  describe('statistics and monitoring', () => {
    it('should provide accurate statistics', async () => {
      const resource1 = 'resource-1';
      const resource2 = 'resource-2';

      // Add requests to multiple resources
      for (let i = 0; i < 3; i++) {
        await store.record(resource1, 'user');
        await store.record(resource2, 'background');
      }

      const stats = await store.getStats();
      expect(stats.totalRequests).toBe(6);
      expect(stats.uniqueResources).toBe(2);
    });

    it('should identify rate-limited resources', async () => {
      const resource = 'limited-resource';

      // Set very low limit and fill it
      store.setResourceConfig(resource, { limit: 2, windowMs: 3600000 });
      await store.record(resource, 'user');
      await store.record(resource, 'background');

      const stats = await store.getStats();
      expect(stats.rateLimitedResources).toContain(resource);
    });
  });

  describe('error handling', () => {
    it('should throw error when accessing destroyed store', async () => {
      await store.close();

      await expect(store.canProceed('test')).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
      await expect(store.record('test')).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
      await expect(store.getStatus('test')).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
      await expect(store.reset('test')).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
      await expect(store.getWaitTime('test')).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
      await expect(store.getStats()).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
      await expect(store.clear()).rejects.toThrow(
        'Rate limit store has been destroyed',
      );
    });

    it('should handle missing database gracefully', async () => {
      // Create store with in-memory database
      const memStore = new SqliteAdaptiveRateLimitStore({
        database: ':memory:',
        adaptiveConfig: {
          monitoringWindowMs: 1000,
        },
      });

      try {
        const canProceed = await memStore.canProceed('test');
        expect(canProceed).toBe(true);
      } finally {
        await memStore.close();
      }
    });
  });

  describe('memory management', () => {
    it('should clean up old activity metrics', async () => {
      const resource = 'test-resource';

      // Add requests and let them age out
      await store.record(resource, 'user');

      // Advance past the monitoring window
      now += 1100; // Just over 1 second

      // Add another request to trigger cleanup
      await store.record(resource, 'user');
      now += 150; // Advance past the recalculation interval

      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(1); // Only recent request should count
    });

    it('should handle concurrent access correctly', async () => {
      const resource = 'concurrent-resource';

      // Simulate concurrent requests
      const promises: Array<Promise<unknown>> = [];
      for (let i = 0; i < 10; i++) {
        promises.push(
          store.canProceed(resource, i % 2 === 0 ? 'user' : 'background'),
        );
        promises.push(
          store.record(resource, i % 2 === 0 ? 'user' : 'background'),
        );
      }

      await Promise.all(promises);

      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBeGreaterThan(0);
    });

    it('returns configured window when limit is zero', async () => {
      store.setResourceConfig('zero-limit', { limit: 0, windowMs: 3210 });
      await expect(store.getWaitTime('zero-limit')).resolves.toBe(3210);
    });

    it('returns zero wait time when request can proceed', async () => {
      await expect(store.getWaitTime('fresh-resource', 'user')).resolves.toBe(
        0,
      );
    });

    it('supports sharing an external sqlite connection', async () => {
      const sqlite = new Database(testDbPath);
      const sharedStore = new SqliteAdaptiveRateLimitStore({
        database: sqlite,
        defaultConfig,
      });

      try {
        await sharedStore.record('shared-resource', 'user');
        await sharedStore.close();

        const row = sqlite
          .prepare(
            'SELECT COUNT(*) as count FROM rate_limits WHERE resource = ?',
          )
          .get('shared-resource') as { count: number };
        expect(row.count).toBe(1);
      } finally {
        sqlite.close();
      }
    });

    it('covers default-capacity branch during cached interval', () => {
      const privateStore = store as unknown as {
        lastCapacityUpdate: Map<string, number>;
        calculateCurrentCapacity: (
          resource: string,
          metrics: {
            recentUserRequests: Array<number>;
            recentBackgroundRequests: Array<number>;
            userActivityTrend: 'increasing' | 'stable' | 'decreasing' | 'none';
          },
        ) => {
          reason: string;
        };
      };

      privateStore.lastCapacityUpdate.set('cached-resource', Date.now());
      const result = privateStore.calculateCurrentCapacity('cached-resource', {
        recentUserRequests: [],
        recentBackgroundRequests: [],
        userActivityTrend: 'none',
      });

      expect(result.reason).toContain('Default capacity allocation');
    });

    it('cleans up gracefully when no resources are present', async () => {
      await expect(store.cleanup()).resolves.toBeUndefined();
    });

    it('cleans up expired requests for tracked resources', async () => {
      const resource = 'cleanup-resource';
      store.setResourceConfig(resource, { limit: 10, windowMs: 5 });

      await store.record(resource, 'user');
      now += 20;

      await store.cleanup();

      const stats = await store.getStats();
      expect(stats.totalRequests).toBe(0);
    });

    it('cleans up expired requests using default config fallback', async () => {
      const resource = 'cleanup-default-resource';
      await store.record(resource, 'background');

      now += 10;
      await store.cleanup();

      const stats = await store.getStats();
      expect(stats.totalRequests).toBe(1);
    });

    it('supports destroy alias', () => {
      expect(() => store.destroy()).not.toThrow();
    });
  });

  describe('server cooldown operations', () => {
    it('setCooldown stores a cooldown for an origin', async () => {
      const futureTs = Date.now() + 60_000;
      await store.setCooldown('api.example.com', futureTs);

      const result = await store.getCooldown('api.example.com');
      expect(result).toBe(futureTs);
    });

    it('setCooldown overwrites an existing cooldown for the same origin', async () => {
      const ts1 = Date.now() + 30_000;
      const ts2 = Date.now() + 90_000;

      await store.setCooldown('api.example.com', ts1);
      await store.setCooldown('api.example.com', ts2);

      const result = await store.getCooldown('api.example.com');
      expect(result).toBe(ts2);
    });

    it('getCooldown returns the timestamp when the cooldown is still active', async () => {
      const futureTs = Date.now() + 60_000;
      await store.setCooldown('api.example.com', futureTs);

      const result = await store.getCooldown('api.example.com');
      expect(result).toBe(futureTs);
    });

    it('getCooldown returns undefined and deletes when cooldown has expired', async () => {
      const pastTs = Date.now() - 1_000;
      await store.setCooldown('api.example.com', pastTs);

      const result = await store.getCooldown('api.example.com');
      expect(result).toBeUndefined();

      // Verify the row was deleted by checking a second call
      const resultAfter = await store.getCooldown('api.example.com');
      expect(resultAfter).toBeUndefined();
    });

    it('getCooldown returns undefined when no cooldown has been set', async () => {
      const result = await store.getCooldown('unknown.example.com');
      expect(result).toBeUndefined();
    });

    it('clearCooldown removes a cooldown for an origin', async () => {
      const futureTs = Date.now() + 60_000;
      await store.setCooldown('api.example.com', futureTs);

      await store.clearCooldown('api.example.com');

      const result = await store.getCooldown('api.example.com');
      expect(result).toBeUndefined();
    });

    it('clearCooldown does not throw for a non-existent origin', async () => {
      await expect(
        store.clearCooldown('non-existent.example.com'),
      ).resolves.toBeUndefined();
    });

    it('clear() also removes all server cooldowns', async () => {
      await store.setCooldown('origin-a.example.com', Date.now() + 60_000);
      await store.setCooldown('origin-b.example.com', Date.now() + 60_000);
      await store.record('some-resource', 'background');

      await store.clear();

      expect(await store.getCooldown('origin-a.example.com')).toBeUndefined();
      expect(await store.getCooldown('origin-b.example.com')).toBeUndefined();

      const stats = await store.getStats();
      expect(stats.totalRequests).toBe(0);
    });
  });
});
