import { describe, it, expect, beforeEach, afterEach, vi } from 'bun:test';
import {
  DynamoDBClient,
  ResourceNotFoundException,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  DeleteCommand,
  ScanCommand,
  BatchWriteCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { DynamoDBCacheStore } from './dynamodb-cache-store.js';

const ddbMock = mockClient(DynamoDBDocumentClient);

describe('DynamoDBCacheStore', () => {
  let store: DynamoDBCacheStore;

  it('skips tag changes for oversized writes', async () => {
    await store.setWithTags('x', 'a'.repeat(500000), 60, ['tag']);
    expect(ddbMock.calls()).toHaveLength(0);
  });
  it('retries only unprocessed tag writes', async () => {
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(ScanCommand).resolves({});
    const Item = { pk: 'TAG#b', sk: 'CACHE#x', ttl: 0 };
    ddbMock
      .on(BatchWriteCommand)
      .resolvesOnce({
        UnprocessedItems: { 'http-client-toolkit': [{ PutRequest: { Item } }] },
      })
      .resolves({});
    await store.setWithTags('x', 'ok', 0, ['a', 'b']);
    expect(
      ddbMock.commandCalls(BatchWriteCommand)[1]?.args[0].input.RequestItems?.[
        'http-client-toolkit'
      ],
    ).toEqual([{ PutRequest: { Item } }]);
  });
  it('also removes sibling mappings after invalidation', async () => {
    ddbMock
      .on(QueryCommand)
      .resolves({ Items: [{ pk: 'TAG#a', sk: 'CACHE#x' }] });
    ddbMock.on(ScanCommand).resolves({
      Items: [
        { pk: 'TAG#b', sk: 'CACHE#x' },
        { pk: 'TAG#c', sk: 'CACHE#y' },
      ],
    });
    ddbMock.on(BatchWriteCommand).resolves({});
    await store.invalidateByTag('a');
    expect(
      ddbMock.commandCalls(BatchWriteCommand)[1]?.args[0].input.RequestItems?.[
        'http-client-toolkit'
      ],
    ).toEqual([{ DeleteRequest: { Key: { pk: 'TAG#b', sk: 'CACHE#x' } } }]);
  });
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(ScanCommand).resolves({});
    store = new DynamoDBCacheStore({
      client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
    });
  });

  afterEach(() => {
    store.destroy();
  });

  describe('basic operations', () => {
    it('should set and get values', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('key1', 'value1', 60);

      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: '"value1"',
          ttl: Math.floor(Date.now() / 1000) + 60,
          createdAt: Date.now(),
        },
      });
      const value = await store.get('key1');
      expect(value).toBe('value1');
    });

    it('should return undefined for non-existent keys', async () => {
      ddbMock.on(GetCommand).resolvesOnce({});
      const value = await store.get('non-existent');
      expect(value).toBeUndefined();
    });

    it('should delete values and clean up associated tags', async () => {
      ddbMock.on(DeleteCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] });
      await expect(store.delete('key1')).resolves.toBeUndefined();
    });

    it('should handle deletion of non-existent keys', async () => {
      ddbMock.on(DeleteCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] });
      await expect(store.delete('non-existent')).resolves.toBeUndefined();
    });

    it('should clear all cache values', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({
        Items: [
          { pk: 'CACHE#k1', sk: 'CACHE#k1' },
          { pk: 'CACHE#k2', sk: 'CACHE#k2' },
        ],
      });
      ddbMock.on(BatchWriteCommand).resolvesOnce({});
      await expect(store.clear()).resolves.toBeUndefined();
    });

    it('should handle clear with empty table', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] });
      await expect(store.clear()).resolves.toBeUndefined();
    });

    it('should use CACHE# and TAG# prefix filter when clearing without scope', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] });
      await store.clear();

      const scanInput = ddbMock.commandCalls(ScanCommand)[0]!.args[0].input;
      expect(scanInput.FilterExpression).toBe(
        'begins_with(pk, :cachePrefix) OR begins_with(pk, :tagPrefix)',
      );
      expect(scanInput.ExpressionAttributeValues?.[':cachePrefix']).toBe(
        'CACHE#',
      );
      expect(scanInput.ExpressionAttributeValues?.[':tagPrefix']).toBe('TAG#');
    });

    it('should use CACHE#<scope> prefix filter when clearing with scope', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({
        Items: [{ pk: 'CACHE#my-scope-key1', sk: 'CACHE#my-scope-key1' }],
      });
      ddbMock.on(BatchWriteCommand).resolvesOnce({});

      await store.clear('my-scope');

      const scanInput = ddbMock.commandCalls(ScanCommand)[0]!.args[0].input;
      expect(scanInput.FilterExpression).toContain(
        'begins_with(sk, :cachePrefix)',
      );
      expect(scanInput.ExpressionAttributeValues?.[':cachePrefix']).toBe(
        'CACHE#my-scope',
      );
    });

    it('should handle clear with pagination', async () => {
      ddbMock
        .on(ScanCommand)
        .resolvesOnce({
          Items: [{ pk: 'CACHE#k1', sk: 'CACHE#k1' }],
          LastEvaluatedKey: { pk: 'CACHE#k1', sk: 'CACHE#k1' },
        })
        .resolvesOnce({
          Items: [{ pk: 'CACHE#k2', sk: 'CACHE#k2' }],
        });
      ddbMock.on(BatchWriteCommand).resolves({});

      await expect(store.clear()).resolves.toBeUndefined();
      expect(ddbMock.calls()).toHaveLength(4);
    });

    it('should batch deletes in groups of 25', async () => {
      const items = Array.from({ length: 30 }, (_, i) => ({
        pk: `CACHE#k${i}`,
        sk: `CACHE#k${i}`,
      }));
      ddbMock.on(ScanCommand).resolvesOnce({ Items: items });
      ddbMock.on(BatchWriteCommand).resolves({});

      await store.clear();
      expect(ddbMock.calls()).toHaveLength(3);
    });
  });

  describe('TTL functionality', () => {
    it('should expire values after TTL', async () => {
      const pastTtl = Math.floor(Date.now() / 1000) - 10;
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: '"value1"',
          ttl: pastTtl,
          createdAt: Date.now() - 70000,
        },
      });
      ddbMock.on(DeleteCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // delete → deleteTagsForHash
      const value = await store.get('key1');
      expect(value).toBeUndefined();
    });

    it('should not expire values before TTL', async () => {
      const futureTtl = Math.floor(Date.now() / 1000) + 3600;
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: '"value1"',
          ttl: futureTtl,
          createdAt: Date.now(),
        },
      });
      const value = await store.get('key1');
      expect(value).toBe('value1');
    });

    it('should handle zero TTL (never expires)', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('key1', 'value1', 0);

      const putInput = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
      expect(putInput.Item?.ttl).toBe(0);
    });

    it('should handle negative TTL (immediately expired)', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('key1', 'value1', -1);

      const putInput = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
      const nowEpoch = Math.floor(Date.now() / 1000);
      expect(putInput.Item?.ttl).toBeCloseTo(nowEpoch, 0);
    });

    it('should not expire items with ttl=0', async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: '"permanent"',
          ttl: 0,
          createdAt: Date.now(),
        },
      });
      const value = await store.get('key1');
      expect(value).toBe('permanent');
    });
  });

  describe('data types', () => {
    it('should handle string values', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('key1', 'string value', 60);

      const putInput = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
      expect(putInput.Item?.value).toBe('"string value"');
    });

    it('should handle object values', async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: '{"id":1,"name":"test"}',
          ttl: Math.floor(Date.now() / 1000) + 60,
          createdAt: Date.now(),
        },
      });
      const value = await store.get('key1');
      expect(value).toEqual({ id: 1, name: 'test' });
    });

    it('should handle null values', async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: 'null',
          ttl: Math.floor(Date.now() / 1000) + 60,
          createdAt: Date.now(),
        },
      });
      const value = await store.get('key1');
      expect(value).toBeNull();
    });

    it('should handle undefined values', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('key1', undefined, 60);

      const putInput = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
      expect(putInput.Item?.value).toBe('__UNDEFINED__');
    });

    it('should deserialize __UNDEFINED__ sentinel', async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#key1',
          sk: 'CACHE#key1',
          value: '__UNDEFINED__',
          ttl: Math.floor(Date.now() / 1000) + 60,
          createdAt: Date.now(),
        },
      });
      const value = await store.get('key1');
      expect(value).toBeUndefined();
    });
  });

  describe('size guard', () => {
    it('should skip caching values that exceed maxEntrySizeBytes', async () => {
      const smallStore = new DynamoDBCacheStore({
        client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
        maxEntrySizeBytes: 100,
      });

      const largeValue = 'x'.repeat(200);
      await smallStore.set('too-big', largeValue, 60);

      // PutCommand should NOT have been called
      expect(ddbMock.commandCalls(PutCommand).length).toBe(0);
      smallStore.destroy();
    });

    it('should cache values within maxEntrySizeBytes', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('fits', 'small', 60);
      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
    });
  });

  describe('serialization errors', () => {
    it('should throw on circular reference', async () => {
      const circular: { self?: unknown } = {};
      circular.self = circular;

      await expect(store.set('circular', circular, 60)).rejects.toThrow(
        /Failed to serialize value/,
      );
    });

    it('should format non-Error serialization failures', async () => {
      const stringifySpy = vi
        .spyOn(JSON, 'stringify')
        .mockImplementation(() => {
          throw 'boom';
        });

      try {
        await expect(store.set('fail', 'value', 60)).rejects.toThrow(
          /Failed to serialize value: boom/,
        );
      } finally {
        stringifySpy.mockRestore();
      }
    });

    it('should remove corrupted items on get', async () => {
      ddbMock.on(GetCommand).resolvesOnce({
        Item: {
          pk: 'CACHE#corrupt',
          sk: 'CACHE#corrupt',
          value: '{not-valid-json',
          ttl: Math.floor(Date.now() / 1000) + 60,
          createdAt: Date.now(),
        },
      });
      ddbMock.on(DeleteCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // delete → deleteTagsForHash

      const value = await store.get('corrupt');
      expect(value).toBeUndefined();
      // GetCommand + DeleteCommand + ScanCommand (tag cleanup)
      expect(ddbMock.calls()).toHaveLength(3);
    });
  });

  describe('client management', () => {
    it('should accept DynamoDBDocumentClient directly', () => {
      const s = new DynamoDBCacheStore({
        client: DynamoDBDocumentClient.from(new DynamoDBClient({})),
      });
      expect(s).toBeDefined();
      s.destroy();
    });

    it('should accept raw DynamoDBClient and wrap it', () => {
      const rawClient = new DynamoDBClient({ region: 'us-east-1' });
      const s = new DynamoDBCacheStore({ client: rawClient });
      expect(s).toBeDefined();
      s.destroy();
    });

    it('should create client internally when none provided', () => {
      const s = new DynamoDBCacheStore({ region: 'us-west-2' });
      expect(s).toBeDefined();
      s.destroy();
    });

    it('should throw a clear error when the table is missing', async () => {
      ddbMock.on(GetCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.get('missing')).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('should throw table-missing error when ScanCommand fails during clear', async () => {
      ddbMock.on(ScanCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.clear()).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('should throw table-missing error when BatchWriteCommand fails during clear', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({
        Items: [{ pk: 'CACHE#k1', sk: 'CACHE#k1' }],
      });
      ddbMock.on(BatchWriteCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.clear()).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('should throw table-missing error when PutCommand fails during set', async () => {
      ddbMock.on(PutCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.set('key1', 'value1', 60)).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('should throw table-missing error when DeleteCommand fails during delete', async () => {
      ddbMock.on(DeleteCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.delete('key1')).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('should not call BatchWriteCommand when scan returns zero items during clear', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] });

      await store.clear();

      expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(BatchWriteCommand).length).toBe(0);
    });

    it('should handle scan returning undefined Items during clear', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({});

      await store.clear();

      expect(ddbMock.commandCalls(ScanCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(BatchWriteCommand).length).toBe(0);
    });
  });

  describe('destroy', () => {
    it('should close without throwing', () => {
      expect(() => store.destroy()).not.toThrow();
    });

    it('should be safe to call destroy multiple times', () => {
      expect(() => {
        store.destroy();
        store.destroy();
      }).not.toThrow();
    });

    it('should throw on operations after destroy', async () => {
      store.destroy();

      await expect(store.get('key')).rejects.toThrow(
        'Cache store has been destroyed',
      );
      await expect(store.set('key', 'value', 60)).rejects.toThrow(
        'Cache store has been destroyed',
      );
      await expect(store.delete('key')).rejects.toThrow(
        'Cache store has been destroyed',
      );
      await expect(store.clear()).rejects.toThrow(
        'Cache store has been destroyed',
      );
    });
  });

  describe('input validation', () => {
    it('should reject empty hash values', async () => {
      await expect(store.get('')).rejects.toThrow('hash must not be empty');
      await expect(store.set('', 'value', 10)).rejects.toThrow(
        'hash must not be empty',
      );
      await expect(store.delete('')).rejects.toThrow('hash must not be empty');
    });

    it('should reject oversized hash values', async () => {
      const oversizedHash = 'x'.repeat(513);
      await expect(store.get(oversizedHash)).rejects.toThrow(
        'hash exceeds maximum length',
      );
    });
  });

  describe('DynamoDB key structure', () => {
    it('should use CACHE# prefix for pk and sk', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      await store.set('my-hash', 'value', 60);

      const putInput = ddbMock.commandCalls(PutCommand)[0]!.args[0].input;
      expect(putInput.Item?.pk).toBe('CACHE#my-hash');
      expect(putInput.Item?.sk).toBe('CACHE#my-hash');
    });

    it('should use correct key structure for get', async () => {
      ddbMock.on(GetCommand).resolvesOnce({});
      await store.get('my-hash');

      const getInput = ddbMock.commandCalls(GetCommand)[0]!.args[0].input;
      expect(getInput.Key?.pk).toBe('CACHE#my-hash');
      expect(getInput.Key?.sk).toBe('CACHE#my-hash');
    });
  });

  describe('tag-based invalidation', () => {
    it('setWithTags writes cache entry and tag items', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // deleteTagsForHash
      ddbMock.on(BatchWriteCommand).resolvesOnce({});

      const nowEpoch = Math.floor(Date.now() / 1000);
      await store.setWithTags('hash1', 'value1', 60, ['tagA', 'tagB']);

      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(1);

      const batchInput =
        ddbMock.commandCalls(BatchWriteCommand)[0]!.args[0].input;
      const requests = batchInput.RequestItems?.['http-client-toolkit'] ?? [];
      expect(requests).toHaveLength(2);

      const tagA = requests[0]!.PutRequest!.Item;
      expect(tagA?.pk).toBe('TAG#tagA');
      expect(tagA?.sk).toBe('CACHE#hash1');
      expect(tagA?.ttl).toBeGreaterThanOrEqual(nowEpoch + 60);
      expect(tagA?.ttl).toBeLessThanOrEqual(nowEpoch + 61);

      const tagB = requests[1]!.PutRequest!.Item;
      expect(tagB?.pk).toBe('TAG#tagB');
      expect(tagB?.sk).toBe('CACHE#hash1');
      expect(tagB?.ttl).toBeGreaterThanOrEqual(nowEpoch + 60);
      expect(tagB?.ttl).toBeLessThanOrEqual(nowEpoch + 61);
    });

    it('setWithTags skips tag writes when tags array is empty', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // deleteTagsForHash

      await store.setWithTags('hash1', 'value1', 60, []);

      expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
      // BatchWriteCommand should not be called (no new tags, no old tags to clean)
      expect(ddbMock.commandCalls(BatchWriteCommand).length).toBe(0);
    });

    it('setWithTags handles zero TTL for tags', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // deleteTagsForHash
      ddbMock.on(BatchWriteCommand).resolvesOnce({});

      await store.setWithTags('hash1', 'value1', 0, ['tagA']);

      const batchInput =
        ddbMock.commandCalls(BatchWriteCommand)[0]!.args[0].input;
      const requests = batchInput.RequestItems?.['http-client-toolkit'] ?? [];
      expect(requests).toHaveLength(1);
      expect(requests[0]!.PutRequest!.Item?.ttl).toBe(0);
    });

    it('setWithTags handles negative TTL for tags', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // deleteTagsForHash
      ddbMock.on(BatchWriteCommand).resolvesOnce({});

      const nowEpoch = Math.floor(Date.now() / 1000);
      await store.setWithTags('hash1', 'value1', -1, ['tagA']);

      const batchInput =
        ddbMock.commandCalls(BatchWriteCommand)[0]!.args[0].input;
      const requests = batchInput.RequestItems?.['http-client-toolkit'] ?? [];
      expect(requests).toHaveLength(1);
      expect(requests[0]!.PutRequest!.Item?.ttl).toBeCloseTo(nowEpoch, 0);
    });

    it('invalidateByTag queries and deletes tag items and cache entries', async () => {
      ddbMock.on(QueryCommand).resolvesOnce({
        Items: [
          { pk: 'TAG#tagA', sk: 'CACHE#hash1' },
          { pk: 'TAG#tagA', sk: 'CACHE#hash2' },
        ],
      });
      ddbMock.on(BatchWriteCommand).resolves({});

      const count = await store.invalidateByTag('tagA');

      expect(count).toBe(2);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);

      const queryInput = ddbMock.commandCalls(QueryCommand)[0]!.args[0].input;
      expect(queryInput.KeyConditionExpression).toBe('pk = :pk');
      expect(queryInput.ExpressionAttributeValues?.[':pk']).toBe('TAG#tagA');

      // Should delete both cache entries and both tag items (4 deletes total)
      const batchCalls = ddbMock.commandCalls(BatchWriteCommand);
      const allDeleteRequests = batchCalls.flatMap(
        (call) =>
          call.args[0].input.RequestItems?.['http-client-toolkit'] ?? [],
      );

      const deleteKeys = allDeleteRequests.map((req) => req.DeleteRequest!.Key);
      expect(deleteKeys).toContainEqual({
        pk: 'CACHE#hash1',
        sk: 'CACHE#hash1',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'CACHE#hash2',
        sk: 'CACHE#hash2',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagA',
        sk: 'CACHE#hash1',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagA',
        sk: 'CACHE#hash2',
      });
    });

    it('invalidateByTag returns 0 when no tag items found', async () => {
      ddbMock.on(QueryCommand).resolvesOnce({ Items: [] });

      const count = await store.invalidateByTag('tagA');

      expect(count).toBe(0);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(BatchWriteCommand).length).toBe(0);
    });

    it('invalidateByTags aggregates across multiple tags and deduplicates', async () => {
      // First tag query: tagA has hash1 and hash2
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [
            { pk: 'TAG#tagA', sk: 'CACHE#hash1' },
            { pk: 'TAG#tagA', sk: 'CACHE#hash2' },
          ],
        })
        // Second tag query: tagB has hash2 and hash3 (hash2 is duplicate)
        .resolvesOnce({
          Items: [
            { pk: 'TAG#tagB', sk: 'CACHE#hash2' },
            { pk: 'TAG#tagB', sk: 'CACHE#hash3' },
          ],
        });
      ddbMock.on(BatchWriteCommand).resolves({});

      const count = await store.invalidateByTags(['tagA', 'tagB']);

      // Should return 3 unique hashes (hash1, hash2, hash3)
      expect(count).toBe(3);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(2);

      // Verify delete keys: 3 unique cache entries + 4 tag items = 7 total deletes
      const batchCalls = ddbMock.commandCalls(BatchWriteCommand);
      const allDeleteRequests = batchCalls.flatMap(
        (call) =>
          call.args[0].input.RequestItems?.['http-client-toolkit'] ?? [],
      );

      const deleteKeys = allDeleteRequests.map((req) => req.DeleteRequest!.Key);

      // Cache entries (deduplicated)
      expect(deleteKeys).toContainEqual({
        pk: 'CACHE#hash1',
        sk: 'CACHE#hash1',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'CACHE#hash2',
        sk: 'CACHE#hash2',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'CACHE#hash3',
        sk: 'CACHE#hash3',
      });

      // CACHE#hash2 cache entry should only appear once
      const hash2CacheDeletes = deleteKeys.filter(
        (key) => key?.pk === 'CACHE#hash2' && key?.sk === 'CACHE#hash2',
      );
      expect(hash2CacheDeletes).toHaveLength(1);

      // All 4 tag items should be deleted
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagA',
        sk: 'CACHE#hash1',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagA',
        sk: 'CACHE#hash2',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagB',
        sk: 'CACHE#hash2',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagB',
        sk: 'CACHE#hash3',
      });
    });

    it('invalidateByTags returns 0 for empty tags array', async () => {
      const count = await store.invalidateByTags([]);

      expect(count).toBe(0);
      expect(ddbMock.commandCalls(QueryCommand).length).toBe(0);
      expect(ddbMock.commandCalls(BatchWriteCommand).length).toBe(0);
    });

    it('invalidateByTags returns 0 when tags have no associated entries', async () => {
      ddbMock.on(QueryCommand).resolves({ Items: [] });

      const count = await store.invalidateByTags(['nonexistent']);

      expect(count).toBe(0);
      expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(1);
      expect(ddbMock.commandCalls(BatchWriteCommand).length).toBe(0);
    });

    it('invalidateByTag throws on destroyed store', async () => {
      store.destroy();

      await expect(store.invalidateByTag('tagA')).rejects.toThrow(
        'Cache store has been destroyed',
      );
    });

    it('invalidateByTags throws on destroyed store', async () => {
      store.destroy();

      await expect(store.invalidateByTags(['tagA'])).rejects.toThrow(
        'Cache store has been destroyed',
      );
    });

    it('invalidateByTag throws table-missing error', async () => {
      ddbMock.on(QueryCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.invalidateByTag('tagA')).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('invalidateByTag throws table-missing on batch delete', async () => {
      ddbMock.on(QueryCommand).resolvesOnce({
        Items: [{ pk: 'TAG#tagA', sk: 'CACHE#hash1' }],
      });
      ddbMock.on(BatchWriteCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.invalidateByTag('tagA')).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('invalidateByTags throws table-missing error on query', async () => {
      ddbMock.on(QueryCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.invalidateByTags(['tagA'])).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('invalidateByTags throws table-missing error on batch delete', async () => {
      ddbMock
        .on(QueryCommand)
        .resolvesOnce({
          Items: [{ pk: 'TAG#tagA', sk: 'CACHE#hash1' }],
        })
        .resolvesOnce({
          Items: [{ pk: 'TAG#tagB', sk: 'CACHE#hash2' }],
        });
      ddbMock.on(BatchWriteCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(store.invalidateByTags(['tagA', 'tagB'])).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });

    it('delete should clean up associated tag items', async () => {
      ddbMock.on(DeleteCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({
        Items: [
          { pk: 'TAG#tagA', sk: 'CACHE#hash1' },
          { pk: 'TAG#tagB', sk: 'CACHE#hash1' },
        ],
      });
      ddbMock.on(BatchWriteCommand).resolvesOnce({});

      await store.delete('hash1');

      // Verify the scan looked for TAG items referencing this hash
      const scanInput = ddbMock.commandCalls(ScanCommand)[0]!.args[0].input;
      expect(scanInput.FilterExpression).toBe(
        'begins_with(pk, :tagPrefix) AND sk = :sk',
      );
      expect(scanInput.ExpressionAttributeValues?.[':sk']).toBe('CACHE#hash1');

      // Verify the tag items were deleted
      const batchCalls = ddbMock.commandCalls(BatchWriteCommand);
      const allDeleteRequests = batchCalls.flatMap(
        (call) =>
          call.args[0].input.RequestItems?.['http-client-toolkit'] ?? [],
      );
      const deleteKeys = allDeleteRequests.map((req) => req.DeleteRequest!.Key);
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagA',
        sk: 'CACHE#hash1',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagB',
        sk: 'CACHE#hash1',
      });
    });

    it('setWithTags should clean up old tags before writing new ones', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      // deleteTagsForHash finds old tag items
      ddbMock.on(ScanCommand).resolvesOnce({
        Items: [{ pk: 'TAG#oldTag', sk: 'CACHE#hash1' }],
      });
      // First BatchWrite: delete old tags, Second BatchWrite: write new tags
      ddbMock.on(BatchWriteCommand).resolves({});

      await store.setWithTags('hash1', 'value1', 60, ['newTag']);

      // Verify old tag was deleted and new tag was written
      const batchCalls = ddbMock.commandCalls(BatchWriteCommand);
      expect(batchCalls.length).toBe(2);

      // First batch: delete old tag
      const deleteRequests =
        batchCalls[0]!.args[0].input.RequestItems?.['http-client-toolkit'] ??
        [];
      expect(deleteRequests[0]!.DeleteRequest!.Key).toEqual({
        pk: 'TAG#oldTag',
        sk: 'CACHE#hash1',
      });

      // Second batch: write new tag
      const putRequests =
        batchCalls[1]!.args[0].input.RequestItems?.['http-client-toolkit'] ??
        [];
      expect(putRequests[0]!.PutRequest!.Item?.pk).toBe('TAG#newTag');
      expect(putRequests[0]!.PutRequest!.Item?.sk).toBe('CACHE#hash1');
    });

    it('clear without scope should also delete TAG items', async () => {
      ddbMock.on(ScanCommand).resolvesOnce({
        Items: [
          { pk: 'CACHE#k1', sk: 'CACHE#k1' },
          { pk: 'TAG#tagA', sk: 'CACHE#k1' },
        ],
      });
      ddbMock.on(BatchWriteCommand).resolvesOnce({});

      await store.clear();

      const batchCalls = ddbMock.commandCalls(BatchWriteCommand);
      const allDeleteRequests = batchCalls.flatMap(
        (call) =>
          call.args[0].input.RequestItems?.['http-client-toolkit'] ?? [],
      );
      const deleteKeys = allDeleteRequests.map((req) => req.DeleteRequest!.Key);
      expect(deleteKeys).toContainEqual({
        pk: 'CACHE#k1',
        sk: 'CACHE#k1',
      });
      expect(deleteKeys).toContainEqual({
        pk: 'TAG#tagA',
        sk: 'CACHE#k1',
      });
    });

    it('setWithTags throws table-missing on BatchWriteCommand', async () => {
      ddbMock.on(PutCommand).resolvesOnce({});
      ddbMock.on(ScanCommand).resolvesOnce({ Items: [] }); // deleteTagsForHash
      ddbMock.on(BatchWriteCommand).rejectsOnce(
        new ResourceNotFoundException({
          message: 'Requested resource not found',
          $metadata: {},
        }),
      );

      await expect(
        store.setWithTags('hash1', 'value1', 60, ['tagA']),
      ).rejects.toThrow(
        'was not found. Create the table using your infrastructure',
      );
    });
  });
  it('propagates tag cleanup scan failures during deletion', async () => {
    const failure = new Error('tag scan failed');
    ddbMock.on(DeleteCommand).resolves({});
    ddbMock.on(ScanCommand).rejects(failure);
    await expect(store.delete('failed-tags')).rejects.toBe(failure);
  });
});
