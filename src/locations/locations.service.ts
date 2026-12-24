import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { RedisService } from '../redis/redis.service';

export interface RiderLocationSnapshot {
  riderId: string;
  lat: number;
  lng: number;
  speedKmh: number | null;
  heading: number | null;
  updatedAt: number;
  online: boolean;
}

export interface NearbyRiderCandidate {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
}

@Injectable()
export class LocationsService {
  private readonly logger = new Logger(LocationsService.name);
  private readonly GEO_KEY = 'riders:geo';
  private readonly LAST_SEEN_KEY = 'riders:last_seen';
  private readonly offlineTtlSec: number;

  constructor(
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {
    this.offlineTtlSec = parseInt(
      this.config.get<string>('RIDER_OFFLINE_TTL_SECONDS') || '60',
      10,
    );
  }

  /**
   * High-frequency ping ingestion (every 5s per rider).
   * Single Redis pipeline — zero PostgreSQL writes on location pings.
   */
  async updateRiderLocation(
    riderId: string,
    lat: number,
    lng: number,
    speedKmh?: number,
    heading?: number,
  ): Promise<RiderLocationSnapshot> {
    const now = Date.now();
    const pipeline = this.redis.client.pipeline();

    pipeline.geoadd(this.GEO_KEY, lng, lat, riderId);
    pipeline.hset(`rider:meta:${riderId}`, {
      lat: lat.toString(),
      lng: lng.toString(),
      speedKmh: speedKmh != null ? speedKmh.toString() : '',
      heading: heading != null ? heading.toString() : '',
      updatedAt: now.toString(),
    });
    pipeline.expire(`rider:meta:${riderId}`, 3600);
    pipeline.set(`rider:heartbeat:${riderId}`, '1', 'EX', this.offlineTtlSec);
    pipeline.zadd(this.LAST_SEEN_KEY, now, riderId);

    await pipeline.exec();

    return {
      riderId,
      lat,
      lng,
      speedKmh: speedKmh ?? null,
      heading: heading ?? null,
      updatedAt: now,
      online: true,
    };
  }

  async getRiderLocation(riderId: string): Promise<RiderLocationSnapshot | null> {
    const pipeline = this.redis.client.pipeline();
    pipeline.hgetall(`rider:meta:${riderId}`);
    pipeline.exists(`rider:heartbeat:${riderId}`);
    const results = await pipeline.exec();

    const meta = results?.[0]?.[1] as Record<string, string> | null;
    const online = Number(results?.[1]?.[1] ?? 0) === 1;

    if (!meta || !meta.lat || !meta.lng) return null;

    return {
      riderId,
      lat: parseFloat(meta.lat),
      lng: parseFloat(meta.lng),
      speedKmh: meta.speedKmh ? parseFloat(meta.speedKmh) : null,
      heading: meta.heading ? parseFloat(meta.heading) : null,
      updatedAt: parseInt(meta.updatedAt || '0', 10),
      online,
    };
  }

  async isRiderOnline(riderId: string): Promise<boolean> {
    const exists = await this.redis.client.exists(`rider:heartbeat:${riderId}`);
    return exists === 1;
  }

  /**
   * Nearest online riders sorted ascending by distance.
   * Verifies 60-second heartbeat TTL in a single pipeline so stale riders are NEVER offered orders.
   */
  async findNearestOnlineRiders(
    lat: number,
    lng: number,
    radiusKm: number,
    limit = 40,
  ): Promise<NearbyRiderCandidate[]> {
    const raw = (await this.redis.client.call(
      'GEOSEARCH',
      this.GEO_KEY,
      'FROMLONLAT',
      lng.toString(),
      lat.toString(),
      'BYRADIUS',
      radiusKm.toString(),
      'km',
      'ASC',
      'COUNT',
      limit.toString(),
      'WITHDIST',
      'WITHCOORD',
    )) as Array<[string, string, [string, string]]>;

    if (!raw || raw.length === 0) return [];

    const hbPipeline = this.redis.client.pipeline();
    for (const entry of raw) {
      hbPipeline.exists(`rider:heartbeat:${entry[0]}`);
    }
    const hbResults = await hbPipeline.exec();

    const candidates: NearbyRiderCandidate[] = [];
    const staleIds: string[] = [];

    raw.forEach((entry, idx) => {
      const riderId = entry[0];
      const distanceKm = parseFloat(entry[1]);
      const [rLng, rLat] = entry[2];
      const isOnline = Number(hbResults?.[idx]?.[1] ?? 0) === 1;

      if (isOnline) {
        candidates.push({
          riderId,
          distanceKm,
          lat: parseFloat(rLat),
          lng: parseFloat(rLng),
        });
      } else {
        staleIds.push(riderId);
      }
    });

    if (staleIds.length > 0) {
      // Lazy prune offline riders from GEO index
      await this.redis.client.zrem(this.GEO_KEY, ...staleIds);
    }

    return candidates;
  }

  async countOnlineRidersNear(lat: number, lng: number, radiusKm = 3): Promise<number> {
    const riders = await this.findNearestOnlineRiders(lat, lng, radiusKm, 100);
    return riders.length;
  }

  /**
   * Background sweeper every 15s removes riders silent > 60 seconds from the GEO index.
   */
  @Cron('*/15 * * * * *')
  async sweepOfflineRiders(): Promise<void> {
    const cutoffMs = Date.now() - this.offlineTtlSec * 1000;
    const staleRiderIds = await this.redis.client.zrangebyscore(
      this.LAST_SEEN_KEY,
      '-inf',
      cutoffMs,
    );

    if (staleRiderIds.length === 0) return;

    const pipeline = this.redis.client.pipeline();
    pipeline.zrem(this.GEO_KEY, ...staleRiderIds);
    pipeline.zrem(this.LAST_SEEN_KEY, ...staleRiderIds);
    await pipeline.exec();

    this.logger.debug(`Pruned ${staleRiderIds.length} offline riders (> ${this.offlineTtlSec}s silent)`);
  }
}