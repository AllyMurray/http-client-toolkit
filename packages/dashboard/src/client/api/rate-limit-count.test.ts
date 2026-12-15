import { it, expect } from 'bun:test';
import { rateLimitCount } from './rate-limit-count.js';
it('counts SQLite resource names and preserves numeric totals', () => {
  expect(rateLimitCount(['one', 'two'])).toBe(2);
  expect(rateLimitCount(3)).toBe(3);
  expect(rateLimitCount(undefined)).toBe(0);
});
