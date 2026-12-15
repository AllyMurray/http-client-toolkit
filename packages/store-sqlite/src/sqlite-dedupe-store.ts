import { randomUUID } from 'crypto';
import type { DedupeStore } from '@http-client-toolkit/core';
import Database from 'better-sqlite3';
import { and, eq, lt, count, sql } from 'drizzle-orm';
import { drizzle, BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { dedupeTable } from './schema.js';

export interface SQLiteDedupeStoreOptions {
  database?: string | InstanceType<typeof Database>;
  jobTimeoutMs?: number;
  timeoutMs?: number;
  cleanupIntervalMs?: number;
  pollIntervalMs?: number;
}

export class SQLiteDedupeStore<T = unknown> implements DedupeStore<T> {
  private db: BetterSQLite3Database;
  private sqlite: InstanceType<typeof Database>;
  /** Indicates whether this store manages (and should close) the SQLite connection */
  private readonly isConnectionManaged: boolean = false;
  private jobPromises = new Map<string, Promise<T | undefined>>();
  private jobSettlers = new Map<string, (value: T | undefined) => void>();
  private readonly jobTimeoutMs: number;
  private readonly pollIntervalMs: number;
  private cleanupInterval?: NodeJS.Timeout;
  private readonly cleanupIntervalMs: number;
  private isDestroyed = false;

  constructor({
    /** File path or existing `better-sqlite3` Database instance. Defaults to `':memory:'`. */
    database = ':memory:',
    /** Job timeout in milliseconds. Preferred over timeoutMs. */
    jobTimeoutMs,
    /** Legacy alias for jobTimeoutMs. */
    timeoutMs,
    /** Cleanup interval in milliseconds. Defaults to 1 minute. */
    cleanupIntervalMs = 60_000,
    /** Poll interval for checking pending jobs in milliseconds. Defaults to 100ms. */
    pollIntervalMs = 100,
  }: SQLiteDedupeStoreOptions = {}) {
    // Support passing an existing `better-sqlite3` Database instance so that
    // multiple stores can share the *same* file and connection. If a string
    // path is provided we create the connection ourselves and therefore take
    // ownership of it for later cleanup.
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
    this.jobTimeoutMs = timeoutMs ?? jobTimeoutMs ?? 300000;
    this.cleanupIntervalMs = cleanupIntervalMs;
    this.pollIntervalMs = pollIntervalMs;

    this.initializeDatabase();
    this.startCleanupInterval();
  }

  private startCleanupInterval(): void {
    if (this.cleanupIntervalMs > 0) {
      this.cleanupInterval = setInterval(() => {
        this.cleanupExpiredJobs().catch(() => {
          // Ignore cleanup errors
        });
      }, this.cleanupIntervalMs);
      if (typeof this.cleanupInterval.unref === 'function') {
        this.cleanupInterval.unref();
      }
    }
  }

  private async cleanupExpiredJobs(): Promise<void> {
    const noTimeoutConfigured = this.jobTimeoutMs <= 0;
    if (noTimeoutConfigured) {
      return;
    }

    await this.cleanup();
  }

  async waitFor(hash: string): Promise<T | undefined> {
    if (this.isDestroyed) {
      throw new Error('Dedupe store has been destroyed');
    }

    const existingPromise = this.jobPromises.get(hash);
    if (existingPromise) {
      return existingPromise;
    }

    let result: Array<typeof dedupeTable.$inferSelect>;
    try {
      result = await this.db
        .select()
        .from(dedupeTable)
        .where(eq(dedupeTable.hash, hash))
        .limit(1);
    } catch {
      return undefined;
    }

    if (result.length === 0) {
      return undefined;
    }

    const job = result[0];
    if (!job) {
      return undefined;
    }

    // If job is already completed, return result immediately
    if (job.status === 'completed') {
      return this.deserializeResult(job.result);
    }

    if (job.status === 'failed') {
      return undefined;
    }

    // Job is pending - create a promise that polls DB state so other processes
    // can observe completion/failure without in-memory resolver sharing.
    const promise = new Promise<T | undefined>((resolve) => {
      let settled = false;
      let timeoutHandle: NodeJS.Timeout | undefined;

      const settle = (value: T | undefined) => {
        if (settled) {
          return;
        }
        settled = true;

        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
        }
        clearInterval(pollHandle);

        this.jobSettlers.delete(hash);
        this.jobPromises.delete(hash);
        resolve(value);
      };

      this.jobSettlers.set(hash, settle);

      const poll = async () => {
        if (this.isDestroyed) {
          settle(undefined);
          return;
        }

        try {
          const latest = await this.db
            .select()
            .from(dedupeTable)
            .where(eq(dedupeTable.hash, hash))
            .limit(1);

          const latestJob = latest[0];
          if (!latestJob || latestJob.jobId !== job.jobId) {
            settle(undefined);
            return;
          }

          const isExpired =
            this.jobTimeoutMs > 0 &&
            Date.now() - latestJob.createdAt >= this.jobTimeoutMs;

          if (isExpired) {
            await this.db
              .update(dedupeTable)
              .set({
                status: 'failed',
                error: 'Job timed out',
                updatedAt: Date.now(),
              })
              .where(
                and(
                  eq(dedupeTable.hash, hash),
                  eq(dedupeTable.jobId, job.jobId),
                  eq(dedupeTable.status, 'pending'),
                ),
              );
            settle(undefined);
            return;
          }

          if (latestJob.status === 'completed') {
            settle(this.deserializeResult(latestJob.result));
            return;
          }

          if (latestJob.status === 'failed') {
            settle(undefined);
          }
        } catch {
          settle(undefined);
        }
      };

      const pollHandle = setInterval(() => {
        void poll();
      }, this.pollIntervalMs);

      if (typeof pollHandle.unref === 'function') {
        pollHandle.unref();
      }

      void poll();

      if (this.jobTimeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          if (this.isDestroyed) {
            settle(undefined);
            return;
          }

          void (async () => {
            try {
              await this.db
                .update(dedupeTable)
                .set({
                  status: 'failed',
                  error: 'Job timed out',
                  updatedAt: Date.now(),
                })
                .where(
                  and(
                    eq(dedupeTable.hash, hash),
                    eq(dedupeTable.jobId, job.jobId),
                    eq(dedupeTable.status, 'pending'),
                  ),
                );
            } catch {
              // Ignore DB errors on timeout settlement.
            } finally {
              settle(undefined);
            }
          })();
        }, this.jobTimeoutMs);

        if (typeof timeoutHandle.unref === 'function') {
          timeoutHandle.unref();
        }
      }
    });

    this.jobPromises.set(hash, promise);
    return promise;
  }

  async register(hash: string): Promise<string> {
    const registration = await this.registerOrJoin(hash);
    return registration.jobId;
  }

  async registerOrJoin(hash: string): Promise<{
    jobId: string;
    isOwner: boolean;
  }> {
    if (this.isDestroyed) {
      throw new Error('Dedupe store has been destroyed');
    }

    const now = Date.now();
    const candidateJobId = randomUUID();

    const registerTransaction = this.sqlite.transaction(
      (requestHash: string, createdAt: number, jobId: string) => {
        const existing = this.sqlite
          .prepare(
            'SELECT job_id as jobId, created_at as createdAt, status FROM dedupe_jobs WHERE hash = ? LIMIT 1',
          )
          .get(requestHash) as
          | {
              jobId: string;
              createdAt: number;
              status: string;
            }
          | undefined;

        if (
          existing &&
          existing.status === 'pending' &&
          (this.jobTimeoutMs <= 0 ||
            createdAt - existing.createdAt < this.jobTimeoutMs)
        ) {
          return {
            jobId: existing.jobId,
            isOwner: false,
          };
        }

        this.sqlite
          .prepare(
            `
            INSERT INTO dedupe_jobs (hash, job_id, status, result, error, created_at, updated_at)
            VALUES (?, ?, 'pending', NULL, NULL, ?, ?)
            ON CONFLICT(hash) DO UPDATE SET
              job_id = excluded.job_id,
              status = excluded.status,
              result = NULL,
              error = NULL,
              created_at = excluded.created_at,
              updated_at = excluded.updated_at
            `,
          )
          .run(requestHash, jobId, createdAt, createdAt);

        return {
          jobId,
          isOwner: true,
        };
      },
    );

    return registerTransaction.immediate(hash, now, candidateJobId);
  }

  async complete(
    hash: string,
    value: T | undefined,
    jobId?: string,
  ): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Dedupe store has been destroyed');
    }

    // Handle different value types with proper serialization
    let serializedResult: string;
    if (value === undefined) {
      serializedResult = '__UNDEFINED__';
    } else if (value === null) {
      serializedResult = '__NULL__';
    } else {
      try {
        serializedResult = JSON.stringify(value);
      } catch (error) {
        throw new Error(
          `Failed to serialize result: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const now = Date.now();

    // Check if job already completed (prevent double completion)
    const existingJob = await this.db
      .select()
      .from(dedupeTable)
      .where(eq(dedupeTable.hash, hash))
      .limit(1);

    if (existingJob.length > 0 && existingJob[0]?.status === 'completed') {
      // Job already completed, don't update again
      return;
    }

    const update = this.db
      .update(dedupeTable)
      .set({
        status: 'completed',
        result: serializedResult,
        updatedAt: now,
      })
      .where(
        jobId === undefined
          ? eq(dedupeTable.hash, hash)
          : and(
              eq(dedupeTable.hash, hash),
              eq(dedupeTable.jobId, jobId),
              eq(dedupeTable.status, 'pending'),
            ),
      );
    if (!update.run().changes) return;

    // Resolve any waiting promises in this process immediately.
    const settle = this.jobSettlers.get(hash);
    if (settle) {
      settle(value);
    }
  }

  async fail(hash: string, error: Error, jobId?: string): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Dedupe store has been destroyed');
    }

    const now = Date.now();

    const update = this.db
      .update(dedupeTable)
      .set({
        status: 'failed',
        error: error.message,
        updatedAt: now,
      })
      .where(
        jobId === undefined
          ? eq(dedupeTable.hash, hash)
          : and(
              eq(dedupeTable.hash, hash),
              eq(dedupeTable.jobId, jobId),
              eq(dedupeTable.status, 'pending'),
            ),
      );
    if (!update.run().changes) return;

    // Resolve waiters to undefined on failure.
    const settle = this.jobSettlers.get(hash);
    if (settle) {
      settle(undefined);
    }
  }

  async isInProgress(hash: string): Promise<boolean> {
    if (this.isDestroyed) {
      throw new Error('Dedupe store has been destroyed');
    }

    const result = await this.db
      .select()
      .from(dedupeTable)
      .where(eq(dedupeTable.hash, hash))
      .limit(1);

    if (result.length === 0) {
      return false;
    }

    const job = result[0];
    if (!job) {
      return false;
    }

    const jobExpired =
      this.jobTimeoutMs > 0 && Date.now() - job.createdAt >= this.jobTimeoutMs;
    if (jobExpired) {
      await this.db.delete(dedupeTable).where(eq(dedupeTable.hash, hash));
      return false;
    }

    return job.status === 'pending';
  }

  async getResult(hash: string): Promise<T | undefined> {
    const result = await this.db
      .select()
      .from(dedupeTable)
      .where(eq(dedupeTable.hash, hash))
      .limit(1);

    if (result.length === 0) {
      return undefined;
    }

    const job = result[0];
    if (!job) {
      return undefined;
    }

    const now = Date.now();

    const isExpired = now - job.createdAt > this.jobTimeoutMs;
    if (isExpired) {
      await this.db.delete(dedupeTable).where(eq(dedupeTable.hash, hash));
      return undefined;
    }

    if (job.status === 'completed') {
      try {
        if (job.result === '__UNDEFINED__') {
          return undefined;
        } else if (job.result === '__NULL__') {
          return null as unknown as T;
        } else if (job.result) {
          return JSON.parse(job.result as string);
        }
        return undefined;
      } catch {
        return undefined;
      }
    }

    return undefined;
  }

  /**
   * Get statistics about dedupe jobs
   */
  async getStats(): Promise<{
    totalJobs: number;
    pendingJobs: number;
    completedJobs: number;
    failedJobs: number;
    expiredJobs: number;
  }> {
    const now = Date.now();
    const expiredTime = now - this.jobTimeoutMs;

    const totalResult = await this.db
      .select({ count: count() })
      .from(dedupeTable);

    const pendingResult = await this.db
      .select({ count: count() })
      .from(dedupeTable)
      .where(eq(dedupeTable.status, 'pending'));

    const completedResult = await this.db
      .select({ count: count() })
      .from(dedupeTable)
      .where(eq(dedupeTable.status, 'completed'));

    const failedResult = await this.db
      .select({ count: count() })
      .from(dedupeTable)
      .where(eq(dedupeTable.status, 'failed'));

    const expiredResult = await this.db
      .select({ count: count() })
      .from(dedupeTable)
      .where(lt(dedupeTable.createdAt, expiredTime));

    return {
      totalJobs: totalResult[0]?.count || 0,
      pendingJobs: pendingResult[0]?.count || 0,
      completedJobs: completedResult[0]?.count || 0,
      failedJobs: failedResult[0]?.count || 0,
      expiredJobs: expiredResult[0]?.count || 0,
    };
  }

  /**
   * List dedupe jobs with pagination
   */
  async listJobs(
    offset: number = 0,
    limit: number = 50,
  ): Promise<
    Array<{
      hash: string;
      jobId: string;
      status: string;
      createdAt: number;
    }>
  > {
    if (this.isDestroyed) {
      throw new Error('Dedupe store has been destroyed');
    }

    const results = await this.db
      .select({
        hash: dedupeTable.hash,
        jobId: dedupeTable.jobId,
        status: dedupeTable.status,
        createdAt: dedupeTable.createdAt,
      })
      .from(dedupeTable)
      .limit(limit)
      .offset(offset);

    return results;
  }

  /**
   * Clean up expired jobs
   */
  async cleanup(): Promise<void> {
    if (this.jobTimeoutMs <= 0) return;
    const now = Date.now();
    const expiredTime = now - this.jobTimeoutMs;

    await this.db
      .delete(dedupeTable)
      .where(lt(dedupeTable.createdAt, expiredTime));
  }

  /**
   * Clear tracked jobs.
   * @param scope When provided, only jobs whose key starts with this
   *              prefix are removed. When omitted, all jobs are cleared.
   */
  async clear(scope?: string): Promise<void> {
    if (!scope) {
      await this.db.delete(dedupeTable);

      for (const settle of this.jobSettlers.values()) {
        settle(undefined);
      }

      this.jobPromises.clear();
      this.jobSettlers.clear();
      return;
    }

    await this.db
      .delete(dedupeTable)
      .where(sql`instr(${dedupeTable.hash}, ${scope}) = 1`);

    for (const [hash, settle] of this.jobSettlers) {
      if (hash.startsWith(scope)) {
        settle(undefined);
        this.jobSettlers.delete(hash);
        this.jobPromises.delete(hash);
      }
    }
  }

  /**
   * Close the database connection
   */
  async close(): Promise<void> {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = undefined;
    }

    this.isDestroyed = true;

    for (const settle of this.jobSettlers.values()) {
      settle(undefined);
    }

    this.jobPromises.clear();
    this.jobSettlers.clear();

    // Only close the underlying DB if **this** store created it.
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

  private deserializeResult(serializedResult: unknown): T | undefined {
    try {
      if (serializedResult === '__UNDEFINED__') {
        return undefined;
      }

      // Preserve explicit null payloads; callers may rely on null as a valid
      // response distinct from "no result" (undefined).
      if (serializedResult === '__NULL__') {
        return null as unknown as T;
      }

      if (serializedResult) {
        return JSON.parse(serializedResult as string);
      }

      return undefined;
    } catch {
      return undefined;
    }
  }

  private initializeDatabase(): void {
    // Create tables if they don't exist
    this.db.run(sql`
      CREATE TABLE IF NOT EXISTS dedupe_jobs (
        hash TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL,
        result BLOB,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);

    // Create index on status for efficient queries
    this.db.run(sql`
      CREATE INDEX IF NOT EXISTS idx_dedupe_status ON dedupe_jobs(status)
    `);
  }
}
