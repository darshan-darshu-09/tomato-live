import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { parseRedisUrl } from './redis.util';

/**
 * Atomic Lua script to reserve a rider's pending offer slot without exceeding capacity.
 * KEYS[1] = rider:pending_offers:{riderId} (ZSET of offerId -> expireEpochMs)
 * KEYS[2] = rider:active_orders:{riderId}  (SET of active orderIds)
 * ARGV[1] = nowMs
 * ARGV[2] = capacity
 * ARGV[3] = offerId
 * ARGV[4] = expiresAtMs
 * Returns 1 if reserved, 0 if rider is at capacity (active + pending >= capacity).
 */
const RESERVE_OFFER_SLOT_LUA = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]))
local pending = redis.call('ZCARD', KEYS[1])
local active = redis.call('SCARD', KEYS[2])
if (pending + active) >= tonumber(ARGV[2]) then
  return 0
end
redis.call('ZADD', KEYS[1], tonumber(ARGV[4]), ARGV[3])
redis.call('PEXPIRE', KEYS[1], 120000)
return 1
`;

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  public readonly client: Redis;
  public readonly pub: Redis;
  public readonly sub: Redis;

  constructor(private readonly config: ConfigService) {
    const redisUrl = this.config.get<string>('REDIS_URL') || 'redis://localhost:6379';
    const opts = { ...parseRedisUrl(redisUrl), maxRetriesPerRequest: 3 };
    this.client = new Redis(opts);
    this.pub = new Redis(opts);
    this.sub = new Redis(opts);

    this.client.on('error', (err) => this.logger.error(`Redis client error: ${err.message}`));
  }

  async tryReserveRiderOfferSlot(
    riderId: string,
    capacity: number,
    offerId: string,
    expiresAtMs: number,
  ): Promise<boolean> {
    const res = await this.client.eval(
      RESERVE_OFFER_SLOT_LUA,
      2,
      `rider:pending_offers:${riderId}`,
      `rider:active_orders:${riderId}`,
      Date.now().toString(),
      capacity.toString(),
      offerId,
      expiresAtMs.toString(),
    );
    return Number(res) === 1;
  }

  async releaseRiderOfferSlot(riderId: string, offerId: string): Promise<void> {
    await this.client.zrem(`rider:pending_offers:${riderId}`, offerId);
  }

  async acquireLock(key: string, ttlMs = 5000): Promise<string | null> {
    const token = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const ok = await this.client.set(`lock:${key}`, token, 'PX', ttlMs, 'NX');
    return ok === 'OK' ? token : null;
  }

  async releaseLock(key: string, token: string): Promise<void> {
    const script = `
      if redis.call("get", KEYS[1]) == ARGV[1] then
        return redis.call("del", KEYS[1])
      else
        return 0
      end
    `;
    await this.client.eval(script, 1, `lock:${key}`, token);
  }

  async onModuleDestroy() {
    await Promise.allSettled([this.client.quit(), this.pub.quit(), this.sub.quit()]);
  }
}