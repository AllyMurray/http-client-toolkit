import { expect, test, mock, spyOn } from 'bun:test';
import {
  HttpClient,
  InMemoryResponsePacer,
  type ResponseBudget,
} from './index.js';

const url = 'https://example.org/a';
test('reserves headroom and outstanding requests, tolerates late reports and expires idle windows', () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    expect(() => new InMemoryResponsePacer({ headroom: 1 })).toThrow(
      RangeError,
    );
    const p = new InMemoryResponsePacer({ headroom: 0.1 });
    expect(p.acquire('a')).toBe(0);
    expect(p.acquire('a')).toBe(0);
    p.complete('a', { remaining: 3, limit: 10, resetAt: 3000 });
    p.complete('a', { remaining: 4, limit: 10, resetAt: 3000 });
    expect(p.acquire('a')).toBe(1000);
    clock.mockReturnValue(2000);
    expect(p.acquire('a')).toBe(0);
    expect(p.acquire('a')).toBe(1000);
    p.complete('a');
    clock.mockReturnValue(62000);
    expect(p.acquire('a')).toBe(0);
    p.complete('a');
  } finally {
    clock.mockRestore();
  }
});

test('shares custom header budgets across clients and isolates resources', async () => {
  const pacer = new InMemoryResponsePacer({ headroom: 0.1 });
  const fetchFn = mock(async () =>
    Response.json(
      {},
      { headers: { total: '10', left: '1', reset: String(Date.now() + 5000) } },
    ),
  );
  const create = () =>
    new HttpClient({
      name: 'sdk',
      fetchFn,
      resourceKeyResolver: (u) => new URL(u).pathname,
      rateLimit: {
        pacer,
        resetFormat: 'epoch-milliseconds',
        headers: { limit: ['total'], remaining: ['left'], reset: ['reset'] },
      },
    });
  await create().get(url);
  await expect(create().get(url)).rejects.toThrow('Rate limit exceeded');
  await create().get(url + 'b');
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

test('cancels a paced request and reports the wait source', async () => {
  const controller = new AbortController();
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: {
      pacer: new InMemoryResponsePacer(),
      throw: false,
      resetFormat: 'delay-seconds',
    },
    observability: {
      onEvent(event) {
        if (event.type === 'rateLimit:wait' && event.source === 'responsePacer')
          controller.abort();
      },
    },
    fetchFn: async () =>
      Response.json(
        {},
        { headers: { 'RateLimit-Remaining': '1', 'RateLimit-Reset': '30' } },
      ),
  });
  await client.get(url);
  await expect(
    client.get(url, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});

test('reserves each retry and releases failures even without headers', async () => {
  const budgets: Array<ResponseBudget | undefined> = [];
  const acquire = mock(async () => 0);
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: {
      resetFormat: 'epoch-seconds',
      pacer: {
        acquire,
        complete: (_, b) => {
          budgets.push(b);
        },
      },
    },
    retry: { maxRetries: 2, jitter: 'none', baseDelay: 1 },
    fetchFn: async () => {
      if (budgets.length === 0) throw new TypeError('network');
      if (budgets.length === 1)
        return Response.json(
          {},
          {
            status: 500,
            headers: {
              'RateLimit-Remaining': '4',
              'RateLimit-Reset': '1900000000',
            },
          },
        );
      return Response.json({});
    },
  });
  await client.get(url);
  expect(acquire).toHaveBeenCalledTimes(3);
  expect(budgets).toEqual([
    undefined,
    { remaining: 4, resetAt: 1900000000000, limit: undefined },
    undefined,
  ]);
});

test('combined reset uses relative seconds and waiting respects maxWaitTime', async () => {
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: {
      pacer: new InMemoryResponsePacer(),
      resetFormat: 'epoch-seconds',
      throw: false,
      maxWaitTime: 5,
    },
    fetchFn: async () =>
      Response.json({}, { headers: { RateLimit: '"shared";r=2;t=20' } }),
  });
  await client.get(url);
  await expect(client.get(url)).rejects.toThrow('maxWaitTime');
});

test('rejects an invalid delay from a custom pacer', async () => {
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: { pacer: { acquire: () => -1, complete: () => {} } },
  });
  await expect(client.get(url)).rejects.toThrow('Invalid response pacer delay');
});

test('prefers header aliases, falls back per field and rounds fractional headroom up', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const pacer = new InMemoryResponsePacer({ headroom: 0.1 });
    const client = new HttpClient({
      name: 'sdk',
      rateLimit: {
        pacer,
        headers: {
          limit: ['Quota'],
          remaining: ['Missing', 'Free'],
          reset: ['Until'],
        },
        resetFormat: 'delay-seconds',
      },
      fetchFn: async () =>
        Response.json(
          {},
          {
            headers: {
              'X-RateLimit-Limit': '11',
              'X-RateLimit-Remaining': '9',
              'X-RateLimit-Reset': '30',
              free: '3',
            },
          },
        ),
    });
    await client.get(url);
    // Three left minus two reserved leaves one slot halfway to reset.
    expect(pacer.acquire(new URL(url).origin)).toBe(15_000);
  } finally {
    clock.mockRestore();
  }
});

test('headroom is optional and requires a reported total', () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    for (const [pacer, limit] of [
      [new InMemoryResponsePacer(), 10],
      [new InMemoryResponsePacer({ headroom: 0.5 }), undefined],
    ] as const) {
      pacer.acquire('key');
      pacer.complete('key', { remaining: 2, limit, resetAt: 4000 });
      expect(pacer.acquire('key')).toBe(1000);
    }
  } finally {
    clock.mockRestore();
  }
});
