import { describe, test, expect, beforeEach, afterEach, vi } from 'bun:test';
import { HttpClient } from './http-client.js';
import { isCacheEntry, type CacheEntry } from '../cache/index.js';
import { HttpClientError } from '../errors/http-client-error.js';
import { hashRequest } from '../stores/index.js';
import { mockHttp } from '../test/mock-http.js';
import type { HttpClientEvent } from '../types/index.js';

const baseUrl = 'https://api.example.com';
const alternateBaseUrl = 'https://api-alt.example.com';

describe('HttpClient', () => {
  let httpClient: HttpClient;
  beforeEach(() => {
    mockHttp.reset();
    httpClient = new HttpClient({ name: 'test' });
  });

  afterEach(() => {
    try {
      mockHttp.verify();
    } finally {
      vi.restoreAllMocks();
    }
  });

  test('should store name from constructor options', () => {
    const client = new HttpClient({ name: 'my-client' });
    expect(client.name).toBe('my-client');
  });

  test('should expose stores as public readonly', () => {
    const cache = {
      get: async () => undefined,
      set: async () => {},
      setWithTags: async () => {},
      invalidateByTag: async () => 0,
      invalidateByTags: async () => 0,
      delete: async () => {},
      clear: async () => {},
    };
    const client = new HttpClient({ name: 'test', cache: { store: cache } });
    expect(client.stores.cache).toBe(cache);
    expect(client.stores.dedupe).toBeUndefined();
    expect(client.stores.rateLimit).toBeUndefined();
  });

  test('should return a successful response', async () => {
    const mockResponse = { data: [1, 2, 3], status: 'ok' };
    mockHttp(baseUrl).get('/items').reply(200, mockResponse);

    const result = await httpClient.get(`${baseUrl}/items`);

    expect(result).toStrictEqual(mockResponse);
  });

  test('should apply responseTransformer when provided', async () => {
    const mockResponse = { snake_case_key: 'value' };
    mockHttp(baseUrl).get('/transform').reply(200, mockResponse);

    const client = new HttpClient({
      name: 'test',
      responseTransformer: (data: unknown) => {
        const obj = data as Record<string, unknown>;
        return { camelCaseKey: obj['snake_case_key'] };
      },
    });

    const result = await client.get<{ camelCaseKey: string }>(
      `${baseUrl}/transform`,
    );
    expect(result.camelCaseKey).toBe('value');
  });

  test('should apply responseHandler when provided', async () => {
    const mockResponse = { error_code: 404, message: 'Not found' };
    mockHttp(baseUrl).get('/handled').reply(200, mockResponse);

    const client = new HttpClient({
      name: 'test',
      responseHandler: (data: unknown) => {
        const obj = data as Record<string, unknown>;
        if (obj['error_code'] === 404) {
          throw new HttpClientError('Resource not found', 404);
        }
        return data;
      },
    });

    await expect(client.get(`${baseUrl}/handled`)).rejects.toThrow(
      HttpClientError,
    );
  });

  test('should use custom errorHandler when provided', async () => {
    mockHttp(baseUrl).get('/error').reply(500, { message: 'Server error' });

    class CustomError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'CustomError';
      }
    }

    const client = new HttpClient({
      name: 'test',
      errorHandler: () => new CustomError('Custom error occurred'),
    });

    await expect(client.get(`${baseUrl}/error`)).rejects.toThrow(CustomError);
  });

  test('should pass HTTP response context to custom errorHandler once', async () => {
    mockHttp(baseUrl)
      .get('/rate-limited')
      .reply(429, { message: 'Too many requests' });

    class CustomError extends Error {
      constructor(message: string) {
        super(message);
        this.name = 'CustomError';
      }
    }

    let invocations = 0;
    let capturedUrl: string | undefined;
    const client = new HttpClient({
      name: 'test',
      errorHandler: (context) => {
        invocations += 1;
        capturedUrl = context.url;
        // context is now typed — no casting needed
        const bodyMessage =
          typeof context.response.data === 'object' &&
          context.response.data !== null
            ? (context.response.data as { message?: string }).message
            : undefined;

        return new CustomError(
          `status=${context.response.status}; message=${bodyMessage ?? 'n/a'}`,
        );
      },
    });

    await expect(client.get(`${baseUrl}/rate-limited`)).rejects.toThrow(
      /status=429; message=Too many requests/,
    );
    expect(invocations).toBe(1);
    expect(capturedUrl).toBe(`${baseUrl}/rate-limited`);
  });

  test('should not call errorHandler for network errors', async () => {
    const errorHandler = vi.fn(() => new Error('should not be called'));
    const client = new HttpClient({
      name: 'test',
      fetchFn: async () => {
        throw new TypeError('fetch failed');
      },
      errorHandler,
    });

    await expect(client.get('http://example.com/fail')).rejects.toThrow(
      HttpClientError,
    );
    expect(errorHandler).not.toHaveBeenCalled();
  });

  test('should throw HttpClientError on HTTP errors by default', async () => {
    mockHttp(baseUrl)
      .get('/server-error')
      .reply(500, { message: 'Internal error' });

    await expect(httpClient.get(`${baseUrl}/server-error`)).rejects.toThrow(
      HttpClientError,
    );
  });

  test('should throw HttpClientError with status code on HTTP errors', async () => {
    mockHttp(baseUrl).get('/not-found').reply(404);

    try {
      await httpClient.get(`${baseUrl}/not-found`);
      expect.unreachable('Should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpClientError);
      expect((error as HttpClientError).statusCode).toBe(404);
    }
  });

  test('should include data and headers on default HttpClientError', async () => {
    mockHttp(baseUrl)
      .get('/error-with-body')
      .reply(422, { message: 'Validation failed', errors: ['field required'] });

    try {
      await httpClient.get(`${baseUrl}/error-with-body`);
      expect.unreachable('Should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpClientError);
      const httpError = error as HttpClientError;
      expect(httpError.statusCode).toBe(422);
      expect(httpError.data).toEqual({
        message: 'Validation failed',
        errors: ['field required'],
      });
      expect(httpError.headers).toBeInstanceOf(Headers);
      expect(httpError.message).toContain('Validation failed');
    }
  });

  test('should throw HttpClientError when request fails with no response', async () => {
    mockHttp(baseUrl).get('/failed-request').replyWithError('Complete failure');

    await expect(httpClient.get(`${baseUrl}/failed-request`)).rejects.toThrow(
      HttpClientError,
    );
  });

  test('should support successful text responses', async () => {
    mockHttp(baseUrl)
      .get('/plain-text')
      .reply(200, 'hello world', { 'Content-Type': 'text/plain' });

    const result = await httpClient.get<string>(`${baseUrl}/plain-text`);

    expect(result).toBe('hello world');
  });

  test('should support successful no-content responses', async () => {
    mockHttp(baseUrl).get('/empty').reply(204);

    const result = await httpClient.get<undefined>(`${baseUrl}/empty`);

    expect(result).toBeUndefined();
  });

  test('should parse JSON-like body when Content-Type is absent', async () => {
    mockHttp(baseUrl).get('/no-content-type').reply(200, '{"id":1}');

    // The HTTP fixture sets Content-Type by default for objects; raw string avoids it
    const result = await httpClient.get<{ id: number }>(
      `${baseUrl}/no-content-type`,
    );
    expect(result).toEqual({ id: 1 });
  });

  test('should return JSON primitive when response is a non-object JSON value', async () => {
    mockHttp(baseUrl)
      .get('/json-primitive')
      .reply(200, '42', { 'Content-Type': 'application/json' });

    const result = await httpClient.get<number>(`${baseUrl}/json-primitive`);
    expect(result).toBe(42);
  });

  test('should return raw body when JSON parsing fails on JSON-like content', async () => {
    mockHttp(baseUrl)
      .get('/bad-json')
      .reply(200, '{invalid json', { 'Content-Type': 'application/json' });

    const result = await httpClient.get<string>(`${baseUrl}/bad-json`);
    expect(result).toBe('{invalid json');
  });

  test('should abort rate-limit wait when signal is aborted', async () => {
    const rateLimitStoreStub = {
      async canProceed() {
        return false;
      },
      async record() {},
      async getStatus() {
        return { remaining: 0, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 1_000;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: {
        store: rateLimitStoreStub,
        throw: false,
        maxWaitTime: 5_000,
      },
    });

    const controller = new AbortController();
    controller.abort();

    await expect(
      client.get(`${baseUrl}/items`, {
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  test('should enforce Retry-After cooldown from throttled responses', async () => {
    mockHttp(baseUrl)
      .get('/throttled')
      .reply(429, { message: 'Too many requests' }, { 'Retry-After': '1' });

    const client = new HttpClient({ name: 'test' });

    await expect(client.get(`${baseUrl}/throttled`)).rejects.toThrow(
      HttpClientError,
    );

    await expect(client.get(`${baseUrl}/blocked-by-cooldown`)).rejects.toThrow(
      /Rate limit exceeded for resource/,
    );
  });

  test('should honor non-X RateLimit headers with exhausted remaining quota', async () => {
    mockHttp(baseUrl).get('/quota-status').reply(
      200,
      { ok: true },
      {
        'RateLimit-Remaining': '0',
        'RateLimit-Reset': '1',
      },
    );

    const client = new HttpClient({ name: 'test' });

    const result = await client.get<{ ok: boolean }>(`${baseUrl}/quota-status`);
    expect(result.ok).toBe(true);

    await expect(client.get(`${baseUrl}/cooldown-active`)).rejects.toThrow(
      /Rate limit exceeded for resource/,
    );
  });

  test('should allow custom non-standard rate-limit header names', async () => {
    mockHttp(baseUrl).get('/custom-headers').reply(
      200,
      { ok: true },
      {
        'Remaining-Requests': '0',
        'Window-Reset-Seconds': '1',
      },
    );

    const client = new HttpClient({
      name: 'test',
      rateLimit: {
        headers: {
          remaining: ['Remaining-Requests'],
          reset: ['Window-Reset-Seconds'],
        },
      },
    });

    const result = await client.get<{ ok: boolean }>(
      `${baseUrl}/custom-headers`,
    );
    expect(result.ok).toBe(true);

    await expect(client.get(`${baseUrl}/custom-cooldown`)).rejects.toThrow(
      /Rate limit exceeded for resource/,
    );
  });

  test('should pass request priority to adaptive rate-limit methods', async () => {
    const priorities: {
      canProceed: Array<string>;
      getWaitTime: Array<string>;
      record: Array<string>;
    } = {
      canProceed: [],
      getWaitTime: [],
      record: [],
    };

    mockHttp(baseUrl).get('/priority-aware').reply(200, { ok: true });

    let canProceedChecks = 0;

    const adaptiveRateLimitStoreStub = {
      async canProceed(_resource: string, priority = 'background') {
        priorities.canProceed.push(priority);
        canProceedChecks += 1;
        return canProceedChecks > 1;
      },
      async record(_resource: string, priority = 'background') {
        priorities.record.push(priority);
      },
      async getStatus() {
        return { remaining: 0, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime(_resource: string, priority = 'background') {
        priorities.getWaitTime.push(priority);
        return 0;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: { store: adaptiveRateLimitStoreStub, throw: false },
    });

    const result = await client.get<{ ok: boolean }>(
      `${baseUrl}/priority-aware`,
      {
        priority: 'user',
      },
    );

    expect(result.ok).toBe(true);
    expect(priorities.canProceed).toEqual(['user', 'user']);
    expect(priorities.getWaitTime).toEqual(['user']);
    expect(priorities.record).toEqual(['user']);
  });

  test('should throw when rate-limit wait exceeds maxWaitTime', async () => {
    const rateLimitStoreStub = {
      async canProceed() {
        return false;
      },
      async record() {},
      async getStatus() {
        return { remaining: 0, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 100;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: { store: rateLimitStoreStub, throw: false, maxWaitTime: 30 },
    });

    await expect(client.get(`${baseUrl}/never-allowed`)).rejects.toThrow(
      /maxWaitTime/,
    );
  });

  test('should throw immediately when throwOnRateLimit is true and store blocks', async () => {
    const rateLimitStoreStub = {
      async canProceed() {
        return false;
      },
      async record() {},
      async getStatus() {
        return { remaining: 0, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 1234;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: { store: rateLimitStoreStub, throw: true },
    });

    await expect(client.get(`${baseUrl}/blocked-immediately`)).rejects.toThrow(
      /Rate limit exceeded for resource/,
    );
  });

  test('should remain compatible with basic rate-limit stores', async () => {
    mockHttp(baseUrl).get('/basic-rate-limit').reply(200, { ok: true });

    const calls = {
      canProceed: 0,
      getWaitTime: 0,
      record: 0,
    };

    let canProceedChecks = 0;

    const basicRateLimitStoreStub = {
      async canProceed() {
        calls.canProceed += 1;
        canProceedChecks += 1;
        return canProceedChecks > 1;
      },
      async record() {
        calls.record += 1;
      },
      async getStatus() {
        return { remaining: 0, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        calls.getWaitTime += 1;
        return 0;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: { store: basicRateLimitStoreStub, throw: false },
    });

    const result = await client.get<{ ok: boolean }>(
      `${baseUrl}/basic-rate-limit`,
      {
        priority: 'user',
      },
    );

    expect(result.ok).toBe(true);
    expect(calls.canProceed).toBe(2);
    expect(calls.getWaitTime).toBe(1);
    expect(calls.record).toBe(1);
  });

  test('should generate distinct cache keys for different URL origins', async () => {
    const observedHashes: Array<string> = [];

    mockHttp(baseUrl)
      .get('/same-path')
      .query({ q: '1' })
      .reply(200, { source: 'a' });
    mockHttp(alternateBaseUrl)
      .get('/same-path')
      .query({ q: '1' })
      .reply(200, { source: 'b' });

    const cacheStoreStub = {
      async get() {
        return undefined;
      },
      async set(hash: string) {
        observedHashes.push(hash);
      },
      async setWithTags(
        hash: string,
        _v: unknown,
        _t: number,
        _tags: Array<string>,
      ) {
        observedHashes.push(hash);
      },
      async invalidateByTag() {
        return 0;
      },
      async invalidateByTags() {
        return 0;
      },
      async delete() {},
      async clear() {},
    } as const;

    const client = new HttpClient({
      name: 'test',
      cache: { store: cacheStoreStub },
    });

    await client.get(`${baseUrl}/same-path?q=1`);
    await client.get(`${alternateBaseUrl}/same-path?q=1`);

    expect(observedHashes).toHaveLength(2);
    expect(observedHashes[0]).not.toBe(observedHashes[1]);
  });

  test('should generate distinct cache keys for repeated query params', async () => {
    const observedHashes: Array<string> = [];

    mockHttp(baseUrl)
      .get('/multi')
      .query(true)
      .times(2)
      .reply(200, { ok: true });

    const cacheStoreStub = {
      async get() {
        return undefined;
      },
      async set(hash: string) {
        observedHashes.push(hash);
      },
      async setWithTags(
        hash: string,
        _v: unknown,
        _t: number,
        _tags: Array<string>,
      ) {
        observedHashes.push(hash);
      },
      async invalidateByTag() {
        return 0;
      },
      async invalidateByTags() {
        return 0;
      },
      async delete() {},
      async clear() {},
    } as const;

    const client = new HttpClient({
      name: 'test',
      cache: { store: cacheStoreStub },
    });

    await client.get(`${baseUrl}/multi?tag=a&tag=b`);
    await client.get(`${baseUrl}/multi?tag=b`);

    expect(observedHashes).toHaveLength(2);
    expect(observedHashes[0]).not.toBe(observedHashes[1]);
  });

  test('should generate distinct hashes when repeated params have extra values', async () => {
    const observedHashes: Array<string> = [];

    mockHttp(baseUrl)
      .get('/multi-values')
      .query(true)
      .times(2)
      .reply(200, { ok: true });

    const cacheStoreStub = {
      async get() {
        return undefined;
      },
      async set(hash: string) {
        observedHashes.push(hash);
      },
      async setWithTags(
        hash: string,
        _v: unknown,
        _t: number,
        _tags: Array<string>,
      ) {
        observedHashes.push(hash);
      },
      async invalidateByTag() {
        return 0;
      },
      async invalidateByTags() {
        return 0;
      },
      async delete() {},
      async clear() {},
    } as const;

    const client = new HttpClient({
      name: 'test',
      cache: { store: cacheStoreStub },
    });

    await client.get(`${baseUrl}/multi-values?tag=a&tag=b&tag=c`);
    await client.get(`${baseUrl}/multi-values?tag=a&tag=b`);

    expect(observedHashes).toHaveLength(2);
    expect(observedHashes[0]).not.toBe(observedHashes[1]);
  });

  test('should return cache hit without calling upstream', async () => {
    const freshEntry: CacheEntry = {
      __cacheEntry: true,
      value: { ok: true },
      metadata: {
        cacheControl: {
          noCache: false,
          noStore: false,
          mustRevalidate: false,
          proxyRevalidate: false,
          public: false,
          private: false,
          immutable: false,
          maxAge: 3600,
        },
        responseDate: Date.now(),
        storedAt: Date.now(),
        ageHeader: 0,
        statusCode: 200,
      },
    };

    const cacheStoreStub = {
      async get() {
        return freshEntry;
      },
      async set() {},
      async setWithTags() {},
      async invalidateByTag() {
        return 0;
      },
      async invalidateByTags() {
        return 0;
      },
      async delete() {},
      async clear() {},
    } as const;

    const client = new HttpClient({
      name: 'test',
      cache: { store: cacheStoreStub },
    });
    const result = await client.get<{ ok: boolean }>(`${baseUrl}/cache-hit`);

    expect(result.ok).toBe(true);
  });

  describe('observability', () => {
    function collectEvents() {
      const events: Array<HttpClientEvent> = [];
      return {
        events,
        observability: {
          onEvent: (event: HttpClientEvent) => {
            events.push(event);
          },
        },
      };
    }

    test('keeps special query names distinct', async () => {
      let count = 0;
      const client = new HttpClient({
        name: 'keys',
        cache: { store: makeCacheStore() },
        fetchFn: async () =>
          Response.json(++count, {
            headers: { 'cache-control': 'max-age=60' },
          }),
      });
      for (const value of ['a', 'b'])
        await client.get(baseUrl + '?__proto__=' + value);
      expect(count).toBe(2);
    });
    test('fresh hits bypass cooldowns', async () => {
      const client = new HttpClient({
        name: 'cached',
        cache: { store: makeCacheStore() },
        fetchFn: async () =>
          Response.json(1, {
            headers: { 'cache-control': 'max-age=10', 'retry-after': '30' },
          }),
      });
      await client.get(baseUrl);
      expect(await client.get(baseUrl)).toBe(1);
    });
    test('matches mixed-case Vary headers by value', async () => {
      let calls = 0;
      const client = new HttpClient({
        name: 'test',
        cache: { store: makeCacheStore() },
        fetchFn: async () =>
          Response.json(++calls, {
            headers: { vary: 'Accept', 'cache-control': 'max-age=60' },
          }),
      });
      for (const accept of ['a', 'b'])
        await client.get(baseUrl, { headers: { Accept: accept } });
      expect(calls).toBe(2);
    });
    test('matches intercepted headers without invoking the hook twice', async () => {
      let token = 'a',
        calls = 0;
      const client = new HttpClient({
        name: 'test',
        cache: { store: makeCacheStore() },
        requestInterceptor: (_, init) => {
          calls++;
          return { ...init, headers: { 'X-User': token } };
        },
        fetchFn: async (_, init) =>
          Response.json(new Headers(init?.headers).get('x-user'), {
            headers: { vary: 'X-User', 'cache-control': 'max-age=60' },
          }),
      });
      expect(await client.get(baseUrl)).toBe('a');
      token = 'b';
      expect(await client.get(baseUrl)).toBe('b');
      expect(await client.get(baseUrl)).toBe('b');
      expect(calls).toBe(3);
    });
    test('serves headerless responses for their configured lifetime', async () => {
      let calls = 0;
      const client = new HttpClient({
        name: 'test',
        cache: { store: makeCacheStore(), ttl: 300 },
        fetchFn: async () => Response.json(++calls),
      });
      await client.get(baseUrl);
      expect(await client.get(baseUrl)).toBe(1);
    });
    test('evicts no-store revalidations including 304 and background responses', async () => {
      for (const background of [true, false]) {
        let calls = 0;
        const store = makeCacheStore();
        const client = new HttpClient({
          name: 'policy',
          cache: { store },
          fetchFn: async () =>
            ++calls === 1
              ? Response.json('first', {
                  headers: {
                    etag: '"v1"',
                    'cache-control': background
                      ? 'max-age=0, stale-while-revalidate=60'
                      : 'no-cache',
                  },
                })
              : new Response(null, {
                  status: background ? 200 : 304,
                  headers: { 'cache-control': 'no-store' },
                }),
        });
        await client.get(baseUrl);
        await client.get(baseUrl);
        await client.flushRevalidations();
        expect(store._store.size).toBe(0);
      }
    });
    test('a no-store replacement removes the previous stale candidate', async () => {
      let calls = 0;
      const store = makeCacheStore();
      const client = new HttpClient({
        name: 'policy',
        cache: { store },
        fetchFn: async () =>
          Response.json('ok', {
            headers: {
              'cache-control':
                ++calls === 1 ? 'max-age=0, stale-if-error=60' : 'no-store',
            },
          }),
      });
      await client.get(baseUrl);
      await client.get(baseUrl);
      expect(store._store.size).toBe(0);
    });
    test('stale-if-error propagates validation errors', async () => {
      let calls = 0;
      const client = new HttpClient({
        name: 'test',
        cache: { store: makeCacheStore() },
        responseHandler: (data) => {
          if (++calls > 1) throw new TypeError('invalid response');
          return data;
        },
        fetchFn: async () =>
          Response.json(1, {
            headers: { 'cache-control': 'max-age=0, stale-if-error=60' },
          }),
      });
      await client.get(baseUrl);
      await expect(client.get(baseUrl)).rejects.toThrow('invalid response');
    });
    test('blocks a background refresh when capacity is exhausted', async () => {
      const fetchFn = vi.fn(async () =>
        Response.json(1, {
          headers: { 'cache-control': 'max-age=0, stale-while-revalidate=60' },
        }),
      );
      const client = new HttpClient({
        name: 'quota',
        cache: { store: makeCacheStore() },
        rateLimit: {
          store: {
            async canProceed() {
              return !fetchFn.mock.calls.length;
            },
            async getWaitTime() {
              return 1000;
            },
            async getStatus() {
              throw Error();
            },
            async record() {},
            async reset() {},
          },
        },
        fetchFn,
      });
      await client.get(baseUrl);
      await client.get(baseUrl);
      await client.flushRevalidations();
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
    test('coalesces stale refreshes and discards responses after clearing', async () => {
      for (const status of [200, 304]) {
        const store = makeCacheStore();
        let finish!: (response: Response) => void;
        const pending = new Promise<Response>((resolve) => {
          finish = resolve;
        });
        const fetchFn = vi.fn(async () =>
          Response.json(1, {
            headers: {
              'cache-control': 'max-age=0, stale-while-revalidate=60',
            },
          }),
        );
        fetchFn
          .mockImplementationOnce(fetchFn.getMockImplementation()!)
          .mockImplementationOnce(() => pending);
        const client = new HttpClient({
          name: 'clear',
          fetchFn,
          cache: { store },
        });
        await client.get(baseUrl);
        await Promise.all([client.get(baseUrl), client.get(baseUrl)]);
        await client.clearCache();
        finish(
          status === 200 ? Response.json(2) : new Response(null, { status }),
        );
        await client.flushRevalidations();
        expect(fetchFn).toHaveBeenCalledTimes(2);
        expect(store._store.size).toBe(0);
      }
    });
    function makeCacheStore() {
      const store = new Map<string, unknown>();
      return {
        async get(hash: string) {
          return store.get(hash);
        },
        async set(hash: string, value: unknown) {
          store.set(hash, value);
        },
        async setWithTags(hash: string, value: unknown) {
          store.set(hash, value);
        },
        async invalidateByTag() {
          return 0;
        },
        async invalidateByTags() {
          return 0;
        },
        async delete(hash: string) {
          store.delete(hash);
        },
        async clear() {
          store.clear();
        },
        _store: store,
      };
    }

    test('emits request lifecycle events in order for a normal request', async () => {
      const observed = collectEvents();
      mockHttp(baseUrl).get('/observed-normal').reply(200, { ok: true });

      const client = new HttpClient({
        name: 'observed',
        observability: observed.observability,
      });

      const result = await client.get<{ ok: boolean }>(
        `${baseUrl}/observed-normal`,
      );

      expect(result).toEqual({ ok: true });
      expect(observed.events.map((event) => event.type)).toEqual([
        'request:start',
        'request:success',
      ]);
      const [start, success] = observed.events;
      expect(start).toMatchObject({
        type: 'request:start',
        clientName: 'observed',
        url: `${baseUrl}/observed-normal`,
        method: 'GET',
        resourceKey: baseUrl,
      });
      expect(success).toMatchObject({
        type: 'request:success',
        requestId: start!.requestId,
        status: 200,
      });
      expect(success!.timestamp).toBeGreaterThanOrEqual(start!.timestamp);
    });

    test('emits cache miss and hit events', async () => {
      const observed = collectEvents();
      const cache = makeCacheStore();

      mockHttp(baseUrl)
        .get('/observed-cache')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=60' });

      const client = new HttpClient({
        name: 'observed',
        cache: { store: cache },
        observability: observed.observability,
      });

      await client.get(`${baseUrl}/observed-cache`);
      await client.get(`${baseUrl}/observed-cache`);

      expect(observed.events.map((event) => event.type)).toEqual([
        'request:start',
        'cache:miss',
        'request:success',
        'request:start',
        'cache:hit',
        'request:success',
      ]);
      expect(observed.events[1]).toMatchObject({
        type: 'cache:miss',
        cacheStatus: 'miss',
      });
      expect(observed.events[4]).toMatchObject({
        type: 'cache:hit',
        cacheStatus: 'fresh',
        status: 200,
      });
    });

    test('emits cache stale and notModified revalidation events', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const observed = collectEvents();
      const cache = makeCacheStore();

      mockHttp(baseUrl)
        .get('/observed-cache-304')
        .reply(
          200,
          { id: 1 },
          { 'Cache-Control': 'max-age=1', ETag: '"cache-304"' },
        );

      const client = new HttpClient({
        name: 'observed',
        cache: { store: cache },
        observability: observed.observability,
      });

      await client.get(`${baseUrl}/observed-cache-304`);
      observed.events.length = 0;
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/observed-cache-304')
        .matchHeader('If-None-Match', '"cache-304"')
        .reply(304, '', { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/observed-cache-304`);

      expect(result).toEqual({ id: 1 });
      expect(observed.events.map((event) => event.type)).toEqual([
        'request:start',
        'cache:stale',
        'cache:revalidate',
        'cache:revalidate',
        'request:success',
      ]);
      expect(observed.events[1]).toMatchObject({
        type: 'cache:stale',
        cacheStatus: 'stale',
        status: 200,
      });
      expect(observed.events[2]).toMatchObject({
        type: 'cache:revalidate',
        phase: 'scheduled',
        status: 200,
      });
      expect(observed.events[3]).toMatchObject({
        type: 'cache:revalidate',
        phase: 'notModified',
        status: 304,
      });
      expect(observed.events[4]).toMatchObject({
        type: 'request:success',
        status: 200,
      });
    });

    test('emits stale-while-revalidate cache hit and background success events', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const observed = collectEvents();
      const cache = makeCacheStore();

      mockHttp(baseUrl).get('/observed-cache-swr').reply(
        200,
        { version: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"swr-1"',
        },
      );

      const client = new HttpClient({
        name: 'observed',
        cache: { store: cache },
        observability: observed.observability,
      });

      await client.get(`${baseUrl}/observed-cache-swr`);
      observed.events.length = 0;
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/observed-cache-swr')
        .matchHeader('If-None-Match', '"swr-1"')
        .reply(200, { version: 2 }, { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/observed-cache-swr`);
      await client.flushRevalidations();

      expect(result).toEqual({ version: 1 });
      expect(observed.events.map((event) => event.type)).toEqual([
        'request:start',
        'cache:stale',
        'cache:revalidate',
        'cache:hit',
        'request:success',
        'cache:revalidate',
      ]);
      expect(observed.events[1]).toMatchObject({
        type: 'cache:stale',
        cacheStatus: 'stale-while-revalidate',
      });
      expect(observed.events[2]).toMatchObject({
        type: 'cache:revalidate',
        phase: 'scheduled',
      });
      expect(observed.events[3]).toMatchObject({
        type: 'cache:hit',
        cacheStatus: 'stale-while-revalidate',
        status: 200,
      });
      expect(observed.events[5]).toMatchObject({
        type: 'cache:revalidate',
        phase: 'success',
        status: 200,
      });
    });

    test('emits stale-if-error fallback and revalidation error events', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const observed = collectEvents();
      const cache = makeCacheStore();

      mockHttp(baseUrl)
        .get('/observed-cache-sie')
        .reply(
          200,
          { version: 1 },
          { 'Cache-Control': 'max-age=1, stale-if-error=300' },
        );

      const client = new HttpClient({
        name: 'observed',
        cache: { store: cache },
        observability: observed.observability,
      });

      await client.get(`${baseUrl}/observed-cache-sie`);
      observed.events.length = 0;
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/observed-cache-sie')
        .reply(500, { message: 'Server error' });

      const result = await client.get(`${baseUrl}/observed-cache-sie`);

      expect(result).toEqual({ version: 1 });
      expect(observed.events.map((event) => event.type)).toEqual([
        'request:start',
        'cache:stale',
        'cache:revalidate',
        'cache:revalidate',
        'cache:hit',
        'request:success',
      ]);
      expect(observed.events[1]).toMatchObject({
        type: 'cache:stale',
        cacheStatus: 'stale-if-error',
      });
      expect(observed.events[3]).toMatchObject({
        type: 'cache:revalidate',
        phase: 'error',
        status: 500,
      });
      expect(observed.events[4]).toMatchObject({
        type: 'cache:hit',
        cacheStatus: 'stale-if-error',
        status: 200,
      });
      expect(observed.events[5]).toMatchObject({
        type: 'request:success',
        status: 200,
      });
    });

    test('emits background revalidation error events', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);
      const observed = collectEvents();
      const cache = makeCacheStore();

      mockHttp(baseUrl).get('/observed-cache-swr-error').reply(
        200,
        { version: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"swr-error-1"',
        },
      );

      const client = new HttpClient({
        name: 'observed',
        cache: { store: cache },
        observability: observed.observability,
      });

      await client.get(`${baseUrl}/observed-cache-swr-error`);
      observed.events.length = 0;
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/observed-cache-swr-error')
        .matchHeader('If-None-Match', '"swr-error-1"')
        .reply(503, { message: 'Try later' });

      const result = await client.get(`${baseUrl}/observed-cache-swr-error`);
      await client.flushRevalidations();

      expect(result).toEqual({ version: 1 });
      expect(observed.events).toContainEqual(
        expect.objectContaining({
          type: 'cache:revalidate',
          phase: 'error',
          status: 503,
        }),
      );
      expect(observed.events).toContainEqual(
        expect.objectContaining({
          type: 'request:success',
          status: 200,
        }),
      );
    });

    test('emits retry scheduled and exhausted events', async () => {
      const scheduled = collectEvents();
      mockHttp(baseUrl)
        .get('/observed-retry-success')
        .reply(500, { message: 'fail' })
        .get('/observed-retry-success')
        .reply(200, { ok: true });

      const retryingClient = new HttpClient({
        name: 'observed',
        retry: { maxRetries: 1, jitter: 'none', baseDelay: 1 },
        observability: scheduled.observability,
      });

      await retryingClient.get(`${baseUrl}/observed-retry-success`);

      expect(scheduled.events).toContainEqual(
        expect.objectContaining({
          type: 'retry:scheduled',
          attempt: 1,
          waitMs: 1,
          status: 500,
        }),
      );

      const exhausted = collectEvents();
      mockHttp(baseUrl)
        .get('/observed-retry-exhausted')
        .times(2)
        .reply(500, { message: 'fail' });

      const exhaustedClient = new HttpClient({
        name: 'observed',
        retry: { maxRetries: 1, jitter: 'none', baseDelay: 1 },
        observability: exhausted.observability,
      });

      await expect(
        exhaustedClient.get(`${baseUrl}/observed-retry-exhausted`),
      ).rejects.toThrow(HttpClientError);

      expect(exhausted.events).toContainEqual(
        expect.objectContaining({
          type: 'retry:exhausted',
          attempt: 2,
          status: 500,
        }),
      );
      expect(exhausted.events.at(-1)).toMatchObject({
        type: 'request:error',
        status: 500,
      });
    });

    test('does not call retryCondition again when emitting retry exhausted', async () => {
      const observed = collectEvents();
      const retryCondition = vi.fn(
        (_context: unknown, _attempt: number) => true,
      );
      mockHttp(baseUrl)
        .get('/observed-retry-condition-count')
        .times(2)
        .reply(500, { message: 'fail' });

      const client = new HttpClient({
        name: 'observed',
        retry: {
          maxRetries: 1,
          jitter: 'none',
          baseDelay: 1,
          retryCondition,
        },
        observability: observed.observability,
      });

      await expect(
        client.get(`${baseUrl}/observed-retry-condition-count`),
      ).rejects.toThrow(HttpClientError);

      expect(retryCondition).toHaveBeenCalledTimes(1);
      expect(retryCondition.mock.calls[0]?.[1]).toBe(1);
      expect(observed.events).toContainEqual(
        expect.objectContaining({
          type: 'retry:scheduled',
          attempt: 1,
        }),
      );
      expect(observed.events).toContainEqual(
        expect.objectContaining({
          type: 'retry:exhausted',
          attempt: 2,
        }),
      );
    });

    test('does not call retryCondition when no retry attempt is available', async () => {
      const observed = collectEvents();
      const retryCondition = vi.fn(
        (_context: unknown, _attempt: number) => true,
      );
      mockHttp(baseUrl)
        .get('/observed-retry-condition-no-attempts')
        .reply(500, { message: 'fail' });

      const client = new HttpClient({
        name: 'observed',
        retry: {
          maxRetries: 0,
          jitter: 'none',
          baseDelay: 1,
          retryCondition,
        },
        observability: observed.observability,
      });

      await expect(
        client.get(`${baseUrl}/observed-retry-condition-no-attempts`),
      ).rejects.toThrow(HttpClientError);

      expect(retryCondition).not.toHaveBeenCalled();
      expect(
        observed.events.some((event) => event.type.startsWith('retry:')),
      ).toBe(false);
    });

    test('emits rate-limit wait and throw events for store and server cooldowns', async () => {
      const waitObserved = collectEvents();
      let canProceedChecks = 0;
      const waitStore = {
        async canProceed() {
          canProceedChecks += 1;
          return canProceedChecks > 1;
        },
        async record() {},
        async getStatus() {
          return { remaining: 0, resetTime: new Date(), limit: 1 };
        },
        async reset() {},
        async getWaitTime() {
          return 1;
        },
      } as const;

      mockHttp(baseUrl).get('/observed-rate-wait').reply(200, { ok: true });

      const waitClient = new HttpClient({
        name: 'observed',
        rateLimit: { store: waitStore, throw: false, maxWaitTime: 20 },
        observability: waitObserved.observability,
      });

      await waitClient.get(`${baseUrl}/observed-rate-wait`);

      expect(waitObserved.events).toContainEqual(
        expect.objectContaining({
          type: 'rateLimit:wait',
          source: 'store',
          waitMs: 1,
          resourceKey: baseUrl,
        }),
      );

      const throwObserved = collectEvents();
      const throwStore = {
        async canProceed() {
          return false;
        },
        async record() {},
        async getStatus() {
          return { remaining: 0, resetTime: new Date(), limit: 1 };
        },
        async reset() {},
        async getWaitTime() {
          return 123;
        },
      } as const;

      const throwClient = new HttpClient({
        name: 'observed',
        rateLimit: { store: throwStore, throw: true },
        observability: throwObserved.observability,
      });

      await expect(
        throwClient.get(`${baseUrl}/observed-rate-throw`),
      ).rejects.toThrow(/Rate limit exceeded/);

      expect(throwObserved.events).toContainEqual(
        expect.objectContaining({
          type: 'rateLimit:throw',
          source: 'store',
          waitMs: 123,
        }),
      );

      const cooldownObserved = collectEvents();
      mockHttp(baseUrl)
        .get('/observed-cooldown-source')
        .reply(429, { message: 'slow down' }, { 'Retry-After': '1' });

      const cooldownClient = new HttpClient({
        name: 'observed',
        observability: cooldownObserved.observability,
      });

      await expect(
        cooldownClient.get(`${baseUrl}/observed-cooldown-source`),
      ).rejects.toThrow(HttpClientError);

      await expect(
        cooldownClient.get(`${baseUrl}/observed-cooldown-blocked`),
      ).rejects.toThrow(/Rate limit exceeded/);

      expect(cooldownObserved.events).toContainEqual(
        expect.objectContaining({
          type: 'serverCooldown:set',
          status: 429,
          waitMs: 1000,
        }),
      );
      expect(cooldownObserved.events).toContainEqual(
        expect.objectContaining({
          type: 'rateLimit:throw',
          source: 'serverCooldown',
          resourceKey: baseUrl,
        }),
      );

      const cooldownWaitObserved = collectEvents();
      mockHttp(baseUrl).get('/observed-cooldown-wait').reply(200, { ok: true });

      const cooldownWaitClient = new HttpClient({
        name: 'observed',
        rateLimit: { throw: false, maxWaitTime: 50 },
        observability: cooldownWaitObserved.observability,
      });
      const privateCooldownWaitClient = cooldownWaitClient as unknown as {
        serverCooldowns: Map<string, number>;
      };
      privateCooldownWaitClient.serverCooldowns.set(baseUrl, Date.now() + 10);

      await cooldownWaitClient.get(`${baseUrl}/observed-cooldown-wait`);

      expect(cooldownWaitObserved.events).toContainEqual(
        expect.objectContaining({
          type: 'rateLimit:wait',
          source: 'serverCooldown',
          resourceKey: baseUrl,
        }),
      );
    });

    test('emits dedupe owner and join events', async () => {
      const observed = collectEvents();
      type Deferred = {
        promise: Promise<unknown>;
        resolve: (value: unknown) => void;
        reject: (reason: unknown) => void;
      };

      const jobs = new Map<string, Deferred>();
      const dedupeStoreStub = {
        async waitFor(hash: string) {
          const job = jobs.get(hash);
          if (!job) {
            return undefined;
          }
          try {
            return await job.promise;
          } catch {
            return undefined;
          }
        },
        async register(hash: string) {
          const existing = jobs.get(hash);
          if (existing) {
            return 'shared-job';
          }
          let resolve!: (value: unknown) => void;
          let reject!: (reason: unknown) => void;
          const promise = new Promise<unknown>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          jobs.set(hash, { promise, resolve, reject });
          return 'owner-job';
        },
        async registerOrJoin(hash: string) {
          const existing = jobs.get(hash);
          if (existing) {
            return { jobId: 'shared-job', isOwner: false };
          }
          let resolve!: (value: unknown) => void;
          let reject!: (reason: unknown) => void;
          const promise = new Promise<unknown>((res, rej) => {
            resolve = res;
            reject = rej;
          });
          jobs.set(hash, { promise, resolve, reject });
          return { jobId: 'owner-job', isOwner: true };
        },
        async complete(hash: string, value: unknown) {
          jobs.get(hash)?.resolve(value);
        },
        async fail(hash: string, error: Error) {
          jobs.get(hash)?.reject(error);
        },
        async isInProgress(hash: string) {
          return jobs.has(hash);
        },
      } as const;

      mockHttp(baseUrl)
        .get('/observed-dedupe')
        .delay(20)
        .reply(200, { ok: true });

      const client = new HttpClient({
        name: 'observed',
        dedupe: dedupeStoreStub,
        observability: observed.observability,
      });

      await Promise.all([
        client.get(`${baseUrl}/observed-dedupe`),
        client.get(`${baseUrl}/observed-dedupe`),
      ]);

      expect(observed.events).toContainEqual(
        expect.objectContaining({
          type: 'dedupe:owner',
        }),
      );
      expect(observed.events).toContainEqual(
        expect.objectContaining({
          type: 'dedupe:join',
        }),
      );
    });

    test('swallows observer errors without affecting request results', async () => {
      mockHttp(baseUrl).get('/observed-swallow-sync').reply(200, { ok: true });
      const throwingClient = new HttpClient({
        name: 'observed',
        observability: {
          onEvent: () => {
            throw new Error('observer failed');
          },
        },
      });

      await expect(
        throwingClient.get(`${baseUrl}/observed-swallow-sync`),
      ).resolves.toEqual({ ok: true });

      mockHttp(baseUrl).get('/observed-swallow-async').reply(200, { ok: true });
      const rejectingClient = new HttpClient({
        name: 'observed',
        observability: {
          onEvent: async () => {
            throw new Error('observer rejected');
          },
        },
      });

      await expect(
        rejectingClient.get(`${baseUrl}/observed-swallow-async`),
      ).resolves.toEqual({ ok: true });
    });

    test('does not await async observers in the request path', async () => {
      const observedEvents: Array<HttpClientEvent> = [];
      const timeout = Symbol('timeout');

      mockHttp(baseUrl).get('/observed-unawaited').reply(200, { ok: true });

      const client = new HttpClient({
        name: 'observed',
        observability: {
          onEvent: (event) => {
            observedEvents.push(event);
            return new Promise<void>(() => {});
          },
        },
      });

      const result = await Promise.race([
        client.get(`${baseUrl}/observed-unawaited`),
        new Promise<typeof timeout>((resolve) => {
          setTimeout(() => resolve(timeout), 50);
        }),
      ]);

      expect(result).toEqual({ ok: true });
      expect(observedEvents.map((event) => event.type)).toEqual([
        'request:start',
        'request:success',
      ]);
    });
  });

  test('should execute only one upstream request when dedupe supports registerOrJoin', async () => {
    type Deferred = {
      promise: Promise<unknown>;
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
    };

    const jobs = new Map<string, Deferred>();
    let registerCalls = 0;

    const dedupeStoreStub = {
      async waitFor(hash: string) {
        const job = jobs.get(hash);
        if (!job) {
          return undefined;
        }

        try {
          return await job.promise;
        } catch {
          return undefined;
        }
      },
      async register(hash: string) {
        const existing = jobs.get(hash);
        if (existing) {
          return 'shared-job';
        }

        let resolve!: (value: unknown) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<unknown>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        jobs.set(hash, { promise, resolve, reject });
        return 'owner-job';
      },
      async registerOrJoin(hash: string) {
        registerCalls += 1;
        const existing = jobs.get(hash);

        if (existing) {
          return { jobId: 'shared-job', isOwner: false };
        }

        let resolve!: (value: unknown) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<unknown>((res, rej) => {
          resolve = res;
          reject = rej;
        });

        jobs.set(hash, { promise, resolve, reject });
        return { jobId: 'owner-job', isOwner: true };
      },
      async complete(hash: string, value: unknown) {
        const job = jobs.get(hash);
        if (job) {
          job.resolve(value);
        }
      },
      async fail(hash: string, error: Error) {
        const job = jobs.get(hash);
        if (job) {
          job.reject(error);
        }
      },
      async isInProgress(hash: string) {
        return jobs.has(hash);
      },
    } as const;

    mockHttp(baseUrl)
      .get('/dedupe-race')
      .query({ page: '1' })
      .delay(50)
      .reply(200, { ok: true });

    const client = new HttpClient({ name: 'test', dedupe: dedupeStoreStub });

    const [resultA, resultB] = await Promise.all([
      client.get<{ ok: boolean }>(`${baseUrl}/dedupe-race?page=1`),
      client.get<{ ok: boolean }>(`${baseUrl}/dedupe-race?page=1`),
    ]);

    expect(resultA).toEqual({ ok: true });
    expect(resultB).toEqual({ ok: true });
    expect(registerCalls).toBe(2);
  });

  test('should return deduped result immediately when waitFor has a value', async () => {
    const dedupeStoreStub = {
      async waitFor() {
        return { from: 'dedupe' };
      },
      async register() {
        return 'job-1';
      },
      async complete() {},
      async fail() {},
      async isInProgress() {
        return true;
      },
    } as const;

    const client = new HttpClient({ name: 'test', dedupe: dedupeStoreStub });
    const result = await client.get<{ from: string }>(`${baseUrl}/not-called`);

    expect(result).toEqual({ from: 'dedupe' });
  });

  test('should call dedupe fail when request errors after register path', async () => {
    const calls = {
      register: 0,
      fail: 0,
    };

    const dedupeStoreStub = {
      async waitFor() {
        return undefined;
      },
      async register() {
        calls.register += 1;
        return 'job-1';
      },
      async complete() {},
      async fail() {
        calls.fail += 1;
      },
      async isInProgress() {
        return true;
      },
    } as const;

    mockHttp(baseUrl)
      .get('/dedupe-failure')
      .reply(503, { message: 'Service unavailable' }, { 'Retry-After': '0' });

    const client = new HttpClient({ name: 'test', dedupe: dedupeStoreStub });

    await expect(client.get(`${baseUrl}/dedupe-failure`)).rejects.toThrow(
      HttpClientError,
    );
    expect(calls.register).toBe(1);
    expect(calls.fail).toBe(1);
  });

  describe('getPendingRequestCount', () => {
    test('returns 0 for a fresh client with and without a resource key', () => {
      expect(httpClient.getPendingRequestCount()).toBe(0);
      expect(httpClient.getPendingRequestCount(baseUrl)).toBe(0);
    });

    test('request:start observers see the current request counted', async () => {
      const startCounts: Array<number> = [];
      const holder: { client?: HttpClient } = {};

      const client = new HttpClient({
        name: 'test',
        fetchFn: async () => new Response('{}', { status: 200 }),
        observability: {
          onEvent: (event) => {
            if (event.type === 'request:start') {
              startCounts.push(
                holder.client!.getPendingRequestCount(event.resourceKey),
              );
            }
          },
        },
      });
      holder.client = client;

      await client.get(`${baseUrl}/observed-pending`);

      expect(startCounts).toEqual([1]);
    });

    test('tracks a single in-flight request and resets on success', async () => {
      let resolveFetch!: (value: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const client = new HttpClient({
        name: 'test',
        fetchFn: () => fetchPromise,
      });

      const requestPromise = client.get(`${baseUrl}/pending`);

      // Yield so the request enters the try block before we probe.
      await Promise.resolve();
      await Promise.resolve();
      expect(client.getPendingRequestCount()).toBe(1);
      expect(client.getPendingRequestCount(baseUrl)).toBe(1);

      resolveFetch(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      await requestPromise;
      expect(client.getPendingRequestCount()).toBe(0);
      expect(client.getPendingRequestCount(baseUrl)).toBe(0);
    });

    test('resets to 0 after a request throws', async () => {
      let resolveFetch!: (value: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const client = new HttpClient({
        name: 'test',
        fetchFn: () => fetchPromise,
      });

      const requestPromise = client.get(`${baseUrl}/pending-error`);

      await Promise.resolve();
      await Promise.resolve();
      expect(client.getPendingRequestCount()).toBe(1);
      expect(client.getPendingRequestCount(baseUrl)).toBe(1);

      resolveFetch(new Response('boom', { status: 500 }));

      await expect(requestPromise).rejects.toThrow(HttpClientError);
      expect(client.getPendingRequestCount()).toBe(0);
      expect(client.getPendingRequestCount(baseUrl)).toBe(0);
    });

    test('counts both owner and joiner for in-flight deduped requests', async () => {
      type Deferred = {
        promise: Promise<unknown>;
        resolve: (value: unknown) => void;
        reject: (reason: unknown) => void;
      };

      let resolveFetch!: (value: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      let resolveOwnerRegistered!: () => void;
      const ownerRegistered = new Promise<void>((resolve) => {
        resolveOwnerRegistered = resolve;
      });

      let resolveJoinerWaiting!: () => void;
      const joinerWaiting = new Promise<void>((resolve) => {
        resolveJoinerWaiting = resolve;
      });

      let job: Deferred | undefined;
      let registerOrJoinCalls = 0;

      const dedupeStoreStub = {
        async register() {
          return 'owner-job';
        },
        async waitFor() {
          resolveJoinerWaiting();

          try {
            return await job!.promise;
          } catch {
            return undefined;
          }
        },
        async registerOrJoin() {
          registerOrJoinCalls += 1;

          if (!job) {
            let resolve!: (value: unknown) => void;
            let reject!: (reason: unknown) => void;
            const promise = new Promise<unknown>((res, rej) => {
              resolve = res;
              reject = rej;
            });
            job = { promise, resolve, reject };
            resolveOwnerRegistered();
            return { jobId: 'owner-job', isOwner: true };
          }

          return { jobId: 'owner-job', isOwner: false };
        },
        async complete(_hash: string, _value: unknown) {
          job?.resolve(_value);
        },
        async fail(_hash: string, error: Error) {
          job?.reject(error);
        },
        async isInProgress() {
          return job !== undefined;
        },
      } as const;

      const client = new HttpClient({
        name: 'test',
        dedupe: dedupeStoreStub,
        fetchFn: () => fetchPromise,
      });

      const ownerRequest = client.get(`${baseUrl}/dedupe-pending`);
      await ownerRegistered;

      // Start a second identical request which will join the in-flight owner.
      const joinerRequest = client.get(`${baseUrl}/dedupe-pending`);
      await joinerWaiting;

      expect(client.getPendingRequestCount()).toBe(2);
      expect(client.getPendingRequestCount(baseUrl)).toBe(2);
      expect(registerOrJoinCalls).toBe(2);

      resolveFetch(new Response('{}', { status: 200 }));
      await expect(Promise.all([ownerRequest, joinerRequest])).resolves.toEqual(
        [{}, {}],
      );
      expect(client.getPendingRequestCount()).toBe(0);
      expect(client.getPendingRequestCount(baseUrl)).toBe(0);
    });

    test('resets to 0 after a cache hit returns synchronously', async () => {
      const store = new Map<string, unknown>();
      const cache = {
        async get(hash: string) {
          return store.get(hash);
        },
        async set(hash: string, value: unknown) {
          store.set(hash, value);
        },
        async setWithTags(hash: string, value: unknown) {
          store.set(hash, value);
        },
        async invalidateByTag() {
          return 0;
        },
        async invalidateByTags() {
          return 0;
        },
        async delete(hash: string) {
          store.delete(hash);
        },
        async clear() {
          store.clear();
        },
      } as const;

      const client = new HttpClient({
        name: 'test',
        cache: { store: cache },
      });

      mockHttp(baseUrl)
        .get('/cached-pending')
        .reply(200, { ok: true }, { 'Cache-Control': 'max-age=60' });

      // Prime the cache so the next call is a cache hit.
      await client.get(`${baseUrl}/cached-pending`);
      expect(client.getPendingRequestCount()).toBe(0);

      await client.get(`${baseUrl}/cached-pending`);
      expect(client.getPendingRequestCount()).toBe(0);
    });

    test('scopes per-resource counts using resourceKeyResolver output', async () => {
      const ownerResource = 'https://api.example.com';
      const altResource = 'https://api-alt.example.com';

      const fetches: Array<{
        resource: string;
        resolve: (value: Response) => void;
      }> = [];

      function makeFetch(resource: string) {
        return () =>
          new Promise<Response>((resolve) => {
            fetches.push({ resource, resolve });
          });
      }

      // Two clients, each with its own resource so the per-resource counts
      // are tracked independently. We use a custom resourceKeyResolver to
      // keep the resource keys deterministic.
      const clientA = new HttpClient({
        name: 'a',
        resourceKeyResolver: (url) => new URL(url).origin,
        fetchFn: makeFetch(ownerResource),
      });
      const clientB = new HttpClient({
        name: 'b',
        resourceKeyResolver: (url) => new URL(url).origin,
        fetchFn: makeFetch(altResource),
      });

      const reqA = clientA.get(`${baseUrl}/pending-a`);
      const reqB = clientB.get(`${alternateBaseUrl}/pending-b`);

      await new Promise<void>((resolve) => setImmediate(resolve));

      // Each client only sees its own resource.
      expect(clientA.getPendingRequestCount(ownerResource)).toBe(1);
      expect(clientA.getPendingRequestCount(altResource)).toBe(0);
      expect(clientA.getPendingRequestCount()).toBe(1);
      expect(clientB.getPendingRequestCount(altResource)).toBe(1);
      expect(clientB.getPendingRequestCount(ownerResource)).toBe(0);
      expect(clientB.getPendingRequestCount()).toBe(1);

      fetches
        .find((f) => f.resource === ownerResource)!
        .resolve(new Response('{}', { status: 200 }));
      fetches
        .find((f) => f.resource === altResource)!
        .resolve(new Response('{}', { status: 200 }));

      await Promise.all([reqA, reqB]);

      expect(clientA.getPendingRequestCount(ownerResource)).toBe(0);
      expect(clientA.getPendingRequestCount()).toBe(0);
      expect(clientB.getPendingRequestCount(altResource)).toBe(0);
      expect(clientB.getPendingRequestCount()).toBe(0);
    });

    test('returns total across multiple resources when no key is passed', async () => {
      const fetches = new Map<string, (value: Response) => void>();

      const client = new HttpClient({
        name: 'multi',
        resourceKeyResolver: (url) => new URL(url).origin,
        fetchFn: (url) =>
          new Promise<Response>((resolve) => {
            fetches.set(url, resolve);
          }),
      });

      const reqA = client.get(`${baseUrl}/a`);
      const reqB = client.get(`${alternateBaseUrl}/b`);

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(client.getPendingRequestCount(baseUrl)).toBe(1);
      expect(client.getPendingRequestCount(alternateBaseUrl)).toBe(1);
      expect(client.getPendingRequestCount()).toBe(2);

      fetches.get(`${baseUrl}/a`)!(new Response('{}', { status: 200 }));
      await reqA;

      expect(client.getPendingRequestCount(baseUrl)).toBe(0);
      expect(client.getPendingRequestCount(alternateBaseUrl)).toBe(1);
      expect(client.getPendingRequestCount()).toBe(1);

      fetches.get(`${alternateBaseUrl}/b`)!(
        new Response('{}', { status: 200 }),
      );
      await reqB;

      expect(client.getPendingRequestCount()).toBe(0);
    });

    test('new named types are re-exported from the package entrypoint', async () => {
      const mod = await import('../index.js');
      expect(mod.HttpClient).toBeTypeOf('function');
      // Type-level smoke check: ensure the new named types resolve at compile time.
      type _ObservabilityCheck = NonNullable<
        ConstructorParameters<typeof mod.HttpClient>[0]
      >['observability'];
      type _PerRequestCacheCheck = NonNullable<
        Parameters<(typeof mod.HttpClient)['prototype']['get']>[1]
      >['cache'];
      const _o: _ObservabilityCheck = { onEvent: () => {} };
      const _c: _PerRequestCacheCheck = { ttl: 30 };
      expect(_o).toBeDefined();
      expect(_c).toBeDefined();
    });
  });

  test('should wrap Error in HttpClientError via generateClientError', () => {
    const client = new HttpClient({ name: 'test' }) as unknown as {
      generateClientError: (err: unknown) => Error;
    };

    const result = client.generateClientError(new Error('network failure'));
    expect(result).toBeInstanceOf(HttpClientError);
    expect(result.message).toBe('network failure');
  });

  test('should wrap HttpErrorContext in HttpClientError with status via generateClientError', () => {
    const client = new HttpClient({ name: 'test' }) as unknown as {
      generateClientError: (err: unknown) => Error;
    };

    const responseHeaders = new Headers({ 'x-request-id': 'abc123' });
    const result = client.generateClientError({
      message: 'Request failed with status 404',
      url: `${baseUrl}/missing`,
      response: {
        status: 404,
        data: { message: 'Not found' },
        headers: responseHeaders,
      },
    });
    expect(result).toBeInstanceOf(HttpClientError);
    const httpError = result as HttpClientError;
    expect(httpError.statusCode).toBe(404);
    expect(httpError.message).toContain('Not found');
    expect(httpError.data).toEqual({ message: 'Not found' });
    expect(httpError.headers).toBe(responseHeaders);
  });

  test('should stringify non-Error non-HttpErrorContext values in generateClientError', () => {
    const client = new HttpClient({ name: 'test' }) as unknown as {
      generateClientError: (err: unknown) => Error;
    };

    const result = client.generateClientError(42);
    expect(result).toBeInstanceOf(HttpClientError);
    expect(result.message).toBe('42');
  });

  test('should exercise private header parsing helpers', () => {
    const client = new HttpClient({
      name: 'test',
      rateLimit: {
        headers: {
          retryAfter: ['  retry-after  ', ''],
        },
      },
    });

    const privateClient = client as unknown as {
      normalizeHeaderNames: (
        providedNames: Array<string> | undefined,
        defaultNames: ReadonlyArray<string>,
      ) => Array<string>;
      getHeaderValue: (
        headers: Record<string, unknown> | undefined,
        names: Array<string>,
      ) => string | undefined;
      parseIntegerHeader: (value: string | undefined) => number | undefined;
      parseRetryAfterMs: (value: string | undefined) => number | undefined;
      parseResetMs: (value: string | undefined) => number | undefined;
      parseCombinedRateLimitHeader: (value: string | undefined) => {
        remaining?: number;
        resetMs?: number;
      };
      resolveRateLimitKey: (url: string) => string;
    };

    expect(privateClient.normalizeHeaderNames(undefined, ['x-a'])).toEqual([
      'x-a',
    ]);
    expect(privateClient.normalizeHeaderNames(['   '], ['x-a'])).toEqual([
      'x-a',
    ]);
    expect(privateClient.getHeaderValue(undefined, ['x-test'])).toBeUndefined();
    expect(
      privateClient.getHeaderValue({ 'x-test': 'string-val' }, ['x-test']),
    ).toBe('string-val');
    expect(privateClient.getHeaderValue({ 'x-test': ['10'] }, ['x-test'])).toBe(
      '10',
    );
    expect(
      privateClient.getHeaderValue({ other: 'val' }, ['x-missing']),
    ).toBeUndefined();
    expect(privateClient.parseIntegerHeader('-1')).toBeUndefined();
    expect(privateClient.parseIntegerHeader('abc')).toBeUndefined();

    expect(privateClient.parseRetryAfterMs('1')).toBe(1000);
    expect(
      privateClient.parseRetryAfterMs(
        new Date(Date.now() + 1_000).toUTCString(),
      ),
    ).toBeGreaterThan(0);
    expect(privateClient.parseRetryAfterMs('not-a-date')).toBeUndefined();

    const nowSeconds = Math.floor(Date.now() / 1000);
    expect(privateClient.parseResetMs(String(nowSeconds + 2))).toBeGreaterThan(
      0,
    );
    expect(privateClient.parseResetMs('0')).toBe(0);

    expect(privateClient.parseCombinedRateLimitHeader('r=3; t=2')).toEqual({
      remaining: 3,
      resetMs: 2000,
    });
    expect(privateClient.parseCombinedRateLimitHeader('t=2')).toEqual({
      remaining: undefined,
      resetMs: 2000,
    });
    expect(privateClient.parseCombinedRateLimitHeader('r=5')).toEqual({
      remaining: 5,
      resetMs: undefined,
    });
    expect(privateClient.parseCombinedRateLimitHeader(undefined)).toEqual({});

    expect(privateClient.resolveRateLimitKey('not-a-url')).toBe('unknown');
    expect(privateClient.resolveRateLimitKey('/still-not-a-url')).toBe(
      'unknown',
    );
    expect(privateClient.resolveRateLimitKey(`${baseUrl}/`)).toBe(baseUrl);

    const privateApplyClient = client as unknown as {
      applyServerRateLimitHints: (
        url: string,
        headers: Record<string, unknown> | undefined,
        statusCode?: number,
      ) => void;
    };
    expect(() => {
      privateApplyClient.applyServerRateLimitHints(
        `${baseUrl}/no-headers`,
        undefined,
      );
    }).not.toThrow();
  });

  test('should exercise private cooldown and rate-limit helper branches', async () => {
    const allowRateLimitStoreStub = {
      async canProceed() {
        return true;
      },
      async record() {},
      async getStatus() {
        return { remaining: 1, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 0;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: {
        store: allowRateLimitStoreStub,
        throw: false,
        maxWaitTime: 50,
      },
    });

    const privateClient = client as unknown as {
      serverCooldowns: Map<string, number>;
      resolveRateLimitKey: (url: string) => string;
      enforceServerCooldown: (
        url: string,
        signal?: AbortSignal,
      ) => Promise<void>;
      enforceStoreRateLimit: (
        resource: string,
        priority: 'user' | 'background',
        signal?: AbortSignal,
      ) => Promise<boolean>;
    };

    const scope = privateClient.resolveRateLimitKey(baseUrl);
    privateClient.serverCooldowns.set(scope, Date.now() + 1);
    await expect(
      privateClient.enforceServerCooldown(`${baseUrl}/cooldown-wait`),
    ).resolves.toBeUndefined();

    await expect(
      privateClient.enforceStoreRateLimit('items', 'background'),
    ).resolves.toBe(false);
  });

  test('should support non-aborted signals during rate-limit wait', async () => {
    let checks = 0;
    const rateLimitStoreStub = {
      async canProceed() {
        checks += 1;
        return checks > 1;
      },
      async record() {},
      async getStatus() {
        return { remaining: 0, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 1;
      },
    } as const;

    mockHttp(baseUrl).get('/signal-wait').reply(200, { ok: true });

    const client = new HttpClient({
      name: 'test',
      rateLimit: { store: rateLimitStoreStub, throw: false, maxWaitTime: 100 },
    });

    const controller = new AbortController();
    const result = await client.get<{ ok: boolean }>(`${baseUrl}/signal-wait`, {
      signal: controller.signal,
    });

    expect(result.ok).toBe(true);
  });

  test('should use atomic acquire when rate-limit store provides it', async () => {
    mockHttp(baseUrl).get('/atomic-acquire').reply(200, { ok: true });

    const acquireStore = {
      async canProceed() {
        return true;
      },
      async acquire() {
        return true;
      },
      async record() {},
      async getStatus() {
        return { remaining: 1, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 0;
      },
    } as const;

    const client = new HttpClient({
      name: 'test',
      rateLimit: { store: acquireStore, throw: false },
    });

    const result = await client.get<{ ok: boolean }>(
      `${baseUrl}/atomic-acquire`,
    );
    expect(result.ok).toBe(true);
  });

  test('should exercise remaining private rate-limit edge branches', async () => {
    const allowRateLimitStoreStub = {
      async canProceed() {
        return true;
      },
      async record() {},
      async getStatus() {
        return { remaining: 1, resetTime: new Date(), limit: 60 };
      },
      async reset() {},
      async getWaitTime() {
        return 0;
      },
    } as const;

    const strictClient = new HttpClient({
      name: 'test',
      rateLimit: { store: allowRateLimitStoreStub, throw: true },
    });

    const strictPrivate = strictClient as unknown as {
      enforceStoreRateLimit: (
        resource: string,
        priority: 'user' | 'background',
      ) => Promise<boolean>;
    };

    await expect(
      strictPrivate.enforceStoreRateLimit('items', 'user'),
    ).resolves.toBe(false);

    const waitingClient = new HttpClient({
      name: 'test',
      rateLimit: { throw: false, maxWaitTime: 0 },
    });

    const waitingPrivate = waitingClient as unknown as {
      serverCooldowns: Map<string, number>;
      resolveRateLimitKey: (url: string) => string;
      enforceServerCooldown: (url: string) => Promise<void>;
    };

    const scope = waitingPrivate.resolveRateLimitKey(baseUrl);
    waitingPrivate.serverCooldowns.set(scope, Date.now() + 50);

    await expect(
      waitingPrivate.enforceServerCooldown(`${baseUrl}/max-wait-exceeded`),
    ).rejects.toThrow(/maxWaitTime/);
  });

  describe('cache header support', () => {
    function makeCacheStore() {
      const store = new Map<string, { value: unknown; ttl: number }>();
      return {
        async get(hash: string) {
          const entry = store.get(hash);
          return entry?.value;
        },
        async set(hash: string, value: unknown, ttl: number) {
          store.set(hash, { value, ttl });
        },
        async setWithTags(
          hash: string,
          value: unknown,
          ttl: number,
          _tags: Array<string>,
        ) {
          store.set(hash, { value, ttl });
        },
        async invalidateByTag(_tag: string) {
          return 0;
        },
        async invalidateByTags(_tags: Array<string>) {
          return 0;
        },
        async delete(hash: string) {
          store.delete(hash);
        },
        async clear() {
          store.clear();
        },
        _store: store,
      };
    }

    test('respects max-age and stores CacheEntry envelope', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl)
        .get('/data')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=60' });

      await client.get(`${baseUrl}/data`);

      const hash = hashRequest(`${baseUrl}/data`, {});
      const stored = await cache.get(hash);
      expect(isCacheEntry(stored)).toBe(true);
      expect((stored as CacheEntry).value).toEqual({ id: 1 });
    });

    test('returns fresh cached entry without network request', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/fresh')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=3600' });

      const result1 = await client.get(`${baseUrl}/fresh`);
      // No second fixture — an unexpected fetch will throw
      const result2 = await client.get(`${baseUrl}/fresh`);

      expect(result1).toEqual({ id: 1 });
      expect(result2).toEqual({ id: 1 });
    });

    test('does not cache when no-store is set', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl)
        .get('/no-store')
        .reply(200, { id: 1 }, { 'Cache-Control': 'no-store' });

      await client.get(`${baseUrl}/no-store`);

      const hash = hashRequest(`${baseUrl}/no-store`, {});
      expect(await cache.get(hash)).toBeUndefined();
    });

    test('caches despite no-store when ignoreNoStore is true', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { ignoreNoStore: true },
        },
      });

      mockHttp(baseUrl)
        .get('/ignore-no-store')
        .reply(200, { id: 1 }, { 'Cache-Control': 'no-store, max-age=60' });

      await client.get(`${baseUrl}/ignore-no-store`);

      const hash = hashRequest(`${baseUrl}/ignore-no-store`, {});
      const stored = await cache.get(hash);
      expect(isCacheEntry(stored)).toBe(true);
    });

    test('sends conditional request with If-None-Match for stale entry', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/etag-data')
        .reply(
          200,
          { id: 1 },
          { 'Cache-Control': 'max-age=1', ETag: '"abc123"' },
        );

      await client.get(`${baseUrl}/etag-data`);

      // Advance past freshness
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/etag-data')
        .matchHeader('If-None-Match', '"abc123"')
        .reply(304, '', { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/etag-data`);
      expect(result).toEqual({ id: 1 });
    });

    test('sends conditional request with If-Modified-Since for stale entry', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl).get('/lm-data').reply(
        200,
        { id: 2 },
        {
          'Cache-Control': 'max-age=1',
          'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
        },
      );

      await client.get(`${baseUrl}/lm-data`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/lm-data')
        .matchHeader('If-Modified-Since', 'Mon, 01 Jan 2024 00:00:00 GMT')
        .reply(304, '', { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/lm-data`);
      expect(result).toEqual({ id: 2 });
    });

    test('re-fetches when stale entry has no validators', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      // No ETag or Last-Modified
      mockHttp(baseUrl)
        .get('/no-validators')
        .reply(200, { v: 1 }, { 'Cache-Control': 'max-age=1' });

      await client.get(`${baseUrl}/no-validators`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/no-validators')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/no-validators`);
      expect(result).toEqual({ v: 2 });
    });

    test('returns stale value immediately for stale-while-revalidate', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl).get('/swr').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"swr1"',
        },
      );

      await client.get(`${baseUrl}/swr`);

      // Advance past freshness but within SWR window
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      // Background revalidation will happen
      mockHttp(baseUrl)
        .get('/swr')
        .matchHeader('If-None-Match', '"swr1"')
        .reply(304, '', { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/swr`);
      expect(result).toEqual({ v: 1 }); // Stale value returned immediately

      await client.flushRevalidations();
    });

    test('background revalidation updates cache on 200', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl).get('/swr-200').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"old"',
        },
      );

      await client.get(`${baseUrl}/swr-200`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/swr-200')
        .reply(
          200,
          { v: 2 },
          { 'Cache-Control': 'max-age=300', ETag: '"new"' },
        );

      await client.get(`${baseUrl}/swr-200`);
      await client.flushRevalidations();

      // Cache should now have the new value
      const hash = hashRequest(`${baseUrl}/swr-200`, {});
      const stored = (await cache.get(hash)) as CacheEntry;
      expect(stored.value).toEqual({ v: 2 });
    });

    test('background revalidation sends If-Modified-Since and applies responseTransformer', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
        responseTransformer: (data: unknown) => {
          const obj = data as Record<string, unknown>;
          return { transformed: obj['v'] };
        },
      });

      mockHttp(baseUrl).get('/swr-lm').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          'Last-Modified': 'Mon, 01 Jan 2024 00:00:00 GMT',
        },
      );

      await client.get(`${baseUrl}/swr-lm`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/swr-lm')
        .matchHeader('If-Modified-Since', 'Mon, 01 Jan 2024 00:00:00 GMT')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=300' });

      await client.get(`${baseUrl}/swr-lm`);
      await client.flushRevalidations();

      const hash = hashRequest(`${baseUrl}/swr-lm`, {});
      const stored = (await cache.get(hash)) as CacheEntry;
      expect(stored.value).toEqual({ transformed: 2 });
    });

    test('background revalidation applies responseHandler on 200', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
        responseHandler: (data: unknown) => {
          const obj = data as Record<string, unknown>;
          return { handled: obj['v'] };
        },
      });

      mockHttp(baseUrl).get('/swr-handler').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"h1"',
        },
      );

      await client.get(`${baseUrl}/swr-handler`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/swr-handler')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=300', ETag: '"h2"' });

      await client.get(`${baseUrl}/swr-handler`);
      await client.flushRevalidations();

      const hash = hashRequest(`${baseUrl}/swr-handler`, {});
      const stored = (await cache.get(hash)) as CacheEntry;
      expect(stored.value).toEqual({ handled: 2 });
    });

    test('background revalidation swallows errors silently', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl).get('/swr-fail').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"e1"',
        },
      );

      await client.get(`${baseUrl}/swr-fail`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl).get('/swr-fail').replyWithError('Network error');

      const result = await client.get(`${baseUrl}/swr-fail`);
      expect(result).toEqual({ v: 1 });

      // Should not throw
      await client.flushRevalidations();
    });

    test('serves stale on 5xx when stale-if-error is set', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/sie')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=1, stale-if-error=300' },
        );

      await client.get(`${baseUrl}/sie`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl).get('/sie').reply(500, { message: 'Server error' });

      const result = await client.get(`${baseUrl}/sie`);
      expect(result).toEqual({ v: 1 });
    });

    test('serves stale on network failure when stale-if-error is set', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/sie-net')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=1, stale-if-error=300' },
        );

      await client.get(`${baseUrl}/sie-net`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      // Real fetch throws TypeError on network failures.
      // The fixture's replyWithError creates a regular Error, so we mock fetch directly.
      const originalFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new TypeError('fetch failed'),
      );

      try {
        const result = await client.get(`${baseUrl}/sie-net`);
        expect(result).toEqual({ v: 1 });
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    test('no-cache forces revalidation', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/no-cache')
        .reply(200, { v: 1 }, { 'Cache-Control': 'no-cache', ETag: '"nc1"' });

      await client.get(`${baseUrl}/no-cache`);

      // Even though entry is "fresh", no-cache forces revalidation
      mockHttp(baseUrl)
        .get('/no-cache')
        .matchHeader('If-None-Match', '"nc1"')
        .reply(304, '', { 'Cache-Control': 'no-cache', ETag: '"nc1"' });

      const result = await client.get(`${baseUrl}/no-cache`);
      expect(result).toEqual({ v: 1 });
    });

    test('ignoreNoCache skips revalidation', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, overrides: { ignoreNoCache: true } },
      });

      mockHttp(baseUrl)
        .get('/ignore-no-cache')
        .reply(200, { v: 1 }, { 'Cache-Control': 'no-cache, max-age=3600' });

      await client.get(`${baseUrl}/ignore-no-cache`);

      // No second fixture — should return cached value without fetching
      const result = await client.get(`${baseUrl}/ignore-no-cache`);
      expect(result).toEqual({ v: 1 });
    });

    test('clamps TTL with minimumTTL', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { minimumTTL: 300 },
        },
      });

      mockHttp(baseUrl)
        .get('/min-ttl')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=10' });

      await client.get(`${baseUrl}/min-ttl`);

      const hash = hashRequest(`${baseUrl}/min-ttl`, {});
      const entry = cache._store.get(hash);
      expect(entry?.ttl).toBe(300);
    });

    test('clamps TTL with maximumTTL', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { maximumTTL: 60 },
        },
      });

      mockHttp(baseUrl)
        .get('/max-ttl')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=3600' });

      await client.get(`${baseUrl}/max-ttl`);

      const hash = hashRequest(`${baseUrl}/max-ttl`, {});
      const entry = cache._store.get(hash);
      expect(entry?.ttl).toBe(60);
    });

    test('304 response completes dedup for waiting callers', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      let dedupCompleted = false;
      const dedupeStub = {
        async waitFor() {
          return undefined;
        },
        async register() {
          return 'job-1';
        },
        async complete() {
          dedupCompleted = true;
        },
        async fail() {},
        async isInProgress() {
          return true;
        },
      } as const;

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache },
        dedupe: dedupeStub,
      });

      mockHttp(baseUrl)
        .get('/304-dedup')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=1', ETag: '"d1"' });

      await client.get(`${baseUrl}/304-dedup`);
      dedupCompleted = false;

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/304-dedup')
        .reply(304, '', { 'Cache-Control': 'max-age=60' });

      await client.get(`${baseUrl}/304-dedup`);
      expect(dedupCompleted).toBe(true);
    });

    test('must-revalidate forces revalidation when stale', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl).get('/must-reval').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, must-revalidate',
          ETag: '"mr1"',
        },
      );

      await client.get(`${baseUrl}/must-reval`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/must-reval')
        .matchHeader('If-None-Match', '"mr1"')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/must-reval`);
      expect(result).toEqual({ v: 2 });
    });

    test('stale-if-error does not swallow 4xx errors', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/sie-4xx')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=1, stale-if-error=300' },
        );

      await client.get(`${baseUrl}/sie-4xx`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl).get('/sie-4xx').reply(404);

      await expect(client.get(`${baseUrl}/sie-4xx`)).rejects.toThrow(
        HttpClientError,
      );
    });

    test('applies responseTransformer to cached responses', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache },
        responseTransformer: (data: unknown) => {
          const obj = data as Record<string, unknown>;
          return { transformed: obj['raw'] };
        },
      });

      mockHttp(baseUrl)
        .get('/transform-cache')
        .reply(200, { raw: 'value' }, { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/transform-cache`);
      expect(result).toEqual({ transformed: 'value' });

      // Cached value should also be transformed
      const result2 = await client.get(`${baseUrl}/transform-cache`);
      expect(result2).toEqual({ transformed: 'value' });
    });

    test('clampTTL applies both min and max', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { minimumTTL: 100, maximumTTL: 200 },
        },
      });

      // TTL of 50 should be clamped to 100 (minimum)
      mockHttp(baseUrl)
        .get('/clamp-min')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=50' });

      await client.get(`${baseUrl}/clamp-min`);
      const hash1 = hashRequest(`${baseUrl}/clamp-min`, {});
      expect(cache._store.get(hash1)?.ttl).toBe(100);

      // TTL of 500 should be clamped to 200 (maximum)
      mockHttp(baseUrl)
        .get('/clamp-max')
        .reply(200, { id: 2 }, { 'Cache-Control': 'max-age=500' });

      await client.get(`${baseUrl}/clamp-max`);
      const hash2 = hashRequest(`${baseUrl}/clamp-max`, {});
      expect(cache._store.get(hash2)?.ttl).toBe(200);
    });

    test('uses cacheTTL when no cache headers present', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true, ttl: 900 },
      });

      mockHttp(baseUrl).get('/no-headers').reply(200, { id: 1 });

      await client.get(`${baseUrl}/no-headers`);

      const hash = hashRequest(`${baseUrl}/no-headers`, {});
      expect(cache._store.get(hash)?.ttl).toBe(900);
    });

    test('flushRevalidations resolves when no pending revalidations', async () => {
      const client = new HttpClient({ name: 'test' });
      await expect(client.flushRevalidations()).resolves.toBeUndefined();
    });

    test('stale-if-error completes dedupe on fallback', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      let dedupCompleted = false;
      const dedupeStub = {
        async waitFor() {
          return undefined;
        },
        async register() {
          return 'job-1';
        },
        async complete() {
          dedupCompleted = true;
        },
        async fail() {},
        async isInProgress() {
          return true;
        },
      } as const;

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache },
        dedupe: dedupeStub,
      });

      mockHttp(baseUrl)
        .get('/sie-dedup')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=1, stale-if-error=300' },
        );

      await client.get(`${baseUrl}/sie-dedup`);
      dedupCompleted = false;

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/sie-dedup')
        .reply(500, { message: 'Server error' });

      const result = await client.get(`${baseUrl}/sie-dedup`);
      expect(result).toEqual({ v: 1 });
      expect(dedupCompleted).toBe(true);
    });

    test('isServerErrorOrNetworkFailure helper covers branches', () => {
      const client = new HttpClient({ name: 'test' }) as unknown as {
        isServerErrorOrNetworkFailure: (error: unknown) => boolean;
      };

      expect(
        client.isServerErrorOrNetworkFailure({
          url: `${baseUrl}/err`,
          response: { status: 500 },
        }),
      ).toBe(true);
      expect(
        client.isServerErrorOrNetworkFailure({
          url: `${baseUrl}/err`,
          response: { status: 503 },
        }),
      ).toBe(true);
      expect(
        client.isServerErrorOrNetworkFailure({
          url: `${baseUrl}/err`,
          response: { status: 400 },
        }),
      ).toBe(false);
      expect(
        client.isServerErrorOrNetworkFailure(new TypeError('fetch failed')),
      ).toBe(false);
      expect(client.isServerErrorOrNetworkFailure(new Error('other'))).toBe(
        false,
      );
      expect(client.isServerErrorOrNetworkFailure('string error')).toBe(false);
      expect(
        client.isServerErrorOrNetworkFailure({
          url: `${baseUrl}/err`,
          response: { status: 'not-a-number' },
        }),
      ).toBe(false);
      // Missing url field — should not match HttpErrorContext
      expect(
        client.isServerErrorOrNetworkFailure({
          response: { status: 500 },
        }),
      ).toBe(false);
    });

    test('Vary match returns cached value', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/vary-match')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=3600', Vary: 'Accept' },
        );

      await client.get(`${baseUrl}/vary-match`, {
        headers: { accept: 'application/json' },
      });

      // Same Accept header — should return cached value without network request
      const result = await client.get(`${baseUrl}/vary-match`, {
        headers: { accept: 'application/json' },
      });
      expect(result).toEqual({ v: 1 });
    });

    test('Vary mismatch treats as cache miss', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/vary-miss')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=3600', Vary: 'Accept' },
        );

      await client.get(`${baseUrl}/vary-miss`, {
        headers: { accept: 'application/json' },
      });

      // Different Accept header — should re-fetch
      mockHttp(baseUrl)
        .get('/vary-miss')
        .reply(
          200,
          { v: 2 },
          { 'Cache-Control': 'max-age=3600', Vary: 'Accept' },
        );

      const result = await client.get(`${baseUrl}/vary-miss`, {
        headers: { accept: 'text/html' },
      });
      expect(result).toEqual({ v: 2 });
    });

    test('Vary: * always misses', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/vary-star')
        .reply(200, { v: 1 }, { 'Cache-Control': 'max-age=3600', Vary: '*' });

      await client.get(`${baseUrl}/vary-star`, {
        headers: { accept: 'application/json' },
      });

      // Even with identical headers, Vary: * always re-fetches
      mockHttp(baseUrl)
        .get('/vary-star')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=3600', Vary: '*' });

      const result = await client.get(`${baseUrl}/vary-star`, {
        headers: { accept: 'application/json' },
      });
      expect(result).toEqual({ v: 2 });
    });

    test('user headers are sent with fetch', async () => {
      const client = new HttpClient({ name: 'test' });

      mockHttp(baseUrl)
        .get('/custom-headers')
        .matchHeader('x-custom', 'hello')
        .reply(200, { ok: true });

      const result = await client.get(`${baseUrl}/custom-headers`, {
        headers: { 'x-custom': 'hello' },
      });
      expect(result).toEqual({ ok: true });
    });

    test('user headers merged with conditional headers on revalidation', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/merge-headers')
        .reply(200, { v: 1 }, { 'Cache-Control': 'max-age=1', ETag: '"e1"' });

      await client.get(`${baseUrl}/merge-headers`, {
        headers: { 'x-api-key': 'secret' },
      });

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      // Should send both user header and conditional header
      mockHttp(baseUrl)
        .get('/merge-headers')
        .matchHeader('x-api-key', 'secret')
        .matchHeader('If-None-Match', '"e1"')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=60' });

      const result = await client.get(`${baseUrl}/merge-headers`, {
        headers: { 'x-api-key': 'secret' },
      });
      expect(result).toEqual({ v: 2 });
    });

    test('background revalidation sends user headers', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl).get('/swr-headers').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"s1"',
        },
      );

      await client.get(`${baseUrl}/swr-headers`, {
        headers: { 'x-token': 'abc' },
      });

      vi.spyOn(Date, 'now').mockReturnValue(now + 2000);

      // Background revalidation should include user headers
      mockHttp(baseUrl)
        .get('/swr-headers')
        .matchHeader('x-token', 'abc')
        .matchHeader('If-None-Match', '"s1"')
        .reply(
          200,
          { v: 2 },
          { 'Cache-Control': 'max-age=60', Vary: 'X-Token' },
        );

      // SWR returns stale value immediately
      const result = await client.get(`${baseUrl}/swr-headers`, {
        headers: { 'x-token': 'abc' },
      });
      expect(result).toEqual({ v: 1 });

      await client.flushRevalidations();

      // After revalidation, cache should have updated value with Vary match
      const result2 = await client.get(`${baseUrl}/swr-headers`, {
        headers: { 'x-token': 'abc' },
      });
      expect(result2).toEqual({ v: 2 });
    });
  });

  describe('fetchFn', () => {
    test('uses custom fetchFn instead of globalThis.fetch', async () => {
      const mockResponse = new Response(JSON.stringify({ custom: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });

      const customFetch = vi.fn().mockResolvedValue(mockResponse);
      const client = new HttpClient({ name: 'test', fetchFn: customFetch });

      const result = await client.get<{ custom: boolean }>(
        `${baseUrl}/custom-fetch`,
      );

      expect(result).toEqual({ custom: true });
      expect(customFetch).toHaveBeenCalledWith(
        `${baseUrl}/custom-fetch`,
        expect.objectContaining({}),
      );
    });

    test('falls back to globalThis.fetch when fetchFn is not provided', async () => {
      mockHttp(baseUrl).get('/default-fetch').reply(200, { default: true });

      const client = new HttpClient({ name: 'test' });
      const result = await client.get<{ default: boolean }>(
        `${baseUrl}/default-fetch`,
      );

      expect(result).toEqual({ default: true });
    });

    test('fetchFn receives correct URL and init', async () => {
      let capturedUrl: string | undefined;
      let capturedInit: RequestInit | undefined;

      const customFetch = vi
        .fn()
        .mockImplementation((url: string, init?: RequestInit) => {
          capturedUrl = url;
          capturedInit = init;
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        });

      const client = new HttpClient({ name: 'test', fetchFn: customFetch });
      await client.get(`${baseUrl}/check-args`, {
        headers: { 'x-test': 'value' },
      });

      expect(capturedUrl).toBe(`${baseUrl}/check-args`);
      expect(new Headers(capturedInit?.headers).get('x-test')).toBe('value');
    });

    test('fetchFn errors propagate correctly', async () => {
      const customFetch = vi
        .fn()
        .mockRejectedValue(new Error('Custom fetch failed'));

      const client = new HttpClient({ name: 'test', fetchFn: customFetch });

      await expect(client.get(`${baseUrl}/fetch-error`)).rejects.toThrow(
        'Custom fetch failed',
      );
    });
  });

  describe('requestInterceptor', () => {
    test('interceptor can add headers', async () => {
      mockHttp(baseUrl)
        .get('/intercepted')
        .matchHeader('Authorization', 'Bearer token123')
        .reply(200, { authed: true });

      const client = new HttpClient({
        name: 'test',
        requestInterceptor: (_url, init) => {
          const headers = new Headers(init.headers);
          headers.set('Authorization', 'Bearer token123');
          return { ...init, headers };
        },
      });

      const result = await client.get<{ authed: boolean }>(
        `${baseUrl}/intercepted`,
      );
      expect(result).toEqual({ authed: true });
    });

    test('interceptor can modify existing init properties', async () => {
      let capturedInit: RequestInit | undefined;

      const customFetch = vi
        .fn()
        .mockImplementation((_url: string, init?: RequestInit) => {
          capturedInit = init;
          return Promise.resolve(
            new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        });

      const client = new HttpClient({
        name: 'test',
        fetchFn: customFetch,
        requestInterceptor: (_url, init) => ({
          ...init,
          cache: 'no-store' as RequestCache,
        }),
      });

      await client.get(`${baseUrl}/modified-init`);
      expect(capturedInit?.cache).toBe('no-store');
    });

    test('async interceptor is awaited', async () => {
      mockHttp(baseUrl)
        .get('/async-intercepted')
        .matchHeader('X-Async', 'resolved')
        .reply(200, { ok: true });

      const client = new HttpClient({
        name: 'test',
        requestInterceptor: async (_url, init) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const headers = new Headers(init.headers);
          headers.set('X-Async', 'resolved');
          return { ...init, headers };
        },
      });

      const result = await client.get<{ ok: boolean }>(
        `${baseUrl}/async-intercepted`,
      );
      expect(result).toEqual({ ok: true });
    });

    test('no interceptor does not affect default path', async () => {
      mockHttp(baseUrl).get('/no-interceptor').reply(200, { ok: true });

      const client = new HttpClient({ name: 'test' });
      const result = await client.get<{ ok: boolean }>(
        `${baseUrl}/no-interceptor`,
      );
      expect(result).toEqual({ ok: true });
    });

    test('interceptor errors propagate correctly', async () => {
      const client = new HttpClient({
        name: 'test',
        requestInterceptor: () => {
          throw new Error('Interceptor failed');
        },
      });

      await expect(client.get(`${baseUrl}/interceptor-error`)).rejects.toThrow(
        'Interceptor failed',
      );
    });
  });

  describe('responseInterceptor', () => {
    test('interceptor receives the raw Response and URL', async () => {
      let capturedUrl: string | undefined;
      let capturedStatus: number | undefined;

      mockHttp(baseUrl).get('/response-intercepted').reply(200, { v: 1 });

      const client = new HttpClient({
        name: 'test',
        responseInterceptor: (response, url) => {
          capturedUrl = url;
          capturedStatus = response.status;
          return response;
        },
      });

      await client.get(`${baseUrl}/response-intercepted`);
      expect(capturedUrl).toBe(`${baseUrl}/response-intercepted`);
      expect(capturedStatus).toBe(200);
    });

    test('interceptor can replace the Response', async () => {
      mockHttp(baseUrl).get('/replace-response').reply(200, { original: true });

      const client = new HttpClient({
        name: 'test',
        responseInterceptor: () => {
          return new Response(JSON.stringify({ replaced: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        },
      });

      const result = await client.get<{ replaced: boolean }>(
        `${baseUrl}/replace-response`,
      );
      expect(result).toEqual({ replaced: true });
    });

    test('async interceptor is awaited', async () => {
      mockHttp(baseUrl).get('/async-response').reply(200, { v: 1 });

      const client = new HttpClient({
        name: 'test',
        responseInterceptor: async (response) => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          return response;
        },
      });

      const result = await client.get<{ v: number }>(
        `${baseUrl}/async-response`,
      );
      expect(result).toEqual({ v: 1 });
    });

    test('no interceptor does not affect default path', async () => {
      mockHttp(baseUrl)
        .get('/no-response-interceptor')
        .reply(200, { ok: true });

      const client = new HttpClient({ name: 'test' });
      const result = await client.get<{ ok: boolean }>(
        `${baseUrl}/no-response-interceptor`,
      );
      expect(result).toEqual({ ok: true });
    });

    test('interceptor errors propagate correctly', async () => {
      mockHttp(baseUrl)
        .get('/response-interceptor-error')
        .reply(200, { ok: true });

      const client = new HttpClient({
        name: 'test',
        responseInterceptor: () => {
          throw new Error('Response interceptor failed');
        },
      });

      await expect(
        client.get(`${baseUrl}/response-interceptor-error`),
      ).rejects.toThrow('Response interceptor failed');
    });

    test('interceptor runs before responseTransformer', async () => {
      const callOrder: Array<string> = [];

      mockHttp(baseUrl).get('/order-check').reply(200, { v: 1 });

      const client = new HttpClient({
        name: 'test',
        responseInterceptor: (response) => {
          callOrder.push('responseInterceptor');
          return response;
        },
        responseTransformer: (data) => {
          callOrder.push('responseTransformer');
          return data;
        },
      });

      await client.get(`${baseUrl}/order-check`);
      expect(callOrder).toEqual(['responseInterceptor', 'responseTransformer']);
    });
  });

  describe('interceptor integration', () => {
    test('requestInterceptor + responseInterceptor work together', async () => {
      mockHttp(baseUrl)
        .get('/both-interceptors')
        .matchHeader('X-Request', 'added')
        .reply(200, { v: 1 });

      let responseIntercepted = false;

      const client = new HttpClient({
        name: 'test',
        requestInterceptor: (_url, init) => {
          const headers = new Headers(init.headers);
          headers.set('X-Request', 'added');
          return { ...init, headers };
        },
        responseInterceptor: (response) => {
          responseIntercepted = true;
          return response;
        },
      });

      const result = await client.get<{ v: number }>(
        `${baseUrl}/both-interceptors`,
      );
      expect(result).toEqual({ v: 1 });
      expect(responseIntercepted).toBe(true);
    });

    test('fetchFn + interceptors compose correctly', async () => {
      const callOrder: Array<string> = [];

      const customFetch = vi
        .fn()
        .mockImplementation((_url: string, _init?: RequestInit) => {
          callOrder.push('fetchFn');
          return Promise.resolve(
            new Response(JSON.stringify({ v: 1 }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        });

      const client = new HttpClient({
        name: 'test',
        fetchFn: customFetch,
        requestInterceptor: (_url, init) => {
          callOrder.push('requestInterceptor');
          return init;
        },
        responseInterceptor: (response) => {
          callOrder.push('responseInterceptor');
          return response;
        },
      });

      await client.get(`${baseUrl}/composed`);
      expect(callOrder).toEqual([
        'requestInterceptor',
        'fetchFn',
        'responseInterceptor',
      ]);
    });

    test('cached responses skip fetch and interceptors', async () => {
      const freshEntry: CacheEntry = {
        __cacheEntry: true,
        value: { cached: true },
        metadata: {
          cacheControl: {
            noCache: false,
            noStore: false,
            mustRevalidate: false,
            proxyRevalidate: false,
            public: false,
            private: false,
            immutable: false,
            maxAge: 3600,
          },
          responseDate: Date.now(),
          storedAt: Date.now(),
          ageHeader: 0,
          statusCode: 200,
        },
      };

      const cacheStoreStub = {
        async setWithTags() {},
        async invalidateByTag() {
          return 0;
        },
        async invalidateByTags() {
          return 0;
        },
        async get() {
          return freshEntry;
        },
        async set() {},
        async delete() {},
        async clear() {},
      } as const;

      const fetchFn = vi.fn();
      const requestInterceptor = vi.fn();
      const responseInterceptor = vi.fn();

      const client = new HttpClient({
        name: 'test',
        cache: { store: cacheStoreStub },
        fetchFn,
        requestInterceptor,
        responseInterceptor,
      });

      const result = await client.get<{ cached: boolean }>(
        `${baseUrl}/cached-skip`,
      );
      expect(result).toEqual({ cached: true });
      expect(fetchFn).not.toHaveBeenCalled();
      expect(requestInterceptor).not.toHaveBeenCalled();
      expect(responseInterceptor).not.toHaveBeenCalled();
    });

    test('interceptors apply during background revalidation', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const callOrder: Array<string> = [];

      function makeCacheStore() {
        const store = new Map<string, { value: unknown; ttl: number }>();
        return {
          async setWithTags() {},
          async invalidateByTag() {
            return 0;
          },
          async invalidateByTags() {
            return 0;
          },
          async get(hash: string) {
            return store.get(hash)?.value;
          },
          async set(hash: string, value: unknown, ttl: number) {
            store.set(hash, { value, ttl });
          },
          async delete(hash: string) {
            store.delete(hash);
          },
          async clear() {
            store.clear();
          },
        };
      }

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache },
        requestInterceptor: (_url, init) => {
          callOrder.push('requestInterceptor');
          return init;
        },
        responseInterceptor: (response) => {
          callOrder.push('responseInterceptor');
          return response;
        },
      });

      mockHttp(baseUrl).get('/swr-interceptors').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"i1"',
        },
      );

      await client.get(`${baseUrl}/swr-interceptors`);
      callOrder.length = 0; // Reset after initial fetch

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      mockHttp(baseUrl)
        .get('/swr-interceptors')
        .reply(200, { v: 2 }, { 'Cache-Control': 'max-age=60', ETag: '"i2"' });

      await client.get(`${baseUrl}/swr-interceptors`);
      await client.flushRevalidations();

      expect(callOrder).toEqual(['requestInterceptor', 'responseInterceptor']);
    });

    test('fetchFn is used during background revalidation', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      let bgFetchCalled = false;

      function makeCacheStore() {
        const store = new Map<string, { value: unknown; ttl: number }>();
        return {
          async setWithTags() {},
          async invalidateByTag() {
            return 0;
          },
          async invalidateByTags() {
            return 0;
          },
          async get(hash: string) {
            return store.get(hash)?.value;
          },
          async set(hash: string, value: unknown, ttl: number) {
            store.set(hash, { value, ttl });
          },
          async delete(hash: string) {
            store.delete(hash);
          },
          async clear() {
            store.clear();
          },
        };
      }

      const cache = makeCacheStore();

      // Use an HTTP fixture for the initial request, then a custom fetchFn for bg revalidation
      let fetchCallCount = 0;
      const originalFetch = globalThis.fetch;

      const customFetch = vi
        .fn()
        .mockImplementation((url: string, init?: RequestInit) => {
          fetchCallCount += 1;
          if (fetchCallCount === 1) {
            // First call: use the fetch spy (the HTTP fixture will respond)
            return originalFetch(url, init);
          }
          // Second call: background revalidation
          bgFetchCalled = true;
          return Promise.resolve(
            new Response(JSON.stringify({ v: 2 }), {
              status: 200,
              headers: {
                'Content-Type': 'application/json',
                'Cache-Control': 'max-age=60',
              },
            }),
          );
        });

      const client = new HttpClient({
        name: 'test',
        cache: { store: cache },
        fetchFn: customFetch,
      });

      mockHttp(baseUrl).get('/swr-fetchfn').reply(
        200,
        { v: 1 },
        {
          'Cache-Control': 'max-age=1, stale-while-revalidate=120',
          ETag: '"f1"',
        },
      );

      await client.get(`${baseUrl}/swr-fetchfn`);

      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      await client.get(`${baseUrl}/swr-fetchfn`);
      await client.flushRevalidations();

      expect(bgFetchCalled).toBe(true);
    });
  });

  describe('retry', () => {
    describe('basic retry behavior', () => {
      test('retries on 500 and succeeds on next attempt', async () => {
        mockHttp(baseUrl)
          .get('/retry-500')
          .reply(500, { message: 'Internal Server Error' })
          .get('/retry-500')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          retry: { jitter: 'none', baseDelay: 1 },
        });
        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/retry-500`,
        );
        expect(result).toEqual({ ok: true });
      });

      test('retries on 502', async () => {
        mockHttp(baseUrl)
          .get('/retry-502')
          .reply(502, { message: 'Bad Gateway' })
          .get('/retry-502')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          retry: { jitter: 'none', baseDelay: 1 },
        });
        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/retry-502`,
        );
        expect(result).toEqual({ ok: true });
      });

      test('retries on 503', async () => {
        mockHttp(baseUrl)
          .get('/retry-503')
          .reply(
            503,
            { message: 'Service Unavailable' },
            { 'Retry-After': '0' },
          )
          .get('/retry-503')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          retry: { jitter: 'none', baseDelay: 1 },
        });
        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/retry-503`,
        );
        expect(result).toEqual({ ok: true });
      });

      test('retries on 504', async () => {
        mockHttp(baseUrl)
          .get('/retry-504')
          .reply(504, { message: 'Gateway Timeout' })
          .get('/retry-504')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          retry: { jitter: 'none', baseDelay: 1 },
        });
        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/retry-504`,
        );
        expect(result).toEqual({ ok: true });
      });

      test('retries on network TypeError and succeeds', async () => {
        let callCount = 0;
        const retryCalls: Array<{ url: string; attempt: number }> = [];
        const client = new HttpClient({
          name: 'test',
          fetchFn: async () => {
            callCount += 1;
            if (callCount === 1) {
              throw new TypeError('fetch failed');
            }
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          },
          retry: {
            jitter: 'none',
            baseDelay: 1,
            onRetry: (ctx, attempt) => {
              retryCalls.push({ url: ctx.url, attempt });
            },
          },
        });

        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/retry-network`,
        );
        expect(result).toEqual({ ok: true });
        expect(callCount).toBe(2);
        expect(retryCalls).toHaveLength(1);
        expect(retryCalls[0]!.url).toBe(`${baseUrl}/retry-network`);
        expect(retryCalls[0]!.attempt).toBe(1);
      });

      test('retries on 429 and respects Retry-After header', async () => {
        mockHttp(baseUrl)
          .get('/retry-429')
          .reply(429, { message: 'Too many requests' }, { 'Retry-After': '0' })
          .get('/retry-429')
          .reply(200, { ok: true });

        const delays: Array<number> = [];
        const client = new HttpClient({
          name: 'test',
          retry: {
            jitter: 'none',
            baseDelay: 1,
            onRetry: (_ctx, _attempt, delay) => {
              delays.push(delay);
            },
          },
        });

        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/retry-429`,
        );
        expect(result).toEqual({ ok: true });
        expect(delays).toHaveLength(1);
      });
    });

    describe('non-retryable errors', () => {
      test.each([400, 401, 403, 404, 422])(
        'does NOT retry %i status',
        async (status) => {
          mockHttp(baseUrl)
            .get('/no-retry')
            .reply(status, { message: 'Error' });

          const onRetry = vi.fn();
          const client = new HttpClient({
            name: 'test',
            retry: { onRetry, baseDelay: 1 },
          });

          await expect(client.get(`${baseUrl}/no-retry`)).rejects.toThrow(
            HttpClientError,
          );
          expect(onRetry).not.toHaveBeenCalled();
        },
      );

      test('does NOT retry AbortError', async () => {
        const controller = new AbortController();
        controller.abort();

        const client = new HttpClient({
          name: 'test',
          retry: { baseDelay: 1 },
        });

        await expect(
          client.get(`${baseUrl}/abort-retry`, {
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      });
    });

    describe('configuration', () => {
      test('maxRetries honored — gives up after N attempts', async () => {
        mockHttp(baseUrl)
          .get('/max-retries')
          .times(3)
          .reply(500, { message: 'fail' });

        const client = new HttpClient({
          name: 'test',
          retry: { maxRetries: 2, jitter: 'none', baseDelay: 1 },
        });

        await expect(client.get(`${baseUrl}/max-retries`)).rejects.toThrow(
          HttpClientError,
        );
      });

      test('maxRetries: 0 disables retries', async () => {
        mockHttp(baseUrl).get('/no-retries').reply(500, { message: 'fail' });

        const onRetry = vi.fn();
        const client = new HttpClient({
          name: 'test',
          retry: { maxRetries: 0, onRetry },
        });

        await expect(client.get(`${baseUrl}/no-retries`)).rejects.toThrow(
          HttpClientError,
        );
        expect(onRetry).not.toHaveBeenCalled();
      });

      test('constructor-level defaults used when no per-request override', async () => {
        mockHttp(baseUrl)
          .get('/ctor-defaults')
          .reply(500, { message: 'fail' })
          .get('/ctor-defaults')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          retry: { maxRetries: 3, jitter: 'none', baseDelay: 1 },
        });

        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/ctor-defaults`,
        );
        expect(result).toEqual({ ok: true });
      });

      test('per-request override takes precedence over constructor', async () => {
        mockHttp(baseUrl)
          .get('/per-request-override')
          .reply(500, { message: 'fail' });

        const constructorOnRetry = vi.fn();
        const perRequestOnRetry = vi.fn();

        const client = new HttpClient({
          name: 'test',
          retry: {
            maxRetries: 3,
            onRetry: constructorOnRetry,
            jitter: 'none',
            baseDelay: 1,
          },
        });

        await expect(
          client.get(`${baseUrl}/per-request-override`, {
            retry: { maxRetries: 0, onRetry: perRequestOnRetry },
          }),
        ).rejects.toThrow(HttpClientError);

        expect(constructorOnRetry).not.toHaveBeenCalled();
        expect(perRequestOnRetry).not.toHaveBeenCalled();
      });

      test('retry: false on constructor disables globally', async () => {
        mockHttp(baseUrl)
          .get('/global-disabled')
          .reply(500, { message: 'fail' });

        const client = new HttpClient({ name: 'test', retry: false });

        await expect(client.get(`${baseUrl}/global-disabled`)).rejects.toThrow(
          HttpClientError,
        );
      });

      test('retry: false on per-request disables for that call', async () => {
        mockHttp(baseUrl)
          .get('/per-request-disabled')
          .reply(500, { message: 'fail' });

        const client = new HttpClient({
          name: 'test',
          retry: { maxRetries: 3, baseDelay: 1 },
        });

        await expect(
          client.get(`${baseUrl}/per-request-disabled`, { retry: false }),
        ).rejects.toThrow(HttpClientError);
      });

      test('default config when retry: {} provided', async () => {
        mockHttp(baseUrl)
          .get('/default-config')
          .reply(500, { message: 'fail' })
          .get('/default-config')
          .reply(200, { ok: true });

        const delays: Array<number> = [];
        const client = new HttpClient({
          name: 'test',
          retry: {
            onRetry: (_ctx, _attempt, delay) => {
              delays.push(delay);
            },
          },
        });

        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/default-config`,
        );
        expect(result).toEqual({ ok: true });
        // Default baseDelay=1000 with full jitter: delay is 0..1000
        expect(delays[0]).toBeGreaterThanOrEqual(0);
        expect(delays[0]).toBeLessThanOrEqual(1000);
      });
    });

    describe('backoff', () => {
      test('exponential delay increases with jitter: none', async () => {
        mockHttp(baseUrl)
          .get('/backoff')
          .times(4)
          .reply(500, { message: 'fail' })
          .get('/backoff')
          .reply(200, { ok: true });

        const delays: Array<number> = [];
        const client = new HttpClient({
          name: 'test',
          retry: {
            maxRetries: 4,
            baseDelay: 100,
            jitter: 'none',
            onRetry: (_ctx, _attempt, delay) => {
              delays.push(delay);
            },
          },
        });

        await client.get(`${baseUrl}/backoff`);
        // Exponential: 100, 200, 400, 800
        expect(delays).toEqual([100, 200, 400, 800]);
      });

      test('delay capped at maxDelay', async () => {
        mockHttp(baseUrl)
          .get('/max-delay')
          .times(4)
          .reply(500, { message: 'fail' })
          .get('/max-delay')
          .reply(200, { ok: true });

        const delays: Array<number> = [];
        const client = new HttpClient({
          name: 'test',
          retry: {
            maxRetries: 4,
            baseDelay: 100,
            maxDelay: 250,
            jitter: 'none',
            onRetry: (_ctx, _attempt, delay) => {
              delays.push(delay);
            },
          },
        });

        await client.get(`${baseUrl}/max-delay`);
        // 100, 200, 250 (capped), 250 (capped)
        expect(delays).toEqual([100, 200, 250, 250]);
      });

      test('Retry-After header overrides calculated backoff when larger', async () => {
        mockHttp(baseUrl)
          .get('/retry-after-override')
          .reply(429, { message: 'slow down' }, { 'Retry-After': '2' })
          .get('/retry-after-override')
          .reply(200, { ok: true });

        const delays: Array<number> = [];
        const client = new HttpClient({
          name: 'test',
          retry: {
            jitter: 'none',
            baseDelay: 1,
            onRetry: (_ctx, _attempt, delay) => {
              delays.push(delay);
            },
          },
        });

        await client.get(`${baseUrl}/retry-after-override`);
        expect(delays).toHaveLength(1);
        // baseDelay=1 with jitter=none → 1ms, Retry-After=2s → max(1, 2000) = 2000
        expect(delays[0]).toBe(2000);
      });
    });

    describe('callbacks', () => {
      test('onRetry called with correct context, attempt, and delay', async () => {
        mockHttp(baseUrl)
          .get('/on-retry')
          .reply(503, { message: 'unavailable' })
          .get('/on-retry')
          .reply(200, { ok: true });

        const calls: Array<{
          context: { statusCode?: number; url: string };
          attempt: number;
          delay: number;
        }> = [];

        const client = new HttpClient({
          name: 'test',
          retry: {
            jitter: 'none',
            baseDelay: 1,
            onRetry: (context, attempt, delay) => {
              calls.push({
                context: {
                  statusCode: context.statusCode,
                  url: context.url,
                },
                attempt,
                delay,
              });
            },
          },
        });

        await client.get(`${baseUrl}/on-retry`);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.context.statusCode).toBe(503);
        expect(calls[0]!.context.url).toBe(`${baseUrl}/on-retry`);
        expect(calls[0]!.attempt).toBe(1);
        expect(calls[0]!.delay).toBe(1);
      });

      test('retryCondition returning false stops retries', async () => {
        mockHttp(baseUrl)
          .get('/condition-false')
          .reply(500, { message: 'fail' });

        const client = new HttpClient({
          name: 'test',
          retry: {
            baseDelay: 1,
            retryCondition: () => false,
          },
        });

        await expect(client.get(`${baseUrl}/condition-false`)).rejects.toThrow(
          HttpClientError,
        );
      });

      test('retryCondition can make normally non-retryable errors retryable', async () => {
        mockHttp(baseUrl)
          .get('/condition-override')
          .reply(404, { message: 'not found' })
          .get('/condition-override')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          retry: {
            baseDelay: 1,
            jitter: 'none',
            retryCondition: (ctx) => ctx.statusCode === 404,
          },
        });

        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/condition-override`,
        );
        expect(result).toEqual({ ok: true });
      });
    });

    describe('integration', () => {
      test('requestInterceptor runs on each retry attempt', async () => {
        let interceptorCalls = 0;

        mockHttp(baseUrl)
          .get('/interceptor-retry')
          .matchHeader('Authorization', 'Bearer token-1')
          .reply(500, { message: 'fail' })
          .get('/interceptor-retry')
          .matchHeader('Authorization', 'Bearer token-2')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          requestInterceptor: (_url, init) => {
            interceptorCalls += 1;
            const headers = new Headers(init.headers);
            headers.set('Authorization', `Bearer token-${interceptorCalls}`);
            return { ...init, headers };
          },
          retry: { jitter: 'none', baseDelay: 1 },
        });

        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/interceptor-retry`,
        );
        expect(result).toEqual({ ok: true });
        expect(interceptorCalls).toBe(2);
      });

      test('responseInterceptor runs on each retry attempt', async () => {
        let interceptorCalls = 0;

        mockHttp(baseUrl)
          .get('/resp-interceptor-retry')
          .reply(500, { message: 'fail' })
          .get('/resp-interceptor-retry')
          .reply(200, { ok: true });

        const client = new HttpClient({
          name: 'test',
          responseInterceptor: (response) => {
            interceptorCalls += 1;
            return response;
          },
          retry: { jitter: 'none', baseDelay: 1 },
        });

        await client.get(`${baseUrl}/resp-interceptor-retry`);
        expect(interceptorCalls).toBe(2);
      });

      test('stale-if-error fallback after all retries exhausted', async () => {
        const now = Date.now();
        vi.spyOn(Date, 'now').mockReturnValue(now);

        function makeCacheStore() {
          const store = new Map<string, { value: unknown; ttl: number }>();
          return {
            async setWithTags() {},
            async invalidateByTag() {
              return 0;
            },
            async invalidateByTags() {
              return 0;
            },
            async get(hash: string) {
              return store.get(hash)?.value;
            },
            async set(hash: string, value: unknown, ttl: number) {
              store.set(hash, { value, ttl });
            },
            async delete(hash: string) {
              store.delete(hash);
            },
            async clear() {
              store.clear();
            },
          };
        }

        const cache = makeCacheStore();
        const client = new HttpClient({
          name: 'test',
          cache: { store: cache },
          retry: { maxRetries: 2, jitter: 'none', baseDelay: 1 },
        });

        mockHttp(baseUrl)
          .get('/sie-retry')
          .reply(
            200,
            { v: 1 },
            { 'Cache-Control': 'max-age=1, stale-if-error=300' },
          );

        await client.get(`${baseUrl}/sie-retry`);

        vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

        // All retries also return 500
        mockHttp(baseUrl)
          .get('/sie-retry')
          .times(3)
          .reply(500, { message: 'Server error' });

        const result = await client.get(`${baseUrl}/sie-retry`);
        expect(result).toEqual({ v: 1 });
      });

      test('errorHandler receives final error after retries exhausted', async () => {
        mockHttp(baseUrl)
          .get('/error-handler-retry')
          .times(3)
          .reply(500, { message: 'Server error' });

        class CustomError extends Error {
          statusCode: number;
          constructor(message: string, statusCode: number) {
            super(message);
            this.name = 'CustomError';
            this.statusCode = statusCode;
          }
        }

        let errorHandlerCalls = 0;
        const client = new HttpClient({
          name: 'test',
          retry: { maxRetries: 2, jitter: 'none', baseDelay: 1 },
          errorHandler: (ctx) => {
            errorHandlerCalls += 1;
            return new CustomError(ctx.message, ctx.response.status);
          },
        });

        await expect(
          client.get(`${baseUrl}/error-handler-retry`),
        ).rejects.toThrow(CustomError);
        expect(errorHandlerCalls).toBe(1);
      });

      test('AbortSignal cancels retry wait', async () => {
        mockHttp(baseUrl)
          .get('/abort-retry-wait')
          .reply(500, { message: 'fail' });

        const controller = new AbortController();

        const client = new HttpClient({
          name: 'test',
          retry: {
            maxRetries: 3,
            baseDelay: 10_000,
            jitter: 'none',
            onRetry: () => {
              // Abort during the retry delay
              controller.abort();
            },
          },
        });

        await expect(
          client.get(`${baseUrl}/abort-retry-wait`, {
            signal: controller.signal,
          }),
        ).rejects.toMatchObject({ name: 'AbortError' });
      });
    });

    describe('no retry by default', () => {
      test('does not retry when no retry config provided', async () => {
        mockHttp(baseUrl)
          .get('/no-retry-default')
          .reply(500, { message: 'fail' });

        const client = new HttpClient({ name: 'test' });

        await expect(client.get(`${baseUrl}/no-retry-default`)).rejects.toThrow(
          HttpClientError,
        );
      });
    });

    describe('edge cases', () => {
      test('isRetryableRequest returns false for non-TypeError non-HTTP errors', () => {
        const client = new HttpClient({
          name: 'test',
          retry: { baseDelay: 1 },
        }) as unknown as {
          resolveRetryConfig: (perRequest?: object | false) => {
            baseDelay: number;
            maxDelay: number;
            jitter: string;
            maxRetries: number;
          } | null;
          isRetryableRequest: (
            error: Error,
            retryConfig: {
              baseDelay: number;
              maxDelay: number;
              jitter: string;
              maxRetries: number;
            },
            attempt: number,
            url: string,
          ) => { shouldRetry: boolean; context: unknown };
        };

        const retryConfig = client.resolveRetryConfig({})!;
        const result = client.isRetryableRequest(
          new Error('generic error'),
          retryConfig,
          1,
          `${baseUrl}/test`,
        );
        expect(result.shouldRetry).toBe(false);
      });

      test('throws last error when all retries exhausted on network failure', async () => {
        const client = new HttpClient({
          name: 'test',
          fetchFn: async () => {
            throw new TypeError('fetch failed');
          },
          retry: { maxRetries: 2, jitter: 'none', baseDelay: 1 },
        });

        await expect(
          client.get(`${baseUrl}/exhausted-network`),
        ).rejects.toThrow(HttpClientError);
      });
    });
  });

  describe('per-request cache TTL overrides', () => {
    function makeCacheStore() {
      const store = new Map<string, { value: unknown; ttl: number }>();
      return {
        async get(hash: string) {
          const entry = store.get(hash);
          return entry?.value;
        },
        async set(hash: string, value: unknown, ttl: number) {
          store.set(hash, { value, ttl });
        },
        async setWithTags(
          hash: string,
          value: unknown,
          ttl: number,
          _tags: Array<string>,
        ) {
          store.set(hash, { value, ttl });
        },
        async invalidateByTag(_tag: string) {
          return 0;
        },
        async invalidateByTags(_tags: Array<string>) {
          return 0;
        },
        async delete(hash: string) {
          store.delete(hash);
        },
        async clear() {
          store.clear();
        },
        _store: store,
      };
    }

    test('cacheTTL overrides cacheTTL for this request', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true, ttl: 900 },
      });

      mockHttp(baseUrl).get('/per-req-ttl').reply(200, { id: 1 });

      await client.get(`${baseUrl}/per-req-ttl`, { cache: { ttl: 120 } });

      const hash = hashRequest(`${baseUrl}/per-req-ttl`, {});
      expect(cache._store.get(hash)?.ttl).toBe(120);
    });

    test('per-request minimumTTL overrides constructor minimumTTL', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { minimumTTL: 300 },
        },
      });

      mockHttp(baseUrl)
        .get('/pr-min-ttl')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=10' });

      await client.get(`${baseUrl}/pr-min-ttl`, {
        cache: { overrides: { minimumTTL: 50 } },
      });

      const hash = hashRequest(`${baseUrl}/pr-min-ttl`, {});
      // Per-request minimumTTL=50 overrides constructor minimumTTL=300
      // max-age=10 clamped to 50
      expect(cache._store.get(hash)?.ttl).toBe(50);
    });

    test('per-request maximumTTL overrides constructor maximumTTL', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { maximumTTL: 60 },
        },
      });

      mockHttp(baseUrl)
        .get('/pr-max-ttl')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=3600' });

      await client.get(`${baseUrl}/pr-max-ttl`, {
        cache: { overrides: { maximumTTL: 500 } },
      });

      const hash = hashRequest(`${baseUrl}/pr-max-ttl`, {});
      // Per-request maximumTTL=500 overrides constructor maximumTTL=60
      // max-age=3600 clamped to 500
      expect(cache._store.get(hash)?.ttl).toBe(500);
    });

    test('per-request ignoreNoStore forces caching despite no-store', async () => {
      const cache = makeCacheStore();
      // Constructor does NOT set ignoreNoStore
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl)
        .get('/pr-no-store')
        .reply(200, { id: 1 }, { 'Cache-Control': 'no-store, max-age=60' });

      await client.get(`${baseUrl}/pr-no-store`, {
        cache: { overrides: { ignoreNoStore: true } },
      });

      const hash = hashRequest(`${baseUrl}/pr-no-store`, {});
      expect(isCacheEntry(await cache.get(hash))).toBe(true);
    });

    test('per-request ignoreNoCache skips revalidation', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      // Constructor does NOT set ignoreNoCache
      const client = new HttpClient({ name: 'test', cache: { store: cache } });

      mockHttp(baseUrl)
        .get('/pr-no-cache')
        .reply(200, { v: 1 }, { 'Cache-Control': 'no-cache, max-age=3600' });

      await client.get(`${baseUrl}/pr-no-cache`, {
        cache: { overrides: { ignoreNoCache: true } },
      });

      // No second fixture — should return cached value without fetching
      const result = await client.get(`${baseUrl}/pr-no-cache`, {
        cache: { overrides: { ignoreNoCache: true } },
      });
      expect(result).toEqual({ v: 1 });
    });

    test('shallow merge — unspecified per-request fields fall back to constructor', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          overrides: { minimumTTL: 100, maximumTTL: 500 },
        },
      });

      mockHttp(baseUrl)
        .get('/pr-merge')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=10' });

      // Only override maximumTTL; minimumTTL should fall back to constructor (100)
      await client.get(`${baseUrl}/pr-merge`, {
        cache: { overrides: { maximumTTL: 200 } },
      });

      const hash = hashRequest(`${baseUrl}/pr-merge`, {});
      // max-age=10 → clamped to minimumTTL=100 (from constructor), then capped at maximumTTL=200 (from per-request)
      expect(cache._store.get(hash)?.ttl).toBe(100);
    });

    test('per-request cacheTTL applies on 304 refresh path', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true, ttl: 900 },
      });

      mockHttp(baseUrl)
        .get('/pr-304')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=1', ETag: '"v1"' });

      await client.get(`${baseUrl}/pr-304`, { cache: { ttl: 200 } });

      // Advance past freshness
      vi.spyOn(Date, 'now').mockReturnValue(now + 5000);

      // 304 with no cache headers — refreshed entry inherits original max-age=1
      // but calculateStoreTTL sees maxAge=1 → returns 1.
      // Without per-request cacheTTL the clamp would use constructor defaults.
      // With per-request minimumTTL we can observe the override.
      mockHttp(baseUrl)
        .get('/pr-304')
        .matchHeader('If-None-Match', '"v1"')
        .reply(304, '');

      await client.get(`${baseUrl}/pr-304`, {
        cache: { ttl: 200, overrides: { minimumTTL: 150 } },
      });

      const hash = hashRequest(`${baseUrl}/pr-304`, {});
      // Original max-age=1 → clamped to per-request minimumTTL=150
      expect(cache._store.get(hash)?.ttl).toBe(150);
    });

    test('per-request cacheTTL applies in backgroundRevalidate (SWR path)', async () => {
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now);

      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true, ttl: 900 },
      });

      // Initial response with SWR
      mockHttp(baseUrl)
        .get('/pr-swr')
        .reply(
          200,
          { v: 1 },
          { 'Cache-Control': 'max-age=1, stale-while-revalidate=60' },
        );

      await client.get(`${baseUrl}/pr-swr`, { cache: { ttl: 200 } });

      // Advance into SWR window
      vi.spyOn(Date, 'now').mockReturnValue(now + 2000);

      // Background revalidation will get fresh response
      mockHttp(baseUrl).get('/pr-swr').reply(200, { v: 2 });

      // This returns stale value but triggers background revalidation
      const result = await client.get(`${baseUrl}/pr-swr`, {
        cache: { ttl: 200 },
      });
      expect(result).toEqual({ v: 1 });

      await client.flushRevalidations();

      const hash = hashRequest(`${baseUrl}/pr-swr`, {});
      const entry = cache._store.get(hash);
      // Background revalidation should use per-request cacheTTL (200)
      expect(entry?.ttl).toBe(200);
    });

    test('no per-request options uses constructor behavior (regression)', async () => {
      const cache = makeCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: {
          store: cache,
          globalScope: true,
          ttl: 900,
          overrides: { minimumTTL: 300 },
        },
      });

      mockHttp(baseUrl)
        .get('/no-override')
        .reply(200, { id: 1 }, { 'Cache-Control': 'max-age=10' });

      // No per-request options
      await client.get(`${baseUrl}/no-override`);

      const hash = hashRequest(`${baseUrl}/no-override`, {});
      // max-age=10 clamped to minimumTTL=300 from constructor
      expect(cache._store.get(hash)?.ttl).toBe(300);
    });
  });

  describe('multi-client store sharing', () => {
    function makeCacheStore() {
      const store = new Map<string, { value: unknown; ttl: number }>();
      return {
        async setWithTags() {},
        async invalidateByTag() {
          return 0;
        },
        async invalidateByTags() {
          return 0;
        },
        async get(hash: string) {
          return store.get(hash)?.value;
        },
        async set(hash: string, value: unknown, ttl: number) {
          store.set(hash, { value, ttl });
        },
        async delete(hash: string) {
          store.delete(hash);
        },
        async clear(scope?: string) {
          if (scope) {
            for (const key of store.keys()) {
              if (key.startsWith(scope)) {
                store.delete(key);
              }
            }
          } else {
            store.clear();
          }
        },
        _store: store,
      };
    }

    describe('cache scope', () => {
      test('prefixes cache keys with client name by default', async () => {
        const cache = makeCacheStore();
        const client = new HttpClient({
          name: 'clientA',
          cache: { store: cache },
        });

        mockHttp(baseUrl).get('/scoped').reply(200, { v: 1 });

        await client.get(`${baseUrl}/scoped`);

        const rawHash = hashRequest(`${baseUrl}/scoped`, {});
        const scopedHash = `clientA:${rawHash}`;

        // Entry should be stored under scoped key
        expect(cache._store.has(scopedHash)).toBe(true);
        // Entry should NOT be stored under raw key
        expect(cache._store.has(rawHash)).toBe(false);
      });

      test('globalScope: true stores cache keys without prefix', async () => {
        const cache = makeCacheStore();
        const client = new HttpClient({
          name: 'clientA',
          cache: { store: cache, globalScope: true },
        });

        mockHttp(baseUrl).get('/global').reply(200, { v: 1 });

        await client.get(`${baseUrl}/global`);

        const rawHash = hashRequest(`${baseUrl}/global`, {});

        // Entry should be stored under raw key (no prefix)
        expect(cache._store.has(rawHash)).toBe(true);
      });

      test('dedupe uses raw hash even when cache is scoped', async () => {
        const registeredHashes: Array<string> = [];
        const dedupeStub = {
          async waitFor() {
            return undefined;
          },
          async register(hash: string) {
            registeredHashes.push(hash);
            return 'job-1';
          },
          async complete() {},
          async fail() {},
          async isInProgress() {
            return false;
          },
        } as const;

        const cache = makeCacheStore();
        const client = new HttpClient({
          name: 'clientB',
          cache: { store: cache },
          dedupe: dedupeStub,
        });

        mockHttp(baseUrl).get('/scoped-dedupe').reply(200, { v: 1 });

        await client.get(`${baseUrl}/scoped-dedupe`);

        const rawHash = hashRequest(`${baseUrl}/scoped-dedupe`, {});
        // Dedupe should use the raw (unscoped) hash
        expect(registeredHashes[0]).toBe(rawHash);
      });

      test('two clients sharing one store have isolated cache entries', async () => {
        const cache = makeCacheStore();

        const clientA = new HttpClient({
          name: 'clientA',
          cache: { store: cache },
        });
        const clientB = new HttpClient({
          name: 'clientB',
          cache: { store: cache },
        });

        mockHttp(baseUrl).get('/shared').reply(200, { source: 'A' });
        mockHttp(baseUrl).get('/shared').reply(200, { source: 'B' });

        await clientA.get(`${baseUrl}/shared`);
        await clientB.get(`${baseUrl}/shared`);

        const rawHash = hashRequest(`${baseUrl}/shared`, {});
        // Both scoped entries should exist
        expect(cache._store.has(`clientA:${rawHash}`)).toBe(true);
        expect(cache._store.has(`clientB:${rawHash}`)).toBe(true);
        // Unscoped key should not exist
        expect(cache._store.has(rawHash)).toBe(false);
      });
    });

    describe('resourceKeyResolver', () => {
      test('uses the origin by default', () => {
        const client = new HttpClient({ name: 'test' });
        const privateClient = client as unknown as {
          resolveRateLimitKey: (url: string) => string;
        };

        expect(privateClient.resolveRateLimitKey(`${baseUrl}/items`)).toBe(
          baseUrl,
        );
      });

      test('uses HttpClientOptions.resourceKeyResolver when provided', () => {
        const client = new HttpClient({
          name: 'test',
          resourceKeyResolver: (url) => `custom:${new URL(url).pathname}`,
        });
        const privateClient = client as unknown as {
          resolveRateLimitKey: (url: string) => string;
        };

        expect(privateClient.resolveRateLimitKey(`${baseUrl}/items`)).toBe(
          'custom:/items',
        );
      });

      test('falls back to legacy rateLimit.resourceExtractor', () => {
        const client = new HttpClient({
          name: 'test',
          rateLimit: {
            resourceExtractor: (url) => `legacy:${new URL(url).pathname}`,
          },
        });
        const privateClient = client as unknown as {
          resolveRateLimitKey: (url: string) => string;
        };

        expect(privateClient.resolveRateLimitKey(`${baseUrl}/items`)).toBe(
          'legacy:/items',
        );
      });

      test('prefers resourceKeyResolver over legacy resourceExtractor', () => {
        const client = new HttpClient({
          name: 'test',
          resourceKeyResolver: () => 'top-level',
          rateLimit: {
            resourceExtractor: () => 'legacy',
          },
        });
        const privateClient = client as unknown as {
          resolveRateLimitKey: (url: string) => string;
        };

        expect(privateClient.resolveRateLimitKey(`${baseUrl}/items`)).toBe(
          'top-level',
        );
      });

      test('uses the custom resolver for canProceed, getWaitTime, and record', async () => {
        mockHttp(baseUrl).get('/api/issues').reply(200, { ok: true });

        const calls = {
          canProceed: [] as Array<string>,
          getWaitTime: [] as Array<string>,
          record: [] as Array<string>,
        };
        let canProceedChecks = 0;

        const rateLimitStub = {
          async canProceed(resource: string) {
            calls.canProceed.push(resource);
            canProceedChecks += 1;
            return canProceedChecks > 1;
          },
          async record(resource: string) {
            calls.record.push(resource);
          },
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime(resource: string) {
            calls.getWaitTime.push(resource);
            return 0;
          },
        } as const;

        const client = new HttpClient({
          name: 'test',
          resourceKeyResolver: (url) =>
            new URL(url).pathname.startsWith('/api/issue/')
              ? 'issues'
              : (new URL(url).pathname.split('/').filter(Boolean).at(-1) ??
                'unknown'),
          rateLimit: { store: rateLimitStub, throw: false },
        });

        await client.get(`${baseUrl}/api/issues`);

        expect(calls.canProceed).toEqual(['issues', 'issues']);
        expect(calls.getWaitTime).toEqual(['issues']);
        expect(calls.record).toEqual(['issues']);
      });

      test('normalizes retrieve and list URLs into the same rate-limit bucket', async () => {
        mockHttp(baseUrl)
          .get('/api/issue/4000-123')
          .reply(429, { message: 'slow down' }, { 'Retry-After': '1' });

        const cooldowns = new Map<string, number>();
        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          async setCooldown(resource: string, cooldownUntilMs: number) {
            cooldowns.set(resource, cooldownUntilMs);
          },
          async getCooldown(resource: string) {
            return cooldowns.get(resource);
          },
          async clearCooldown(resource: string) {
            cooldowns.delete(resource);
          },
        };

        const client = new HttpClient({
          name: 'test',
          resourceKeyResolver: (url) => {
            const path = new URL(url).pathname;
            if (path === '/api/issues' || path.startsWith('/api/issue/')) {
              return 'issues';
            }
            return path.split('/').filter(Boolean).at(-1) ?? 'unknown';
          },
          rateLimit: { store: rateLimitStub, throw: true },
        });

        await expect(
          client.get(`${baseUrl}/api/issue/4000-123`),
        ).rejects.toThrow(HttpClientError);

        expect(cooldowns.has('issues')).toBe(true);

        await expect(client.get(`${baseUrl}/api/issues`)).rejects.toThrow(
          /Rate limit exceeded for resource 'issues'/,
        );
      });
    });

    describe('rateLimitConfigs', () => {
      test('calls setResourceConfig on the store at construction', () => {
        const setResourceConfigCalls: Array<{
          resource: string;
          config: { limit: number; windowMs: number };
        }> = [];

        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          setResourceConfig(
            resource: string,
            config: { limit: number; windowMs: number },
          ) {
            setResourceConfigCalls.push({ resource, config });
          },
        };

        const configs = new Map<string, { limit: number; windowMs: number }>();
        configs.set('https://api.github.com', {
          limit: 5000,
          windowMs: 3600_000,
        });
        configs.set('https://api.stripe.com', {
          limit: 100,
          windowMs: 60_000,
        });

        new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub, configs },
        });

        expect(setResourceConfigCalls).toHaveLength(2);
        expect(setResourceConfigCalls[0]).toEqual({
          resource: 'https://api.github.com',
          config: { limit: 5000, windowMs: 3600_000 },
        });
        expect(setResourceConfigCalls[1]).toEqual({
          resource: 'https://api.stripe.com',
          config: { limit: 100, windowMs: 60_000 },
        });
      });

      test('does not call setResourceConfig when store lacks it', () => {
        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
        } as const;

        const configs = new Map<string, { limit: number; windowMs: number }>();
        configs.set('https://api.github.com', {
          limit: 5000,
          windowMs: 3600_000,
        });

        // Should not throw even though store has no setResourceConfig
        expect(
          () =>
            new HttpClient({
              name: 'test',
              rateLimit: { store: rateLimitStub, configs },
            }),
        ).not.toThrow();
      });
    });

    describe('defaultRateLimitConfig', () => {
      test('calls setResourceConfig with __default__ key at construction', () => {
        const setResourceConfigCalls: Array<{
          resource: string;
          config: { limit: number; windowMs: number };
        }> = [];

        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          setResourceConfig(
            resource: string,
            config: { limit: number; windowMs: number },
          ) {
            setResourceConfigCalls.push({ resource, config });
          },
        };

        new HttpClient({
          name: 'test',
          rateLimit: {
            store: rateLimitStub,
            defaultConfig: { limit: 30, windowMs: 60_000 },
          },
        });

        expect(setResourceConfigCalls).toHaveLength(1);
        expect(setResourceConfigCalls[0]).toEqual({
          resource: '__default__',
          config: { limit: 30, windowMs: 60_000 },
        });
      });

      test('does not call setResourceConfig for default when store lacks it', () => {
        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
        } as const;

        // Should not throw
        expect(
          () =>
            new HttpClient({
              name: 'test',
              rateLimit: {
                store: rateLimitStub,
                defaultConfig: { limit: 30, windowMs: 60_000 },
              },
            }),
        ).not.toThrow();
      });
    });

    describe('server cooldown delegation', () => {
      test('delegates setCooldown/getCooldown/clearCooldown to rate limit store when available', async () => {
        const cooldowns = new Map<string, number>();

        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          async setCooldown(origin: string, cooldownUntilMs: number) {
            cooldowns.set(origin, cooldownUntilMs);
          },
          async getCooldown(origin: string) {
            return cooldowns.get(origin);
          },
          async clearCooldown(origin: string) {
            cooldowns.delete(origin);
          },
        };

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub, throw: true },
        });

        // Trigger a 429 with Retry-After to invoke applyServerRateLimitHints
        mockHttp(baseUrl)
          .get('/cooldown-delegate')
          .reply(429, { message: 'slow down' }, { 'Retry-After': '5' });

        await expect(
          client.get(`${baseUrl}/cooldown-delegate`),
        ).rejects.toThrow();

        // Cooldown should be stored in the rate limit store, not the private Map
        const origin = baseUrl;
        expect(cooldowns.has(origin)).toBe(true);

        const privateClient = client as unknown as {
          serverCooldowns: Map<string, number>;
        };
        expect(privateClient.serverCooldowns.has(origin)).toBe(false);
      });

      test('readCooldown delegates to getCooldown on the store', async () => {
        const cooldowns = new Map<string, number>();

        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          async getCooldown(origin: string) {
            return cooldowns.get(origin);
          },
          async clearCooldown(origin: string) {
            cooldowns.delete(origin);
          },
        };

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub },
        });

        const privateClient = client as unknown as {
          readCooldown: (scope: string) => Promise<number | undefined>;
        };

        // No cooldown set
        expect(await privateClient.readCooldown(baseUrl)).toBeUndefined();

        // Set cooldown in the external store
        cooldowns.set(baseUrl, Date.now() + 5000);
        expect(await privateClient.readCooldown(baseUrl)).toBeGreaterThan(0);
      });

      test('removeCooldown delegates to clearCooldown on the store', async () => {
        const cooldowns = new Map<string, number>();
        cooldowns.set(baseUrl, Date.now() + 5000);

        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          async clearCooldown(origin: string) {
            cooldowns.delete(origin);
          },
        };

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub },
        });

        const privateClient = client as unknown as {
          removeCooldown: (scope: string) => Promise<void>;
        };

        await privateClient.removeCooldown(baseUrl);
        expect(cooldowns.has(baseUrl)).toBe(false);
      });

      test('falls back to private serverCooldowns when store has no cooldown methods', async () => {
        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
        } as const;

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub, throw: true },
        });

        // Trigger a 429 to invoke applyServerRateLimitHints
        mockHttp(baseUrl)
          .get('/cooldown-fallback')
          .reply(429, { message: 'slow down' }, { 'Retry-After': '5' });

        await expect(
          client.get(`${baseUrl}/cooldown-fallback`),
        ).rejects.toThrow();

        // Cooldown should be stored in the private Map
        const privateClient = client as unknown as {
          serverCooldowns: Map<string, number>;
        };
        expect(privateClient.serverCooldowns.has(baseUrl)).toBe(true);
      });

      test('readCooldown falls back to private Map when store lacks getCooldown', async () => {
        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
        } as const;

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub },
        });

        const privateClient = client as unknown as {
          serverCooldowns: Map<string, number>;
          readCooldown: (scope: string) => Promise<number | undefined>;
        };

        privateClient.serverCooldowns.set(baseUrl, Date.now() + 5000);
        expect(await privateClient.readCooldown(baseUrl)).toBeGreaterThan(0);
      });

      test('removeCooldown falls back to private Map when store lacks clearCooldown', async () => {
        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
        } as const;

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub },
        });

        const privateClient = client as unknown as {
          serverCooldowns: Map<string, number>;
          removeCooldown: (scope: string) => Promise<void>;
        };

        privateClient.serverCooldowns.set(baseUrl, Date.now() + 5000);
        await privateClient.removeCooldown(baseUrl);
        expect(privateClient.serverCooldowns.has(baseUrl)).toBe(false);
      });

      test('enforceServerCooldown uses store getCooldown and clearCooldown', async () => {
        const cooldowns = new Map<string, number>();
        // Set a cooldown that has already expired
        cooldowns.set(baseUrl, Date.now() - 1000);

        const rateLimitStub = {
          async canProceed() {
            return true;
          },
          async record() {},
          async getStatus() {
            return { remaining: 1, resetTime: new Date(), limit: 60 };
          },
          async reset() {},
          async getWaitTime() {
            return 0;
          },
          async getCooldown(origin: string) {
            return cooldowns.get(origin);
          },
          async clearCooldown(origin: string) {
            cooldowns.delete(origin);
          },
        };

        const client = new HttpClient({
          name: 'test',
          rateLimit: { store: rateLimitStub, throw: false, maxWaitTime: 5000 },
        });

        mockHttp(baseUrl).get('/cooldown-enforce').reply(200, { ok: true });

        // Expired cooldown should be cleared and request should proceed
        const result = await client.get<{ ok: boolean }>(
          `${baseUrl}/cooldown-enforce`,
        );
        expect(result).toEqual({ ok: true });
        // clearCooldown should have been called
        expect(cooldowns.has(baseUrl)).toBe(false);
      });
    });

    describe('clearCache', () => {
      test('passes name prefix to cache.clear by default', async () => {
        let clearArg: string | undefined;
        const cacheStub = {
          async setWithTags() {},
          async invalidateByTag() {
            return 0;
          },
          async invalidateByTags() {
            return 0;
          },
          async get() {
            return undefined;
          },
          async set() {},
          async delete() {},
          async clear(scope?: string) {
            clearArg = scope;
          },
        };

        const client = new HttpClient({
          name: 'my-client',
          cache: { store: cacheStub },
        });

        await client.clearCache();
        expect(clearArg).toBe('my-client:');
      });

      test('passes undefined to cache.clear when globalScope is true', async () => {
        let clearCalled = false;
        let clearArg: string | undefined = 'sentinel';
        const cacheStub = {
          async setWithTags() {},
          async invalidateByTag() {
            return 0;
          },
          async invalidateByTags() {
            return 0;
          },
          async get() {
            return undefined;
          },
          async set() {},
          async delete() {},
          async clear(scope?: string) {
            clearCalled = true;
            clearArg = scope;
          },
        };

        const client = new HttpClient({
          name: 'test',
          cache: { store: cacheStub, globalScope: true },
        });

        await client.clearCache();
        expect(clearCalled).toBe(true);
        expect(clearArg).toBeUndefined();
      });

      test('returns immediately when no cache store is set', async () => {
        const client = new HttpClient({ name: 'test' });
        // Should not throw
        await expect(client.clearCache()).resolves.toBeUndefined();
      });

      test('clearCache only removes entries for the calling client', async () => {
        const cache = makeCacheStore();

        const clientA = new HttpClient({
          name: 'clientA',
          cache: { store: cache },
        });
        const clientB = new HttpClient({
          name: 'clientB',
          cache: { store: cache },
        });

        mockHttp(baseUrl).get('/shared-clear').reply(200, { source: 'A' });
        mockHttp(baseUrl).get('/shared-clear').reply(200, { source: 'B' });

        await clientA.get(`${baseUrl}/shared-clear`);
        await clientB.get(`${baseUrl}/shared-clear`);

        const rawHash = hashRequest(`${baseUrl}/shared-clear`, {});
        expect(cache._store.has(`clientA:${rawHash}`)).toBe(true);
        expect(cache._store.has(`clientB:${rawHash}`)).toBe(true);

        // Clear only clientA's entries
        await clientA.clearCache();

        expect(cache._store.has(`clientA:${rawHash}`)).toBe(false);
        expect(cache._store.has(`clientB:${rawHash}`)).toBe(true);
      });
    });
  });

  describe('tag-based cache invalidation', () => {
    function makeTaggableCacheStore() {
      const store = new Map<string, { value: unknown; ttl: number }>();
      const tagToHashes = new Map<string, Set<string>>();
      const hashToTags = new Map<string, Set<string>>();
      const calls: Array<{ method: string; args: Array<unknown> }> = [];
      return {
        async get(hash: string) {
          return store.get(hash)?.value;
        },
        async set(hash: string, value: unknown, ttl: number) {
          store.set(hash, { value, ttl });
        },
        async setWithTags(
          hash: string,
          value: unknown,
          ttl: number,
          tags: Array<string>,
        ) {
          calls.push({ method: 'setWithTags', args: [hash, value, ttl, tags] });
          store.set(hash, { value, ttl });
          // Remove old tag associations
          const oldTags = hashToTags.get(hash);
          if (oldTags) {
            for (const t of oldTags) tagToHashes.get(t)?.delete(hash);
          }
          hashToTags.set(hash, new Set(tags));
          for (const tag of tags) {
            let hashes = tagToHashes.get(tag);
            if (!hashes) {
              hashes = new Set();
              tagToHashes.set(tag, hashes);
            }
            hashes.add(hash);
          }
        },
        async invalidateByTag(tag: string) {
          calls.push({ method: 'invalidateByTag', args: [tag] });
          const hashes = tagToHashes.get(tag);
          if (!hashes) return 0;
          let count = 0;
          for (const hash of hashes) {
            if (store.delete(hash)) count++;
            hashToTags.delete(hash);
          }
          tagToHashes.delete(tag);
          return count;
        },
        async invalidateByTags(tags: Array<string>) {
          calls.push({ method: 'invalidateByTags', args: [tags] });
          const allHashes = new Set<string>();
          for (const tag of tags) {
            const hashes = tagToHashes.get(tag);
            if (hashes) {
              for (const h of hashes) allHashes.add(h);
              tagToHashes.delete(tag);
            }
          }
          let count = 0;
          for (const hash of allHashes) {
            if (store.delete(hash)) count++;
            hashToTags.delete(hash);
          }
          return count;
        },
        async delete(hash: string) {
          store.delete(hash);
        },
        async clear() {
          store.clear();
          tagToHashes.clear();
          hashToTags.clear();
        },
        _store: store,
        _calls: calls,
        _tagToHashes: tagToHashes,
      };
    }

    test('passes tags to setWithTags when cache.tags option is provided', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl).get('/users').reply(200, { data: 'value' });

      await client.get(`${baseUrl}/users`, {
        cache: { tags: ['users'] },
      });

      const setWithTagsCalls = cache._calls.filter(
        (c) => c.method === 'setWithTags',
      );
      expect(setWithTagsCalls).toHaveLength(1);
      expect(setWithTagsCalls[0]!.args[3]).toEqual(['users']);
    });

    test('uses regular set when no tags provided', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'test',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl).get('/items').reply(200, { data: 'value' });

      await client.get(`${baseUrl}/items`);

      const setWithTagsCalls = cache._calls.filter(
        (c) => c.method === 'setWithTags',
      );
      expect(setWithTagsCalls).toHaveLength(0);

      // Verify the value was still cached via regular set
      const hash = hashRequest(`${baseUrl}/items`, {});
      expect(cache._store.has(hash)).toBe(true);
    });

    test('scopes tags with client name by default', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'myapp',
        cache: { store: cache },
      });

      mockHttp(baseUrl).get('/users').reply(200, { data: 'value' });

      await client.get(`${baseUrl}/users`, {
        cache: { tags: ['users'] },
      });

      const setWithTagsCalls = cache._calls.filter(
        (c) => c.method === 'setWithTags',
      );
      expect(setWithTagsCalls).toHaveLength(1);
      expect(setWithTagsCalls[0]!.args[3]).toEqual(['myapp:users']);
    });

    test('does not scope tags when globalScope is true', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'myapp',
        cache: { store: cache, globalScope: true },
      });

      mockHttp(baseUrl).get('/users').reply(200, { data: 'value' });

      await client.get(`${baseUrl}/users`, {
        cache: { tags: ['users', 'user:123'] },
      });

      const setWithTagsCalls = cache._calls.filter(
        (c) => c.method === 'setWithTags',
      );
      expect(setWithTagsCalls).toHaveLength(1);
      expect(setWithTagsCalls[0]!.args[3]).toEqual(['users', 'user:123']);
    });

    test('invalidateByTag delegates to store with scoped tag', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'myapp',
        cache: { store: cache },
      });

      await client.invalidateByTag('users');

      const invalidateCalls = cache._calls.filter(
        (c) => c.method === 'invalidateByTag',
      );
      expect(invalidateCalls).toHaveLength(1);
      expect(invalidateCalls[0]!.args[0]).toBe('myapp:users');
    });

    test('invalidateByTags delegates to store with scoped tags', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'myapp',
        cache: { store: cache },
      });

      await client.invalidateByTags(['users', 'posts']);

      const invalidateCalls = cache._calls.filter(
        (c) => c.method === 'invalidateByTags',
      );
      expect(invalidateCalls).toHaveLength(1);
      expect(invalidateCalls[0]!.args[0]).toEqual([
        'myapp:users',
        'myapp:posts',
      ]);
    });

    test('invalidateByTag returns 0 when no cache store', async () => {
      const client = new HttpClient({ name: 'test' });

      const result = await client.invalidateByTag('users');

      expect(result).toBe(0);
    });

    test('invalidateByTags returns 0 when no cache store', async () => {
      const client = new HttpClient({ name: 'test' });

      const result = await client.invalidateByTags(['users', 'posts']);

      expect(result).toBe(0);
    });

    test('invalidateByTag with globalScope passes raw tag', async () => {
      const cache = makeTaggableCacheStore();
      const client = new HttpClient({
        name: 'myapp',
        cache: { store: cache, globalScope: true },
      });

      await client.invalidateByTag('users');

      const invalidateCalls = cache._calls.filter(
        (c) => c.method === 'invalidateByTag',
      );
      expect(invalidateCalls).toHaveLength(1);
      expect(invalidateCalls[0]!.args[0]).toBe('users');
    });
  });

  test('reports observed cooldown exhaustion without issuing a request', async () => {
    const events: Array<HttpClientEvent> = [];
    const client = new HttpClient({
      name: 'cooldown-budget',
      rateLimit: { throw: false, maxWaitTime: 0 },
      observability: {
        onEvent: (event) => {
          events.push(event);
        },
      },
    });
    const privateClient = client as unknown as {
      serverCooldowns: Map<string, number>;
      resolveRateLimitKey(url: string): string;
    };
    privateClient.serverCooldowns.set(
      privateClient.resolveRateLimitKey(baseUrl),
      Date.now() + 1000,
    );
    await expect(client.get(`${baseUrl}/exhausted`)).rejects.toThrow(
      /maxWaitTime/,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'rateLimit:throw',
        source: 'serverCooldown',
      }),
    );
  });

  test('reports unusable legacy cache values before fetching a response', async () => {
    const events: Array<HttpClientEvent> = [];
    mockHttp(baseUrl).get('/legacy-cache').reply(200, { fresh: true });
    const client = new HttpClient({
      name: 'legacy-cache',
      cache: {
        store: {
          get: async () => ({ legacy: true }),
          set: async () => {},
          setWithTags: async () => {},
          invalidateByTag: async () => 0,
          invalidateByTags: async () => 0,
          delete: async () => {},
          clear: async () => {},
        },
      },
      observability: {
        onEvent: (event) => {
          events.push(event);
        },
      },
    });
    expect(await client.get(`${baseUrl}/legacy-cache`)).toEqual({
      fresh: true,
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'cache:miss', cacheStatus: 'unusable' }),
    );
  });

  test('emits and propagates errors thrown during client error generation', async () => {
    const events: Array<HttpClientEvent> = [];
    const failure = new Error('error generation failed');
    const client = new HttpClient({
      name: 'error-generation',
      fetchFn: async () => {
        throw new TypeError('network failed');
      },
      observability: {
        onEvent: (event) => {
          events.push(event);
        },
      },
    });
    vi.spyOn(
      client as unknown as { generateClientError(error: unknown): Error },
      'generateClientError',
    ).mockImplementation(() => {
      throw failure;
    });
    await expect(client.get(`${baseUrl}/generation-error`)).rejects.toBe(
      failure,
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'request:error', error: failure }),
    );
  });
});

test('transforms falsy JSON values', async () => {
  for (const value of [false, 0, '', null]) {
    const client = new HttpClient({
      name: 'transform',
      fetchFn: async () => Response.json(value),
      responseTransformer: (data) => ({ data }),
    });
    expect(await client.get(baseUrl)).toEqual({ data: value });
  }
});

test('distinguishes near and past epoch resets from durations', () => {
  const client = new HttpClient({ name: 'reset' });
  const now = Math.floor(Date.now() / 1000);
  const spy = vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
  try {
    expect(client['parseResetMs'](String(now + 1))).toBe(1000);
    expect(client['parseResetMs'](String(now - 1))).toBe(0);
    expect(client['parseResetMs']('30')).toBe(30000);
  } finally {
    spy.mockRestore();
  }
});

test('allows onRetry to cancel HTTP and network retries', async () => {
  for (const network of [false, true]) {
    let calls = 0;
    const client = new HttpClient({
      name: 'cancel',
      retry: { onRetry: () => false },
      fetchFn: async () => {
        calls++;
        if (network) throw new TypeError('offline');
        return new Response(null, { status: 500 });
      },
    });
    await expect(client.get(baseUrl)).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test('registration errors cannot fail another job', async () => {
  const fail = vi.fn(async () => {});
  const client = new HttpClient({
    name: 'test',
    dedupe: {
      register: async () => {
        throw new Error('registration');
      },
      isInProgress: async () => false,
      waitFor: async () => undefined,
      complete: async () => {},
      fail,
    },
  });
  await expect(client.get(baseUrl)).rejects.toThrow('registration');
  expect(fail).not.toHaveBeenCalled();
});

test('observes cooldown write errors', async () => {
  const client = new HttpClient({
    name: 'quota',
    rateLimit: {
      store: {
        async setCooldown() {
          throw new Error('write failed');
        },
        async getStatus() {
          return { remaining: 0, limit: 0, resetTime: new Date() };
        },
        async canProceed() {
          return true;
        },
        async record() {},
        async reset() {},
        async getWaitTime() {
          return 0;
        },
      },
    },
    fetchFn: async () => Response.json(1, { headers: { 'retry-after': '1' } }),
  });
  await expect(client.get(baseUrl)).rejects.toThrow('write failed');
});

test('uses separate dedupe keys for distinct credentials', async () => {
  const keys = new Set<string>();
  const client = new HttpClient({
    name: 'vary',
    dedupe: {
      async register(hash) {
        keys.add(hash);
        return hash;
      },
      async isInProgress() {
        return false;
      },
      async waitFor() {},
      async complete() {},
      async fail() {},
    },
    fetchFn: async () => Response.json(1),
  });
  for (const authorization of ['a', 'b'])
    await client.get(baseUrl, { headers: { authorization } });
  expect(keys.size).toBe(2);
});

test('aborting a joiner releases its wait without failing the owner', async () => {
  const fail = vi.fn(async () => {});
  const controller = new AbortController();
  const client = new HttpClient({
    name: 'join',
    dedupe: {
      async register() {
        return 'job';
      },
      async isInProgress() {
        return true;
      },
      async waitFor() {
        return new Promise(() => {});
      },
      async complete() {},
      fail,
    },
  });
  const waiting = client.get(baseUrl, { signal: controller.signal });
  await Bun.sleep(1);
  controller.abort();
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
  await expect(
    client.get(baseUrl, { signal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
  expect(fail).not.toHaveBeenCalled();
});

test('shares successful empty responses with joiners', async () => {
  let completed: unknown;
  const client = new HttpClient({
    name: 'empty',
    dedupe: {
      async registerOrJoin() {
        return { jobId: 'job', isOwner: !completed };
      },
      async register() {
        return 'job';
      },
      async waitFor() {
        return completed;
      },
      async complete(_, value) {
        completed = value;
      },
      async fail() {},
      async isInProgress() {
        return true;
      },
    },
    fetchFn: async () => {
      if (completed) throw Error('extra fetch');
      return new Response(null, { status: 204 });
    },
  });
  await client.get(baseUrl);
  expect(await client.get(baseUrl)).toBeUndefined();
});

test('counts a rejected upstream response against quota', async () => {
  const record = vi.fn(async () => {});
  const client = new HttpClient({
    name: 'quota',
    rateLimit: {
      store: {
        record,
        async canProceed() {
          return true;
        },
        async getWaitTime() {
          return 0;
        },
        async getStatus() {
          throw Error();
        },
        async reset() {},
      },
    },
    fetchFn: async () => new Response(null, { status: 500 }),
  });
  await expect(client.get(baseUrl)).rejects.toThrow();
  expect(record).toHaveBeenCalledTimes(1);
});
