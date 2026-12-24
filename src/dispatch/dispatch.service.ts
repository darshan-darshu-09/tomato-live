import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { ConfigService } from '@nestjs/config';
import { OfferStatus, OrderStatus, Role } from '@prisma/client';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { estimateEtaSeconds, haversineKm } from '../common/utils/geo.util';
import { LocationsService } from '../locations/locations.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { SurgeService } from '../surge/surge.service';
import { TrackingService } from '../tracking/tracking.service';

export const DISPATCH_QUEUE = 'dispatch';

@Injectable()
export class DispatchService {
  private readonly logger = new Logger(DispatchService.name);
  private readonly offerTimeoutMs: number;

  constructor(
    @InjectQueue(DISPATCH_QUEUE) private readonly dispatchQueue: Queue,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly locations: LocationsService,
    private readonly surge: SurgeService,
    private readonly tracking: TrackingService,
    private readonly config: ConfigService,
  ) {
    this.offerTimeoutMs = parseInt(
      this.config.get<string>('OFFER_TIMEOUT_MS') || '30000',
      10,
    );
  }

  /**
   * Enqueues asynchronous dispatch when an order enters READY state.
   * Never blocks HTTP request.
   */
  async enqueueDispatch(
    orderId: string,
    attempt = 1,
    excludedRiderIds: string[] = [],
    delayMs = 0,
    priority = 5,
  ): Promise<void> {
    await this.dispatchQueue.add(
      'find-rider',
      { orderId, attempt, excludedRiderIds },
      {
        delay: delayMs,
        priority,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );
  }

  /**
   * Executed by BullMQ worker.
   * Supports Surge-Aware radius expansion AND Route-Corridor Order Batching (Bonus).
   */
  async executeFindRider(
    orderId: string,
    attempt: number,
    excludedRiderIds: string[],
  ): Promise<void> {
    const lockToken = await this.redis.acquireLock(`dispatch:order:${orderId}`, 5000);
    if (!lockToken) {
      // Another worker is currently matching this order — retry shortly
      await this.enqueueDispatch(orderId, attempt, excludedRiderIds, 500);
      return;
    }

    try {
      const order = await this.prisma.order.findUnique({
        where: { id: orderId },
        include: { restaurant: true },
      });

      if (!order || order.status !== OrderStatus.READY || order.riderId !== null) {
        return;
      }

      // Skip if there is already an active non-expired PENDING offer for this order
      const activeOffer = await this.prisma.dispatchOffer.findFirst({
        where: {
          orderId,
          status: OfferStatus.PENDING,
          expiresAt: { gt: new Date() },
        },
      });
      if (activeOffer) return;

      // Surge-aware radius expansion
      const surgeInfo = await this.surge.getZoneSurge(order.restaurant.lat, order.restaurant.lng);
      const baseRadius = surgeInfo.recommendedRadiusKm;
      const radiusKm = Math.min(20, baseRadius + Math.floor((attempt - 1) / 2) * 3);

      const nearby = await this.locations.findNearestOnlineRiders(
        order.restaurant.lat,
        order.restaurant.lng,
        radiusKm,
        50,
      );

      const excludedSet = new Set(excludedRiderIds);
      const candidateIds = nearby
        .filter((r) => !excludedSet.has(r.riderId))
        .map((r) => r.riderId);

      if (candidateIds.length === 0) {
        if (attempt < 20) {
          const priority = surgeInfo.isSurging ? 2 : 5;
          await this.enqueueDispatch(orderId, attempt + 1, excludedRiderIds, 2000, priority);
        }
        return;
      }

      // Fetch rider capacity + currently active orders for batching compatibility check
      const riders = await this.prisma.rider.findMany({
        where: { id: { in: candidateIds } },
        include: {
          orders: {
            where: { status: { in: [OrderStatus.READY, OrderStatus.PICKED_UP] } },
            include: { restaurant: true },
          },
        },
      });

      const riderMap = new Map(riders.map((r) => [r.id, r]));

      // Rank candidates:
      // 1. Eligible route-compatible batch rider (same/nearby restaurant <= 1km & dropoffs <= 2.5km) within 1.5km
      // 2. Otherwise nearest available rider with activeOrdersCount < capacity
      type RankedCandidate = {
        riderId: string;
        capacity: number;
        distanceKm: number;
        isBatched: boolean;
        batchGroupId: string | null;
        score: number;
      };

      const ranked: RankedCandidate[] = [];

      for (const n of nearby) {
        if (excludedSet.has(n.riderId)) continue;
        const rider = riderMap.get(n.riderId);
        if (!rider) continue;
        if (rider.activeOrdersCount >= rider.capacity) continue;

        let isBatched = false;
        let batchGroupId: string | null = null;

        if (rider.activeOrdersCount > 0 && rider.orders.length > 0 && n.distanceKm <= 2.0) {
          const compatibleOrder = rider.orders.find((existing) => {
            if (existing.status !== OrderStatus.READY) return false;
            const pickupGapKm = haversineKm(
              existing.restaurant.lat,
              existing.restaurant.lng,
              order.restaurant.lat,
              order.restaurant.lng,
            );
            const dropoffGapKm = haversineKm(
              existing.deliveryLat,
              existing.deliveryLng,
              order.deliveryLat,
              order.deliveryLng,
            );
            return pickupGapKm <= 1.0 && dropoffGapKm <= 2.5;
          });

          if (compatibleOrder) {
            isBatched = true;
            batchGroupId = compatibleOrder.batchGroupId || `batch_${randomUUID().slice(0, 8)}`;
          }
        }

        // Batching bonus reduces effective distance score by 1.2km to prefer route consolidation
        const score = isBatched ? Math.max(0, n.distanceKm - 1.2) : n.distanceKm;
        ranked.push({
          riderId: rider.id,
          capacity: rider.capacity,
          distanceKm: n.distanceKm,
          isBatched,
          batchGroupId,
          score,
        });
      }

      ranked.sort((a, b) => a.score - b.score);

      for (const candidate of ranked) {
        const offerId = `off_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const expiresAt = new Date(Date.now() + this.offerTimeoutMs);

        // Atomic Redis slot reservation prevents thundering herd on the #1 nearest rider
        const reserved = await this.redis.tryReserveRiderOfferSlot(
          candidate.riderId,
          candidate.capacity,
          offerId,
          expiresAt.getTime(),
        );
        if (!reserved) continue;

        try {
          await this.prisma.dispatchOffer.create({
            data: {
              id: offerId,
              orderId: order.id,
              riderId: candidate.riderId,
              status: OfferStatus.PENDING,
              distanceKm: Number(candidate.distanceKm.toFixed(3)),
              isBatched: candidate.isBatched,
              attempt,
              expiresAt,
            },
          });

          // Schedule exact 30s timeout job to roll over to the next rider
          await this.dispatchQueue.add(
            'offer-timeout',
            {
              orderId: order.id,
              offerId,
              riderId: candidate.riderId,
              attempt,
              excludedRiderIds: [...excludedRiderIds, candidate.riderId],
            },
            {
              delay: this.offerTimeoutMs,
              jobId: `timeout-${offerId}`,
              removeOnComplete: 500,
              removeOnFail: 500,
            },
          );

          this.logger.debug(
            `Offered order ${order.id} to rider ${candidate.riderId} (${candidate.distanceKm.toFixed(2)}km, batched=${candidate.isBatched})`,
          );
          return;
        } catch (err) {
          await this.redis.releaseRiderOfferSlot(candidate.riderId, offerId);
          throw err;
        }
      }

      // All nearby riders currently have pending reservations or are at capacity — retry soon
      if (attempt < 25) {
        await this.enqueueDispatch(orderId, attempt + 1, excludedRiderIds, 1500, 3);
      }
    } finally {
      await this.redis.releaseLock(`dispatch:order:${orderId}`, lockToken);
    }
  }

  /**
   * Executed after 30s if the rider did not accept the offer.
   */
  async executeOfferTimeout(
    orderId: string,
    offerId: string,
    riderId: string,
    attempt: number,
    excludedRiderIds: string[],
  ): Promise<void> {
    const updated = await this.prisma.dispatchOffer.updateMany({
      where: { id: offerId, status: OfferStatus.PENDING },
      data: { status: OfferStatus.EXPIRED, respondedAt: new Date() },
    });

    await this.redis.releaseRiderOfferSlot(riderId, offerId);

    if (updated.count === 0) {
      // Offer was already accepted, rejected, or cancelled
      return;
    }

    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (order && order.status === OrderStatus.READY && order.riderId === null) {
      this.logger.debug(`Offer ${offerId} timed out; dispatching order ${orderId} to next rider`);
      await this.enqueueDispatch(orderId, attempt + 1, excludedRiderIds, 0, 2);
    }
  }

  /**
   * Test Hook: GET /api/riders/:id/offers
   */
  async getPendingOffersForRider(riderId: string, user: AuthUser) {
    if (user.role !== Role.admin && user.actorId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN_RIDER_ACCESS',
        message: 'You can only view offers belonging to your own rider account',
      });
    }

    const offers = await this.prisma.dispatchOffer.findMany({
      where: {
        riderId,
        status: OfferStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'asc' },
    });

    return {
      offers: offers.map((o) => ({
        offer_id: o.id,
        order_id: o.orderId,
        status: o.status,
        distance_km: o.distanceKm,
        is_batched: o.isBatched,
        expires_at: o.expiresAt.toISOString(),
      })),
    };
  }

  /**
   * Concurrency-safe offer acceptance:
   * - Row-level FOR UPDATE locks on Order, Rider, and Offer in deterministic lock order
   * - Strict timeout validation (expiresAt > NOW())
   * - Strict capacity validation (active_orders_count < capacity + DB CHECK constraint)
   * - Partial unique index guarantees at most 1 ACCEPTED offer per order
   */
  async acceptOffer(riderId: string, offerId: string, user: AuthUser) {
    if (user.role !== Role.admin && user.actorId !== riderId) {
      throw new ForbiddenException({
        code: 'FORBIDDEN_RIDER_ACCESS',
        message: 'You can only accept offers assigned to your own rider account',
      });
    }

    const offerLookup = await this.prisma.dispatchOffer.findUnique({
      where: { id: offerId },
    });
    if (!offerLookup || offerLookup.riderId !== riderId) {
      throw new NotFoundException({
        code: 'OFFER_NOT_FOUND',
        message: 'Offer not found for this rider',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Deterministic lock order: Order -> Rider -> Offer (eliminates deadlocks)
      const [orderRow] = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          rider_id: string | null;
          restaurant_id: string;
          delivery_lat: number;
          delivery_lng: number;
          surge_multiplier: number;
        }>
      >`SELECT id, status, rider_id, restaurant_id, delivery_lat, delivery_lng, surge_multiplier FROM orders WHERE id = ${offerLookup.orderId} FOR UPDATE`;

      if (!orderRow) {
        throw new NotFoundException({ code: 'ORDER_NOT_FOUND', message: 'Order not found' });
      }

      const [riderRow] = await tx.$queryRaw<
        Array<{ id: string; capacity: number; active_orders_count: number }>
      >`SELECT id, capacity, active_orders_count FROM riders WHERE id = ${riderId} FOR UPDATE`;

      if (!riderRow) {
        throw new NotFoundException({ code: 'RIDER_NOT_FOUND', message: 'Rider not found' });
      }

      const [offerRow] = await tx.$queryRaw<
        Array<{
          id: string;
          status: OfferStatus;
          expires_at: Date;
          is_batched: boolean;
        }>
      >`SELECT id, status, expires_at, is_batched FROM dispatch_offers WHERE id = ${offerId} FOR UPDATE`;

      if (!offerRow) {
        throw new NotFoundException({ code: 'OFFER_NOT_FOUND', message: 'Offer not found' });
      }

      const now = new Date();
      if (offerRow.status !== OfferStatus.PENDING) {
        throw new ConflictException({
          code: 'OFFER_NOT_PENDING',
          message: `Offer is already ${offerRow.status}`,
        });
      }

      if (now > new Date(offerRow.expires_at)) {
        await tx.dispatchOffer.update({
          where: { id: offerId },
          data: { status: OfferStatus.EXPIRED, respondedAt: now },
        });
        throw new ConflictException({
          code: 'OFFER_EXPIRED',
          message: 'Offer acceptance window (30s) has expired',
        });
      }

      if (orderRow.status !== OrderStatus.READY) {
        throw new ConflictException({
          code: 'ORDER_NOT_READY',
          message: `Order is in ${orderRow.status} state and cannot be assigned`,
        });
      }

      if (orderRow.rider_id !== null) {
        throw new ConflictException({
          code: 'ORDER_ALREADY_ASSIGNED',
          message: 'Order has already been assigned to another rider',
        });
      }

      if (riderRow.active_orders_count >= riderRow.capacity) {
        throw new ConflictException({
          code: 'RIDER_AT_CAPACITY',
          message: `Rider is already at maximum capacity (${riderRow.capacity})`,
        });
      }

      // Compute shared batchGroupId if rider already carries an active order
      let batchGroupId: string | null = null;
      if (riderRow.active_orders_count > 0) {
        const sibling = await tx.order.findFirst({
          where: {
            riderId,
            status: { in: [OrderStatus.READY, OrderStatus.PICKED_UP] },
          },
        });
        batchGroupId = sibling?.batchGroupId || `batch_${randomUUID().slice(0, 8)}`;
        if (sibling && !sibling.batchGroupId) {
          await tx.order.update({
            where: { id: sibling.id },
            data: { batchGroupId },
          });
        }
      }

      await tx.dispatchOffer.update({
        where: { id: offerId },
        data: { status: OfferStatus.ACCEPTED, respondedAt: now },
      });

      await tx.dispatchOffer.updateMany({
        where: {
          orderId: orderRow.id,
          id: { not: offerId },
          status: OfferStatus.PENDING,
        },
        data: { status: OfferStatus.CANCELLED, respondedAt: now },
      });

      const updatedOrder = await tx.order.update({
        where: { id: orderRow.id },
        data: {
          riderId,
          assignedAt: now,
          batchGroupId,
        },
        include: { restaurant: true },
      });

      const updatedRider = await tx.rider.update({
        where: { id: riderId },
        data: { activeOrdersCount: { increment: 1 } },
      });

      return { updatedOrder, updatedRider, isBatched: offerRow.is_batched || batchGroupId !== null };
    });

    // Sync Redis active-orders set & remove pending reservation + cancel timeout job
    await Promise.allSettled([
      this.redis.client.sadd(`rider:active_orders:${riderId}`, result.updatedOrder.id),
      this.redis.releaseRiderOfferSlot(riderId, offerId),
      this.dispatchQueue.remove(`timeout-${offerId}`),
    ]);

    const riderLoc = await this.locations.getRiderLocation(riderId);
    const etaSeconds = estimateEtaSeconds({
      status: result.updatedOrder.status,
      restaurantLat: result.updatedOrder.restaurant.lat,
      restaurantLng: result.updatedOrder.restaurant.lng,
      deliveryLat: result.updatedOrder.deliveryLat,
      deliveryLng: result.updatedOrder.deliveryLng,
      riderLat: riderLoc?.lat,
      riderLng: riderLoc?.lng,
      riderSpeedKmh: riderLoc?.speedKmh,
      surgeMultiplier: result.updatedOrder.surgeMultiplier,
    });

    await this.tracking.publishOrderEvent({
      type: 'rider_assigned',
      order_id: result.updatedOrder.id,
      status: result.updatedOrder.status,
      rider_id: riderId,
      rider_location: riderLoc
        ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.updatedAt }
        : null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds != null ? Math.ceil(etaSeconds / 60) : null,
      surge_multiplier: result.updatedOrder.surgeMultiplier,
      batch_group_id: result.updatedOrder.batchGroupId,
      timestamp: new Date().toISOString(),
    });

    return {
      offer_id: offerId,
      order_id: result.updatedOrder.id,
      rider_id: riderId,
      status: 'ACCEPTED',
      order_status: result.updatedOrder.status,
      active_orders_count: result.updatedRider.activeOrdersCount,
      capacity: result.updatedRider.capacity,
      is_batched: result.isBatched,
      batch_group_id: result.updatedOrder.batchGroupId,
      eta_seconds: etaSeconds,
    };
  }
}