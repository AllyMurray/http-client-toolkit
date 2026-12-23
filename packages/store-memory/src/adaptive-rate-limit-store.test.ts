import {
  spyOn,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  vi,
  setSystemTime,
} from 'bun:test';
import { AdaptiveRateLimitStore } from './adaptive-rate-limit-store.js';

const DEFAULT_LIMIT = 60;

describe('AdaptiveRateLimitStore', () => {
  let store: AdaptiveRateLimitStore;
  const resource = 'test-resource';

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
    store = new AdaptiveRateLimitStore();
    vi.useFakeTimers();
    setSystemTime(new Date('2023-01-01T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('constructor', () => {
    it('should create store with default configuration', () => {
      expect(store).toBeDefined();
    });

    it('should accept custom adaptive configuration', () => {
      const customStore = new AdaptiveRateLimitStore({
        adaptiveConfig: {
          highActivityThreshold: 15,
          maxUserScaling: 3.0,
        },
      });

      expect(customStore).toBeDefined();
    });

    it('should accept custom rate limit configuration', async () => {
      const customStore = new AdaptiveRateLimitStore({
        defaultConfig: { limit: 10, windowMs: 30_000 },
      });

      const status = await customStore.getStatus(resource);
      expect(status.limit).toBe(10);
    });

    it('should accept per-resource configuration', async () => {
      const customStore = new AdaptiveRateLimitStore({
        defaultConfig: { limit: 100, windowMs: 60_000 },
        resourceConfigs: new Map([['special', { limit: 5, windowMs: 10_000 }]]),
      });

      const defaultStatus = await customStore.getStatus(resource);
      expect(defaultStatus.limit).toBe(100);

      const specialStatus = await customStore.getStatus('special');
      expect(specialStatus.limit).toBe(5);
    });
  });

  describe('canProceed and record flow', () => {
    it('should allow initial requests for both priorities', async () => {
      expect(await store.canProceed(resource, 'user')).toBe(true);
      expect(await store.canProceed(resource, 'background')).toBe(true);
    });

    it('should track user and background requests separately', async () => {
      // Record some user requests
      await store.record(resource, 'user');
      await store.record(resource, 'user');

      // Record some background requests
      await store.record(resource, 'background');
      await store.record(resource, 'background');
      await store.record(resource, 'background');

      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(2);
    });

    it('should default to background priority when not specified', async () => {
      await store.record(resource); // Default to background
      await store.record(resource, 'background'); // Explicit background

      const status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(0); // No user requests
    });
  });

  describe('adaptive capacity allocation', () => {
    it('should provide more capacity to users during high activity', async () => {
      // Simulate high user activity (15 requests > 10 threshold)
      for (let i = 0; i < 15; i++) {
        await store.record(resource, 'user');
        vi.advanceTimersByTime(30 * 1000); // 30 seconds between requests
      }

      // Force recalculation by advancing time
      vi.advanceTimersByTime(35 * 1000);

      const status = await store.getStatus(resource);

      expect(status.adaptive?.userReserved).toBeGreaterThan(DEFAULT_LIMIT / 2);
      expect(status.adaptive?.recentUserActivity).toBe(15);
      expect(status.adaptive?.reason).toContain('High user activity');
    });

    it('should pause background requests during high user activity with increasing trend', async () => {
      // Create increasing trend - more recent requests
      const now = Date.now();

      // Simulate pattern that creates increasing trend
      for (let i = 0; i < 8; i++) {
        setSystemTime(new Date(now - (7 - i) * 60 * 1000)); // Recent requests
        await store.record(resource, 'user');
      }

      // Add fewer older requests to establish increasing trend
      setSystemTime(new Date(now - 10 * 60 * 1000));
      await store.record(resource, 'user');
      await store.record(resource, 'user');

      setSystemTime(new Date(now));

      // Force recalculation
      vi.advanceTimersByTime(35 * 1000);

      expect(await store.canProceed(resource, 'user')).toBe(true);
      expect(await store.canProceed(resource, 'background')).toBe(false); // Should be paused

      const status = await store.getStatus(resource);
      expect(status.adaptive?.backgroundPaused).toBe(true);
    });

    it('should scale up background capacity during low user activity', async () => {
      // No user activity, should give more to background
      await store.record(resource, 'background');

      const status = await store.getStatus(resource);

      expect(status.adaptive?.userReserved).toBeLessThan(DEFAULT_LIMIT / 2);
      expect(status.adaptive?.backgroundMax).toBeGreaterThan(DEFAULT_LIMIT / 2);
      expect(status.adaptive?.reason).toContain('background scale up');
    });

    it('should keep one slot for returning users after sustained inactivity', async () => {
      // Simulate sustained inactivity (no recent requests)
      // But record old request to avoid completely empty state
      setSystemTime(new Date('2023-01-01T10:00:00Z')); // 2 hours ago
      await store.record(resource, 'user');

      setSystemTime(new Date('2023-01-01T12:00:00Z')); // Back to present

      // Force recalculation after sustained inactivity period
      vi.advanceTimersByTime(35 * 60 * 1000); // 35 minutes

      const status = await store.getStatus(resource);

      expect(status.adaptive?.userReserved).toBe(1);
      expect(status.adaptive?.backgroundMax).toBe(DEFAULT_LIMIT - 1);
      expect(await store.acquire(resource, 'user')).toBe(true);
    });
  });

  describe('rate limiting enforcement', () => {
    it('should reject requests when capacity is exceeded', async () => {
      // Fill up user capacity - recording more than the limit should exceed capacity
      for (let i = 0; i < DEFAULT_LIMIT + 1; i++) {
        await store.record(resource, 'user');
      }

      expect(await store.canProceed(resource, 'user')).toBe(false);
    });

    it('should reject background requests when capacity is exceeded', async () => {
      // With no user activity, background gets most of the capacity
      // Recording more than the limit should exceed that
      for (let i = 0; i < DEFAULT_LIMIT + 1; i++) {
        await store.record(resource, 'background');
      }

      expect(await store.canProceed(resource, 'background')).toBe(false);
    });

    it('should allow requests in different priority pools independently', async () => {
      // Create store with background pause disabled to test independent pools
      const noPauseStore = new AdaptiveRateLimitStore({
        adaptiveConfig: {
          backgroundPauseOnIncreasingTrend: false,
        },
      });

      // Fill up user capacity
      for (let i = 0; i < DEFAULT_LIMIT * 0.9; i++) {
        await noPauseStore.record(resource, 'user');
      }

      // User requests should be blocked, but background should still work
      expect(await noPauseStore.canProceed(resource, 'user')).toBe(false);
      expect(await noPauseStore.canProceed(resource, 'background')).toBe(true);
    });
  });

  describe('getStatus', () => {
    it('should return comprehensive status information', async () => {
      await store.record(resource, 'user');
      await store.record(resource, 'background');

      const status = await store.getStatus(resource);

      expect(status.remaining).toBeGreaterThanOrEqual(0);
      expect(status.resetTime).toBeInstanceOf(Date);
      expect(status.limit).toBe(DEFAULT_LIMIT);
      expect(status.adaptive).toBeDefined();
      expect(status.adaptive?.userReserved).toBeGreaterThan(0);
      expect(status.adaptive?.backgroundMax).toBeGreaterThan(0);
      expect(status.adaptive?.recentUserActivity).toBe(1);
      expect(status.adaptive?.reason).toBeDefined();
    });

    it('should calculate remaining capacity correctly', async () => {
      // Use some capacity
      await store.record(resource, 'user');
      await store.record(resource, 'user');
      await store.record(resource, 'background');

      const status = await store.getStatus(resource);
      const expectedRemaining =
        status.adaptive!.userReserved -
        2 +
        (status.adaptive!.backgroundMax - 1);

      expect(status.remaining).toBe(expectedRemaining);
    });
  });

  describe('getWaitTime', () => {
    it('should return 0 when request can proceed', async () => {
      const waitTime = await store.getWaitTime(resource, 'user');
      expect(waitTime).toBe(0);
    });

    it('should return wait time when background is paused', async () => {
      // Create high activity to pause background
      for (let i = 0; i < 15; i++) {
        await store.record(resource, 'user');
      }

      vi.advanceTimersByTime(35 * 1000); // Force recalculation

      const waitTime = await store.getWaitTime(resource, 'background');
      expect(waitTime).toBeGreaterThan(0);
      expect(waitTime).toBeLessThanOrEqual(30000); // Should be within recalc interval
    });

    it('should return time until requests age out when capacity exceeded', async () => {
      // Fill up user capacity
      for (let i = 0; i < DEFAULT_LIMIT + 1; i++) {
        await store.record(resource, 'user');
      }

      const waitTime = await store.getWaitTime(resource, 'user');
      expect(waitTime).toBeGreaterThan(0);
      expect(waitTime).toBeLessThanOrEqual(15 * 60 * 1000); // Should be within monitoring window
    });

    it('returns 0 when blocked state has no requests to age out', async () => {
      const privateStore = store as unknown as {
        canProceed: (
          resource: string,
          priority?: 'user' | 'background',
        ) => Promise<boolean>;
        calculateCurrentCapacity: (
          resource: string,
          metrics: {
            recentUserRequests: Array<number>;
            recentBackgroundRequests: Array<number>;
            userActivityTrend: 'increasing' | 'stable' | 'decreasing' | 'none';
          },
        ) => {
          userReserved: number;
          backgroundMax: number;
          backgroundPaused: boolean;
          reason: string;
        };
      };

      vi.spyOn(privateStore, 'canProceed').mockResolvedValue(false);
      vi.spyOn(privateStore, 'calculateCurrentCapacity').mockReturnValue({
        userReserved: 0,
        backgroundMax: 0,
        backgroundPaused: false,
        reason: 'forced',
      });

      await expect(store.getWaitTime(resource, 'background')).resolves.toBe(0);
    });

    it('uses paused-background wait path even without prior capacity updates', async () => {
      const privateStore = store as unknown as {
        canProceed: (
          resource: string,
          priority?: 'user' | 'background',
        ) => Promise<boolean>;
        calculateCurrentCapacity: (
          resource: string,
          metrics: {
            recentUserRequests: Array<number>;
            recentBackgroundRequests: Array<number>;
            userActivityTrend: 'increasing' | 'stable' | 'decreasing' | 'none';
          },
        ) => {
          userReserved: number;
          backgroundMax: number;
          backgroundPaused: boolean;
          reason: string;
        };
      };

      vi.spyOn(privateStore, 'canProceed').mockResolvedValue(false);
      vi.spyOn(privateStore, 'calculateCurrentCapacity').mockReturnValue({
        userReserved: 1,
        backgroundMax: 0,
        backgroundPaused: true,
        reason: 'paused',
      });

      const waitTime = await store.getWaitTime(resource, 'background');
      expect(waitTime).toBeGreaterThanOrEqual(0);
    });
  });

  describe('reset', () => {
    it('should clear all data for a resource', async () => {
      await store.record(resource, 'user');
      await store.record(resource, 'background');

      let status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(1);

      await store.reset(resource);

      status = await store.getStatus(resource);
      expect(status.adaptive?.recentUserActivity).toBe(0);
    });
  });

  describe('capacity caching', () => {
    it('should cache capacity calculations to avoid thrashing', async () => {
      await store.record(resource, 'user');

      const status1 = await store.getStatus(resource);
      const status2 = await store.getStatus(resource);

      // Should return same cached result
      expect(status1.adaptive?.reason).toBe(status2.adaptive?.reason);
      expect(status1.adaptive?.userReserved).toBe(
        status2.adaptive?.userReserved,
      );
    });

    it('should recalculate after recalculation interval', async () => {
      await store.record(resource, 'user');
      const status1 = await store.getStatus(resource);

      // Add more activity
      for (let i = 0; i < 10; i++) {
        await store.record(resource, 'user');
      }

      // Should still return cached result
      const status2 = await store.getStatus(resource);
      expect(status2.adaptive?.reason).toBe(status1.adaptive?.reason);

      // Advance past recalculation interval
      vi.advanceTimersByTime(35 * 1000);

      // Should now recalculate and return different result
      const status3 = await store.getStatus(resource);
      expect(status3.adaptive?.reason).not.toBe(status1.adaptive?.reason);
      expect(status3.adaptive?.recentUserActivity).toBeGreaterThan(
        status1.adaptive?.recentUserActivity ?? 0,
      );
    });
  });

  describe('cleanup', () => {
    it('should clean up old requests outside monitoring window', async () => {
      // Record request at current time
      await store.record(resource, 'user');

      // Advance time beyond monitoring window (15 minutes default)
      vi.advanceTimersByTime(20 * 60 * 1000);

      // Record another request to trigger cleanup
      await store.record(resource, 'user');

      const status = await store.getStatus(resource);

      // Should only count the recent request, old one should be cleaned up
      expect(status.adaptive?.recentUserActivity).toBe(1);
    });

    it('exposes default capacity helper shape', () => {
      const result = (
        store as unknown as {
          getDefaultCapacity: (resourceName: string) => {
            userReserved: number;
            backgroundMax: number;
            backgroundPaused: boolean;
            reason: string;
          };
        }
      ).getDefaultCapacity(resource);

      expect(result.userReserved).toBeGreaterThanOrEqual(0);
      expect(result.backgroundMax).toBeGreaterThanOrEqual(0);
      expect(result.backgroundPaused).toBe(false);
      expect(result.reason).toContain('Default capacity allocation');
    });

    it('falls back to default capacity when recalculation is cached without snapshot', () => {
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
          userReserved: number;
          backgroundMax: number;
          backgroundPaused: boolean;
          reason: string;
        };
      };

      privateStore.lastCapacityUpdate.set(resource, Date.now());
      const capacity = privateStore.calculateCurrentCapacity(resource, {
        recentUserRequests: [],
        recentBackgroundRequests: [],
        userActivityTrend: 'none',
      });

      expect(capacity.reason).toContain('Default capacity allocation');
    });
  });

  describe('resource config management', () => {
    it('should store and retrieve resource config via setResourceConfig/getResourceConfig', () => {
      const customConfig = { limit: 100, windowMs: 30_000 };
      store.setResourceConfig('custom-resource', customConfig);

      const retrieved = store.getResourceConfig('custom-resource');
      expect(retrieved).toEqual(customConfig);
    });

    it('should return default config for unconfigured resources', () => {
      const config = store.getResourceConfig('unconfigured');
      expect(config).toEqual({ limit: DEFAULT_LIMIT, windowMs: 60_000 });
    });

    it('should invalidate cached capacity when resource config changes', async () => {
      // Record activity and get status to populate cache
      await store.record(resource, 'user');
      const statusBefore = await store.getStatus(resource);

      // Update config to a very different limit
      store.setResourceConfig(resource, { limit: 200, windowMs: 10_000 });

      // Force recalculation by advancing past the recalculation interval
      vi.advanceTimersByTime(35 * 1000);

      const statusAfter = await store.getStatus(resource);
      expect(statusAfter.limit).toBe(200);
      expect(statusAfter.limit).not.toBe(statusBefore.limit);
    });
  });

  describe('cooldown management', () => {
    it('should store a cooldown via setCooldown', async () => {
      const cooldownUntil = Date.now() + 60_000;
      await store.setCooldown('api.example.com', cooldownUntil);

      const result = await store.getCooldown('api.example.com');
      expect(result).toBe(cooldownUntil);
    });

    it('should return the cooldown timestamp from getCooldown', async () => {
      const cooldownUntil = Date.now() + 30_000;
      await store.setCooldown('origin-a', cooldownUntil);

      const result = await store.getCooldown('origin-a');
      expect(result).toBe(cooldownUntil);
    });

    it('should return undefined from getCooldown when cooldown has expired', async () => {
      const pastTimestamp = Date.now() - 1000; // already in the past
      await store.setCooldown('expired-origin', pastTimestamp);

      const result = await store.getCooldown('expired-origin');
      expect(result).toBeUndefined();
    });

    it('should return undefined from getCooldown when no cooldown is set', async () => {
      const result = await store.getCooldown('unknown-origin');
      expect(result).toBeUndefined();
    });

    it('should remove a cooldown via clearCooldown', async () => {
      const cooldownUntil = Date.now() + 60_000;
      await store.setCooldown('origin-to-clear', cooldownUntil);

      expect(await store.getCooldown('origin-to-clear')).toBe(cooldownUntil);

      await store.clearCooldown('origin-to-clear');

      expect(await store.getCooldown('origin-to-clear')).toBeUndefined();
    });
  });

  describe('multiple resources', () => {
    it('should handle multiple resources independently', async () => {
      const resource1 = 'resource1';
      const resource2 = 'resource2';

      await store.record(resource1, 'user');
      await store.record(resource2, 'background');

      const status1 = await store.getStatus(resource1);
      const status2 = await store.getStatus(resource2);

      expect(status1.adaptive?.recentUserActivity).toBe(1);
      expect(status2.adaptive?.recentUserActivity).toBe(0);
    });
  });
});

it('uses the resource window for waits and long-term usage', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(2000000);
  try {
    const store = new AdaptiveRateLimitStore({
      defaultConfig: { limit: 10, windowMs: 3600000 },
    });
    for (let i = 0; i < 5; i++) await store.record('r', 'background');
    expect(await store.getWaitTime('r', 'background')).toBe(3600000);
    clock.mockReturnValue(3000000);
    await store.record('r', 'background');
    expect((await store.getStatus('r')).remaining).toBe(4);
  } finally {
    clock.mockRestore();
  }
});
