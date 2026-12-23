import {
  type RateLimitGrant,
  type RateLimitConfig,
  type RateLimitStore,
  DEFAULT_RATE_LIMIT,
} from '@http-client-toolkit/core';

interface RateLimitInfo {
  requests: Array<number>;
  limit: number;
  windowMs: number;
  resetTime: number;
}

export interface InMemoryRateLimitStoreOptions {
  defaultConfig?: RateLimitConfig;
  resourceConfigs?: Map<string, RateLimitConfig>;
  cleanupIntervalMs?: number;
}

export class InMemoryRateLimitStore implements RateLimitStore {
  private limits = new Map<string, RateLimitInfo>();
  private cooldowns = new Map<string, number>();
  private defaultConfig: RateLimitConfig;
  private resourceConfigs = new Map<string, RateLimitConfig>();
  private cleanupInterval?: NodeJS.Timeout;
  private totalRequests: number = 0;

  constructor({
    /** Global/default rate-limit config applied when a resource-specific override is not provided. */
    defaultConfig = DEFAULT_RATE_LIMIT,
    /** Optional per-resource overrides. */
    resourceConfigs = new Map(),
    /** Cleanup interval in milliseconds. Defaults to 1 minute. */
    cleanupIntervalMs = 60_000,
  }: InMemoryRateLimitStoreOptions = {}) {
    this.defaultConfig = defaultConfig;
    this.resourceConfigs = resourceConfigs;

    if (cleanupIntervalMs > 0) {
      this.cleanupInterval = setInterval(() => {
        this.cleanup();
      }, cleanupIntervalMs);

      // Do not pin Node's event loop for background cleanup only.
      if (typeof this.cleanupInterval.unref === 'function') {
        this.cleanupInterval.unref();
      }
    }
  }

  async acquire(resource: string): Promise<boolean> {
    return (await this.acquireWithWindow(resource)) !== false;
  }

  async acquireWithWindow(resource: string): Promise<RateLimitGrant | false> {
    if (!this.hasCapacity(resource)) return false;
    return this.recordNow(resource);
  }

  async canProceed(resource: string): Promise<boolean> {
    return this.hasCapacity(resource);
  }
  private hasCapacity(resource: string): boolean {
    const config = this.resourceConfigs.get(resource) || this.defaultConfig;
    const info = this.getOrCreateRateLimitInfo(resource, config);

    this.cleanupExpiredRequests(info);

    return info.requests.length < info.limit;
  }

  async record(resource: string): Promise<void> {
    this.recordNow(resource);
  }
  private recordNow(resource: string): RateLimitGrant {
    const config = this.resourceConfigs.get(resource) || this.defaultConfig;
    const info = this.getOrCreateRateLimitInfo(resource, config);

    this.cleanupExpiredRequests(info);

    const now = Date.now();
    info.requests.push(now);
    this.totalRequests++;

    // Update reset time to be one window from now
    info.resetTime = now + config.windowMs;
    return { resetTime: new Date(Math.ceil(info.resetTime)) };
  }

  async getStatus(resource: string): Promise<{
    remaining: number;
    resetTime: Date;
    limit: number;
  }> {
    const config = this.resourceConfigs.get(resource) || this.defaultConfig;
    const info = this.getOrCreateRateLimitInfo(resource, config);

    this.cleanupExpiredRequests(info);

    return {
      remaining: Math.max(0, info.limit - info.requests.length),
      resetTime: new Date(Math.ceil(info.resetTime)),
      limit: info.limit,
    };
  }

  async reset(resource: string): Promise<void> {
    const info = this.limits.get(resource);
    if (info) {
      // Subtract the requests for this resource from total count
      this.totalRequests = Math.max(
        0,
        this.totalRequests - info.requests.length,
      );
    }
    this.limits.delete(resource);
  }

