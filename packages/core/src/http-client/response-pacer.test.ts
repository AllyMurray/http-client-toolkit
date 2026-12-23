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
        if (
          event.type === 'rateLimit:wait' &&
          event.source === 'serverCooldown' &&
          event.paced
        )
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { resolve, promise };
}

function rollingStore(limit: number, windowMs: number) {
  const sends: Array<number> = [];
  return {
    acquire: mock(async () => {
      if (sends.filter((t) => t > Date.now() - windowMs).length >= limit)
        return false;
      sends.push(Date.now());
      return true;
    }),
    getWaitTime: async () => windowMs,
    canProceed: async () => true,
    record: async () => {},
    getStatus: async () => ({ remaining: 0, limit, resetTime: new Date() }),
    reset: async () => {
      sends.length = 0;
    },
  };
}

test('a paced rejection leaves the rolling store slot for the next eligible send', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const store = rollingStore(2, 60_000);
    const fetchFn = mock(async () =>
      Response.json({}, { headers: { RateLimit: 'r=1;t=10' } }),
    );
    const client = new HttpClient({
      name: 'sdk',
      rateLimit: { store, pacer: new InMemoryResponsePacer() },
      fetchFn,
    });
    await client.get(url);
    await expect(client.get(url)).rejects.toThrow('5000ms');
    clock.mockReturnValue(6000);
    await client.get(url);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(store.acquire).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test('a slow pacing acquisition cannot age a local reservation before dispatch', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const started = deferred<void>();
    const gate = deferred<number>();
    const store = rollingStore(1, 10_000);
    const fetchFn = mock(async () => Response.json({}));
    const client = new HttpClient({
      name: 'sdk',
      fetchFn,
      rateLimit: {
        store,
        pacer: {
          acquire: mock(
            (): number | Promise<number> => 0,
          ).mockImplementationOnce(() => {
            started.resolve();
            return gate.promise;
          }),
          complete: () => {},
        },
      },
    });
    const first = client.get(url);
    await started.promise;
    clock.mockReturnValue(11001);
    await client.get(url);
    gate.resolve(0);
    await expect(first).rejects.toThrow('Rate limit exceeded');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  } finally {
    clock.mockRestore();
  }
});

test('intercepted cooldowns block new and pending acquisitions before completion resolves', async () => {
  const gate = deferred<number>();
  const acquiring = deferred<void>();
  const finishing = deferred<void>();
  const release = deferred<void>();
  const complete = mock(
    (_key: string, budget?: ResponseBudget): void | Promise<void> => {
      if (budget) {
        finishing.resolve();
        return release.promise;
      }
    },
  );
  const fetchFn = mock(async () => Response.json({}));
  const client = new HttpClient({
    name: 'sdk',
    fetchFn,
    responseInterceptor: () =>
      Response.json(
        {},
        {
          status: 429,
          headers: { 'Retry-After': '10', RateLimit: 'r=4;t=20' },
        },
      ),
    rateLimit: {
      pacer: {
        acquire: mock((): number | Promise<number> => 0).mockImplementationOnce(
          () => {
            acquiring.resolve();
            return gate.promise;
          },
        ),
        complete,
      },
    },
  });
  const pending = client.get(url);
  await acquiring.promise;
  const throttled = client.get(url);
  await finishing.promise;
  expect(complete.mock.calls[0]?.[1]?.remaining).toBe(4);
  gate.resolve(0);
  await expect(pending).rejects.toThrow('Rate limit exceeded');
  await expect(client.get(url)).rejects.toThrow('Rate limit exceeded');
  release.resolve();
  await expect(throttled).rejects.toThrow();
  expect(fetchFn).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledTimes(2);
});

for (const mode of ['abort', 'timeout'] as const) {
  test(`pending acquisition respects ${mode} and releases a late reservation`, async () => {
    const started = deferred<void>();
    const gate = deferred<number>();
    const complete = mock(() => {});
    const store = rollingStore(1, 1000);
    const controller = new AbortController();
    const fetchFn = mock(async () => Response.json({}));
    const client = new HttpClient({
      name: 'sdk',
      fetchFn,
      rateLimit: {
        store,
        maxWaitTime: mode === 'abort' ? 1000 : 5,
        pacer: {
          acquire: () => {
            started.resolve();
            return gate.promise;
          },
          complete,
        },
      },
    });
    const request = client.get(url, { signal: controller.signal });
    await started.promise;
    if (mode === 'abort') {
      controller.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    } else await expect(request).rejects.toThrow('maxWaitTime');
    expect(complete).not.toHaveBeenCalled();
    gate.resolve(0);
    await gate.promise;
    expect(complete).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(store.acquire).not.toHaveBeenCalled();
  });
}

