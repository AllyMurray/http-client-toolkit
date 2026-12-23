import {
  AdaptiveConfigSchema,
  type AdaptiveRateLimitStore as IAdaptiveRateLimitStore,
  type RequestPriority,
  type RateLimitGrant,
  type RateLimitConfig,
  DEFAULT_RATE_LIMIT,
  AdaptiveCapacityCalculator,
  type ActivityMetrics,
  type DynamicCapacityResult,
} from '@http-client-toolkit/core';
import { z } from 'zod';

export interface AdaptiveRateLimitStoreOptions {
  /** Global/default rate-limit config applied when a resource-specific override is not provided. */
  defaultConfig?: RateLimitConfig;
  /** Optional per-resource overrides. */
  resourceConfigs?: Map<string, RateLimitConfig>;
  /** Adaptive configuration for priority-based rate limiting. */
  adaptiveConfig?: Partial<z.input<typeof AdaptiveConfigSchema>>;
}

/**
 * In-memory rate limiting store with adaptive priority-based capacity allocation
 */
export class AdaptiveRateLimitStore implements IAdaptiveRateLimitStore {
  private defaultConfig: RateLimitConfig;
  private resourceConfigs: Map<string, RateLimitConfig>;
  private cooldowns = new Map<string, number>();
  private activityMetrics = new Map<string, ActivityMetrics>();
  private capacityCalculator: AdaptiveCapacityCalculator;
  private lastCapacityUpdate = new Map<string, number>();
  private cachedCapacity = new Map<string, DynamicCapacityResult>();

  constructor(options: AdaptiveRateLimitStoreOptions = {}) {
    this.defaultConfig = options.defaultConfig ?? DEFAULT_RATE_LIMIT;
    this.resourceConfigs = options.resourceConfigs ?? new Map();
    this.capacityCalculator = new AdaptiveCapacityCalculator(
      options.adaptiveConfig,
    );
  }

  async acquire(
    resource: string,
    priority: RequestPriority = 'background',
  ): Promise<boolean> {
    return (await this.acquireWithWindow(resource, priority)) !== false;
  }

  async acquireWithWindow(
    resource: string,
    priority: RequestPriority = 'background',
  ): Promise<RateLimitGrant | false> {
    if (!this.hasCapacity(resource, priority)) return false;
    return this.recordNow(resource, priority);
  }

  async canProceed(
    resource: string,
    priority: RequestPriority = 'background',
  ): Promise<boolean> {
    return this.hasCapacity(resource, priority);
  }
  private hasCapacity(
    resource: string,
    priority: RequestPriority = 'background',
  ): boolean {
    const metrics = this.getOrCreateActivityMetrics(resource);
    const capacity = this.calculateCurrentCapacity(resource, metrics);

    // Check if background requests should be paused
    if (priority === 'background' && capacity.backgroundPaused) {
      return false; // Hard pause for background requests
    }

    // Get current usage
    const currentUserRequests = this.getCurrentUsage(
      resource,
      metrics.recentUserRequests,
    );
    const currentBackgroundRequests = this.getCurrentUsage(
      resource,
      metrics.recentBackgroundRequests,
    );

    // Capacity can shift between priorities while earlier calls are still in the window.
    if (
      currentUserRequests + currentBackgroundRequests >=
      this.getResourceLimit(resource)
    )
      return false;
    if (priority === 'user') {
      return currentUserRequests < capacity.userReserved;
    } else {
      return currentBackgroundRequests < capacity.backgroundMax;
    }
  }

  async record(
    resource: string,
    priority: RequestPriority = 'background',
  ): Promise<void> {
    this.recordNow(resource, priority);
  }
  private recordNow(
    resource: string,
    priority: RequestPriority = 'background',
  ): RateLimitGrant {
    const metrics = this.getOrCreateActivityMetrics(resource);
    const now = Date.now();

    if (priority === 'user') {
      metrics.recentUserRequests.push(now);
      this.cleanupOldRequests(resource, metrics.recentUserRequests);
    } else {
      metrics.recentBackgroundRequests.push(now);
      this.cleanupOldRequests(resource, metrics.recentBackgroundRequests);
    }

    // Update activity trend
    metrics.userActivityTrend = this.capacityCalculator.calculateActivityTrend(
      metrics.recentUserRequests,
    );
    return {
      resetTime: new Date(
        Math.ceil(now + this.getResourceConfig(resource).windowMs),
      ),
    };
  }

  async getStatus(resource: string): Promise<{
    remaining: number;
    resetTime: Date;
    limit: number;
    adaptive?: {
      userReserved: number;
      backgroundMax: number;
      backgroundPaused: boolean;
      recentUserActivity: number;
      reason: string;
    };
  }> {
    const metrics = this.getOrCreateActivityMetrics(resource);
    const capacity = this.calculateCurrentCapacity(resource, metrics);
    const currentUserUsage = this.getCurrentUsage(
      resource,
      metrics.recentUserRequests,
    );
    const currentBackgroundUsage = this.getCurrentUsage(
      resource,
      metrics.recentBackgroundRequests,
    );

    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;

    return {
      remaining:
        capacity.userReserved -
        currentUserUsage +
        (capacity.backgroundMax - currentBackgroundUsage),
      resetTime: new Date(Math.ceil(Date.now() + config.windowMs)),
      limit: this.getResourceLimit(resource),
      adaptive: {
        userReserved: capacity.userReserved,
        backgroundMax: capacity.backgroundMax,
        backgroundPaused: capacity.backgroundPaused,
        recentUserActivity: this.capacityCalculator.getRecentActivity(
          metrics.recentUserRequests,
        ),
        reason: capacity.reason,
      },
    };
  }