  async getWaitTime(resource: string): Promise<number> {
    const config = this.resourceConfigs.get(resource) || this.defaultConfig;
    const info = this.getOrCreateRateLimitInfo(resource, config);

    this.cleanupExpiredRequests(info);

    // Special case: if limit is 0, always return the time until window resets
    if (info.limit === 0) {
      return Math.max(0, info.resetTime - Date.now());
    }

    if (info.requests.length < info.limit) {
      return 0;
    }

    // Find the oldest request that's still within the window
    const oldestRequest = info.requests[0];
    if (oldestRequest === undefined) {
      return 0;
    }
    const timeUntilOldestExpires = oldestRequest + config.windowMs - Date.now();

    return Math.max(0, timeUntilOldestExpires);
  }

  /**
   * Set rate limit configuration for a specific resource
   */
  setResourceConfig(resource: string, config: RateLimitConfig): void {
    if (resource === '__default__') {
      this.defaultConfig = config;
      for (const [key, info] of this.limits)
        if (!this.resourceConfigs.has(key)) {
          info.limit = config.limit;
          info.windowMs = config.windowMs;
        }
      return;
    }
    this.resourceConfigs.set(resource, config);
    // Reset existing limits for this resource to apply new config
    void this.reset(resource);
  }

  /**
   * Get rate limit configuration for a resource
   */
  getResourceConfig(resource: string): RateLimitConfig {
    return this.resourceConfigs.get(resource) || this.defaultConfig;
  }

  /**
   * Get statistics for all resources
   */
  getStats(): {
    totalResources: number;
    activeResources: number;
    rateLimitedResources: number;
    totalRequests: number;
  } {
    let activeResources = 0;
    let rateLimitedResources = 0;

    for (const [_resource, info] of this.limits) {
      this.cleanupExpiredRequests(info);

      if (info.requests.length > 0) {
        activeResources++;
        if (info.requests.length >= info.limit) {
          rateLimitedResources++;
        }
      }
    }

    return {
      totalResources: this.limits.size,
      activeResources,
      rateLimitedResources,
      totalRequests: this.totalRequests,
    };
  }

  /**
   * List all tracked resources with their current status
   */
  listResources(): Array<{
    resource: string;
    requestCount: number;
    limit: number;
    windowMs: number;
  }> {
    const resources: Array<{
      resource: string;
      requestCount: number;
      limit: number;
      windowMs: number;
    }> = [];

    for (const [resource, info] of this.limits) {
      this.cleanupExpiredRequests(info);
      resources.push({
        resource,
        requestCount: info.requests.length,
        limit: info.limit,
        windowMs: info.windowMs,
      });
    }

    return resources;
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

  /**
   * Clear all rate limit data
   */
  clear(): void {
    this.limits.clear();
    this.cooldowns.clear();
    this.totalRequests = 0;
  }

  /**
   * Clean up expired requests for all resources
   */
  cleanup(): void {
    for (const [_resource, info] of this.limits) {
      this.cleanupExpiredRequests(info);
    }
  }

  /**
   * Destroy the store and clean up resources
   */
  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }
    this.clear();
  }

  private getOrCreateRateLimitInfo(
    resource: string,
    config: RateLimitConfig,
  ): RateLimitInfo {
    let info = this.limits.get(resource);
    if (!info) {
      info = {
        requests: [],
        limit: config.limit,
        windowMs: config.windowMs,
        resetTime: Date.now() + config.windowMs,
      };
      this.limits.set(resource, info);
    }
    return info;
  }

  private cleanupExpiredRequests(info: RateLimitInfo): void {
    const now = Date.now();
    const cutoff = now - info.windowMs;
    const initialLength = info.requests.length;

    // Remove requests older than the window
    while (info.requests.length > 0 && info.requests[0]! <= cutoff) {
      info.requests.shift();
    }

    // Update total request count to reflect removed expired requests
    const expiredCount = initialLength - info.requests.length;
    this.totalRequests = Math.max(0, this.totalRequests - expiredCount);

    // Update reset time if no requests remain
    if (info.requests.length === 0) {
      info.resetTime = now + info.windowMs;
    }
  }
}