test('late reports cannot shorten the active reset horizon', () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const pacer = new InMemoryResponsePacer();
    pacer.acquire('key');
    pacer.acquire('key');
    pacer.complete('key', { remaining: 1, resetAt: 12000 });
    pacer.complete('key', { remaining: 9, resetAt: 6000 });
    clock.mockReturnValue(6000);
    expect(pacer.acquire('key')).toBe(6000);
    clock.mockReturnValue(12000);
    expect(pacer.acquire('key')).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

test('a failed external acquisition propagates without releasing an unowned slot', async () => {
  const complete = mock(() => {});
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: {
      pacer: {
        acquire: async () => {
          throw new Error('reservation failed');
        },
        complete,
      },
    },
  });
  await expect(client.get(url)).rejects.toThrow('reservation failed');
  expect(complete).not.toHaveBeenCalled();
});

test('a cooldown published during local admission prevents dispatch', async () => {
  const store = rollingStore(3, 60_000);
  const gate = deferred<boolean>();
  const started = deferred<void>();
  store.acquire.mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  const fetchFn = mock(async () =>
    Response.json({}, { status: 429, headers: { 'Retry-After': '60' } }),
  );
  const client = new HttpClient({
    name: 'sdk',
    fetchFn,
    rateLimit: { store, pacer: new InMemoryResponsePacer() },
  });
  const stalled = client.get(url);
  await started.promise;
  await expect(client.get(url)).rejects.toThrow();
  gate.resolve(true);
  await expect(stalled).rejects.toThrow('Rate limit exceeded');
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

test('simultaneous local admissions cannot dispatch two attempts in one paced slot', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const store = rollingStore(10, 60_000);
    const fetchFn = mock(async () =>
      Response.json({}, { headers: { RateLimit: 'r=2;t=9' } }),
    );
    const client = new HttpClient({
      name: 'sdk',
      fetchFn,
      rateLimit: { store, pacer: new InMemoryResponsePacer() },
    });
    await client.get(url);
    const gate = deferred<boolean>();
    const waiting = deferred<void>();
    const both = deferred<void>();
    store.acquire
      .mockImplementationOnce(() => {
        waiting.resolve();
        return gate.promise;
      })
      .mockImplementationOnce(() => {
        both.resolve();
        return gate.promise;
      });
    clock.mockReturnValue(4000);
    const first = client.get(url);
    await waiting.promise;
    clock.mockReturnValue(7000);
    const second = client.get(url);
    await both.promise;
    clock.mockReturnValue(7100);
    gate.resolve(true);
    const results = await Promise.allSettled([first, second]);
    expect(results.map((r) => r.status).sort()).toEqual([
      'fulfilled',
      'rejected',
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test('local rejection leaves the last server slot available', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const store = rollingStore(2, 60_000);
    const fetchFn = mock(async () =>
      Response.json({}, { headers: { RateLimit: 'r=1;t=10' } }),
    );
    const client = new HttpClient({
      name: 'sdk',
      fetchFn,
      rateLimit: { store, pacer: new InMemoryResponsePacer() },
    });
    await client.get(url);
    clock.mockReturnValue(6000);
    store.acquire.mockResolvedValueOnce(false);
    await expect(client.get(url)).rejects.toThrow('Rate limit exceeded');
    clock.mockReturnValue(6001);
    await client.get(url);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

test('a custom reservation can be cancelled separately from a sent attempt', async () => {
  const store = rollingStore(0, 1000);
  const cancel = mock(() => {});
  const complete = mock(() => {});
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: { store, pacer: { acquire: () => 0, cancel, complete } },
  });
  await expect(client.get(url)).rejects.toThrow('Rate limit exceeded');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(complete).not.toHaveBeenCalled();
});

for (const mode of ['abort', 'timeout'] as const) {
  test(`pending completion respects ${mode} without waiting for cleanup`, async () => {
    const started = deferred<void>();
    const finish = deferred<void>();
    const controller = new AbortController();
    const client = new HttpClient({
      name: 'sdk',
      fetchFn: async () => Response.json({ ok: true }),
      rateLimit: {
        maxWaitTime: mode === 'abort' ? 1000 : 5,
        pacer: {
          acquire: () => 0,
          complete: () => {
            started.resolve();
            return finish.promise;
          },
        },
      },
    });
    const request = client.get(url, { signal: controller.signal });
    await started.promise;
    if (mode === 'abort') {
      controller.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    } else await expect(request).resolves.toEqual({ ok: true });
    finish.resolve();
  });
}

test('cleanup errors never replace the original result or abort', async () => {
  const client = new HttpClient({
    name: 'sdk',
    fetchFn: mock(async () =>
      Response.json({ ok: true }),
    ).mockRejectedValueOnce(new DOMException('original', 'AbortError')),
    rateLimit: {
      pacer: {
        acquire: () => 0,
        complete: async () => {
          throw new TypeError('backend failed');
        },
      },
    },
  });
  await expect(client.get(url)).rejects.toMatchObject({
    name: 'AbortError',
    message: 'original',
  });
  await expect(client.get(url)).resolves.toEqual({ ok: true });
});

test('combined quota policies keep each remaining count with its own reset', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const budgets: Array<ResponseBudget | undefined> = [];
    for (const value of [
      '"burst";r=3, "daily";r=0;t=60',
      '"burst";r=0;t=60, "daily";r=3;t=7200',
      '"quoted,policy;r=0;t=250";r=1;t=10, "daily";r=9;t=100',
      '"burst";r=3, "daily";t=60',
    ]) {
      const client = new HttpClient({
        name: 'sdk',
        fetchFn: async () =>
          Response.json({}, { headers: { RateLimit: value } }),
        rateLimit: {
          pacer: {
            acquire: () => 0,
            complete: (_, b) => {
              budgets.push(b);
            },
          },
        },
      });
      await client.get(url);
    }
    expect(budgets).toEqual([
      { remaining: 0, resetAt: 61000, limit: undefined },
      { remaining: 0, resetAt: 61000, limit: undefined },
      { remaining: 9, resetAt: 101000, limit: undefined },
      undefined,
    ]);
  } finally {
    clock.mockRestore();
  }
});

test('a dispatch delay requires fresh local admission after waiting', async () => {
  const store = rollingStore(3, 60_000);
  const acquire = mock(() => 0).mockReturnValueOnce(2);
  const fetchFn = mock(async () => Response.json({}));
  const client = new HttpClient({
    name: 'sdk',
    fetchFn,
    rateLimit: {
      store,
      throw: false,
      pacer: {
        checkSlot: (_, phase) => (phase === 'preview' ? 0 : acquire()),
        acquire,
        complete: () => {},
      },
    },
  });
  await client.get(url);
  expect(store.acquire).toHaveBeenCalledTimes(2);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

test('a cooldown started during asynchronous dispatch acquisition cancels the reservation', async () => {
  const started = deferred<void>();
  const gate = deferred<number>();
  const cancel = mock(() => {});
  const acquire = mock(
    (): number | Promise<number> => 0,
  ).mockImplementationOnce(() => {
    started.resolve();
    return gate.promise;
  });
  const fetchFn = mock(async () =>
    Response.json({}, { status: 429, headers: { 'Retry-After': '60' } }),
  );
  const client = new HttpClient({
    name: 'sdk',
    fetchFn,
    rateLimit: {
      store: rollingStore(5, 60000),
      pacer: {
        acquire,
        cancel,
        complete: () => {},
      },
    },
  });
  const stalled = client.get(url);
  await started.promise;
  await expect(client.get(url)).rejects.toThrow();
  gate.resolve(0);
  await expect(stalled).rejects.toThrow('Rate limit exceeded');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(fetchFn).toHaveBeenCalledTimes(1);
});

test('pending cleanup cannot mask an HTTP failure', async () => {
  const finish = deferred<void>();
  const controller = new AbortController();
  const client = new HttpClient({
    name: 'sdk',
    fetchFn: async () => Response.json({}, { status: 403 }),
    rateLimit: {
      pacer: {
        acquire: () => 0,
        complete: () => {
          controller.abort();
          return finish.promise;
        },
      },
    },
  });
  await expect(
    client.get(url, { signal: controller.signal }),
  ).rejects.toMatchObject({ statusCode: 403 });
  finish.resolve();
});

test('no remote cooldown read can age a local slot between admission and dispatch', async () => {
  let admitted = false;
  const store = {
    ...rollingStore(1, 10000),
    acquire: async () => {
      admitted = true;
      return true;
    },
    getCooldown: async () => {
      if (admitted) throw new Error('late remote read');
      return undefined;
    },
  };
  const client = new HttpClient({
    name: 'sdk',
    fetchFn: async () => Response.json({ ok: true }),
    rateLimit: { store, pacer: new InMemoryResponsePacer() },
  });
  await expect(client.get(url)).resolves.toEqual({ ok: true });
});

for (const mode of ['abort', 'timeout'] as const) {
  test(`a stalled local admission releases its paced reservation on ${mode}`, async () => {
    const started = deferred<void>();
    const gate = deferred<boolean>();
    const cancel = mock(() => {});
    const record = mock(async () => {});
    const controller = new AbortController();
    const fetchFn = mock(async () => Response.json({}));
    const pending = () => {
      started.resolve();
      return gate.promise;
    };
    const client = new HttpClient({
      name: 'sdk',
      fetchFn,
      rateLimit: {
        store: {
          ...rollingStore(5, 60000),
          acquire: mode === 'abort' ? pending : undefined,
          canProceed: pending,
          record,
        },
        pacer: { acquire: () => 0, complete: () => {}, cancel },
        maxWaitTime: mode === 'abort' ? 1000 : 5,
      },
    });
    const request = client.get(url, { signal: controller.signal });
    await started.promise;
    if (mode === 'abort') {
      controller.abort();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    } else await expect(request).rejects.toThrow('maxWaitTime');
    expect(cancel).toHaveBeenCalledTimes(1);
    gate.resolve(true);
    await gate.promise;
    expect(record).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });
}

test('overflowing reset times cannot overshadow a valid cooldown', async () => {
  const clock = spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const headers = {
      RateLimit: '"burst";r=0;t=60, "invalid";r=0;t=' + '9'.repeat(307),
      'Retry-After': '9'.repeat(15),
      'RateLimit-Reset': '9'.repeat(15),
    };
    const client = new HttpClient({
      name: 'sdk',
      fetchFn: async () => Response.json({}, { headers }),
    });
    await client.get(url);
    await expect(client.get(url)).rejects.toThrow('60000ms');
    clock.mockReturnValue(61001);
    await client.get(url);
  } finally {
    clock.mockRestore();
  }
});

for (const sharedPacer of [true, false]) {
  test(`a sibling client publishing a cooldown during admission blocks dispatch (publisher paced: ${sharedPacer})`, async () => {
    const gate = deferred<boolean>();
    const started = deferred<void>();
    const pacer = new InMemoryResponsePacer();
    let until: number | undefined;
    const store = {
      ...rollingStore(3, 60000),
      getCooldown: async () => until,
      setCooldown: async (_key: string, value: number) => {
        until = value;
      },
    };
    store.acquire.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });
    const fetchFn = mock(async () =>
      Response.json({}, { status: 429, headers: { 'Retry-After': '60' } }),
    );
    const publisher = new HttpClient({
      name: 'publisher',
      fetchFn,
      rateLimit: { store, pacer: sharedPacer ? pacer : undefined },
    });
    const client = new HttpClient({
      name: 'sdk',
      fetchFn,
      rateLimit: { store, pacer },
    });
    const stalled = client.get(url);
    await started.promise;
    await expect(publisher.get(url)).rejects.toMatchObject({ statusCode: 429 });
    gate.resolve(true);
    await expect(stalled).rejects.toThrow('Rate limit exceeded');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
}

for (const duration of [1, 100]) {
  test(
    'reuses a charge only while its returned window is valid, duration=' +
      duration,
    async () => {
      const clock = spyOn(Date, 'now').mockReturnValue(1000);
      try {
        const acquireWithWindow = mock(async () => ({
          resetTime: new Date(Date.now() + duration),
        }));
        const store = { ...rollingStore(1, 1000), acquireWithWindow };
        let first = true;
        const client = new HttpClient({
          name: 'sdk',
          rateLimit: {
            store,
            throw: false,
            pacer: {
              checkSlot(_key, phase) {
                if (phase === 'reserve' && first) {
                  first = false;
                  return 2;
                }
                return 0;
              },
              acquire: () => 0,
              complete() {},
            },
          },
          observability: {
            onEvent(event) {
              if (event.type === 'rateLimit:wait') clock.mockReturnValue(1002);
            },
          },
          fetchFn: async () => Response.json({}),
        });
        await client.get(url);
        expect(acquireWithWindow).toHaveBeenCalledTimes(duration === 1 ? 2 : 1);
        expect(store.acquire).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    },
  );
}

test('a refusal after an expired grant does not dispatch or fall back to boolean admission', async () => {
  const fetchFn = mock(async () => Response.json({}));
  const acquireWithWindow = mock(
    async (): Promise<false | { resetTime: Date }> => false,
  ).mockResolvedValueOnce({ resetTime: new Date(0) });
  const store = { ...rollingStore(1, 1000), acquireWithWindow };
  const client = new HttpClient({ name: 'sdk', rateLimit: { store }, fetchFn });
  await expect(client.get(url)).rejects.toThrow('Rate limit exceeded');
  await expect(client.get(url)).rejects.toThrow('Rate limit exceeded');
  expect(store.acquire).not.toHaveBeenCalled();
  expect(fetchFn).not.toHaveBeenCalled();
});

test('an expired acknowledgement is renewed immediately even in fail-fast mode', async () => {
  const acquireWithWindow = mock(async () => ({
    resetTime: new Date(Date.now() + 60000),
  })).mockResolvedValueOnce({ resetTime: new Date(0) });
  const store = { ...rollingStore(1, 1000), acquireWithWindow };
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: { store, throw: true },
    fetchFn: async () => Response.json({ ok: true }),
  });
  expect(await client.get(url)).toEqual({ ok: true });
  expect(acquireWithWindow).toHaveBeenCalledTimes(2);
  expect(store.acquire).not.toHaveBeenCalled();
});

test('invalid and repeatedly expired windows fail closed without spinning', async () => {
  const acquireWithWindow = mock(async () => ({
    resetTime: new Date(0),
  })).mockResolvedValueOnce({ resetTime: new Date(NaN) });
  const store = { ...rollingStore(1, 1000), acquireWithWindow };
  const fetchFn = mock(async () => Response.json({}));
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: { store, throw: false },
    fetchFn,
  });
  await expect(client.get(url)).rejects.toThrow('invalid reset time');
  await expect(client.get(url)).rejects.toThrow('expired reset time');
  expect(acquireWithWindow).toHaveBeenCalledTimes(3);
  expect(fetchFn).not.toHaveBeenCalled();
});

