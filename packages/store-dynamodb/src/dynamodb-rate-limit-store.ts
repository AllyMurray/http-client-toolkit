import { randomUUID } from 'crypto';
import {
  DynamoDBClient,
  type DynamoDBClientConfig,
} from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import {
  type RateLimitConfig,
  type RateLimitStore,
  DEFAULT_RATE_LIMIT,
} from '@http-client-toolkit/core';
import {
  assertDynamoKeyPart,
  batchDeleteWithRetries,
  isConditionalTransactionFailure,
  queryCountAllPages,
  queryCountUpTo,
} from './dynamodb-utils.js';
import { throwIfDynamoTableMissing } from './table-missing-error.js';
import { DEFAULT_TABLE_NAME } from './table.js';

export interface DynamoDBRateLimitStoreOptions {
  client?: DynamoDBDocumentClient | DynamoDBClient;
  region?: string;
  tableName?: string;
  defaultConfig?: RateLimitConfig;
  resourceConfigs?: Map<string, RateLimitConfig>;
}

export class DynamoDBRateLimitStore implements RateLimitStore {
  private readonly docClient: DynamoDBDocumentClient;
  private readonly rawClient: DynamoDBClient | undefined;
  private readonly isClientManaged: boolean;
  private readonly tableName: string;
  private defaultConfig: RateLimitConfig;
  private resourceConfigs: Map<string, RateLimitConfig>;
  private isDestroyed = false;

  constructor({
    client,
    region,
    tableName = DEFAULT_TABLE_NAME,
    defaultConfig = DEFAULT_RATE_LIMIT,
    resourceConfigs = new Map<string, RateLimitConfig>(),
  }: DynamoDBRateLimitStoreOptions = {}) {
    this.tableName = tableName;
    this.defaultConfig = defaultConfig;
    this.resourceConfigs = resourceConfigs;

    if (client instanceof DynamoDBDocumentClient) {
      this.docClient = client;
      this.isClientManaged = false;
    } else if (client instanceof DynamoDBClient) {
      this.docClient = DynamoDBDocumentClient.from(client);
      this.isClientManaged = false;
    } else {
      const config: DynamoDBClientConfig = {};
      if (region) config.region = region;
      this.rawClient = new DynamoDBClient(config);
      this.docClient = DynamoDBDocumentClient.from(this.rawClient);
      this.isClientManaged = true;
    }
  }

  async canProceed(resource: string): Promise<boolean> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    this.assertValidResource(resource);

    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;
    const now = Date.now();
    const windowStart = now - config.windowMs;

