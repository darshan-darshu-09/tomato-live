import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Observable, Subject, concat, filter, from, interval, map, merge } from 'rxjs';
import { estimateEtaSeconds } from '../common/utils/geo.util';
import { LocationsService } from '../locations/locations.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

export interface TrackingEventPayload {
  type:
    | 'order_snapshot'
    | 'status_update'
    | 'rider_assigned'
    | 'location_update'
    | 'payment_succeeded'
    | 'heartbeat';
  order_id: string;
  status?: string;
  payment_status?: string;
  rider_id?: string | null;
  rider_location?: { lat: number; lng: number; updated_at: number } | null;
  eta_seconds?: number | null;
  eta_minutes?: number | null;
  surge_multiplier?: number;
  batch_group_id?: string | null;
  timestamp: string;
}

@Injectable()
export class TrackingService implements OnModuleInit {
  private readonly logger = new Logger(TrackingService.name);
  private readonly events$ = new Subject<TrackingEventPayload>();
  private readonly CHANNEL_PREFIX = 'tracking:order:';

  constructor(
    private readonly redis: RedisService,
    private readonly prisma: PrismaService,
    private readonly locations: LocationsService,
  ) {}

  async onModuleInit() {
    await this.redis.sub.psubscribe(`${this.CHANNEL_PREFIX}*`);
    this.redis.sub.on('pmessage', (_pattern, _channel, message) => {
      try {
        const parsed = JSON.parse(message) as TrackingEventPayload;
        this.events$.next(parsed);
      } catch (err) {
        this.logger.warn(`Failed to parse tracking message: ${err}`);
      }
    });
  }

  async publishOrderEvent(payload: TrackingEventPayload): Promise<void> {
    await this.redis.pub.publish(
      `${this.CHANNEL_PREFIX}${payload.order_id}`,
      JSON.stringify(payload),
    );
  }

  async buildOrderSnapshot(orderId: string): Promise<TrackingEventPayload | null> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });
    if (!order) return null;

    const riderLoc = order.riderId
      ? await this.locations.getRiderLocation(order.riderId)
      : null;

    const etaSeconds = estimateEtaSeconds({
      status: order.status,
      restaurantLat: order.restaurant.lat,
      restaurantLng: order.restaurant.lng,
      deliveryLat: order.deliveryLat,
      deliveryLng: order.deliveryLng,
      riderLat: riderLoc?.lat,
      riderLng: riderLoc?.lng,
      riderSpeedKmh: riderLoc?.speedKmh,
      surgeMultiplier: order.surgeMultiplier,
    });

    return {
      type: 'order_snapshot',
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      rider_id: order.riderId,
      rider_location: riderLoc
        ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.updatedAt }
        : null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds != null ? Math.ceil(etaSeconds / 60) : null,
      surge_multiplier: order.surgeMultiplier,
      batch_group_id: order.batchGroupId,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Called on every rider location ping.
   * O(1) Redis SMEMBERS check — only queries DB & publishes if rider has active orders.
   */
  async broadcastRiderLocation(
    riderId: string,
    lat: number,
    lng: number,
    speedKmh?: number,
  ): Promise<void> {
    const activeOrderIds = await this.redis.client.smembers(`rider:active_orders:${riderId}`);
    if (activeOrderIds.length === 0) return;

    const orders = await this.prisma.order.findMany({
      where: {
        id: { in: activeOrderIds },
        status: { in: ['READY', 'PICKED_UP'] },
      },
      include: { restaurant: true },
    });

    const now = Date.now();
    await Promise.all(
      orders.map((order) => {
        const etaSeconds = estimateEtaSeconds({
          status: order.status,
          restaurantLat: order.restaurant.lat,
          restaurantLng: order.restaurant.lng,
          deliveryLat: order.deliveryLat,
          deliveryLng: order.deliveryLng,
          riderLat: lat,
          riderLng: lng,
          riderSpeedKmh: speedKmh,
          surgeMultiplier: order.surgeMultiplier,
        });

        return this.publishOrderEvent({
          type: 'location_update',
          order_id: order.id,
          status: order.status,
          rider_id: riderId,
          rider_location: { lat, lng, updated_at: now },
          eta_seconds: etaSeconds,
          eta_minutes: etaSeconds != null ? Math.ceil(etaSeconds / 60) : null,
          surge_multiplier: order.surgeMultiplier,
          batch_group_id: order.batchGroupId,
          timestamp: new Date(now).toISOString(),
        });
      }),
    );
  }

  /**
   * SSE Observable stream for GET /api/orders/:id/track
   */
  streamOrderEvents(orderId: string): Observable<{ type: string; data: TrackingEventPayload }> {
    const initial$ = from(this.buildOrderSnapshot(orderId)).pipe(
      filter((snap): snap is TrackingEventPayload => snap !== null),
      map((snap) => ({ type: snap.type, data: snap })),
    );

    const live$ = this.events$.pipe(
      filter((evt) => evt.order_id === orderId),
      map((evt) => ({ type: evt.type, data: evt })),
    );

    const keepAlive$ = interval(15000).pipe(
      map(() => ({
        type: 'heartbeat',
        data: {
          type: 'heartbeat' as const,
          order_id: orderId,
          timestamp: new Date().toISOString(),
        },
      })),
    );

    return concat(initial$, merge(live$, keepAlive$));
  }

  getEventStream(): Observable<TrackingEventPayload> {
    return this.events$.asObservable();
  }
}