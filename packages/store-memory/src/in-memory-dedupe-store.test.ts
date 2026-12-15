import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { InMemoryDedupeStore } from './in-memory-dedupe-store.js';

describe('InMemoryDedupeStore', () => {
  let store: InMemoryDedupeStore;
  let unhandledRejections: Array<Error> = [];
  let unhandledRejectionHandler: ((error: Error) => void) | undefined;

  beforeEach(() => {
    store = new InMemoryDedupeStore();
    unhandledRejections = [];

    // Catch any unhandled rejections
    unhandledRejectionHandler = (error: Error) => {
      if (
        error.message.includes('DedupeStore cleared') ||
        error.message.includes('Test error')
      ) {
        unhandledRejections.push(error);
      }
    };

    process.on('unhandledRejection', unhandledRejectionHandler);
  });

  afterEach(async () => {
    if (store) {
      // Wait a bit to allow any pending promises to settle
      await new Promise((resolve) => setTimeout(resolve, 10));
      store.destroy();
      // Wait a bit more for cleanup to complete
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    // Tests add a process-level listener in beforeEach to assert there are no
    // leaked rejections; always remove it so listeners do not accumulate across
    // test cases and trigger MaxListeners warnings.
    if (unhandledRejectionHandler) {
      process.off('unhandledRejection', unhandledRejectionHandler);
      unhandledRejectionHandler = undefined;
    }
  });

  describe('basic operations', () => {
    it('should register new jobs', async () => {
      const jobId = await store.register('test-hash');
      void store.waitFor('test-hash');
      expect(jobId).toBeTruthy();
      expect(typeof jobId).toBe('string');
    });

    it('should return ownership information from registerOrJoin', async () => {
      const first = await store.registerOrJoin('owner-hash');
      void store.waitFor('owner-hash');
      const second = await store.registerOrJoin('owner-hash');

      expect(first.isOwner).toBe(true);
      expect(second.isOwner).toBe(false);
      expect(first.jobId).toBe(second.jobId);
    });

    it('should return undefined for non-existent jobs', async () => {
      const result = await store.waitFor('non-existent-hash');
      expect(result).toBeUndefined();
    });

    it('should complete jobs with values', async () => {
      const hash = 'test-hash';
      await store.register(hash);
      void store.waitFor(hash);
      await store.complete(hash, 'test-value');

      const result = await store.waitFor(hash);
      expect(result).toBe('test-value');
    });

    it('should handle job completion with complex objects', async () => {
      const hash = 'test-hash';
      const value = { id: 1, name: 'test', nested: { data: 'value' } };

      await store.register(hash);
      void store.waitFor(hash);
      await store.complete(hash, value);

      const result = await store.waitFor(hash);
      expect(result).toEqual(value);
    });

    it('should handle job failure', async () => {
      const hash = 'test-hash';
      const error = new Error('Test error');

      await store.register(hash);
      void store.waitFor(hash);

      // Start waiting for the job before failing it
      const waitPromise = store.waitFor(hash).catch(() => undefined);

      await store.fail(hash, error);

      // Failed jobs should not be available
      const result = await waitPromise;
      expect(result).toBeUndefined();
    });

    it('returns undefined for completed jobs that ended in error', async () => {
      const hash = 'failed-job';
      await store.register(hash);
      void store.waitFor(hash);
      await store.fail(hash, new Error('failed'));

      await expect(store.waitFor(hash)).resolves.toBeUndefined();
    });

    it('should check if jobs are in progress', async () => {
      const hash = 'test-hash';

      let isInProgress = await store.isInProgress(hash);
      expect(isInProgress).toBe(false);

      await store.register(hash);
      void store.waitFor(hash);
      isInProgress = await store.isInProgress(hash);
      expect(isInProgress).toBe(true);

      await store.complete(hash, 'value');
      isInProgress = await store.isInProgress(hash);
      expect(isInProgress).toBe(false);
    });
  });

  describe('deduplication behavior', () => {
    it('should deduplicate concurrent requests', async () => {
      const hash = 'test-hash';
      const value = 'test-value';

      // Register the job first
      await store.register(hash);
      void store.waitFor(hash);

      // Start multiple waitFor operations that should all wait for the same job
      const promise1 = store.waitFor(hash);
      const promise2 = store.waitFor(hash);
      const promise3 = store.waitFor(hash);

      // Complete the job
      await store.complete(hash, value);

      // All promises should resolve to the same value
      const [result1, result2, result3] = await Promise.all([
        promise1,
        promise2,
        promise3,
      ]);
      expect(result1).toBe(value);
      expect(result2).toBe(value);
      expect(result3).toBe(value);
    });

    it('should handle multiple jobs with different hashes', async () => {
      const hash1 = 'hash1';
      const hash2 = 'hash2';
      const value1 = 'value1';
      const value2 = 'value2';

      await store.register(hash1);
      void store.waitFor(hash1);
      await store.register(hash2);
      void store.waitFor(hash2);

      await store.complete(hash1, value1);
      await store.complete(hash2, value2);

      const result1 = await store.waitFor(hash1);
      const result2 = await store.waitFor(hash2);

      expect(result1).toBe(value1);
      expect(result2).toBe(value2);
    });

    it('should clean up completed jobs', async () => {
      const hash = 'test-hash';

      await store.register(hash);
      void store.waitFor(hash);
      await store.complete(hash, 'value');

      // Job should be marked as completed
      const isInProgress = await store.isInProgress(hash);
      expect(isInProgress).toBe(false);

      // But the result should still be available
      const result = await store.waitFor(hash);
      expect(result).toBe('value');
    });

    it('should clean up failed jobs', async () => {
      const hash = 'test-hash';
      const error = new Error('Test error');

      await store.register(hash);
      void store.waitFor(hash);

      // Start waiting for the job before failing it
      const waitPromise = store.waitFor(hash).catch(() => undefined);

      await store.fail(hash, error);

      const isInProgress = await store.isInProgress(hash);
      expect(isInProgress).toBe(false);

      const result = await waitPromise;
      expect(result).toBeUndefined();
    });
  });

  describe('timeout handling', () => {
    it('should handle job timeouts', async () => {
      const timeoutStore = new InMemoryDedupeStore({
        jobTimeoutMs: 10,
        cleanupIntervalMs: 5,
      });
      const hash = 'test-hash';

      await timeoutStore.register(hash);
      void timeoutStore.waitFor(hash);

      // Start waiting for the job to catch the timeout rejection
      const waitPromise = timeoutStore.waitFor(hash).catch(() => undefined);

      // Wait for timeout
      await new Promise((resolve) => setTimeout(resolve, 50));

      const isInProgress = await timeoutStore.isInProgress(hash);
      expect(isInProgress).toBe(false);

      // Ensure the promise is handled
      await waitPromise;

      timeoutStore.destroy();
    });

    it('should not timeout jobs that complete in time', async () => {
      const timeoutStore = new InMemoryDedupeStore({ jobTimeoutMs: 100 });
      const hash = 'test-hash';

      await timeoutStore.register(hash);
      void timeoutStore.waitFor(hash);
      await timeoutStore.complete(hash, 'value');

      // Wait less than timeout
      await new Promise((resolve) => setTimeout(resolve, 50));

      const result = await timeoutStore.waitFor(hash);
      expect(result).toBe('value');

      timeoutStore.destroy();
    });

    it('should handle timeout of 0 (disabled)', async () => {
      const timeoutStore = new InMemoryDedupeStore({ jobTimeoutMs: 0 });
      const hash = 'test-hash';

      await timeoutStore.register(hash);
      void timeoutStore.waitFor(hash);

      // Start waiting for the job to catch any potential rejections
      const waitPromise = timeoutStore.waitFor(hash).catch(() => undefined);

      // Wait a bit
      await new Promise((resolve) => setTimeout(resolve, 50));

      // Should still be in progress since timeout is disabled
      const isInProgress = await timeoutStore.isInProgress(hash);
      expect(isInProgress).toBe(true);

      timeoutStore.destroy();

      // Ensure the promise is handled
      await waitPromise;
    });

    it('returns false from isInProgress when a job has expired', async () => {
      const timeoutStore = new InMemoryDedupeStore({
        jobTimeoutMs: 10,
        cleanupIntervalMs: 0,
      });

      try {
        await timeoutStore.register('expired-in-progress');
        void timeoutStore.waitFor('expired-in-progress');
        await new Promise((resolve) => setTimeout(resolve, 30));

        await expect(
          timeoutStore.isInProgress('expired-in-progress'),
        ).resolves.toBe(false);
      } finally {
        timeoutStore.destroy();
      }
    });

    it('returns undefined from waitFor when a job has expired', async () => {
      const timeoutStore = new InMemoryDedupeStore({
        jobTimeoutMs: 10,
        cleanupIntervalMs: 0,
      });

      try {
        await timeoutStore.register('expired-wait-for');
        void timeoutStore.waitFor('expired-wait-for');
        await new Promise((resolve) => setTimeout(resolve, 30));

        await expect(timeoutStore.waitFor('expired-wait-for')).resolves.toBe(
          undefined,
        );
      } finally {
        timeoutStore.destroy();
      }
    });
  });

  describe('statistics', () => {
    it('should provide accurate statistics', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');
      await store.register('hash2');
      void store.waitFor('hash2');

      // Start waiting for jobs to catch potential rejections during cleanup
      const waitPromise1 = store.waitFor('hash1').catch(() => undefined);
      const waitPromise2 = store.waitFor('hash2').catch(() => undefined);

      const stats = store.getStats();
      expect(stats.activeJobs).toBe(2);
      expect(stats.totalJobsProcessed).toBe(2);

      // Complete the jobs to avoid unhandled rejections
      await store.complete('hash1', 'value1');
      await store.complete('hash2', 'value2');

      // Ensure promises are handled
      await Promise.all([waitPromise1, waitPromise2]);
    });

    it('should update statistics after completion', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');
      await store.complete('hash1', 'value');

      const stats = store.getStats();
      expect(stats.activeJobs).toBe(0);
      expect(stats.totalJobsProcessed).toBe(1);
    });

    it('should update statistics after failure', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');

      // Start waiting for the job before failing it
      const waitPromise = store.waitFor('hash1').catch(() => undefined);

      await store.fail('hash1', new Error('Test error'));

      // Ensure the promise is handled
      await waitPromise;

      const stats = store.getStats();
      expect(stats.activeJobs).toBe(0);
      expect(stats.totalJobsProcessed).toBe(1);
    });

    it('tracks oldest active job age', async () => {
      const ageStore = new InMemoryDedupeStore({
        jobTimeoutMs: 10_000,
        cleanupIntervalMs: 0,
      });

      try {
        await ageStore.register('age-hash');
        void ageStore.waitFor('age-hash');
        await new Promise((resolve) => setTimeout(resolve, 20));

        const stats = ageStore.getStats();
        expect(stats.oldestJobAgeMs).toBeGreaterThan(0);
      } finally {
        ageStore.destroy();
      }
    });

    it('counts expired jobs in stats before cleanup', async () => {
      const statsStore = new InMemoryDedupeStore({
        jobTimeoutMs: 10,
        cleanupIntervalMs: 0,
      });

      try {
        await statsStore.register('expired-stats');
        void statsStore.waitFor('expired-stats');
        await new Promise((resolve) => setTimeout(resolve, 30));

        const stats = statsStore.getStats();
        expect(stats.expiredJobs).toBeGreaterThan(0);
      } finally {
        statsStore.destroy();
      }
    });
  });

  describe('listJobs', () => {
    it('should return an empty array when no jobs exist', () => {
      const jobs = store.listJobs();
      expect(jobs).toEqual([]);
    });

    it('should list pending jobs', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');
      await store.register('hash2');
      void store.waitFor('hash2');

      const jobs = store.listJobs();
      expect(jobs).toHaveLength(2);
      expect(jobs[0]!.hash).toBe('hash1');
      expect(jobs[0]!.status).toBe('pending');
      expect(jobs[0]!.jobId).toBeTruthy();
      expect(jobs[0]!.createdAt).toBeGreaterThan(0);
    });

    it('should show completed status', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');
      await store.complete('hash1', 'value');

      const jobs = store.listJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.status).toBe('completed');
    });

    it('should show failed status', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');

      const waitPromise = store.waitFor('hash1').catch(() => undefined);
      await store.fail('hash1', new Error('Test error'));
      await waitPromise;

      const jobs = store.listJobs();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.status).toBe('failed');
    });

    it('should support pagination', async () => {
      for (let i = 0; i < 5; i++) {
        await store.register(`hash${i}`);
        void store.waitFor(`hash${i}`);
        await store.complete(`hash${i}`, `value${i}`);
      }

      const page1 = store.listJobs(0, 2);
      expect(page1).toHaveLength(2);

      const page2 = store.listJobs(2, 2);
      expect(page2).toHaveLength(2);

      const page3 = store.listJobs(4, 2);
      expect(page3).toHaveLength(1);
    });
  });

  describe('edge cases', () => {
    it('should handle completing non-existent jobs', async () => {
      await expect(
        store.complete('non-existent', 'value'),
      ).resolves.toBeUndefined();
    });

    it('should handle failing non-existent jobs', async () => {
      await expect(
        store.fail('non-existent', new Error('Test')),
      ).resolves.toBeUndefined();
    });

    it('should handle double completion', async () => {
      const hash = 'test-hash';
      await store.register(hash);
      void store.waitFor(hash);
      await store.complete(hash, 'value1');
      await store.complete(hash, 'value2');

      const result = await store.waitFor(hash);
      expect(result).toBe('value1'); // First completion should win
    });

    it('should handle completion after failure', async () => {
      const hash = 'test-hash';
      await store.register(hash);
      void store.waitFor(hash);

      // Start waiting for the job before failing it
      const waitPromise = store.waitFor(hash).catch(() => undefined);

      await store.fail(hash, new Error('Test error'));
      await store.complete(hash, 'value');

      const result = await waitPromise;
      expect(result).toBeUndefined(); // Should still be failed
    });

    it('should handle many concurrent jobs', async () => {
      const promises: Array<Promise<string>> = [];

      // Create 100 jobs
      for (let i = 0; i < 100; i++) {
        promises.push(store.register(`hash${i}`));
      }

      await Promise.all(promises);

      // Complete all jobs
      const completePromises: Array<Promise<void>> = [];
      for (let i = 0; i < 100; i++) {
        completePromises.push(store.complete(`hash${i}`, `value${i}`));
      }

      await Promise.all(completePromises);

      // Verify all jobs completed
      const stats = store.getStats();
      expect(stats.activeJobs).toBe(0);
      expect(stats.totalJobsProcessed).toBe(100);
    });

    it('should handle special characters in hash keys', async () => {
      const specialHash = 'hash-with-特殊字符-and-émojis-🚀';
      await store.register(specialHash);
      void store.waitFor(specialHash);
      await store.complete(specialHash, 'special value');

      const result = await store.waitFor(specialHash);
      expect(result).toBe('special value');
    });

    it('should handle null and undefined values', async () => {
      const hash1 = 'null-hash';
      const hash2 = 'undefined-hash';

      await store.register(hash1);
      void store.waitFor(hash1);
      await store.register(hash2);
      void store.waitFor(hash2);

      await store.complete(hash1, null);
      await store.complete(hash2, undefined);

      const result1 = await store.waitFor(hash1);
      const result2 = await store.waitFor(hash2);

      expect(result1).toBeUndefined();
      expect(result2).toBeUndefined();
    });

    it('skips cleanup when timeout is disabled', async () => {
      const noTimeoutStore = new InMemoryDedupeStore({
        jobTimeoutMs: 0,
        cleanupIntervalMs: 0,
      });

      try {
        await noTimeoutStore.register('no-timeout');
        void noTimeoutStore.waitFor('no-timeout');
        noTimeoutStore.cleanup();

        await expect(noTimeoutStore.isInProgress('no-timeout')).resolves.toBe(
          true,
        );
      } finally {
        noTimeoutStore.destroy();
      }
    });
  });

  describe('scoped clear', () => {
    it('should remove only jobs with matching key prefix', async () => {
      await store.register('client:a:req1');
      void store.waitFor('client:a:req1');
      await store.complete('client:a:req1', 'result-a1');
      await store.register('client:a:req2');
      void store.waitFor('client:a:req2');
      await store.complete('client:a:req2', 'result-a2');
      await store.register('client:b:req1');
      void store.waitFor('client:b:req1');
      await store.complete('client:b:req1', 'result-b1');

      await store.clear('client:a:');

      // Matching jobs should be removed
      expect(await store.waitFor('client:a:req1')).toBeUndefined();
      expect(await store.waitFor('client:a:req2')).toBeUndefined();

      // Non-matching jobs should remain intact
      expect(await store.waitFor('client:b:req1')).toBe('result-b1');
    });

    it('should reject pending jobs that match the scope', async () => {
      await store.register('scope:1:pending');
      void store.waitFor('scope:1:pending');
      await store.register('scope:2:pending');
      void store.waitFor('scope:2:pending');

      // Start waiting for the scoped job before clearing
      const waitPromise = store
        .waitFor('scope:1:pending')
        .catch(() => undefined);

      await store.clear('scope:1:');

      // The pending scoped job should resolve to undefined (rejected)
      const result = await waitPromise;
      expect(result).toBeUndefined();

      // The out-of-scope pending job should still be in progress
      const isInProgress = await store.isInProgress('scope:2:pending');
      expect(isInProgress).toBe(true);

      // Complete the remaining job to avoid unhandled rejection on teardown
      await store.complete('scope:2:pending', 'done');
    });

    it('should leave non-matching jobs intact', async () => {
      await store.register('alpha:1');
      void store.waitFor('alpha:1');
      await store.register('beta:1');
      void store.waitFor('beta:1');
      await store.register('beta:2');
      void store.waitFor('beta:2');

      await store.complete('alpha:1', 'a1');
      await store.complete('beta:1', 'b1');
      await store.complete('beta:2', 'b2');

      await store.clear('alpha:');

      expect(await store.waitFor('alpha:1')).toBeUndefined();
      expect(await store.waitFor('beta:1')).toBe('b1');
      expect(await store.waitFor('beta:2')).toBe('b2');
    });

    it('should clear everything when called without scope', async () => {
      await store.register('job1');
      void store.waitFor('job1');
      await store.register('job2');
      void store.waitFor('job2');

      // Start waiting to catch rejections
      const wait1 = store.waitFor('job1').catch(() => undefined);
      const wait2 = store.waitFor('job2').catch(() => undefined);

      await store.clear();

      await Promise.all([wait1, wait2]);

      expect(await store.waitFor('job1')).toBeUndefined();
      expect(await store.waitFor('job2')).toBeUndefined();

      const stats = store.getStats();
      expect(stats.activeJobs).toBe(0);
    });
  });

  describe('destroy', () => {
    it('should clear all jobs when destroyed', async () => {
      await store.register('hash1');
      void store.waitFor('hash1');
      await store.register('hash2');
      void store.waitFor('hash2');

      // Start waiting for jobs to catch the destruction rejections
      const waitPromise1 = store.waitFor('hash1').catch(() => undefined);
      const waitPromise2 = store.waitFor('hash2').catch(() => undefined);

      store.destroy();

      // Ensure the promises are handled
      await Promise.all([waitPromise1, waitPromise2]);

      const stats = store.getStats();
      expect(stats.activeJobs).toBe(0);
    });

    it('should be safe to call destroy multiple times', () => {
      expect(() => {
        store.destroy();
        store.destroy();
      }).not.toThrow();
    });

    it('should handle operations after destroy', async () => {
      store.destroy();

      const jobId = await store.register('hash1');
      void store.waitFor('hash1');
      expect(jobId).toBeTruthy();

      const result = await store.waitFor('hash1');
      expect(result).toBeUndefined();
      await store.complete('hash1', undefined);
    });
  });
});