    const hasCapacity = await this.hasCapacityInWindow(
      resource,
      windowStart,
      config.limit,
    );
    return hasCapacity;
  }

  async acquire(resource: string): Promise<boolean> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    this.assertValidResource(resource);

    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;
    if (config.limit <= 0) {
      return false;
    }

    const now = Date.now();
    const windowStart = now - config.windowMs;
    const ttl = Math.floor((now + config.windowMs) / 1000);
    const eventId = randomUUID();
    const slotPrefix = `RATELIMIT_SLOT#${resource}`;
    const startSlot = Math.floor(Math.random() * config.limit);

    for (let offset = 0; offset < config.limit; offset++) {
      const slot = (startSlot + offset) % config.limit;

      try {
        await this.docClient.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.tableName,
                  Item: {
                    pk: slotPrefix,
                    sk: `SLOT#${slot}`,
                    timestamp: now,
                    ttl,
                  },
                  ConditionExpression:
                    'attribute_not_exists(pk) OR #timestamp < :windowStart',
                  ExpressionAttributeNames: {
                    '#timestamp': 'timestamp',
                  },
                  ExpressionAttributeValues: {
                    ':windowStart': windowStart,
                  },
                },
              },
              {
                Put: {
                  TableName: this.tableName,
                  Item: {
                    pk: `RATELIMIT#${resource}`,
                    sk: `TS#${now}#${eventId}`,
                    ttl,
                    timestamp: now,
                  },
                },
              },
            ],
          }),
        );

        return true;
      } catch (error: unknown) {
        throwIfDynamoTableMissing(error, this.tableName);

        if (isConditionalTransactionFailure(error)) {
          continue;
        }

        throw error;
      }
    }

    return false;
  }

  async record(resource: string): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    this.assertValidResource(resource);

    const now = Date.now();
    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;
    const ttl = Math.floor((now + config.windowMs) / 1000);
    const uuid = randomUUID();

    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: `RATELIMIT#${resource}`,
            sk: `TS#${now}#${uuid}`,
            ttl,
            timestamp: now,
          },
        }),
      );
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }
  }

  async getStatus(resource: string): Promise<{
    remaining: number;
    resetTime: Date;
    limit: number;
  }> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    this.assertValidResource(resource);

    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;
    const now = Date.now();
    const windowStart = now - config.windowMs;

    const currentRequests = await this.countRequestsInWindow(
      resource,
      windowStart,
    );
    const remaining = Math.max(0, config.limit - currentRequests);

    return {
      remaining,
      resetTime: new Date(now + config.windowMs),
      limit: config.limit,
    };
  }

  async reset(resource: string): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    this.assertValidResource(resource);

    await this.deleteResourceItems(resource);
  }

  async getWaitTime(resource: string): Promise<number> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    this.assertValidResource(resource);

    const config = this.resourceConfigs.get(resource) ?? this.defaultConfig;

    if (config.limit === 0) {
      return config.windowMs;
    }

    const now = Date.now();
    const windowStart = now - config.windowMs;

    const hasCapacity = await this.hasCapacityInWindow(
      resource,
      windowStart,
      config.limit,
    );

    if (hasCapacity) {
      return 0;
    }

    // Find oldest request in window
    let result;
    try {
      result = await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk AND sk >= :skStart',
          ExpressionAttributeValues: {
            ':pk': `RATELIMIT#${resource}`,
            ':skStart': `TS#${windowStart}`,
          },
          Limit: 1,
          ScanIndexForward: true,
        }),
      );
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }

    const oldestItem = result.Items?.[0];
    if (!oldestItem) {
      return 0;
    }

    const oldestTimestamp = oldestItem['timestamp'] as number | undefined;
    if (!oldestTimestamp) {
      return 0;
    }

    const timeUntilOldestExpires = oldestTimestamp + config.windowMs - now;
    return Math.max(0, timeUntilOldestExpires);
  }

  setResourceConfig(resource: string, config: RateLimitConfig): void {
    this.assertValidResource(resource);
    if (resource === '__default__') {
      this.defaultConfig = config;
      return;
    }
    this.resourceConfigs.set(resource, config);
  }

  getResourceConfig(resource: string): RateLimitConfig {
    this.assertValidResource(resource);
    return this.resourceConfigs.get(resource) ?? this.defaultConfig;
  }

  async setCooldown(origin: string, cooldownUntilMs: number): Promise<void> {
    const pk = `COOLDOWN#${origin}`;
    const ttl = Math.floor(cooldownUntilMs / 1000);

    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: { pk, sk: pk, cooldownUntil: cooldownUntilMs, ttl },
        }),
      );
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }
  }

  async getCooldown(origin: string): Promise<number | undefined> {
    const pk = `COOLDOWN#${origin}`;

    let result;
    try {
      result = await this.docClient.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { pk, sk: pk },
        }),
      );
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }

    if (!result.Item) return undefined;

    const cooldownUntil = result.Item['cooldownUntil'] as number;
    if (Date.now() >= cooldownUntil) {
      await this.clearCooldown(origin);
      return undefined;
    }
    return cooldownUntil;
  }

  async clearCooldown(origin: string): Promise<void> {
    const pk = `COOLDOWN#${origin}`;

    try {
      await this.docClient.send(
        new DeleteCommand({
          TableName: this.tableName,
          Key: { pk, sk: pk },
        }),
      );
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }
  }

  async clear(): Promise<void> {
    if (this.isDestroyed) {
      throw new Error('Rate limit store has been destroyed');
    }

    let lastEvaluatedKey: Record<string, unknown> | undefined;

    do {
      let scanResult;
      try {
        scanResult = await this.docClient.send(
          new ScanCommand({
            TableName: this.tableName,
            FilterExpression:
              'begins_with(pk, :prefix) OR begins_with(pk, :slotPrefix) OR begins_with(pk, :cooldownPrefix)',
            ExpressionAttributeValues: {
              ':prefix': 'RATELIMIT#',
              ':slotPrefix': 'RATELIMIT_SLOT#',
              ':cooldownPrefix': 'COOLDOWN#',
            },
            ProjectionExpression: 'pk, sk',
            ExclusiveStartKey: lastEvaluatedKey,
          }),
        );
      } catch (error: unknown) {
        throwIfDynamoTableMissing(error, this.tableName);
        throw error;
      }

      const items = scanResult.Items ?? [];
      if (items.length > 0) {
        try {
          await batchDeleteWithRetries(
            this.docClient,
            this.tableName,
            items.map((item) => ({ pk: item['pk'], sk: item['sk'] })),
          );
        } catch (error: unknown) {
          throwIfDynamoTableMissing(error, this.tableName);
          throw error;
        }
      }

      lastEvaluatedKey = scanResult.LastEvaluatedKey as
        Record<string, unknown> | undefined;
    } while (lastEvaluatedKey);
  }

  async close(): Promise<void> {
    this.isDestroyed = true;

    if (this.isClientManaged && this.rawClient) {
      this.rawClient.destroy();
    }
  }

  destroy(): void {
    this.close();
  }

  private async countRequestsInWindow(
    resource: string,
    windowStart: number,
  ): Promise<number> {
    try {
      return await queryCountAllPages(this.docClient, {
        TableName: this.tableName,
        KeyConditionExpression: 'pk = :pk AND sk >= :skStart',
        ExpressionAttributeValues: {
          ':pk': `RATELIMIT#${resource}`,
          ':skStart': `TS#${windowStart}`,
        },
        Select: 'COUNT',
      });
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }
  }

  private async hasCapacityInWindow(
    resource: string,
    windowStart: number,
    limit: number,
  ): Promise<boolean> {
    try {
      const { reachedLimit } = await queryCountUpTo(
        this.docClient,
        {
          TableName: this.tableName,
          KeyConditionExpression: 'pk = :pk AND sk >= :skStart',
          ExpressionAttributeValues: {
            ':pk': `RATELIMIT#${resource}`,
            ':skStart': `TS#${windowStart}`,
          },
        },
        limit,
      );

      return !reachedLimit;
    } catch (error: unknown) {
      throwIfDynamoTableMissing(error, this.tableName);
      throw error;
    }
  }

  private async deleteResourceItems(resource: string): Promise<void> {
    const partitionKeys = [
      `RATELIMIT#${resource}`,
      `RATELIMIT_SLOT#${resource}`,
    ];

    for (const pk of partitionKeys) {
      let lastEvaluatedKey: Record<string, unknown> | undefined;

      do {
        let queryResult;
        try {
          queryResult = await this.docClient.send(
            new QueryCommand({
              TableName: this.tableName,
              KeyConditionExpression: 'pk = :pk',
              ExpressionAttributeValues: { ':pk': pk },
              ProjectionExpression: 'pk, sk',
              ExclusiveStartKey: lastEvaluatedKey,
            }),
          );
        } catch (error: unknown) {
          throwIfDynamoTableMissing(error, this.tableName);
          throw error;
        }

        const items = queryResult.Items ?? [];
        if (items.length > 0) {
          try {
            await batchDeleteWithRetries(
              this.docClient,
              this.tableName,
              items.map((item) => ({ pk: item['pk'], sk: item['sk'] })),
            );
          } catch (error: unknown) {
            throwIfDynamoTableMissing(error, this.tableName);
            throw error;
          }
        }

        lastEvaluatedKey = queryResult.LastEvaluatedKey as
          Record<string, unknown> | undefined;
      } while (lastEvaluatedKey);
    }
  }

  private assertValidResource(resource: string): void {
    assertDynamoKeyPart(resource, 'resource');
  }
}
