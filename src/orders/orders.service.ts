import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { OfferStatus, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import { AuthUser } from '../common/decorators/current-user.decorator';
import { estimateEtaSeconds } from '../common/utils/geo.util';
import { DispatchService } from '../dispatch/dispatch.service';
import { LocationsService } from '../locations/locations.service';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { SurgeService } from '../surge/surge.service';
import { TrackingService } from '../tracking/tracking.service';
import { CreateOrderDto } from './dto/order.dto';

const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  [OrderStatus.PLACED]: [OrderStatus.ACCEPTED, OrderStatus.CANCELLED],
  [OrderStatus.ACCEPTED]: [OrderStatus.READY, OrderStatus.CANCELLED],
  [OrderStatus.READY]: [OrderStatus.PICKED_UP, OrderStatus.CANCELLED],
  [OrderStatus.PICKED_UP]: [OrderStatus.DELIVERED],
  [OrderStatus.DELIVERED]: [],
  [OrderStatus.CANCELLED]: [],
};

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly dispatch: DispatchService,
    private readonly locations: LocationsService,
    private readonly surge: SurgeService,
    private readonly tracking: TrackingService,
  ) {}

  async createOrder(
    dto: CreateOrderDto,
    user: AuthUser,
    idempotencyKey?: string,
  ) {
    const restaurantId = dto.restaurant_id || dto.restaurantId;
    if (!restaurantId) {
      throw new BadRequestException({
        code: 'MISSING_RESTAURANT_ID',
        message: 'restaurant_id is required',
      });
    }

    const cleanKey = idempotencyKey?.trim() || null;

    // Fast path idempotency check
    if (cleanKey) {
      const existing = await this.prisma.order.findUnique({
        where: {
          uniq_customer_idempotency: {
            customerId: user.sub,
            idempotencyKey: cleanKey,
          },
        },
        include: { restaurant: true },
      });
      if (existing) {
        return this.formatOrderResponse(existing);
      }
    }

    const restaurant = await this.prisma.restaurant.findUnique({
      where: { id: restaurantId },
    });
    if (!restaurant) {
      throw new NotFoundException({
        code: 'RESTAURANT_NOT_FOUND',
        message: `Restaurant ${restaurantId} not found`,
      });
    }

    const normalizedItems = (dto.items && dto.items.length > 0
      ? dto.items
      : [{ name: 'Standard Meal', quantity: 1, price: dto.total ?? 250 }]
    ).map((it) => ({
      name: it.name || it.item_id || 'Item',
      quantity: it.quantity ?? it.qty ?? 1,
      price: it.price ?? it.unit_price ?? 0,
    }));

    const computedTotal =
      dto.total != null
        ? Number(dto.total)
        : Number(
            normalizedItems
              .reduce((sum, it) => sum + it.quantity * it.price, 0)
              .toFixed(2),
          );

    if (computedTotal <= 0) {
      throw new BadRequestException({
        code: 'INVALID_ORDER_TOTAL',
        message: 'Order total must be greater than 0',
      });
    }

    const deliveryLat =
      dto.dropoff?.lat ??
      dto.delivery_location?.lat ??
      dto.delivery_lat ??
      restaurant.lat + 0.015;
    const deliveryLng =
      dto.dropoff?.lng ??
      dto.delivery_location?.lng ??
      dto.delivery_lng ??
      restaurant.lng + 0.015;
    const deliveryAddress =
      dto.dropoff?.address ??
      dto.delivery_location?.address ??
      dto.delivery_address ??
      null;

    // Surge-aware demand tracking (Bonus)
    await this.surge.recordOrderDemand(restaurant.lat, restaurant.lng);
    const surgeInfo = await this.surge.getZoneSurge(restaurant.lat, restaurant.lng);

    try {
      const order = await this.prisma.order.create({
        data: {
          idempotencyKey: cleanKey,
          customerId: user.sub,
          restaurantId: restaurant.id,
          status: OrderStatus.PLACED,
          paymentStatus: PaymentStatus.PENDING,
          items: normalizedItems,
          total: computedTotal,
          deliveryLat,
          deliveryLng,
          deliveryAddress,
          surgeMultiplier: surgeInfo.multiplier,
        },
        include: { restaurant: true },
      });

      return this.formatOrderResponse(order);
    } catch (err: any) {
      // Concurrency-safe idempotency: if two parallel requests raced on the same Idempotency-Key
      if (err?.code === 'P2002' && cleanKey) {
        const existing = await this.prisma.order.findUnique({
          where: {
            uniq_customer_idempotency: {
              customerId: user.sub,
              idempotencyKey: cleanKey,
            },
          },
          include: { restaurant: true },
        });
        if (existing) {
          return this.formatOrderResponse(existing);
        }
      }
      throw err;
    }
  }

  async getOrderById(orderId: string, user: AuthUser) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { restaurant: true },
    });

    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: `Order ${orderId} not found`,
      });
    }

    this.assertCanViewOrder(order, user);
    return this.formatOrderResponse(order);
  }

  async transitionStatus(
    orderId: string,
    targetStatus: OrderStatus,
    user: AuthUser,
  ) {
    const updatedOrder = await this.prisma.$transaction(async (tx) => {
      const [orderRow] = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          payment_status: PaymentStatus;
          customer_id: string;
          restaurant_id: string;
          rider_id: string | null;
        }>
      >`SELECT id, status, payment_status, customer_id, restaurant_id, rider_id FROM orders WHERE id = ${orderId} FOR UPDATE`;

      if (!orderRow) {
        throw new NotFoundException({
          code: 'ORDER_NOT_FOUND',
          message: `Order ${orderId} not found`,
        });
      }

      // 1. Validate legal state machine transition
      const allowed = ALLOWED_TRANSITIONS[orderRow.status] || [];
      if (!allowed.includes(targetStatus)) {
        throw new BadRequestException({
          code: 'ILLEGAL_STATE_TRANSITION',
          message: `Cannot transition order from ${orderRow.status} to ${targetStatus}`,
        });
      }

      // 2. Enforce role & ownership permissions per transition
      this.assertTransitionPermissions(orderRow, targetStatus, user);

      // 3. Enforce M6 payment gate: PLACED -> ACCEPTED only after payment.succeeded webhook
      if (
        orderRow.status === OrderStatus.PLACED &&
        targetStatus === OrderStatus.ACCEPTED &&
        orderRow.payment_status !== PaymentStatus.PAID
      ) {
        throw new ConflictException({
          code: 'PAYMENT_REQUIRED',
          message: 'Order cannot be accepted before payment succeeds',
        });
      }

      // 4. Require assigned rider for PICKED_UP
      if (targetStatus === OrderStatus.PICKED_UP && !orderRow.rider_id) {
        throw new ConflictException({
          code: 'RIDER_NOT_ASSIGNED',
          message: 'Order cannot be picked up before a rider is assigned',
        });
      }

      const now = new Date();
      const timestampField: Record<string, Date> = {};
      if (targetStatus === OrderStatus.ACCEPTED) timestampField.acceptedAt = now;
      if (targetStatus === OrderStatus.READY) timestampField.readyAt = now;
      if (targetStatus === OrderStatus.PICKED_UP) timestampField.pickedUpAt = now;
      if (targetStatus === OrderStatus.DELIVERED) timestampField.deliveredAt = now;
      if (targetStatus === OrderStatus.CANCELLED) timestampField.cancelledAt = now;

      const updated = await tx.order.update({
        where: { id: orderId },
        data: {
          status: targetStatus,
          ...timestampField,
        },
        include: { restaurant: true },
      });

      // Release rider capacity atomically on DELIVERED or CANCELLED (if already assigned)
      if (
        (targetStatus === OrderStatus.DELIVERED ||
          targetStatus === OrderStatus.CANCELLED) &&
        orderRow.rider_id
      ) {
        await tx.$executeRaw`
          UPDATE riders
          SET active_orders_count = GREATEST(0, active_orders_count - 1)
          WHERE id = ${orderRow.rider_id}
        `;
      }

      // Cancel pending dispatch offers if order is cancelled
      if (targetStatus === OrderStatus.CANCELLED) {
        await tx.dispatchOffer.updateMany({
          where: { orderId, status: OfferStatus.PENDING },
          data: { status: OfferStatus.CANCELLED, respondedAt: now },
        });
      }

      return updated;
    });

    // Side effects outside DB transaction
    if (
      (targetStatus === OrderStatus.DELIVERED || targetStatus === OrderStatus.CANCELLED) &&
      updatedOrder.riderId
    ) {
      await this.redis.client.srem(
        `rider:active_orders:${updatedOrder.riderId}`,
        updatedOrder.id,
      );
    }

    // Async dispatch trigger: NEVER executed inside the HTTP request!
    if (targetStatus === OrderStatus.READY) {
      const priority = updatedOrder.surgeMultiplier >= 1.5 ? 2 : 5;
      await this.dispatch.enqueueDispatch(updatedOrder.id, 1, [], 0, priority);
    }

    const riderLoc = updatedOrder.riderId
      ? await this.locations.getRiderLocation(updatedOrder.riderId)
      : null;

    const etaSeconds = estimateEtaSeconds({
      status: updatedOrder.status,
      restaurantLat: updatedOrder.restaurant.lat,
      restaurantLng: updatedOrder.restaurant.lng,
      deliveryLat: updatedOrder.deliveryLat,
      deliveryLng: updatedOrder.deliveryLng,
      riderLat: riderLoc?.lat,
      riderLng: riderLoc?.lng,
      riderSpeedKmh: riderLoc?.speedKmh,
      surgeMultiplier: updatedOrder.surgeMultiplier,
    });

    await this.tracking.publishOrderEvent({
      type: 'status_update',
      order_id: updatedOrder.id,
      status: updatedOrder.status,
      payment_status: updatedOrder.paymentStatus,
      rider_id: updatedOrder.riderId,
      rider_location: riderLoc
        ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at: riderLoc.updatedAt }
        : null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds != null ? Math.ceil(etaSeconds / 60) : null,
      surge_multiplier: updatedOrder.surgeMultiplier,
      batch_group_id: updatedOrder.batchGroupId,
      timestamp: new Date().toISOString(),
    });

    return this.formatOrderResponse(updatedOrder);
  }

  async assertTrackingAccess(orderId: string, user: AuthUser): Promise<void> {
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (!order) {
      throw new NotFoundException({
        code: 'ORDER_NOT_FOUND',
        message: `Order ${orderId} not found`,
      });
    }
    this.assertCanViewOrder(order, user);
  }

  private assertCanViewOrder(
    order: { customerId: string; restaurantId: string; riderId: string | null },
    user: AuthUser,
  ) {
    if (user.role === Role.admin) return;
    if (user.role === Role.customer && order.customerId === user.sub) return;
    if (user.role === Role.restaurant && order.restaurantId === user.actorId) return;
    if (user.role === Role.rider && order.riderId === user.actorId) return;

    throw new ForbiddenException({
      code: 'FORBIDDEN_ORDER_ACCESS',
      message: 'You do not have permission to access this order',
    });
  }

  private assertTransitionPermissions(
    order: {
      status: OrderStatus;
      customer_id: string;
      restaurant_id: string;
      rider_id: string | null;
    },
    target: OrderStatus,
    user: AuthUser,
  ) {
    if (user.role === Role.admin) return;

    if (target === OrderStatus.ACCEPTED || target === OrderStatus.READY) {
      if (user.role !== Role.restaurant || order.restaurant_id !== user.actorId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN_TRANSITION',
          message: 'Only the owning restaurant can mark an order ACCEPTED or READY',
        });
      }
      return;
    }

    if (target === OrderStatus.PICKED_UP || target === OrderStatus.DELIVERED) {
      if (user.role !== Role.rider || order.rider_id !== user.actorId) {
        throw new ForbiddenException({
          code: 'FORBIDDEN_TRANSITION',
          message: 'Only the assigned rider can mark an order PICKED_UP or DELIVERED',
        });
      }
      return;
    }

    if (target === OrderStatus.CANCELLED) {
      const isOwnerCustomer =
        user.role === Role.customer &&
        order.customer_id === user.sub &&
        (order.status === OrderStatus.PLACED || order.status === OrderStatus.ACCEPTED);
      const isOwnerRestaurant =
        user.role === Role.restaurant && order.restaurant_id === user.actorId;

      if (!isOwnerCustomer && !isOwnerRestaurant) {
        throw new ForbiddenException({
          code: 'FORBIDDEN_CANCELLATION',
          message: 'You are not permitted to cancel this order in its current state',
        });
      }
    }
  }

  private async formatOrderResponse(order: any) {
    const riderLoc = order.riderId
      ? await this.locations.getRiderLocation(order.riderId)
      : null;

    const etaSeconds = order.restaurant
      ? estimateEtaSeconds({
          status: order.status,
          restaurantLat: order.restaurant.lat,
          restaurantLng: order.restaurant.lng,
          deliveryLat: order.deliveryLat,
          deliveryLng: order.deliveryLng,
          riderLat: riderLoc?.lat,
          riderLng: riderLoc?.lng,
          riderSpeedKmh: riderLoc?.speedKmh,
          surgeMultiplier: order.surgeMultiplier,
        })
      : null;

    return {
      id: order.id,
      status: order.status,
      total: Number(order.total),
      payment_status: order.paymentStatus,
      customer_id: order.customerId,
      restaurant_id: order.restaurantId,
      rider_id: order.riderId,
      items: order.items,
      dropoff: {
        lat: order.deliveryLat,
        lng: order.deliveryLng,
        address: order.deliveryAddress,
      },
      rider_location: riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            online: riderLoc.online,
            updated_at: riderLoc.updatedAt,
          }
        : null,
      eta_seconds: etaSeconds,
      eta_minutes: etaSeconds != null ? Math.ceil(etaSeconds / 60) : null,
      surge_multiplier: order.surgeMultiplier,
      batch_group_id: order.batchGroupId,
      delay_reason: order.delayReason,
      placed_at: order.placedAt,
      paid_at: order.paidAt,
      accepted_at: order.acceptedAt,
      ready_at: order.readyAt,
      assigned_at: order.assignedAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
      cancelled_at: order.cancelledAt,
    };
  }
}