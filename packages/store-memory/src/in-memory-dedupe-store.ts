import { randomUUID } from 'crypto';
import type { DedupeStore } from '@http-client-toolkit/core';

// Simple deferred promise helper to avoid non-null assertions
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve } as const;
}

interface DedupeJob<T> {
  jobId: string;
  promise: Promise<T | undefined>;
  resolve: (value: T | undefined) => void;
  createdAt: number;
  completed: boolean;
  result?: T;
  error?: Error;
}

export interface InMemoryDedupeStoreOptions {
  jobTimeoutMs?: number;
  cleanupIntervalMs?: number;
}

export class InMemoryDedupeStore<T = unknown> implements DedupeStore<T> {
  private jobs = new Map<string, DedupeJob<T>>();
  private readonly jobTimeoutMs: number;
  private cleanupInterval?: NodeJS.Timeout;
  private totalJobsProcessed: number = 0;
  private destroyed: boolean = false;

  constructor({
    /** Job timeout in milliseconds. Defaults to 5 minutes. */
    jobTimeoutMs = 300_000,
    /** Cleanup interval in milliseconds. Defaults to 1 minute. */
    cleanupIntervalMs = 60_000,
  }: InMemoryDedupeStoreOptions = {}) {
    this.jobTimeoutMs = jobTimeoutMs;

    if (cleanupIntervalMs > 0) {
      this.cleanupInterval = setInterval(() => {
        this.cleanup();
      }, cleanupIntervalMs);

      // Do not keep the process alive solely for periodic maintenance.
      if (typeof this.cleanupInterval.unref === 'function') {
        this.cleanupInterval.unref();
      }
    }
  }

  async waitFor(hash: string): Promise<T | undefined> {
    if (this.destroyed) {
      return undefined;
    }

    const job = this.jobs.get(hash);
    if (!job) {
      return undefined;
    }

    const jobTimedOut =
      this.jobTimeoutMs > 0 && Date.now() - job.createdAt > this.jobTimeoutMs;
    if (jobTimedOut) {
      this.cleanup();
      return undefined;
    }

    // If job is already completed, return the result or throw the error
    if (job.completed) {
      if (job.error) {
        return undefined; // Return undefined for failed jobs instead of throwing
      }
      return job.result ?? undefined;
    }

    return job.promise;
  }

  async register(hash: string): Promise<string> {
    const registration = await this.registerOrJoin(hash);
    return registration.jobId;
  }

  async registerOrJoin(hash: string): Promise<{
    jobId: string;
    isOwner: boolean;
  }> {
    // Check if there's already a job for this hash
    const existingJob = this.jobs.get(hash);
    if (
      existingJob &&
      this.jobTimeoutMs > 0 &&
      Date.now() - existingJob.createdAt > this.jobTimeoutMs
    )
      this.cleanup();
    else if (existingJob && !existingJob.completed) {
      return {
        jobId: existingJob.jobId,
        isOwner: false,
      };
    }

    // Create a new job
    const jobId = randomUUID();
    const { promise, resolve } = deferred<T | undefined>();

    const job: DedupeJob<T> = {
      jobId,
      promise,
      resolve,
      createdAt: Date.now(),
      completed: false,
    };

    this.jobs.set(hash, job);
    this.totalJobsProcessed++;
    return {
      jobId,
      isOwner: true,
    };
  }

  async complete(hash: string, value: T, jobId?: string): Promise<void> {
    const job = this.jobs.get(hash);
    if (job && !job.completed && (jobId === undefined || job.jobId === jobId)) {
      job.completed = true;
      job.result = value;
      job.resolve(value);
    }
  }

  async fail(hash: string, error: Error, jobId?: string): Promise<void> {
    const job = this.jobs.get(hash);
    if (job && !job.completed && (jobId === undefined || job.jobId === jobId)) {
      job.completed = true;
      job.error = error;
      job.resolve(undefined);
    }
  }

  async isInProgress(hash: string): Promise<boolean> {
    const job = this.jobs.get(hash);
    if (!job) {
      return false;
    }

    const isJobExpired =
      this.jobTimeoutMs > 0 && Date.now() - job.createdAt > this.jobTimeoutMs;
    if (isJobExpired) {
      this.cleanup();
      return false;
    }

    return !job.completed;
  }

  /**
   * Get statistics about current dedupe jobs
   */
  getStats(): {
    activeJobs: number;
    totalJobsProcessed: number;
    expiredJobs: number;
    oldestJobAgeMs: number;
  } {
    const now = Date.now();
    let expiredJobs = 0;
    let oldestJobAgeMs = 0;
    let activeJobs = 0;

    for (const [_hash, job] of this.jobs) {
      const ageMs = now - job.createdAt;
      if (this.jobTimeoutMs > 0 && ageMs > this.jobTimeoutMs) {
        expiredJobs++;
      }
      if (ageMs > oldestJobAgeMs) {
        oldestJobAgeMs = ageMs;
      }
      // Only count jobs that are not completed as active
      if (!job.completed) {
        activeJobs++;
      }
    }

    return {
      activeJobs,
      totalJobsProcessed: this.totalJobsProcessed,
      expiredJobs,
      oldestJobAgeMs,
    };
  }

  /**
   * List dedupe jobs with pagination
   */
  listJobs(
    offset: number = 0,
    limit: number = 50,
  ): Array<{
    hash: string;
    jobId: string;
    status: 'pending' | 'completed' | 'failed';
    createdAt: number;
  }> {
    const entries: Array<{
      hash: string;
      jobId: string;
      status: 'pending' | 'completed' | 'failed';
      createdAt: number;
    }> = [];

    for (const [hash, job] of this.jobs) {
      entries.push({
        hash,
        jobId: job.jobId,
        status: job.completed
          ? job.error
            ? 'failed'
            : 'completed'
          : 'pending',
        createdAt: job.createdAt,
      });
    }

    return entries.slice(offset, offset + limit);
  }

  /**
   * Clean up expired jobs
   */
  cleanup(): void {
    // Skip cleanup if timeout is disabled
    if (this.jobTimeoutMs <= 0) {
      return;
    }

    const now = Date.now();
    const toDelete: Array<string> = [];

    for (const [hash, job] of this.jobs) {
      if (now - job.createdAt > this.jobTimeoutMs) {
        if (!job.completed) {
          // Reject the expired job
          job.completed = true;
          job.error = new Error(
            'Job timeout: Request took too long to complete',
          );
          job.resolve(undefined);
        }
        toDelete.push(hash);
      }
    }

    for (const hash of toDelete) {
      this.jobs.delete(hash);
    }
  }

  /**
   * Clear tracked jobs.
   * @param scope When provided, only jobs whose key starts with this
   *              prefix are removed. When omitted, all jobs are cleared.
   */
  async clear(scope?: string): Promise<void> {
    if (!scope) {
      // Reject all pending jobs
      for (const [_hash, job] of this.jobs) {
        if (!job.completed) {
          job.completed = true;
          job.error = new Error('DedupeStore cleared');
          job.resolve(undefined);
        }
      }
      this.jobs.clear();
      return;
    }

    const toDelete: Array<string> = [];
    for (const [hash, job] of this.jobs) {
      if (hash.startsWith(scope)) {
        if (!job.completed) {
          job.completed = true;
          job.error = new Error('DedupeStore cleared');
          job.resolve(undefined);
        }
        toDelete.push(hash);
      }
    }
    for (const hash of toDelete) {
      this.jobs.delete(hash);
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
    this.destroyed = true;
  }
}