test('window-aware stores charge after an unpaced asynchronous interceptor', async () => {
  const order: Array<string> = [];
  const store = {
    ...rollingStore(1, 1000),
    async acquireWithWindow() {
      order.push('charge');
      return { resetTime: new Date(Date.now() + 60000) };
    },
  };
  const client = new HttpClient({
    name: 'sdk',
    rateLimit: { store },
    requestInterceptor: async (_, init) => {
      order.push('intercept');
      return init;
    },
    fetchFn: async () => {
      order.push('send');
      return Response.json({});
    },
  });
  await client.get(url);
  expect(order).toEqual(['intercept', 'charge', 'send']);
});

for (const always of [false, true]) {
  test(
    'renews at the transport boundary and bounds repeated expiry: ' + always,
    async () => {
      const clock = spyOn(Date, 'now').mockReturnValue(1000);
      try {
        const acquireWithWindow = mock(async () => ({
          resetTime: new Date(Date.now() + 1),
        }));
        const cancel = mock(() => {});
        const fetchFn = mock(async () => Response.json({}));
        const client = new HttpClient({
          name: 'sdk',
          fetchFn,
          rateLimit: {
            store: { ...rollingStore(1, 1000), acquireWithWindow },
            pacer: {
              acquire: () => 0,
              complete() {},
              cancel,
              checkSlot(_, phase) {
                if (phase === 'reserve' && (always || Date.now() === 1000))
                  clock.mockReturnValue(Date.now() + 1);
                return 0;
              },
            },
          },
        });
        if (always)
          await expect(client.get(url)).rejects.toThrow(
            'expired before dispatch',
          );
        else await client.get(url);
        expect(fetchFn).toHaveBeenCalledTimes(always ? 0 : 1);
        expect(acquireWithWindow).toHaveBeenCalledTimes(2);
        expect(cancel).toHaveBeenCalledTimes(always ? 2 : 1);
      } finally {
        clock.mockRestore();
      }
    },
  );
}
