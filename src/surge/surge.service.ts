import { Injectable } from '@nestjs/common';
import { geoGridKey } from '../common/utils/geo.util';
import { LocationsService } from '../locations/locations.service';
import { RedisService } from '../redis/redis.service';

export interface SurgeStatus {
  zone: string;
  activeDemand: number;
  onlineSupply: number;
  ratio: number;
  multiplier: number;
  isSurging: boolean;
  recommendedRadiusKm: number;
}

@Injectable()
export class SurgeService {
  constructor(
    private readonly redis: RedisService,
    private readonly locations: LocationsService,
  ) {}

  async recordOrderDemand(lat: number, lng: number): Promise<void> {
    const zone = geoGridKey(lat, lng);
    const key = `surge:demand:${zone}`;
    const now = Date.now();
    const pipeline = this.redis.client.pipeline();
    pipeline.zadd(key, now, `${now}-${Math.random().toString(36).slice(2, 8)}`);
    pipeline.zremrangebyscore(key, '-inf', now - 15 * 60 * 1000); // rolling 15-min window
    pipeline.expire(key, 1800);
    await pipeline.exec();
  }

  async getZoneSurge(lat: number, lng: number): Promise<SurgeStatus> {
    const zone = geoGridKey(lat, lng);
    const key = `surge:demand:${zone}`;
    const now = Date.now();

    await this.redis.client.zremrangebyscore(key, '-inf', now - 15 * 60 * 1000);
    const activeDemand = await this.redis.client.zcard(key);
    const onlineSupply = await this.locations.countOnlineRidersNear(lat, lng, 4);

    const effectiveSupply = Math.max(1, onlineSupply);
    const ratio = Number((activeDemand / effectiveSupply).toFixed(2));

    let multiplier = 1.0;
    if (ratio >= 4.0) multiplier = 2.0;
    else if (ratio >= 2.5) multiplier = 1.6;
    else if (ratio >= 1.5) multiplier = 1.3;
    else if (ratio >= 1.1) multiplier = 1.15;

    const recommendedRadiusKm = multiplier >= 1.6 ? 10 : multiplier >= 1.3 ? 7 : 4;

    return {
      zone,
      activeDemand,
      onlineSupply,
      ratio,
      multiplier,
      isSurging: multiplier > 1.0,
      recommendedRadiusKm,
    };
  }
}