  async reset(resource: string): Promise<void> {
    this.activityMetrics.delete(resource);
    this.cachedCapacity.delete(resource);
    this.lastCapacityUpdate.delete(resource);
  }

  async getWaitTime(
    resource: string,
    priority: RequestPriority = 'background',
  ): Promise<number> {
    const canProceed = await this.canProceed(resource, priority);
    if (canProceed) {
      return 0;
    }

    const metrics = this.getOrCreateActivityMetrics(resource);
    const capacity = this.calculateCurrentCapacity(resource, metrics);

    // If background is paused, wait until next recalculation
    if (priority === 'background' && capacity.backgroundPaused) {
      const lastUpdate = this.lastCapacityUpdate.get(resource) || 0;
      const nextUpdate =
        lastUpdate + this.capacityCalculator.config.recalculationIntervalMs;
      return Math.max(0, nextUpdate - Date.now());
    }

    // Otherwise, wait until requests age out of the monitoring window
    const { windowMs } = this.getResourceConfig(resource);
    const requests =
      priority === 'user'
        ? metrics.recentUserRequests
        : metrics.recentBackgroundRequests;

    const active = requests.filter((t) => t > Date.now() - windowMs);
    if (active.length === 0) {
      return 0;
    }

    // Wait until the oldest request falls out of the monitoring window
    const oldestRequest = Math.min(...active);
    const waitTime = oldestRequest + windowMs - Date.now();
    return Math.max(0, waitTime);
  }

  setResourceConfig(resource: string, config: RateLimitConfig): void {
    if (resource === '__default__') {
      this.defaultConfig = config;
      this.cachedCapacity.clear();
      this.lastCapacityUpdate.clear();
      return;
    }
    this.resourceConfigs.set(resource, config);
    this.cachedCapacity.delete(resource);
    this.lastCapacityUpdate.delete(resource);
  }

  getResourceConfig(resource: string): RateLimitConfig {
    return this.resourceConfigs.get(resource) ?? this.defaultConfig;
  }

  async setCooldown(origin: string, cooldownUntilMs: number): Promise<void> {
    this.cooldowns.set(origin, cooldownUntilMs);
  }

  async getCooldown(origin: string): Promise<number | undefined> {
    const until = this.cooldowns.get(origin);
    if (until === undefined) return undefined;
    if (Date.now() >= until) {
      this.cooldowns.delete(origin);
      return undefined;
    }
    return until;
  }

  async clearCooldown(origin: string): Promise<void> {
    this.cooldowns.delete(origin);
  }

  private calculateCurrentCapacity(
    resource: string,
    metrics: ActivityMetrics,
  ): DynamicCapacityResult {
    // Only recalculate based on configured interval to avoid thrashing
    const lastUpdate = this.lastCapacityUpdate.get(resource) || 0;
    const recalcInterval =
      this.capacityCalculator.config.recalculationIntervalMs;

    if (Date.now() - lastUpdate < recalcInterval) {
      return (
        this.cachedCapacity.get(resource) || this.getDefaultCapacity(resource)
      );
    }

    const totalLimit = this.getResourceLimit(resource);
    const capacity = this.capacityCalculator.calculateDynamicCapacity(
      resource,
      totalLimit,
      metrics,
    );

    this.cachedCapacity.set(resource, capacity);
    this.lastCapacityUpdate.set(resource, Date.now());

    return capacity;
  }

  private getOrCreateActivityMetrics(resource: string): ActivityMetrics {
    if (!this.activityMetrics.has(resource)) {
      this.activityMetrics.set(resource, {
        recentUserRequests: [],
        recentBackgroundRequests: [],
        userActivityTrend: 'none',
      });
    }
    return this.activityMetrics.get(resource)!;
  }

  private getCurrentUsage(resource: string, requests: Array<number>): number {
    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;
    const windowStart = Date.now() - config.windowMs;
    return requests.filter((timestamp) => timestamp > windowStart).length;
  }

  private cleanupOldRequests(resource: string, requests: Array<number>): void {
    const cutoff =
      Date.now() -
      Math.max(
        this.getResourceConfig(resource).windowMs,
        this.capacityCalculator.config.monitoringWindowMs,
      );
    while (requests.length > 0 && requests[0]! < cutoff) {
      requests.shift();
    }
  }

  private getResourceLimit(resource: string): number {
    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;
    return config.limit;
  }

  private getDefaultCapacity(resource: string): DynamicCapacityResult {
    const totalLimit = this.getResourceLimit(resource);
    return {
      userReserved: Math.floor(totalLimit * 0.3),
      backgroundMax: Math.floor(totalLimit * 0.7),
      backgroundPaused: false,
      reason: 'Default capacity allocation',
    };
  }
}
