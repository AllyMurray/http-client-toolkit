import {
  type RateLimitGrant,
  type RateLimitConfig,
  type RateLimitStore,
  DEFAULT_RATE_LIMIT,
} from '@http-client-toolkit/core';
import Database from 'better-sqlite3';
import { and, eq, gt, count, sql, lte } from 'drizzle-orm';
import { drizzle, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { rateLimitTable, serverCooldownTable } from './schema.js';

export interface SQLiteRateLimitStoreOptions {
  /** File path or existing `better-sqlite3` Database instance. Defaults to `':memory:'`. */
  database?: string | InstanceType<typeof Database>;
  /** Global/default rate-limit config applied when a resource-specific override is not provided. */
  defaultConfig?: RateLimitConfig;
  /** Optional per-resource overrides. */
  resourceConfigs?: Map<string, RateLimitConfig>;
}

export class SQLiteRateLimitStore implements RateLimitStore {
  private db: BetterSQLite3Database;
  private sqlite: InstanceType<typeof Database>;
  /** Indicates whether this store manages (and should close) the SQLite connection */
  private readonly isConnectionManaged: boolean = false;
  private defaultConfig: RateLimitConfig;
  private resourceConfigs = new Map<string, RateLimitConfig>();
  private isDestroyed = false;

  constructor({
    /** File path or existing `better-sqlite3` Database instance. Defaults to `':memory:'`. */
    database = ':memory:',
    /** Global/default rate-limit config applied when a resource-specific override is not provided. */
    defaultConfig = DEFAULT_RATE_LIMIT,
    /** Optional per-resource overrides. */
    resourceConfigs = new Map<string, RateLimitConfig>(),
  }: SQLiteRateLimitStoreOptions = {}) {
    // Allow callers to pass a pre-existing connection so that all stores can
    // operate on the same underlying DB file.
    let sqliteInstance: InstanceType<typeof Database>;
    let isConnectionManaged = false;

    if (typeof database === 'string') {
      sqliteInstance = new Database(database);
      isConnectionManaged = true;
    } else {
      sqliteInstance = database;
    }

    this.sqlite = sqliteInstance;
    this.isConnectionManaged = isConnectionManaged;
    this.db = drizzle(sqliteInstance);
    this.defaultConfig = defaultConfig;
    this.resourceConfigs = resourceConfigs;

    this.initializeDatabase();
  }

  async acquire(resource: string): Promise<boolean> {
    return (await this.acquireWithWindow(resource)) !== false;
  }

  async acquireWithWindow(resource: string): Promise<RateLimitGrant | false> {
    return this.sqlite
      .transaction(() => {
        if (!this.hasCapacity(resource)) return false;
        return this.recordNow(resource);
      })
      .immediate();
  }

  async canProceed(resource: string): Promise<boolean> {
    return this.hasCapacity(resource);
  }
  private hasCapacity(resource: string): boolean {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    const config = this.resourceConfigs.get(resource) || this.defaultConfig;
    const now = Date.now();
    const windowStart = now - config.windowMs;

    this.cleanupExpiredRequests(resource, windowStart);

    const result = this.db
      .select({ count: count() })
      .from(rateLimitTable)
      .where(
        and(
          eq(rateLimitTable.resource, resource),
          gt(rateLimitTable.timestamp, windowStart),
        ),
      )
      .get();
    return (result?.count ?? 0) < config.limit;
  }

  async record(resource: string): Promise<void> {
    this.recordNow(resource);
  }
  private recordNow(resource: string): RateLimitGrant {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    const now = Date.now();
    this.db.insert(rateLimitTable).values({ resource, timestamp: now }).run();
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
  }> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    const config = this.resourceConfigs.get(resource) || this.defaultConfig;
    const now = Date.now();
    const windowStart = now - config.windowMs;

    this.cleanupExpiredRequests(resource, windowStart);

    // Count current requests in the window
    const result = await this.db
      .select({ count: count() })
      .from(rateLimitTable)
      .where(
        and(
          eq(rateLimitTable.resource, resource),
          gt(rateLimitTable.timestamp, windowStart),
        ),
      );

    const currentRequests = (result[0]?.count as number) || 0;
    const remaining = Math.max(0, config.limit - currentRequests);

    const resetTime = new Date(Math.ceil(now + config.windowMs));

    return {
      remaining,
      resetTime,
      limit: config.limit,
    };
  }

  async reset(resource: string): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }
    await this.db
      .delete(rateLimitTable)
      .where(eq(rateLimitTable.resource, resource));
  }

  async getWaitTime(resource: string): Promise<number> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    const config = this.resourceConfigs.get(resource) || this.defaultConfig;

    if (config.limit === 0) {
      return config.windowMs;
    }

    const now = Date.now();
    const windowStart = now - config.windowMs;

    this.cleanupExpiredRequests(resource, windowStart);

    // Count current requests in the window
    const countResult = await this.db
      .select({ count: count() })
      .from(rateLimitTable)
      .where(
        and(
          eq(rateLimitTable.resource, resource),
          gt(rateLimitTable.timestamp, windowStart),
        ),
      );

    const currentRequests = (countResult[0]?.count as number) || 0;

    if (currentRequests < config.limit) {
      return 0;
    }

    const oldestResult = await this.db
      .select({ timestamp: rateLimitTable.timestamp })
      .from(rateLimitTable)
      .where(
        and(
          eq(rateLimitTable.resource, resource),
          gt(rateLimitTable.timestamp, windowStart),
        ),
      )
      .orderBy(rateLimitTable.timestamp)
      .limit(1);

    if (oldestResult.length === 0) {
      return 0;
    }

    const oldestTimestamp = oldestResult[0]?.timestamp;
    if (oldestTimestamp === undefined) {
      return 0;
    }

    const timeUntilOldestExpires = oldestTimestamp + config.windowMs - now;

    return Math.max(0, timeUntilOldestExpires);
  }

  /**
   * Set rate limit configuration for a specific resource
   */
  setResourceConfig(resource: string, config: RateLimitConfig): void {
    if (resource === '__default__') {
      this.defaultConfig = config;
      return;
    }
    this.resourceConfigs.set(resource, config);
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
  async getStats(): Promise<{
    totalRequests: number;
    uniqueResources: number;
    rateLimitedResources: Array<string>;
  }> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    const totalResult = await this.db
      .select({ count: count() })
      .from(rateLimitTable);

    const resourcesResult = await this.db
      .select({ resource: rateLimitTable.resource })
      .from(rateLimitTable)
      .groupBy(rateLimitTable.resource);

    const uniqueResources = resourcesResult.length;
    const rateLimitedResources: Array<string> = [];

    for (const { resource } of resourcesResult) {
      const canProceed = await this.canProceed(resource);
      if (!canProceed) {
        rateLimitedResources.push(resource);
      }
    }

    return {
      totalRequests: (totalResult[0]?.count as number) || 0,
      uniqueResources,
      rateLimitedResources,
    };
  }

  /**
   * List all tracked resources with their current status
   */
  async listResources(): Promise<
    Array<{
      resource: string;
      requestCount: number;
      limit: number;
      windowMs: number;
    }>
  > {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    const resourcesResult = await this.db
      .select({
        resource: rateLimitTable.resource,
        requestCount: count(),
      })
      .from(rateLimitTable)
      .groupBy(rateLimitTable.resource);

    return resourcesResult.map(({ resource, requestCount }) => {
      const config = this.resourceConfigs.get(resource) || this.defaultConfig;
      return {
        resource,
        requestCount,
        limit: config.limit,
        windowMs: config.windowMs,
      };
    });
  }

  async setCooldown(origin: string, cooldownUntilMs: number): Promise<void> {
    await this.db
      .insert(serverCooldownTable)
      .values({ origin, cooldownUntil: cooldownUntilMs })
      .onConflictDoUpdate({
        target: serverCooldownTable.origin,
        set: { cooldownUntil: cooldownUntilMs },
      });
  }

  async getCooldown(origin: string): Promise<number | undefined> {
    const result = await this.db
      .select()
      .from(serverCooldownTable)
      .where(eq(serverCooldownTable.origin, origin))
      .limit(1);

    const row = result[0];
    if (!row) return undefined;

    if (Date.now() >= row.cooldownUntil) {
      await this.db
        .delete(serverCooldownTable)
        .where(eq(serverCooldownTable.origin, origin));
      return undefined;
    }
    return row.cooldownUntil;
  }

  async clearCooldown(origin: string): Promise<void> {
    await this.db
      .delete(serverCooldownTable)
      .where(eq(serverCooldownTable.origin, origin));
  }

  /**
   * Clean up all rate limit data
   */
  async clear(): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }
    await this.db.delete(rateLimitTable);
    await this.db.delete(serverCooldownTable);
  }

  /**
   * Clean up expired requests for all resources
   */
  async cleanup(): Promise<void> {
    const now = Date.now();

    // Find all unique resources
    const resources = await this.db
      .select({ resource: rateLimitTable.resource })
      .from(rateLimitTable)
      .groupBy(rateLimitTable.resource);

    for (const { resource } of resources) {
      const config = this.resourceConfigs.get(resource) || this.defaultConfig;
      const windowStart = now - config.windowMs;
      this.cleanupExpiredRequests(resource, windowStart);
    }
  }

  /**
   * Close the database connection
   */
  async close(): Promise<void> {
    this.isDestroyed = true;

    // Close only if this instance established the connection.
    if (this.isConnectionManaged && typeof this.sqlite.close === 'function') {
      this.sqlite.close();
    }
  }

  /**
   * Alias for close() to match test expectations
   */
  destroy(): void {
    this.close();
  }

  private cleanupExpiredRequests(resource: string, windowStart: number): void {
    this.db
      .delete(rateLimitTable)
      .where(
        and(
          eq(rateLimitTable.resource, resource),
          lte(rateLimitTable.timestamp, windowStart),
        ),
      )
      .run();
  }

  private initializeDatabase(): void {
    // Create tables if they don't exist
    this.db.run(sql`
      CREATE TABLE IF NOT EXISTS rate_limits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        resource TEXT NOT NULL,
        timestamp INTEGER NOT NULL
      )
    `);

    // Create index on resource for efficient lookups
    this.db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_rate_limit_resource ON rate_limits(resource)
    `);

    // Create index on timestamp for efficient cleanup
    this.db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_rate_limit_timestamp ON rate_limits(timestamp)
    `);

    // Create server cooldowns table
    this.db.run(sql`
      CREATE TABLE IF NOT EXISTS server_cooldowns (
        origin TEXT PRIMARY KEY,
        cooldown_until INTEGER NOT NULL
      )
    `);
  }
}