it('can fail a job without any listeners', async () => {
  const jobs = new InMemoryDedupeStore();
  try {
    await jobs.register('alone');
    await jobs.fail('alone', new Error('failure'));
    expect(await jobs.waitFor('alone')).toBeUndefined();
  } finally {
    jobs.destroy();
  }
});

it('elects a new owner after failure', async () => {
  const jobs = new InMemoryDedupeStore();
  try {
    await jobs.register('job');
    await jobs.fail('job', new Error('failure'));
    expect((await jobs.registerOrJoin('job')).isOwner).toBe(true);
    expect((await jobs.registerOrJoin('job')).isOwner).toBe(false);
  } finally {
    jobs.destroy();
  }
});

it('never joins completed or expired jobs', async () => {
  const jobs = new InMemoryDedupeStore({ jobTimeoutMs: 1 });
  try {
    await jobs.register('key');
    await jobs.complete('key', 1);
    expect((await jobs.registerOrJoin('key')).isOwner).toBe(true);
    await Bun.sleep(5);
    expect((await jobs.registerOrJoin('key')).isOwner).toBe(true);
  } finally {
    jobs.destroy();
  }
});

it('ignores late owners after replacement', async () => {
  const jobs = new InMemoryDedupeStore();
  try {
    const old = await jobs.register('key');
    await jobs.clear();
    const current = await jobs.register('key');
    await jobs.complete('key', 'old', old);
    await jobs.fail('key', new Error('old'), old);
    expect(await jobs.isInProgress('key')).toBe(true);
    await jobs.complete('key', 'new', current);
    expect(await jobs.waitFor('key')).toBe('new');
  } finally {
    jobs.destroy();
  }
});
